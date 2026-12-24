import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  IMAGE_PART_EST_TOKENS,
  estimateTokens,
  estimateContentTokens,
  estimateMessagesTokens,
  buildEventUserTurn,
} from '../core/brain/context-assembler.js';
import { SessionStore } from '../core/brain/session-store.js';
import { UsageLedger, localDayKey } from '../core/brain/usage-ledger.js';
import { InitiativeStore } from '../core/initiative/store.js';
import { InitiativeCoordinator } from '../core/initiative/coordinator.js';
import * as memoryDb from '../core/memory/memory-db.js';
import {
  DREAM_SYSTEM_PROMPT,
  REVIEW_SYSTEM_PROMPT,
  SCENE_DREAM_SYSTEM_PROMPT,
  CONSOLIDATE_SYSTEM_PROMPT,
  AUDIT_SYSTEM_PROMPT,
  PROFILE_SYSTEM_PROMPT,
  runDream,
  runConsolidate,
} from '../core/memory/memory-worker.js';
import { SECRET_TEXT_RE } from '../core/security/guards.js';
import { backupFileBeforeEdit, redactConfig } from '../core/config.js';
import { ConsoleAuth } from '../console/auth.js';
import { applySecurityHeaders } from '../console/http-util.js';
import { removeDirTreeSync, runHousekeeping } from '../core/maintenance.js';

export async function runFullOptimizationV2Tests({ testCase, app, tmpRoot, srv }) {
  await testCase('Test126: 多模态 Base64 图片按固定配额估算不误触压缩且超长单条未读去重', async () => {
    const fakeDataUrl = 'data:image/jpeg;base64,' + 'A'.repeat(750_000);
    const content = [
      { type: 'text', text: '看看这张图是什么' },
      { type: 'image_url', image_url: { url: fakeDataUrl } },
    ];
    const contentTok = estimateContentTokens(content);
    assert.ok(contentTok >= IMAGE_PART_EST_TOKENS && contentTok < IMAGE_PART_EST_TOKENS + 50,
      `单张大图应估算在 ${IMAGE_PART_EST_TOKENS} 左右，实际 ${contentTok}`);

    const dir = fs.mkdtempSync(path.join(tmpRoot || os.tmpdir(), 'sl-img-est-'));
    try {
      const store = new SessionStore(dir);
      const key = 'test:img-no-false-compact';
      store.save(key, {
        summary: '',
        messages: [
          { role: 'user', at: Date.now() - 1000, eventText: '[chat] 带图', content },
          { role: 'assistant', content: '是一只白色小猫的照片。' },
        ],
        compactedCount: 0,
      });
      const pressure = store.compactForPressure(key, { baseTokens: 3000, thresholdTokens: 40000 });
      assert.equal(pressure.compacted, false);
      assert.equal(pressure.reason, 'below_threshold');
      assert.ok(pressure.beforeTokens < 6000, `带 750KB base64 图片不应估出 >6K tokens，实际 ${pressure.beforeTokens}`);
      assert.deepEqual(store.load(key).messages[0].content, content, 'P0 逐字节回放不得被改写');

      const longBody = '这是一段超过一百字的超长测试消息正文，用于验证当唯一未读消息与当前事件正文完全相同时，不会在同一轮用户提示词里重复拼接整段正文两遍，从而节省重复输入令牌消耗。补充一段文字以稳妥超过八十字的触发阈值。';
      const socialDir = fs.mkdtempSync(path.join(dir, 'social-'));
      const socialStore = {
        get: () => ({
          agentToken: 'tok-1',
          readThroughSeq: 0,
          wakeConfig: { mode: 'active' },
          unread: [{ seq: 1, messageId: 'm1', userId: '20001', sender: 'Tester', plain: longBody, at: 1760000000000 }],
          recentMessages: [],
        }),
      };
      const turn = buildEventUserTurn({
        cfg: app.getConfig(),
        paths: { stateDir: socialDir },
        socialStore,
        sessionKey: 'qq:private:20001',
        conversationKey: 'private:20001',
        audience: 'group',
        eventType: 'qq_msg',
        eventSummary: longBody,
        now: 1760000005000,
      });
      const occurrences = turn.userText.split(longBody).length - 1;
      assert.equal(occurrences, 1, '唯一超长未读正文在 userText 中只应出现一次');
      assert.ok(turn.userText.includes('（内容同下方当前事件）'));
    } finally {
      removeDirTreeSync(dir);
    }
  });

  await testCase('Test127: InitiativeCoordinator 正确解析 LlmClient.chat 的 message.content 并关闭推理', async () => {
    const dir = fs.mkdtempSync(path.join(tmpRoot || os.tmpdir(), 'sl-coord-parse-'));
    const store = new InitiativeStore({ filePath: path.join(dir, 'initiative.db') });
    try {
      const src = store.addSource({ url: 'https://example.com/rss.xml', name: 'ExampleRSS', kind: 'rss' });
      const added = store.insertCandidate({
        sourceId: src.sourceId,
        title: '值得推荐的开源进展',
        url: 'https://example.com/post-1',
        canonicalUrl: 'https://example.com/post-1',
        author: 'alice',
        publishedAt: Date.now() - 3600_000,
        fetchedAt: Date.now(),
        excerpt: '详细技术说明与评测摘要内容',
        excerptHash: 'h1',
        fingerprint: 'fp1',
      });
      const cand = store.getCandidate(added.candidateId);
      const calls = [];
      const llmClient = {
        async chat(opts) {
          calls.push(opts);
          return {
            model: 'dsv4.1',
            usage: { prompt_tokens: 400, completion_tokens: 40 },
            message: {
              role: 'assistant',
              content: JSON.stringify({
                decisions: [{
                  candidateId: cand.candidateId,
                  verdict: 'keep',
                  score: 0.92,
                  reason: '信息密度高且契合关注方向',
                  angle: '可从性能实测角度分享',
                }],
              }),
            },
          };
        },
      };
      const ledger = new UsageLedger(path.join(dir, 'state'), app.getConfig());
      const coord = new InitiativeCoordinator({
        store,
        llmClient,
        usageLedger: ledger,
        getConfig: () => ({ model: { model: 'dsv4.1' }, coordinator: { minWorthScore: 0.6 } }),
      });
      const out = await coord._screenCandidates([cand], {
        now: Date.now(),
        cfg: coord.getConfig(),
        trigger: 'test',
        refreshed: false,
      });
      assert.equal(out.ok, true);
      assert.equal(out.recommended, 1);
      assert.equal(calls.length, 1);
      assert.equal(calls[0].reasoningEffort, 'none');
      const updated = store.getCandidate(cand.candidateId);
      assert.equal(updated.screenVerdict, 'recommend');
      assert.equal(updated.status, 'screened');
    } finally {
      store.close();
      removeDirTreeSync(dir);
    }
  });

  await testCase('Test128: memory-worker 静态 system >=200 tokens、默认 none 推理与非 JSON 自动单次回退 low', async () => {
    for (const [name, p] of [
      ['REVIEW', REVIEW_SYSTEM_PROMPT],
      ['DREAM', DREAM_SYSTEM_PROMPT],
      ['SCENE', SCENE_DREAM_SYSTEM_PROMPT],
      ['CONSOLIDATE', CONSOLIDATE_SYSTEM_PROMPT],
      ['AUDIT', AUDIT_SYSTEM_PROMPT],
      ['PROFILE', PROFILE_SYSTEM_PROMPT],
    ]) {
      const est = estimateTokens(p);
      assert.ok(est >= 200, `${name}_SYSTEM_PROMPT 估算 token 应 >= 200 以命中缓存块，实际 ${est}`);
    }

    const dir = fs.mkdtempSync(path.join(tmpRoot || os.tmpdir(), 'sl-mw-fallback-'));
    const dbFile = path.join(dir, 'memory.db');
    try {
      const db = memoryDb.openDb({ file: dbFile });
      const now = Date.now();
      const addTopic=(topicId,userText,selfText,title,offset)=>{
        const conversationKey='private:u_mw',ownerId='u_mw';
        const u=memoryDb.append({db:dbFile,conversationKey,ownerId,speakerId:ownerId,speakerName:'合成主人',role:'user',text:userText,factText:userText,roleKey:'cetus',messageId:topicId+'-user',at:now-offset-1000});
        const a=memoryDb.append({db:dbFile,conversationKey,ownerId,speakerId:'bot',speakerName:'Cetus',role:'self',text:selfText,roleKey:'cetus',messageId:topicId+'-self',at:now-offset});
        const rows=db.prepare('SELECT * FROM cache_msg WHERE id IN (?,?) ORDER BY at').all(u.id,a.id);
        const r=memoryDb.insertTopic({topic:{id:topicId,ownerId,conversationKey,dayKey:localDayKey(now),title,summary:userText,startedAt:rows[0].at,endedAt:rows[1].at},rows,db});
        assert.equal(r.ok,true);
      };
      addTopic('tp_mw_1','我周末想学烘焙曲奇','那可以先准备食材','周末烘焙',60000);

      const calls=[];
      const validPayload=(id)=>JSON.stringify({topics:[{id,status:'unchanged'}],scenes:[],facts:[],fragments:[],reason:'ok'});
      const res=await runDream({force:true,db,now,ask:async req=>{
        calls.push(req);
        if(calls.length===1)return '抱歉，暂时未生成正确格式';
        return validPayload('tp_mw_1');
      }});
      // Legacy runDream now routes exactly once through verified consolidate,
      // with one low fallback on invalid JSON, and no second scene/retelling pass.
      assert.equal(res.ok,true,JSON.stringify(res));
      assert.equal(res.via,'verified-consolidate');
      assert.equal(calls.length,2,'首次非 JSON 时应仅单次回退 low');
      assert.ok(calls.every(x=>x.system===CONSOLIDATE_SYSTEM_PROMPT));
      assert.equal(calls[0].reasoningEffort,'none');
      assert.equal(calls[1].reasoningEffort,'low');
      assert.ok(db.prepare("SELECT dreamed_at FROM topic WHERE id='tp_mw_1'").get().dreamed_at>0);
      assert.equal(db.prepare("SELECT summary FROM topic WHERE id='tp_mw_1'").get().summary,'我周末想学烘焙曲奇');

      // A valid first response causes one call only, preserving actual original messages.
      addTopic('tp_mw_2','我买到低筋面粉了','材料已经准备','烘焙材料',10000);
      const conCalls=[];
      const conRes=await runConsolidate({force:true,db,now,ask:async req=>{conCalls.push(req);return validPayload('tp_mw_2');}});
      assert.equal(conRes.ok,true,JSON.stringify(conRes));
      assert.equal(conCalls.length,1);
      assert.equal(conCalls[0].reasoningEffort,'none');
      assert.equal(conCalls[0].system,CONSOLIDATE_SYSTEM_PROMPT);
      assert.ok(db.prepare("SELECT dreamed_at FROM topic WHERE id='tp_mw_2'").get().dreamed_at>0);
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM topic_msg WHERE topic_id IN ('tp_mw_1','tp_mw_2')").get().n,4);
      assert.equal(db.prepare('SELECT COUNT(*) AS n FROM fact').get().n,0,'整理不猜测事实');
    } finally {
      try { memoryDb.closeDb({ file: dbFile }); } catch {}
      try { removeDirTreeSync(dir); } catch {}
    }
  });

  await testCase('Test129: 安全边界扩展、web 密钥脱敏、备份裁剪、ConsoleAuth 缓存与安全头', async () => {
    assert.equal(SECRET_TEXT_RE.test('Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9_abc'), true);
    assert.equal(SECRET_TEXT_RE.test('token=fbo_1234567890abcdef'), true);
    assert.equal(SECRET_TEXT_RE.test('key=AIzaSyDummyKeyValueForRegexCheck123456'), true);
    assert.equal(SECRET_TEXT_RE.test('-----BEGIN RSA ' + 'PRIVATE KEY-----\nabc'), true);

    const red = redactConfig({
      model: { apiKey: 'sk-1234567890abcdef' },
      web: { searchApiKey: 'secret-search-key-9999', apiKey: 'secret-web-key-8888' },
    });
    assert.notEqual(red.web.searchApiKey, 'secret-search-key-9999');
    assert.notEqual(red.web.apiKey, 'secret-web-key-8888');
    assert.ok(red.web.searchApiKey.includes('***'));

    const dir = fs.mkdtempSync(path.join(tmpRoot || os.tmpdir(), 'sl-sec-auth-'));
    try {
      const sampleFile = path.join(dir, 'sample.json');
      const bkDir = path.join(dir, 'edit-backups');
      fs.mkdirSync(bkDir, { recursive: true });
      fs.writeFileSync(sampleFile, '{"v":1}');
      for (let i = 0; i < 6; i += 1) {
        fs.writeFileSync(path.join(bkDir, `sample.json.2026-12-15T00-00-0${i}-000Z.bak`), `{"v":${i}}`);
      }
      backupFileBeforeEdit(sampleFile, bkDir, { keepPerBase: 3 });
      const left = fs.readdirSync(bkDir).filter((n) => n.startsWith('sample.json.'));
      assert.equal(left.length, 3, '编辑备份应自动裁剪到 keepPerBase 份');

      const stateDir = path.join(dir, 'state');
      fs.mkdirSync(stateDir, { recursive: true });
      const auth = new ConsoleAuth({ paths: { stateDir, editBackupsDir: bkDir }, getConfig: () => ({}), logger: null });
      const { code } = auth.issueOneTimeCode();
      assert.equal(auth.consumeOneTimeCode(code), true);
      assert.equal(auth.consumeOneTimeCode(code), false, '一次性码消耗后缓存必须失效');
      auth.saveRemoteAllow(['10.20.30.']);
      assert.equal(auth.isRemoteWriteAllowed('10.20.30.40'), true);
      auth.saveRemoteAllow([]);
      assert.equal(auth.isRemoteWriteAllowed('10.20.30.40'), false, '白名单更新后缓存必须同步失效');

      const hdrs = {};
      applySecurityHeaders({ setHeader: (k, v) => { hdrs[k] = v; } });
      assert.equal(hdrs['Permissions-Policy'], 'camera=(), microphone=(), geolocation=()');
    } finally {
      removeDirTreeSync(dir);
    }
  });

  await testCase('Test130: UsageLedger.recentCacheSummary 与控制台真实版本号 /api/cost 统计', async () => {
    const dir = fs.mkdtempSync(path.join(tmpRoot || os.tmpdir(), 'sl-ledger-7d-'));
    try {
      const now = Date.now();
      const ledger = new UsageLedger(dir, { model: { model: 'dsv4.1' } });
      ledger.record({ sessionKey: 'owner:private', category: 'qq', ownerChat: true, usage: { prompt_tokens: 1000, prompt_cache_hit_tokens: 900, completion_tokens: 50 }, at: now - 86_400_000 });
      ledger.record({ sessionKey: 'memory:dream', category: 'other', ownerChat: false, usage: { prompt_tokens: 500, prompt_cache_hit_tokens: 300, completion_tokens: 100 }, at: now - 3600_000 });
      ledger.record({ sessionKey: 'old:session', category: 'other', ownerChat: false, usage: { prompt_tokens: 2000, prompt_cache_hit_tokens: 0, completion_tokens: 10 }, at: now - 10 * 86_400_000 });
      const sum7 = ledger.recentCacheSummary(7, now);
      assert.equal(sum7.calls, 2, '10 天前记录不得计入 7 日汇总');
      assert.equal(sum7.cacheHit, 1200);
      assert.equal(sum7.cacheMiss, 300);
      assert.equal(sum7.cacheHitRate, 0.8);
      assert.equal(sum7.topSessions.length, 2);
    } finally {
      removeDirTreeSync(dir);
    }

    const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    const login = await fetch(`${srv.url}/api/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: srv.auth.passphrase }),
    });
    assert.equal(login.status, 200);
    const cookie = (login.headers.get('set-cookie') || '').split(';')[0];

    const stRes = await fetch(`${srv.url}/api/status`, { headers: { cookie } });
    assert.equal(stRes.status, 200);
    const stJson = await stRes.json();
    assert.equal(stJson.version, pkg.version);
    assert.equal(stRes.headers.get('permissions-policy'), 'camera=(), microphone=(), geolocation=()');

    const costRes = await fetch(`${srv.url}/api/cost`, { headers: { cookie } });
    assert.equal(costRes.status, 200);
    const costJson = await costRes.json();
    assert.ok(costJson.recent7d && typeof costJson.recent7d.cacheHitRate === 'number');
  });

  await testCase('Test131: runHousekeeping 维护 SQLite/旧会话/备份 + /api/ops/housekeeping 接口与安全删目录', async () => {
    const dir = fs.mkdtempSync(path.join(tmpRoot || os.tmpdir(), 'sl-hk-'));
    try {
      const sessionsDir = path.join(dir, 'sessions');
      const editBackupsDir = path.join(dir, 'edit-backups');
      const nestedDir = path.join(dir, '中文子目录', 'deep');
      fs.mkdirSync(sessionsDir, { recursive: true });
      fs.mkdirSync(editBackupsDir, { recursive: true });
      fs.mkdirSync(nestedDir, { recursive: true });
      fs.writeFileSync(path.join(nestedDir, 'a.txt'), 'ok');

      const now = Date.now();
      const oldAt = now - 40 * 86_400_000;
      const freshAt = now - 2 * 86_400_000;
      fs.writeFileSync(path.join(sessionsDir, 'owner_private.json'), JSON.stringify({ sessionKey: 'owner:private', updatedAt: oldAt, messages: [] }));
      fs.writeFileSync(path.join(sessionsDir, 'qq_group_stale.json'), JSON.stringify({ sessionKey: 'qq:group:999', updatedAt: oldAt, messages: [] }));
      fs.writeFileSync(path.join(sessionsDir, 'qq_group_fresh.json'), JSON.stringify({ sessionKey: 'qq:group:888', updatedAt: freshAt, messages: [] }));

      const dryReport = runHousekeeping({ paths: { sessionsDir, editBackupsDir }, dryRun: true, now });
      assert.equal(dryReport.ok, true);
      assert.equal(dryReport.sessions.pruned, 1);
      assert.equal(fs.existsSync(path.join(sessionsDir, 'qq_group_stale.json')), true, 'dryRun 不得真删会话');

      const runReport = runHousekeeping({ paths: { sessionsDir, editBackupsDir }, dryRun: false, now });
      assert.equal(runReport.ok, true);
      assert.equal(runReport.sessions.pruned, 1);
      assert.equal(fs.existsSync(path.join(sessionsDir, 'owner_private.json')), true, '核心会话必须受保护');
      assert.equal(fs.existsSync(path.join(sessionsDir, 'qq_group_fresh.json')), true, '未过期会话必须保留');
      assert.equal(fs.existsSync(path.join(sessionsDir, 'qq_group_stale.json')), false, '过期非核心会话应清理');

      assert.equal(removeDirTreeSync(path.join(dir, '中文子目录')), true);
      assert.equal(fs.existsSync(path.join(dir, '中文子目录')), false);
    } finally {
      removeDirTreeSync(dir);
    }

    const login = await fetch(`${srv.url}/api/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: srv.auth.passphrase }),
    });
    const cookie = (login.headers.get('set-cookie') || '').split(';')[0];
    const hkRes = await fetch(`${srv.url}/api/ops/housekeeping`, {
      method: 'POST',
      headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ dryRun: true }),
    });
    assert.equal(hkRes.status, 200);
    const hkJson = await hkRes.json();
    assert.equal(hkJson.ok, true);
    assert.equal(hkJson.dryRun, true);
    assert.ok(Array.isArray(hkJson.dbs) && hkJson.dbs.length >= 1);
  });
}
