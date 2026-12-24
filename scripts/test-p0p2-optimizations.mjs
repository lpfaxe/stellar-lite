import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { isAllowedBackupRelPath, sweepStaleSwapDirs } from './cloud-backup.mjs';
import { ToolRegistry } from '../tools/registry.js';
import { LlmClient } from '../core/brain/llm-client.js';
import { AgentLoop } from '../core/brain/agent-loop.js';
import { SessionStore } from '../core/brain/session-store.js';
import * as memoryDb from '../core/memory/memory-db.js';
import { saveClaim } from '../core/memory/memory-claims.js';

export async function runP0P2OptimizationTests({ testCase, app, tmpRoot, srv }) {
  await testCase('Test121 P0 cloud-backup 白名单覆盖新数据且 sweepStaleSwapDirs 精准清理泄漏目录', async () => {
    assert.equal(isAllowedBackupRelPath('work/work-ledger.db'), true);
    assert.equal(isAllowedBackupRelPath('work/work-ledger.db-wal', { includeWalInFingerprint: true }), true);
    assert.equal(isAllowedBackupRelPath('work/work-ledger.db-wal', { includeWalInFingerprint: false }), false);
    assert.equal(isAllowedBackupRelPath('initiative/initiative.db'), true);
    assert.equal(isAllowedBackupRelPath('initiative/initiative.db-wal', { includeWalInFingerprint: true }), true);
    assert.equal(isAllowedBackupRelPath('cetus-notes/2026-12/plan.md'), true);
    assert.equal(isAllowedBackupRelPath('artifacts/manifest.json'), true);
    assert.equal(isAllowedBackupRelPath('artifacts/items/art_123/v1.xlsx'), true);
    assert.equal(isAllowedBackupRelPath('state/mind.json'), true);

    assert.equal(isAllowedBackupRelPath('config.json'), false);
    assert.equal(isAllowedBackupRelPath('state/console-token'), false);
    assert.equal(isAllowedBackupRelPath('state/ssh/id_ed25519'), false);
    assert.equal(isAllowedBackupRelPath('artifacts/../config.json'), false);
    assert.equal(isAllowedBackupRelPath('cetus-notes/logs/a.log'), false);

    const dir = fs.mkdtempSync(path.join(tmpRoot || os.tmpdir(), 'sl-sweep-'));
    try {
      const keepLatest = path.join(dir, 'latest');
      const keepSnaps = path.join(dir, 'snapshots');
      const oldSwap = path.join(dir, 'latest.old-12345');
      const tmpSwap = path.join(dir, 'latest.tmp-67890');
      fs.mkdirSync(path.join(keepLatest, 'state'), { recursive: true });
      fs.mkdirSync(keepSnaps, { recursive: true });
      fs.mkdirSync(path.join(oldSwap, 'nested'), { recursive: true });
      fs.mkdirSync(tmpSwap, { recursive: true });
      fs.writeFileSync(path.join(keepLatest, 'state', 'a.json'), '{}');
      fs.writeFileSync(path.join(oldSwap, 'nested', 'x.txt'), 'leak');
      fs.writeFileSync(path.join(tmpSwap, 'y.txt'), 'tmp');

      const res = sweepStaleSwapDirs(dir, { minAgeMs: 0 });
      assert.equal(res.failed.length, 0);
      assert.deepEqual(res.removed.sort(), ['latest.old-12345', 'latest.tmp-67890']);
      assert.equal(fs.existsSync(keepLatest), true);
      assert.equal(fs.existsSync(keepSnaps), true);
      assert.equal(fs.existsSync(oldSwap), false);
      assert.equal(fs.existsSync(tmpSwap), false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  await testCase('Test122 P0/P1 registry 去重且紧凑、AgentLoop 工具回放采用紧凑 JSON', async () => {
    const src = fs.readFileSync(path.resolve('tools/registry.js'), 'utf8');
    const qqBlock = src.slice(src.indexOf("name: 'qq'"), src.indexOf("name: 'qzone'"));
    const urlMatches = qqBlock.match(/\burl:\s*\{/g) || [];
    assert.equal(urlMatches.length, 1, 'qq.parameters.properties 中不得有重复 url 键');

    const reg = new ToolRegistry({ getConfig: () => ({}), handlers: { web: async (a) => ({ ok: true, echo: a.query || '' }) } });
    const tools = reg.openAiTools();
    assert.ok(tools.length >= 6);
    assert.equal(JSON.stringify(tools).length < 8600, true);

    const dir = fs.mkdtempSync(path.join(tmpRoot || os.tmpdir(), 'sl-compact-json-'));
    try {
      const store = new SessionStore(dir);
      const requests = [];
      let round = 0;
      const llmClient = {
        async chat({ messages }) {
          requests.push(messages);
          round += 1;
          if (round === 1) {
            return {
              model: 'dsv4.1',
              attempts: 1,
              usage: { prompt_tokens: 100, completion_tokens: 10 },
              message: {
                role: 'assistant',
                content: null,
                tool_calls: [{ id: 'tc_compact_1', type: 'function', function: { name: 'web', arguments: '{"action":"search","query":"compact"}' } }],
              },
            };
          }
          return { model: 'dsv4.1', attempts: 1, usage: { prompt_tokens: 120, completion_tokens: 8 }, message: { role: 'assistant', content: '查到了' } };
        },
      };
      const loop = new AgentLoop({
        paths: app.paths,
        getConfig: () => app.getConfig(),
        memoryService: app.memoryService,
        socialStore: app.socialStore,
        sessionStore: store,
        usageLedger: { checkBudget: () => ({ allowed: true }), record: () => ({ costCny: 0, buckets: { cacheMiss: 10, cacheHit: 0, cacheWrite: 0, output: 5 } }) },
        registry: {
          overviewText: () => 'web',
          openAiTools: () => [],
          firstUseNotice: () => '',
          async execute() { return { ok: true, items: [{ a: 1, b: 'x' }] }; },
        },
        llmClient,
      });
      const r = await loop.run({ sessionKey: 'test:compact-json', category: 'other', eventType: 'chat', eventSummary: '测紧凑工具输出', maxRounds: 3 });
      assert.equal(r.ok, true);
      const toolMsg = requests[1].find((m) => m.role === 'tool');
      assert.ok(toolMsg);
      assert.equal(toolMsg.content, '{"ok":true,"items":[{"a":1,"b":"x"}]}');
      assert.equal(toolMsg.content.includes('\n  '), false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  await testCase('Test123 P1 deleteFact 级联删除补充分支并清除历史 + 控制台 claim history 接口', async () => {
    const db = app.memoryService.db();
    const owner = 'cascade-owner-123';
    // Synthetic authenticated owner statements: persist complete source messages first.
    // A naked model-provided assertion cannot acquire a claim history or enter cascade.
    const invalid = saveClaim({ db, ownerId:owner,kind:'note',label:'Cascade旅行行程',text:'12月10日去上海',evidenceText:'我12月10日去上海',relation:'new',privacy:'private' });
    assert.equal(invalid.ok,false);
    assert.equal(invalid.code,'evidence_required');
    const roleKey='cetus',conversationKey='private:'+owner;
    const now=Date.now()-1000;
    const saveFixture=({label,text,source,requestId,messageAt,...rest})=>{
      const raw=memoryDb.append({db,conversationKey,ownerId:owner,speakerId:owner,speakerName:'合成主人',role:'user',text:source,factText:source,roleKey,messageId:requestId,at:messageAt});
      return saveClaim({db,ownerId:owner,kind:'note',label,text,evidenceText:source,sourceExcerpt:source,requestId,speakerId:owner,roleKey,messageAt,conversationKey,sessionKey:'owner:private',eventType:'qq:private-message',cacheMsgId:raw.id,...rest});
    };
    const base=saveFixture({label:'Cascade旅行行程',text:'12月10日去上海',source:'我的Cascade旅行行程是12月10日去上海',requestId:'cascade-owner-a',messageAt:now,relation:'new',privacy:'private',weight:4});
    assert.equal(base.ok,true,JSON.stringify(base));
    const parentId=base.claimId;
    const child=saveFixture({label:'Cascade补充内容',text:'记得带相机',source:'我的Cascade补充内容是记得带相机',requestId:'cascade-owner-b',messageAt:now+1,relation:'supplemented',targetId:parentId,privacy:'private',weight:3});
    assert.equal(child.ok,true,JSON.stringify(child));
    const childId=child.claimId;
    const unrelated=saveFixture({label:'Cascade其他条目',text:'喜欢芒果西米露',source:'我的Cascade其他条目是喜欢芒果西米露',requestId:'cascade-owner-c',messageAt:now+2,relation:'new',privacy:'normal',weight:3});
    assert.equal(unrelated.ok,true,JSON.stringify(unrelated));

    const login = await fetch(`${srv.url}/api/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: srv.auth.passphrase }),
    });
    assert.equal(login.status, 200);
    const cookie = login.headers.get('set-cookie').split(';')[0];

    const hRes = await fetch(`${srv.url}/api/memory/claims/history?id=${parentId}&ownerId=${encodeURIComponent(owner)}`, { headers: { cookie } });
    assert.equal(hRes.status, 200);
    const hData = await hRes.json();
    assert.equal(hData.ok, true);
    assert.equal(hData.claim.id, parentId);
    assert.ok(hData.revisions.length >= 1);
    assert.ok(hData.relations.some((r) => r.toClaimId === childId && r.relation === 'supplemented'));

    const missRes = await fetch(`${srv.url}/api/memory/claims/history?id=99999999`, { headers: { cookie } });
    assert.equal(missRes.status, 404);

    const del = app.memoryService.deleteFact(parentId);
    assert.equal(del.ok, true);
    assert.deepEqual(del.cascadedIds, [childId]);
    assert.equal(memoryDb.getFact(parentId, { db }), null);
    assert.equal(memoryDb.getFact(childId, { db }), null);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM memory_claim_revision WHERE claim_id IN (?, ?)').get(parentId, childId).n, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM memory_claim_correction WHERE from_claim_id IN (?, ?) OR to_claim_id IN (?, ?)').get(parentId, childId, parentId, childId).n, 0);
    assert.ok(memoryDb.getFact(unrelated.claimId, { db }), '无关事实不得被误删');
    app.memoryService.deleteFact(unrelated.claimId);
  });

  await testCase('Test124 P1 LlmClient.chatStream + AgentLoop onStreamEvent + 控制台 SSE /api/brain/chat/stream', async () => {
    let callNo = 0;
    const sseSrv = http.createServer(async (req, res) => {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      callNo += 1;
      if (callNo === 1) {
        // SSE 分片流式 + tool_calls 拼接
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
        res.write('data: ' + JSON.stringify({ model: 'dsv4.1', choices: [{ index: 0, delta: { role: 'assistant', reasoning_content: '先想一下' } }] }) + '\n\n');
        res.write('data: ' + JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_sse_1', type: 'function', function: { name: 'qq', arguments: '{"action":' } }] } }] }) + '\n\n');
        res.write('data: ' + JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '"now"}' } }] }, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 60, completion_tokens: 12 } }) + '\n\n');
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }
      if (callNo === 2) {
        // SSE 正文增量
        res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
        res.write('data: ' + JSON.stringify({ model: 'dsv4.1', choices: [{ index: 0, delta: { content: '你好，' } }] }) + '\n\n');
        res.write('data: ' + JSON.stringify({ choices: [{ index: 0, delta: { content: '流式成功' }, finish_reason: 'stop' }], usage: { prompt_tokens: 80, completion_tokens: 6 } }) + '\n\n');
        res.write('data: [DONE]\n\n');
        res.end();
        return;
      }
      // JSON 非流式兜底
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ model: 'dsv4.1', choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: 'JSON兜底回复' } }], usage: { prompt_tokens: 10, completion_tokens: 4 } }));
    });
    await new Promise((r) => sseSrv.listen(0, '127.0.0.1', r));
    const ssePort = sseSrv.address().port;

    const origBase = app.getConfig().model?.baseUrl;
    const origKey = app.getConfig().model?.apiKey;
    try {
      const client = new LlmClient({ model: { baseUrl: `http://127.0.0.1:${ssePort}/v1`, apiKey: 'test-key', model: 'dsv4.1' } });
      const deltas = [];
      const reasons = [];
      const r1 = await client.chatStream({
        messages: [{ role: 'user', content: 'hi' }],
        onDelta: (t) => deltas.push(t),
        onReasoning: (t) => reasons.push(t),
      });
      assert.deepEqual(reasons, ['先想一下']);
      assert.equal(r1.message.tool_calls.length, 1);
      assert.equal(r1.message.tool_calls[0].function.name, 'qq');
      assert.equal(r1.message.tool_calls[0].function.arguments, '{"action":"now"}');
      assert.equal(r1.usage.prompt_tokens, 60);

      // 重置 callNo 让控制台 SSE 端到端走 tool_calls -> 正文 delta
      callNo = 0;
      app.updateConfig({ model: { baseUrl: `http://127.0.0.1:${ssePort}/v1`, apiKey: 'test-key', model: 'dsv4.1' } });

      const login = await fetch(`${srv.url}/api/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ code: srv.auth.passphrase }),
      });
      const cookie = login.headers.get('set-cookie').split(';')[0];

      const streamRes = await fetch(`${srv.url}/api/brain/chat/stream`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', cookie },
        body: JSON.stringify({ sessionKey: 'test:sse-chat', message: '现在几点' }),
      });
      assert.equal(streamRes.status, 200);
      assert.ok((streamRes.headers.get('content-type') || '').includes('text/event-stream'));
      const rawSse = await streamRes.text();
      assert.ok(rawSse.includes('event: tool_start'));
      assert.ok(rawSse.includes('event: tool_end'));
      assert.ok(rawSse.includes('event: delta'));
      assert.ok(rawSse.includes('流式成功'));
      assert.ok(rawSse.includes('event: done'));

      // JSON 非流式兜底（callNo=3）
      const fbDeltas = [];
      const fb = await client.chatStream({ messages: [{ role: 'user', content: 'fallback' }], onDelta: (t) => fbDeltas.push(t) });
      assert.equal(fb.message.content, 'JSON兜底回复');
      assert.deepEqual(fbDeltas, ['JSON兜底回复']);
    } finally {
      app.updateConfig({ model: { baseUrl: origBase, apiKey: origKey } });
      await new Promise((r) => sseSrv.close(r));
    }
  });

  await testCase('Test125 P2 模块拆分导出完整性与 QQ 分拆动作冒烟检查', async () => {
    const requiredDbExports = [
      'SCHEMA_VERSION', 'DB_FILE_NAME', 'REGIONS', 'REGION_CODES', 'REGION_NAMES', 'SUBJECT_KINDS', 'FRAGMENT_STATUS',
      'resolveDbFile', 'openDb', 'closeDb', 'ensureRegions', 'dayKey', 'ownerIdForKey', 'bigramsOf', 'upsertSearchDoc',
      'expandSearchTokens', 'analyzeQueryText', 'isPureGreetingQuery', 'extractHitSnippet', 'tokenizeSearchQuery',
      'regionForKey', 'regionForZone', 'subjectDescriptorForOwner', 'ensureSubject', 'subjectForOwner', 'ensureSubjectForOwner',
      'listRegions', 'regionStats', 'formatRegionLine', 'listSubjects', 'getSubject', 'listPages', 'getPage', 'pageHistory',
      'upsertPage', 'updateTopicTitle', 'formatPageForModel', 'backfillMemoryRegions',
      'SCENE_KINDS', 'SCENE_STATUSES', 'SCENE_EDGE_KINDS', 'SCENE_FORGET_LEVELS',
      'upsertScene', 'getScene', 'listSceneQuotes', 'refreshSceneQuotes', 'updateSceneManual', 'creditSceneRetrieval',
      'collectSceneTombstones', 'deleteSceneCascade', 'listScenes', 'listScenesForOwner', 'rankScenesForQuery',
      'formatSceneRecallForModel', 'linkTopicToMatchingScenes', 'scenesForTopics', 'linkTopicScene', 'unlinkTopicScene',
      'upsertSceneEdge', 'listSceneEdges', 'sceneStats', 'formatSceneForModel', 'touchSceneHit', 'logSceneRetrieval',
      'applySceneCredit', 'setSceneForgetLevel', 'deleteFact', 'saveClaim', 'claimHistory',
    ];
    for (const sym of requiredDbExports) {
      assert.ok(memoryDb[sym] !== undefined, `memory-db.js 缺少导出 ${sym}`);
    }
    const nowRes = await app.registry.execute('qq', { action: 'now' }, { isOwner: true, trusted: true });
    assert.equal(nowRes.ok, true);
    const stkRes = await app.registry.execute('qq', { action: 'stickers_list' }, { isOwner: true, trusted: true });
    assert.ok(Array.isArray(stkRes.stickers));
  });
}
