import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createStellarLiteApp } from '../core/app.js';
import { saveConfigPatch } from '../core/config.js';
import {
  resolveInstanceCookieName,
  validateInstanceIsolation,
} from '../core/instances/registry.js';
import { startConsoleServer } from '../console/server.mjs';
import { resolveInstanceHref } from '../console/public/js/instance-link.js';
import { StickerLibrary, SlangRegistry, SocialV2Store } from '../core/social-v2/index.js';
import { MindStore, defaultMindState } from '../core/mind/store.js';
import { MindEngine } from '../core/mind/engine.js';
import { LEGACY_CETUS_NARRATIVE } from '../core/mind/self-model.js';
import { buildScreenMessages } from '../core/initiative/coordinator.js';
import { ToolRegistry } from '../tools/registry.js';
import { getHelpText } from '../tools/help.js';
import { TIEBA_TOOL_SPEC } from '../tools/tieba/index.js';
import { search as memorySearch, openDb, closeDb, insertStyleSlice } from '../core/memory/memory-db.js';
import { MemoryService } from '../core/memory/service.js';
import { buildEventUserTurn } from '../core/brain/context-assembler.js';
import { createPaths, ensureDataDirs } from '../core/paths.js';
import { resolveStickerImageSeg } from '../tools/qq/social-actions.js';
import { parseConsoleMappings } from './tunnel.mjs';
import { migrateVelaFromStellar } from './migrate-vela-from-stellar.mjs';
import { isAllowedBackupRelPath } from './cloud-backup.mjs';

export async function runMultiAgentMigrationTests({ testCase }) {
  await testCase('Test 140: 多角色 Cookie 隔离与 /api/instance-meta 安全边界', async () => {
    assert.equal(resolveInstanceCookieName({ characterId: 'deepseek' }), 'sl_sess');
    assert.equal(resolveInstanceCookieName({ characterId: 'cetus' }), 'sl_sess_cetus');
    assert.equal(resolveInstanceCookieName({ characterId: 'vela' }), 'sl_sess_vela');
    assert.equal(resolveInstanceCookieName({ characterId: 'vela', console: { cookieName: 'sl_custom_v1' } }), 'sl_custom_v1');

    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sl-multi-cookie-'));
    try {
      const dirC = path.join(root, 'data-c');
      const dirV = path.join(root, 'data-v');
      const appC = createStellarLiteApp({ dataDir: dirC });
      const appV = createStellarLiteApp({ dataDir: dirV });
      saveConfigPatch(appC.paths, { characterId: 'cetus', selfName: 'Cetus', snowluma: { targetUin: '900000003' } });
      saveConfigPatch(appV.paths, { characterId: 'vela', selfName: 'Vela', snowluma: { targetUin: '900000002' } });
      appC.reloadConfig();
      appV.reloadConfig();

      const srvC = await startConsoleServer(appC, { portOverride: 0 });
      const srvV = await startConsoleServer(appV, { portOverride: 0 });
      try {
        // 分别换取各自独立的 Cookie
        const loginC = await fetch(`${srvC.url}/api/login`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ code: srvC.auth.passphrase }),
        });
        const cookieC = String(loginC.headers.get('set-cookie') || '').split(';')[0];
        assert.ok(cookieC.startsWith('sl_sess_cetus='));

        const loginV = await fetch(`${srvV.url}/api/login`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ code: srvV.auth.passphrase }),
        });
        const cookieV = String(loginV.headers.get('set-cookie') || '').split(';')[0];
        assert.ok(cookieV.startsWith('sl_sess_vela='));

        // 同时携带两个 Cookie 访问，互不串台、互不顶号
        const combinedCookie = `${cookieC}; ${cookieV}`;
        const stC = await (await fetch(`${srvC.url}/api/status`, { headers: { cookie: combinedCookie } })).json();
        const stV = await (await fetch(`${srvV.url}/api/status`, { headers: { cookie: combinedCookie } })).json();
        assert.equal(stC.instance.selfName, 'Cetus');
        assert.equal(stC.instance.cookieName, 'sl_sess_cetus');
        assert.equal(stV.instance.selfName, 'Vela');
        assert.equal(stV.instance.cookieName, 'sl_sess_vela');

        // 未登录访问 /api/instance-meta 本机回环放行且零密钥，伪造公网 XFF 必须 403
        const metaOk = await fetch(`${srvV.url}/api/instance-meta`);
        assert.equal(metaOk.status, 200);
        const metaJson = await metaOk.json();
        assert.equal(metaJson.selfName, 'Vela');
        assert.equal(metaJson.qq.targetUinMasked, '9000***002');
        assert.equal(JSON.stringify(metaJson).includes(srvV.auth.passphrase), false);

        const metaPublic = await fetch(`${srvV.url}/api/instance-meta`, {
          headers: { 'x-forwarded-for': '8.8.8.8' },
        });
        assert.equal(metaPublic.status, 403);
      } finally {
        await srvC.close();
        await srvV.close();
        appC.stop();
        appV.stop();
      }
    } finally {
      try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {}
    }
  });

  await testCase('Test 141: 防串台隔离体检 validateInstanceIsolation 与双控制台互相探测', async () => {
    const clean = validateInstanceIsolation([
      { id: 'cetus', name: 'Cetus', consoleUrl: 'http://127.0.0.1:3401', qqUin: '900000003', dataDir: 'data' },
      { id: 'vela', name: 'Vela', consoleUrl: 'http://127.0.0.1:3410', qqUin: '900000002', dataDir: 'data-vela' },
    ], { snowluma: { targetUin: '900000003' }, qq: { chatGuard: { botPeers: ['900000002'] } } });
    assert.equal(clean.ok, true);
    assert.equal(clean.errors.length, 0);
    assert.equal(clean.warnings.length, 0);

    const dirty = validateInstanceIsolation([
      { id: 'a', name: 'A', consoleUrl: 'http://127.0.0.1:3401', qqUin: '900000002', dataDir: 'data-same' },
      { id: 'a', name: 'B', consoleUrl: 'http://127.0.0.1:3401', qqUin: '900000002', dataDir: 'data-same' },
    ], { snowluma: { targetUin: '900000003' }, qq: { chatGuard: { botPeers: [] } } });
    assert.equal(dirty.ok, false);
    const codes = new Set(dirty.errors.map((e) => e.code));
    assert.ok(codes.has('duplicate_id'));
    assert.ok(codes.has('duplicate_url'));
    assert.ok(codes.has('duplicate_data_dir'));
    assert.ok(codes.has('duplicate_qq_uin'));
    assert.ok(dirty.warnings.some((w) => w.code === 'missing_bot_peer'));

    const dupRemote = validateInstanceIsolation([
      { id: 'cetus', name: 'Cetus', consoleUrl: 'http://127.0.0.1:3401', remoteUrl: 'http://stellar-lite:3410', qqUin: '900000003', dataDir: 'data' },
      { id: 'vela', name: 'Vela', consoleUrl: 'http://127.0.0.1:3411', remoteUrl: 'http://stellar-lite:3410', qqUin: '900000002', dataDir: 'data-vela' },
    ]);
    assert.equal(dupRemote.ok, false);
    assert.ok(dupRemote.errors.some((e) => e.code === 'duplicate_remote_url'));

    const okRemote = validateInstanceIsolation([
      { id: 'cetus', name: 'Cetus', consoleUrl: 'http://127.0.0.1:3401', remoteUrl: 'http://stellar-lite', qqUin: '900000003', dataDir: 'data' },
      { id: 'vela', name: 'Vela', consoleUrl: 'http://127.0.0.1:3411', remoteUrl: 'http://stellar-lite:3410', qqUin: '900000002', dataDir: 'data-vela' },
    ], { snowluma: { targetUin: '900000003' }, qq: { chatGuard: { botPeers: ['900000002'] } } });
    assert.equal(okRemote.ok, true);

    // Host-aware 切换链接解析（本机隧道 vs Tailscale 域名 / 纯 IP / 缺省 remoteUrl 兜底 / 跨主机）
    const cetusEntry = { id: 'cetus', consoleUrl: 'http://127.0.0.1:3401', probeUrl: 'http://127.0.0.1:3400', remoteUrl: 'http://stellar-lite' };
    const velaEntry = { id: 'vela', consoleUrl: 'http://127.0.0.1:3411', probeUrl: 'http://127.0.0.1:3410', remoteUrl: 'http://stellar-lite:3410' };
    assert.equal(resolveInstanceHref(velaEntry, { locationHref: 'http://127.0.0.1:3401/', currentInstance: cetusEntry }), 'http://127.0.0.1:3411');
    assert.equal(resolveInstanceHref(velaEntry, { locationHref: 'http://stellar-lite/', currentInstance: cetusEntry }), 'http://stellar-lite:3410');
    assert.equal(resolveInstanceHref(velaEntry, { locationHref: 'http://100.72.64.40/', currentInstance: cetusEntry }), 'http://100.72.64.40:3410');
    assert.equal(resolveInstanceHref(cetusEntry, { locationHref: 'http://100.72.64.40:3410/', currentInstance: velaEntry }), 'http://100.72.64.40');
    assert.equal(resolveInstanceHref({ id: 'vela', consoleUrl: 'http://127.0.0.1:3411', probeUrl: 'http://127.0.0.1:3410' }, { locationHref: 'http://100.72.64.40/' }), 'http://100.72.64.40:3410');
    assert.equal(resolveInstanceHref({ id: 'other', consoleUrl: 'http://127.0.0.1:3421', remoteUrl: 'http://other-host:3420' }, { locationHref: 'http://100.72.64.40/', currentInstance: cetusEntry }), 'http://other-host:3420');

    // 双控制台联调：登记书签、拒绝 javascript: URL、互相实时探测、登录页不含硬编码 Cetus
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sl-multi-hub-'));
    try {
      const regFile = path.join(root, 'instances.json');
      const app1 = createStellarLiteApp({ dataDir: path.join(root, 'd1') });
      const app2 = createStellarLiteApp({ dataDir: path.join(root, 'd2') });
      saveConfigPatch(app1.paths, {
        characterId: 'cetus',
        selfName: 'Cetus',
        snowluma: { targetUin: '900000003' },
        qq: { chatGuard: { botPeers: ['900000002'] } },
        console: { instancesFile: regFile },
      });
      saveConfigPatch(app2.paths, {
        characterId: 'vela',
        selfName: 'Vela',
        snowluma: { targetUin: '900000002' },
        qq: { chatGuard: { botPeers: ['900000003'] } },
        console: { instancesFile: regFile, accent: '#e85d75' },
      });
      app1.reloadConfig();
      app2.reloadConfig();

      const srv1 = await startConsoleServer(app1, { portOverride: 0 });
      const srv2 = await startConsoleServer(app2, { portOverride: 0 });
      try {
        // 登录页验证：Vela 的登录页应显示 Vela，不出现 Cetus
        const loginHtmlV = await (await fetch(`${srv2.url}/`)).text();
        assert.ok(loginHtmlV.includes('Vela 控制台'));
        assert.equal(loginHtmlV.includes('Cetus'), false);

        const login1 = await fetch(`${srv1.url}/api/login`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ code: srv1.auth.passphrase }),
        });
        const cookie1 = String(login1.headers.get('set-cookie') || '').split(';')[0];

        // 拒绝危险 URL
        const badUpsert = await fetch(`${srv1.url}/api/instances/upsert`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', cookie: cookie1 },
          body: JSON.stringify({ id: 'bad', name: 'Bad', consoleUrl: 'javascript:alert(1)' }),
        });
        assert.equal(badUpsert.status, 400);

        // 合法登记两个角色并互相探测
        await fetch(`${srv1.url}/api/instances/upsert`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', cookie: cookie1 },
          body: JSON.stringify({ id: 'cetus', name: 'Cetus', consoleUrl: srv1.url, qqUin: '900000003', dataDir: 'd1' }),
        });
        await fetch(`${srv1.url}/api/instances/upsert`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', cookie: cookie1 },
          body: JSON.stringify({ id: 'vela', name: 'Vela', consoleUrl: 'http://127.0.0.1:3411', probeUrl: srv2.url, qqUin: '900000002', dataDir: 'd2', accent: '#e85d75' }),
        });

        const listRes = await (await fetch(`${srv1.url}/api/instances`, { headers: { cookie: cookie1 } })).json();
        assert.equal(listRes.ok, true);
        assert.equal(listRes.isolation.ok, true);
        assert.equal(listRes.instances.length, 2);
        const velaItem = listRes.instances.find((x) => x.id === 'vela');
        assert.equal(velaItem.consoleUrl, 'http://127.0.0.1:3411');
        assert.equal(velaItem.probeUrl, srv2.url);
        assert.equal(velaItem.online, true);
        assert.equal(velaItem.meta.selfName, 'Vela');

        // 移除书签不删除数据目录
        const rmRes = await (await fetch(`${srv1.url}/api/instances/remove`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', cookie: cookie1 },
          body: JSON.stringify({ id: 'vela' }),
        })).json();
        assert.equal(rmRes.removed, 1);
        assert.equal(fs.existsSync(path.join(root, 'd2')), true);
      } finally {
        await srv1.close();
        await srv2.close();
        app1.stop();
        app2.stop();
      }
    } finally {
      try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {}
    }
  });

  await testCase('Test 142: Vela 全量迁移脚本只读快照、Schema v7→v10 升级、格式转换与密钥隔离', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sl-vela-mig-'));
    try {
      const srcDsh = path.join(root, 'src-dsh');
      const srcRepo = path.join(root, 'src-repo');
      const dstData = path.join(root, 'dst-vela');
      const bkDir = path.join(root, 'bk-vela');
      const regFile = path.join(root, 'instances.json');

      // 构造模拟原版 Stellar 目录（含 WAL SQLite + 假密钥 + 差异化 JSON）
      const memDir = path.join(srcDsh, 'characters', 'deepseek', 'memory');
      fs.mkdirSync(memDir, { recursive: true });
      fs.mkdirSync(path.join(srcDsh, 'characters', 'deepseek', 'bili'), { recursive: true });
      fs.mkdirSync(path.join(srcDsh, 'notepad', 'notes'), { recursive: true });
      fs.mkdirSync(path.join(srcDsh, 'state', 'town'), { recursive: true });
      fs.mkdirSync(path.join(srcDsh, 'bili'), { recursive: true });
      fs.mkdirSync(path.join(srcRepo, 'state', 'sticker-pack', 'vela-20261208'), { recursive: true });

      const personaText = '# 阳光小恶魔助手\n\n- 英文名：Vela（帆座，我自己取的）\n\n- 干活时怎么找规矩（省主人钱）：\n  1. 调 `stellar_rules`\n';
      fs.writeFileSync(path.join(srcDsh, 'characters', 'deepseek', 'persona.md'), personaText, 'utf8');
      fs.writeFileSync(path.join(srcDsh, 'bili', 'credentials.json'), JSON.stringify({ SESSDATA: 'TOP_SECRET_SESS' }), 'utf8');

      const vDbPath = path.join(memDir, 'memory-vela.db');
      const vDb = new DatabaseSync(vDbPath);
      vDb.exec(`
        PRAGMA journal_mode=WAL;
        CREATE TABLE meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
        CREATE TABLE memory_region (code TEXT PRIMARY KEY, name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '', sort INTEGER NOT NULL DEFAULT 0, enabled INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL);
        CREATE TABLE topic (id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, conversation_key TEXT NOT NULL, day_key TEXT NOT NULL, title TEXT NOT NULL, summary TEXT NOT NULL DEFAULT '', tier TEXT NOT NULL DEFAULT 'daily', importance INTEGER NOT NULL DEFAULT 0, facets TEXT NOT NULL DEFAULT '[]', sentiment TEXT NOT NULL DEFAULT '', msg_count INTEGER NOT NULL DEFAULT 0, started_at INTEGER NOT NULL, ended_at INTEGER NOT NULL, promoted_at INTEGER, promote_reason TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, scope TEXT NOT NULL DEFAULT 'direct', region_id TEXT NOT NULL DEFAULT '', subject_id TEXT NOT NULL DEFAULT '', title_source TEXT NOT NULL DEFAULT 'auto', dreamed_at INTEGER NOT NULL DEFAULT 0, retrievable INTEGER NOT NULL DEFAULT 1);
        CREATE TABLE fact (id INTEGER PRIMARY KEY AUTOINCREMENT, owner_id TEXT NOT NULL, kind TEXT NOT NULL, label TEXT NOT NULL DEFAULT '', text TEXT NOT NULL, privacy TEXT NOT NULL DEFAULT 'owner', weight REAL NOT NULL DEFAULT 1.0, source TEXT NOT NULL DEFAULT '', day_key TEXT NOT NULL, at INTEGER NOT NULL, updated_at INTEGER NOT NULL, subject_id TEXT NOT NULL DEFAULT '');
        CREATE TABLE search_doc (id INTEGER PRIMARY KEY AUTOINCREMENT, ref_type TEXT NOT NULL, ref_id TEXT NOT NULL, owner_id TEXT NOT NULL, body TEXT NOT NULL, bigrams TEXT NOT NULL DEFAULT '', at INTEGER NOT NULL);
        CREATE TABLE memory_anchor (id TEXT PRIMARY KEY, title TEXT NOT NULL, event TEXT NOT NULL DEFAULT '', insight TEXT NOT NULL DEFAULT '', why TEXT NOT NULL DEFAULT '', sources TEXT NOT NULL DEFAULT '', weight REAL NOT NULL DEFAULT 1, status TEXT NOT NULL DEFAULT 'active', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
        INSERT INTO meta VALUES ('schema_version', '7');
        INSERT INTO topic (id, owner_id, conversation_key, day_key, title, summary, tier, importance, msg_count, started_at, ended_at, created_at) VALUES ('tp_1', '900000004', 'private:900000004', '2026-12-15', '测试迁移记忆', 'Vela喜欢喝乌龙茶并约好搬家', 'important', 80, 4, 1000, 2000, 1000);
        INSERT INTO fact (owner_id, kind, label, text, privacy, day_key, at, updated_at) VALUES ('900000004', 'pref', '饮品', '主人喜欢喝无糖乌龙茶', 'owner', '2026-12-15', 1000, 1000);
        INSERT INTO search_doc (ref_type, ref_id, owner_id, body, bigrams, at) VALUES ('topic', 'tp_1', '900000004', '乌龙茶搬家测试记忆', '乌龙 龙茶 茶搬 搬家 家测 测试 试记 记忆', 2000);
        INSERT INTO memory_anchor VALUES ('an_1', '结论要能核对', '实测核对', '不靠猜测', '防错', 'tp_1', 2, 'active', 1000, 1000);
      `);
      // 保持 WAL 活跃（不手动 checkpoint），验证只读快照能完整捕获 WAL
      fs.writeFileSync(path.join(srcDsh, 'notepad', 'index.json'), JSON.stringify({
        version: 1,
        notes: [{ id: 'n-20261215-000001-abcd', title: '记事本测试', tags: ['test'], file: 'n-20261215-000001-abcd.md', chars: 4, createdAt: 1000, updatedAt: 1000 }],
      }), 'utf8');
      fs.writeFileSync(path.join(srcDsh, 'notepad', 'notes', 'n-20261215-000001-abcd.md'), '记事内容', 'utf8');
      fs.writeFileSync(path.join(srcDsh, 'state', 'todos.json'), JSON.stringify({ items: [{ id: 'td-1', text: '提醒搬家', status: 'pending' }] }), 'utf8');
      fs.writeFileSync(path.join(srcDsh, 'state', 'friends.json'), JSON.stringify({
        people: [{ uin: '900000004', nickname: '主人', remark: '主人', relation: '主人', source: 'onebot' }],
        groups: [{ groupId: '900000001', name: '测试群A', memberCount: 4, source: 'onebot' }],
      }), 'utf8');
      fs.writeFileSync(path.join(srcDsh, 'state', 'mood.json'), JSON.stringify({ v: 0.72, e: 0.65, w: 0.8 }), 'utf8');
      fs.writeFileSync(path.join(srcRepo, 'config.json'), JSON.stringify({
        ownerQQ: 900000004,
        snowluma: { accountUin: '900000002', accessToken: 'SHOULD_NOT_COPY_TOKEN' },
        allow: { private: [900000004], groups: [900000001] },
        socialV2: { chatGuard: { botPeers: ['900000003'] } },
      }), 'utf8');
      fs.writeFileSync(path.join(srcRepo, 'state', 'sticker-pack', 'vela-20261208', '01.png'), Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
      fs.writeFileSync(path.join(srcRepo, 'state', 'stickers.json'), JSON.stringify([
        { no: 1, desc: '测试表情', localNote: '本地备注', emotion: 'happy', content: '开心点头', keywords: ['开心'], url: 'https://example.com/1.png' },
      ]), 'utf8');
      fs.writeFileSync(path.join(srcRepo, 'state', 'slang.json'), JSON.stringify([
        { content: '滚木', status: 'approved', meaning: '啥也没有' },
        { content: '扎啤', status: 'candidate', evidence: [{ text: '网络玩梗' }] },
      ]), 'utf8');
      fs.writeFileSync(path.join(srcRepo, 'state', 'social-v2.json'), JSON.stringify({
        paused: false,
        conversations: {
          'private:900000004': {
            lastUnreadSeq: 9,
            lastReadThroughSeq: 8,
            activeTopics: [{ text: '准备搬到 Lite' }],
            pendingThoughts: [],
            wakeConfig: { mode: 'active', triggers: { probability: 0.7 } },
          },
        },
      }), 'utf8');

      vDb.close();

      const legacyCfg = JSON.parse(fs.readFileSync(path.join(srcRepo,'config.json'),'utf8'));
      const rolePlan = { characterId:'vela', selfName:'Vela', consolePort:3410, ownerQQ:String(legacyCfg.ownerQQ), targetUin:String(legacyCfg.snowluma.accountUin) };
      const migrationOpts = { sourceDshDir:srcDsh, sourceRepoDir:srcRepo, targetDataDir:dstData, backupDir:bkDir, instancesFile:regFile };
      await assert.rejects(migrateVelaFromStellar(migrationOpts),/rolePlan/);
      await assert.rejects(migrateVelaFromStellar({...migrationOpts,rolePlan:{...rolePlan,ownerQQ:'100000099'}}),/identity/);
      assert.equal(fs.existsSync(dstData),false); assert.equal(fs.existsSync(bkDir),false);
      const res = await migrateVelaFromStellar({
        rolePlan,
        sourceDshDir: srcDsh,
        sourceRepoDir: srcRepo,
        targetDataDir: dstData,
        backupDir: bkDir,
        instancesFile: regFile,
      });

      assert.equal(res.ok, true);
      assert.equal(res.backupMismatches, 0);
      assert.equal(res.memory.integrity, 'ok');
      assert.equal(res.memory.targetCounts.topic, 1);
      assert.equal(res.memory.targetCounts.fact, 1);
      assert.equal(res.memory.targetCounts.memory_anchor, 1);
      assert.equal(res.safety.snowlumaEnabled, false);

      // 验证不泄露凭据
      const manifestText = fs.readFileSync(path.join(bkDir, 'manifest.json'), 'utf8');
      const manifestObj = JSON.parse(manifestText);
      assert.equal(manifestObj.files.some((f) => f.rel.includes('credentials.json')), false);
      assert.equal(manifestText.includes('TOP_SECRET_SESS'), false);
      const dstCfgText = fs.readFileSync(path.join(dstData, 'config.json'), 'utf8');
      assert.equal(dstCfgText.includes('SHOULD_NOT_COPY_TOKEN'), false);
      assert.equal(dstCfgText.includes('TOP_SECRET_SESS'), false);

      // 验证 Lite 自身模块可正常读写全部迁移产物
      const slangReg = new SlangRegistry(path.join(dstData, 'state'));
      assert.equal(slangReg.query('滚木').length, 1);
      const stickerLib = new StickerLibrary(path.join(dstData, 'state'));
      assert.equal(stickerLib.list().length, 1);
      assert.ok(stickerLib.list()[0].file.includes('01.png'));
      const socialStore = new SocialV2Store(path.join(dstData, 'state'));
      assert.equal(socialStore.get('private:900000004').nextSeq, 9);
      assert.equal(socialStore.get('private:900000004').activeTopic, '准备搬到 Lite');
      const mind = new MindStore({ stateDir: path.join(dstData, 'state') }).load();
      assert.equal(mind.affect.valence, 0.72);
      assert.equal(mind.schemas[0].label, '结论要能核对');

      // 验证双字 FTS（bigram）已自动回填可搜
      const dbFile = path.join(dstData, 'characters', 'vela', 'memory', 'memory.db');
      const conn = openDb({ file: dbFile });
      try {
        assert.equal(conn.prepare("SELECT v FROM meta WHERE k='schema_version'").get().v,'10');
        assert.equal(conn.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
        // The historical v7 synthetic topic remains preserved and indexed,
        // but cold rows and unsourced legacy facts may not leak into current recall.
        const stored=conn.prepare("SELECT id,title,summary FROM topic WHERE id='tp_1'").get();
        assert.ok(stored?.title && stored?.summary);
        const indexes=conn.prepare("SELECT d.ref_id FROM search_bigram_fts f JOIN search_doc d ON d.id=f.rowid WHERE search_bigram_fts MATCH ? AND d.ref_type='topic'").all('"乌龙"');
        assert.ok(indexes.some(x=>x.ref_id==='tp_1'),'迁移后真实 bigram FTS 应能检索保留的原始索引');
        const hits=memorySearch({q:'乌龙',ownerId:'900000004',db:conn});
        assert.equal(hits.length,0,'冷历史与未核验旧事实不能在默认召回中注入');
        assert.equal(conn.prepare("SELECT COUNT(*) AS n FROM fact WHERE owner_id='900000004'").get().n,1,'旧事实原件保留供核验');
        assert.equal(conn.prepare("SELECT COUNT(*) AS n FROM memory_claim_revision WHERE owner_id='900000004' AND evidence_id>0").get().n,0,'禁止伪造迁移证明');
      } finally {
        closeDb({ file: dbFile });
      }

      // 验证人设原件与 Lite 适配版均存在
      assert.equal(fs.existsSync(path.join(dstData, 'characters', 'vela', 'persona.stellar-original.md')), true);
      const adaptedPersona = fs.readFileSync(path.join(dstData, 'characters', 'vela', 'persona.md'), 'utf8');
      assert.ok(adaptedPersona.includes('Vela'));
      assert.equal(adaptedPersona.includes('stellar_rules'), false);
    } finally {
      try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {}
    }
  });

  await testCase('Test 143: tunnel.mjs 多控制台端口映射解析兼容旧参数与 cloud-backup 白名单覆盖 Vela 数据', async () => {
    assert.deepEqual(parseConsoleMappings('3401:3400,3411:3410', 3401), [
      { localPort: 3401, remotePort: 3400 },
      { localPort: 3411, remotePort: 3410 },
    ]);
    assert.deepEqual(parseConsoleMappings('', 3401), [{ localPort: 3401, remotePort: 3400 }]);
    assert.deepEqual(parseConsoleMappings('', 0), []);
    assert.equal(isAllowedBackupRelPath('notepad/notes/n-20261215-001.md'), true);
    assert.equal(isAllowedBackupRelPath('state/todos.json'), true);
    assert.equal(isAllowedBackupRelPath('state/slang.json'), true);
    assert.equal(isAllowedBackupRelPath('characters/vela/memory/memory.db'), true);
    assert.equal(isAllowedBackupRelPath('config.json'), false);
  });

  await testCase('Test 144: 多角色提示词脱敏（心智/沉淀/新鲜事/工具总览不含硬编码 Cetus）', async () => {
    const freshVela = defaultMindState(Date.now(), { selfName: 'Vela' });
    assert.equal(freshVela.self.name, 'Vela');
    assert.ok(freshVela.self.narrative.includes('Vela'));
    assert.equal(freshVela.self.narrative.includes('Cetus'), false);

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sl-vela-mind-'));
    try {
      const store = new MindStore({ stateDir: tmp });
      store.save({ ...defaultMindState(), self: { name: 'Cetus', narrative: LEGACY_CETUS_NARRATIVE } });

      let capturedSystem = '';
      const engine = new MindEngine({
        paths: { stateDir: tmp },
        getConfig: () => ({ selfName: 'Vela', mind: { enabled: true } }),
        askDream: async ({ system }) => {
          capturedSystem = String(system || '');
          return JSON.stringify({
            moodTone: '轻快',
            styleDrift: '稳住当下节奏',
            recentFocus: [],
            openThreads: [],
            wishes: [],
            deltaNote: 'ok',
          });
        },
      });
      const st = engine.status();
      assert.equal(st.self.name, 'Vela');
      assert.ok(st.self.narrative.includes('Vela'));
      assert.equal(st.self.narrative.includes('Cetus'), false);
      assert.ok(st.promptPreviewOwner.includes('Vela'));
      assert.equal(st.promptPreviewOwner.includes('Cetus'), false);
      assert.ok(st.promptPreviewGroup.includes('Vela'));
      assert.equal(st.promptPreviewGroup.includes('Cetus'), false);

      await engine.reflectDaily({ force: true, source: 'manual' });
      assert.ok(capturedSystem.includes('Vela'));
      assert.equal(capturedSystem.includes('Cetus'), false);
      assert.equal(capturedSystem.includes('偏高冷'), false);

      const screenMsgs = buildScreenMessages([{ candidateId: 'c1', title: '测试条目' }], [], { selfName: 'Vela' });
      assert.ok(screenMsgs[0].content.includes('Vela'));
      assert.equal(screenMsgs[0].content.includes('Cetus'), false);

      const reg = new ToolRegistry({ getConfig: () => ({ selfName: 'Vela' }), handlers: {} });
      reg.registerTool(TIEBA_TOOL_SPEC, async () => ({ ok: true }));
      const overview = reg.overviewText();
      assert.equal(overview.includes('Cetus'), false);
      assert.equal(getHelpText('notes', reg.catalog()).includes('Cetus'), false);
      assert.equal(getHelpText('tool_use', reg.catalog()).includes('Cetus'), false);
      assert.equal(getHelpText('tieba', reg.catalog()).includes('Cetus'), false);
    } finally {
      try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {}
    }
  });

  await testCase('Test 145: 表情包按 dataDir 解析、URL 兜底、备份白名单与 style_slice 高情绪注入/节流', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sl-stk-style-'));
    try {
      const paths = createPaths(root);
      ensureDataDirs(paths);
      const packDir = path.join(paths.stateDir, 'sticker-pack', 'vela-20261208');
      fs.mkdirSync(packDir, { recursive: true });
      const png1x1 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
      fs.writeFileSync(path.join(packDir, '01.png'), png1x1);

      // 相对路径相对 dataDir 解析（即使 process.cwd() 在别处也能转成 base64）
      const segLocal = resolveStickerImageSeg(paths, 'state/sticker-pack/vela-20261208/01.png');
      assert.ok(segLocal.data.file.startsWith('base64://'));

      // 缺本地文件时按 fallback URL 兜底；无 URL 且缺文件则明确抛错
      const segUrl = resolveStickerImageSeg(paths, 'state/sticker-pack/vela-20261208/missing.png', 'https://example.com/stk.png');
      assert.equal(segUrl.data.file, 'https://example.com/stk.png');
      assert.throws(() => resolveStickerImageSeg(paths, 'state/sticker-pack/vela-20261208/missing.png'), /不存在/);

      assert.equal(isAllowedBackupRelPath('state/sticker-pack/vela-20261208/01.png'), true);

      // style_slice 注入与节流：空库 0 开销；有片时普通闲聊不注入、高情绪注入、第 3 次连续同标签节流跳过
      const cfgEmpty = { characterId: 'cetus', selfName: 'Cetus', memory: { styleRef: { enabled: true } } };
      const msEmpty = new MemoryService(paths, cfgEmpty);
      try {
        assert.equal(msEmpty.buildStyleRefBlock({ key: 'private:1', text: '今天真棒！好可爱呀' }), '');
      } finally {
        msEmpty.close();
      }

      const cfgVela = { characterId: 'vela', selfName: 'Vela', memory: { styleRef: { enabled: true, slices: 2, maxChars: 900 } }, mind: { enabled: false } };
      const msVela = new MemoryService(paths, cfgVela);
      try {
        const db = msVela.db();
        insertStyleSlice({ source: 'vela-ref', part: 'PART2', kind: 'rule', tags: ['被夸'], text: '输入：被人夸可爱或真棒\n反撩接住别客套，例如「哟，今天嘴这么甜？」', db });
        insertStyleSlice({ source: 'vela-ref', part: 'PART4', kind: 'sample', tags: ['被夸'], text: '哟，今天夸得挺真心嘛~', db });
        msVela._invalidateCache();

        const turnNormal = buildEventUserTurn({ cfg: cfgVela, paths, memoryService: msVela, sessionKey: 'private:1', conversationKey: 'private:1', audience: 'owner', queryText: '明天去图书馆吗' });
        assert.equal(turnNormal.userText.includes('【参考报告】'), false);

        const turn1 = buildEventUserTurn({ cfg: cfgVela, paths, memoryService: msVela, sessionKey: 'private:1', conversationKey: 'private:1', audience: 'owner', queryText: '你今天真棒好可爱' });
        assert.ok(turn1.userText.includes('【参考报告】'));
        assert.ok(turn1.userText.includes('你现在是Vela'));

        const turn2 = buildEventUserTurn({ cfg: cfgVela, paths, memoryService: msVela, sessionKey: 'private:1', conversationKey: 'private:1', audience: 'owner', queryText: '真的好厉害好喜欢' });
        assert.ok(turn2.userText.includes('【参考报告】'));

        // 连续第 3 次相同标签触发节流跳过
        msVela._styleStreak.clear();
        assert.ok(msVela.buildStyleRefBlock({ key: 'k_rep', text: '你真可爱' }).includes('【参考报告】'));
        assert.ok(msVela.buildStyleRefBlock({ key: 'k_rep', text: '你真可爱' }).includes('【参考报告】'));
        assert.equal(msVela.buildStyleRefBlock({ key: 'k_rep', text: '你真可爱' }), '');
      } finally {
        msVela.close();
      }
    } finally {
      try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {}
    }
  });
}
