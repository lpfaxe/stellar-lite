// V0 离线集成：旧思维导图 → PNG → 现有 qq.send_image（simulated 与假 OneBot 两分支）。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPaths } from '../core/paths.js';
import { loadDefaultConfig, deepMerge } from '../core/config.js';
import { createMediaTool } from '../tools/media/index.js';
import { createQqTool } from '../tools/qq/index.js';
import { GENERATE_DIR } from '../tools/media/diagram/render.js';
import { ExecutionGovernor } from '../core/security/execution-governor.js';

export const V0_MINDMAP_TREE = {
  text: '鲸群有方言吗？',
  children: [{ text: '提出问题' }, { text: '寻找独立记录' }, { text: '核对采样条件' }, { text: '标出未知项' }],
};

export async function runQqVisualsV0Tests({ testCase, app, tmpRoot }) {
  // 独立 runner 可不传 app：给 V0 一个只读默认配置 + 临时数据路径的轻量宿主。
  if (!app || !app.paths || typeof app.getConfig !== 'function') {
    const baseCfg = loadDefaultConfig();
    app = { paths: createPaths(), getConfig: () => deepMerge(baseCfg, { characterId: 'cetus', selfName: 'Cetus', ownerQQ: '910001', snowluma: { enabled: false }, qq: { allowPrivates: [], allowGroups: ['7001'] } }) };
  }
  await testCase('Visual V0: 旧思维导图→PNG→send_image，离线模拟与假OneBot两分支', async () => {
    const dir = fs.mkdtempSync(path.join(tmpRoot, 'visual-v0-'));
    const savedFetch = globalThis.fetch;
    let fetchCalls = 0;
    globalThis.fetch = async () => { fetchCalls += 1; throw new Error('V0 测试禁止真实网络'); };
    let pngFile = '';
    let svgFile = '';
    try {
      // render.js 的旧三类绘图落在仓库 data/media/diagram；把旧 send_image 允许的 mediaDir 指向同一受控 media 根，
      // 这样无论测试 app 的临时 dataDir 在哪里，都能把刚生成的 file 直接交给旧发送链路。
      const paths = { ...app.paths, mediaDir: path.resolve(GENERATE_DIR, '..') };
      const base = app.getConfig();
      const makeCfg = (enabled) => ({
        ...base, characterId: 'cetus', selfName: 'Cetus', ownerQQ: '910001',
        snowluma: { ...(base.snowluma || {}), enabled },
        qq: { ...(base.qq || {}), allowPrivates: [], allowGroups: ['7001'] },
        qqVisuals: { ...(base.qqVisuals || {}), enabled: false },
      });
      let cfg = makeCfg(false);
      const getConfig = () => cfg;
      const media = createMediaTool({ paths, getConfig });
      const out = await media({ action: 'diagram_mindmap', tree: V0_MINDMAP_TREE, width: 1080, height: 600 });
      pngFile = out.file;
      svgFile = out.file.replace(/\.png$/i, '.svg');
      assert.equal(out.ok, true);
      assert.equal(out.width, 1080);
      assert.equal(out.height, 600);
      const png = fs.readFileSync(out.file);
      assert.deepEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
      assert.equal(png.length, out.bytes);
      assert.ok(png.length > 15000, '真实中文思维导图 PNG 不应是空白小图：' + png.length);
      const svg = fs.readFileSync(svgFile, 'utf8');
      assert.match(svg, /[\u4e00-\u9fff]/);
      assert.match(svg, /鲸群有方言吗/);
      assert.match(svg, /font-size/);
      assert.equal(fetchCalls, 0);

      const key = 'private:910001';
      const token = 'v0-test-token';
      const onebotCalls = [];
      const inbound = [];
      const memoryCalls = [];
      let receipt = { message_id: 'V0-MSG-MISSING' };
      const onebot = {
        async sendPrivateMsg(id, segs) { onebotCalls.push({ kind: 'private', id: String(id), segs }); return receipt; },
        async sendGroupMsg(id, segs) { onebotCalls.push({ kind: 'group', id: String(id), segs }); return receipt; },
      };
      const socialStore = {
        get: () => ({ agentToken: token, recentMessages: [] }),
        appendInbound: (k, m) => inbound.push({ key: k, ...m }),
      };
      const memoryService = { appendSelf: (x) => memoryCalls.push(x) };
      const realGovernor = new ExecutionGovernor({ stateDir: path.join(dir, 'gov'), getConfig: () => cfg });
      const gate = { calls: 0, metas: [] };
      const governor = {
        principalOf: (ctx) => realGovernor.principalOf(ctx),
        runSend: async (ctx, meta, fn) => { gate.calls += 1; gate.metas.push({ ...meta }); return await realGovernor.runSend(ctx, meta, fn); },
      };
      const qq = createQqTool({
        paths, getConfig, socialStore, waitQueue: {}, stickers: {}, slang: {}, memoryService, onebot,
        outboxPush: () => { throw new Error('send_image 不应进入普通消息 outbox'); },
        spillStore: null, inboxStore: null, getEventBus: () => null, autonomyStore: null, governor, artifacts: null,
      });
      const ctx = { isOwner: true, trusted: true, conversationKey: key, sessionKey: 'qq:private:910001', characterId: 'cetus', requestMessageId: 'V0-REQ-1' };

      // 分支一：开关关闭 → 模拟成功，无 OneBot 调用、无门禁计数、无入库假回执。
      cfg = makeCfg(false);
      const sim = await qq({ action: 'send_image', key, token, filePath: out.file }, ctx);
      assert.equal(sim.ok, true);
      assert.equal(sim.simulated, true);
      assert.equal(sim.sent, undefined);
      assert.equal(onebotCalls.length, 0);
      assert.equal(gate.calls, 0);
      assert.equal(inbound.length, 0);

      // 分支二：启用 → 假 OneBot 收到恰好一次、一个 image 段，门禁调用一次，真实回执映射。
      cfg = makeCfg(true);
      receipt = { message_id: 'V0-MSG-OK' };
      const sent = await qq({ action: 'send_image', key, token, filePath: out.file }, { ...ctx, requestMessageId: 'V0-REQ-2' });
      assert.equal(sent.ok, true);
      assert.equal(sent.sent, 1);
      assert.equal(sent.messageId, 'V0-MSG-OK');
      assert.equal(onebotCalls.length, 1);
      assert.equal(onebotCalls[0].kind, 'private');
      assert.equal(onebotCalls[0].id, '910001');
      assert.equal(onebotCalls[0].segs.length, 1);
      const seg = onebotCalls[0].segs[0];
      assert.equal(seg.type, 'image');
      assert.ok(seg.data.file.startsWith('base64://'));
      const sentBytes = Buffer.from(seg.data.file.slice('base64://'.length), 'base64');
      assert.equal(Buffer.compare(sentBytes, png), 0, '发出的字节必须与刚生成的 PNG 一致');
      assert.equal(gate.calls, 1);
      assert.deepEqual(gate.metas[0], { kind: 'image', target: key });
      assert.equal(inbound.length, 1);
      assert.equal(inbound[0].messageId, 'V0-MSG-OK');
      assert.equal(memoryCalls.length, 1);
      assert.equal(fetchCalls, 0);
    } finally {
      globalThis.fetch = savedFetch;
      try { if (pngFile) fs.unlinkSync(pngFile); } catch {}
      try { if (svgFile) fs.unlinkSync(svgFile); } catch {}
      try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {}
    }
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const os = await import('node:os');
  const root = '';
  const baseCfg = loadDefaultConfig();
  const app = { paths: createPaths(), getConfig: () => deepMerge(baseCfg, { characterId: 'cetus', selfName: 'Cetus', ownerQQ: '910001', snowluma: { enabled: false }, qq: { allowPrivates: [], allowGroups: ['7001'] } }) };
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'stellar-lite-v0-tmp-'));
  const results = [];
  const testCase = async (name, fn) => { try { await fn(); results.push({ name, ok: true }); console.log('PASS ' + name); } catch (e) { results.push({ name, ok: false }); console.error('FAIL ' + name + '\n' + (e?.stack || e)); } };
  try {
    await runQqVisualsV0Tests({ testCase, app, tmpRoot });
  } finally {
    try { app.stop?.(); } catch {}
    try { fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5 }); } catch {}
    try { if (root) fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }); } catch {}
  }
  if (results.some((r) => !r.ok) || !results.length) process.exit(1);
}
