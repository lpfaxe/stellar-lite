// QQ 可视化 V0–V3 回归测试：纯离线、假 OneBot、临时目录；不访问真实 QQ/网络，不向真实联系人发送。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createPaths, ensureDataDirs } from '../core/paths.js';
import { loadDefaultConfig, deepMerge } from '../core/config.js';
import { ExecutionGovernor } from '../core/security/execution-governor.js';
import { createMediaTool } from '../tools/media/index.js';
import { createQqTool } from '../tools/qq/index.js';
import { VisualArtifactStore } from '../tools/media/diagram/artifacts.js';
import { validateVisualSpec, normalizePresentation } from '../tools/media/diagram/spec.js';
import { composeVisual } from '../tools/media/diagram/templates.js';
import { inspectVisualLayout } from '../tools/media/diagram/layout.js';
import { ensureVisualFonts } from '../tools/media/diagram/fonts.js';
import { renderVisualPng } from '../tools/media/diagram/render-png.js';
import { makeVisualWorkReceipt, evaluateVisualWorkReceipt, VISUAL_WORK_RECEIPT_SCHEMA } from '../tools/media/diagram/receipts.js';
import { runQqVisualsV0Tests } from './test-qq-visuals-v0.mjs';

const TOKEN = 'visual-test-session-token';
const CONV = 'private:910001';
const T0 = Date.UTC(2026, 11, 17, 4, 0, 0);

const SAMPLES = {
  flow: { version: 1, kind: 'flow', title: '鲸群研究方法：先核对，再比较', note: '研究步骤示例，尚无实测结论', nodes: [{ id: 'a', text: '提出问题：鲸群有方言吗？' }, { id: 'b', text: '寻找独立记录' }, { id: 'c', text: '核对采样条件' }, { id: 'd', text: '标出未知项' }], edges: [{ from: 'a', to: 'b' }, { from: 'b', to: 'c', label: '可比' }, { from: 'b', to: 'd', label: '不可比' }] },
  tree: { version: 1, kind: 'tree', title: '鲸群叫声研究框架', note: '从问题出发，逐层核对证据', root: { text: '鲸群有方言吗？', children: [{ text: '提出问题' }, { text: '寻找独立记录' }, { text: '核对采样条件', children: [{ text: '海域' }, { text: '季节' }] }, { text: '标出未知项' }] } },
  compare: { version: 1, kind: 'compare', title: '两种检测思路对比', note: '内容为示例，不代表实测结论', columns: ['声学记录', '行为观察'], rows: [{ label: '主要证据', cells: ['水下录音的频谱与节奏', '水面行为与个体身份'] }, { label: '优点', cells: ['可跨海域复用', '能关联具体个体'] }, { label: '局限', cells: ['设备和天气会影响采集', '观察者可能干扰鲸群'] }] },
  timeline: { version: 1, kind: 'timeline', title: '鲸群声音研究时间线', note: '保留原始时区；日期为示例', events: [{ time: '2026-07-12T09:00+08:00', text: '在东海完成第一轮基线录音，整理采样日志。' }, { time: '2026-05-03', text: '建立独立记录清单，标记可比的录音。' }, { time: '2026-10-20T14:30Z', text: '复核跨海域数据，标出仍缺的样本。' }] },
  bar: { version: 1, kind: 'bar', title: '三处海域的采样量', note: '示例数据，仅用于演示版式', unit: '小时', labels: ['东海', '南海', '西太平洋'], series: [{ name: '第一轮', values: [12, 8, 5] }, { name: '第二轮', values: [10, 9, 7] }] },
  line: { version: 1, kind: 'line', title: '叫声多样性指数变化', note: '示例数据，含一个缺失点', unit: '指数', labels: ['一月', '二月', '三月', '四月', '五月'], series: [{ name: '近岸点', values: [2.1, 2.4, 2.2, null, 2.8] }, { name: '离岸点', values: [3.0, 3.2, 3.4, 3.1, 3.5] }], source: '' },
};

function baseCfg(overrides = {}) {
  return deepMerge(loadDefaultConfig(), deepMerge({
    characterId: 'cetus', selfName: 'Cetus', ownerQQ: '910001', snowluma: { enabled: false },
    qq: { allowPrivates: [], allowGroups: ['7001'] },
    qqVisuals: { enabled: true, maxConcurrent: 1, renderTimeoutMs: 20000, editTtlHours: 24, artifactTtlDays: 7, maxOutputBytes: 3 * 1024 * 1024, maxHeight: 1920 },
  }, overrides));
}

function ctxFor(role, conv, requestId = 'media-req', extra = {}) {
  const group = String(conv).startsWith('group:');
  return { characterId: role, role, conversationKey: conv, sessionKey: group ? 'qq:' + conv : 'qq:' + conv, requestMessageId: requestId, isOwner: !group, trusted: !group, ownerChat: !group, ...extra };
}

function makeHarness(tmpRoot, { name = 'vis', overrides = {}, now = T0, idGenerator = undefined, fontResolver = undefined, renderer = undefined } = {}) {
  const root = fs.mkdtempSync(path.join(tmpRoot, name + '-'));
  const paths = createPaths(path.join(root, 'data'));
  ensureDataDirs(paths);
  const state = { cfg: baseCfg(overrides), now };
  let n = 0;
  const idGen = idGenerator || (() => 'vis_' + (++n).toString(16).padStart(24, 'a'));
  const store = new VisualArtifactStore({ root: path.join(paths.mediaDir, 'visuals'), getConfig: () => state.cfg, now: () => state.now, idGenerator: idGen, logger: null });
  const media = createMediaTool({ paths, getConfig: () => state.cfg, visualArtifacts: store, visualFontResolver: fontResolver, visualRenderer: renderer, visualLogger: null });
  const bot = { calls: [], handler: null, async sendPrivateMsg(id, segs) { this.calls.push({ kind: 'private', id: String(id), segs }); return await this.handler(id, segs); }, async sendGroupMsg(id, segs) { this.calls.push({ kind: 'group', id: String(id), segs }); return await this.handler(id, segs); } };
  bot.handler = async (id) => ({ message_id: 'MOCK-' + id });
  const gate = { calls: 0, metas: [] };
  const realGov = new ExecutionGovernor({ stateDir: path.join(root, 'gov'), getConfig: () => state.cfg });
  const governor = { principalOf: (c) => realGov.principalOf(c), runSend: async (c, m, fn) => { gate.calls += 1; gate.metas.push({ ...m }); return await realGov.runSend(c, m, fn); } };
  const inbound = [], memory = [];
  const socialStore = { get: () => ({ agentToken: TOKEN, recentMessages: [] }), appendInbound: (k, m) => inbound.push({ key: k, ...m }) };
  const memoryService = { appendSelf: (x) => memory.push(x) };
  const qq = createQqTool({ paths, getConfig: () => state.cfg, socialStore, waitQueue: {}, stickers: {}, slang: {}, memoryService, onebot: bot, outboxPush: () => { throw new Error('不应进入普通 outbox'); }, spillStore: null, inboxStore: null, getEventBus: () => null, autonomyStore: null, governor, artifacts: null, visualArtifacts: store });
  return { root, paths, state, store, media, qq, bot, gate, inbound, memory, cleanup: () => { try { fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 }); } catch {} } };
}

function createArgs(h, role, conv, raw, extra = {}) {
  return [h.media, { action: 'diagram_visual', spec: raw, ...extra }, ctxFor(role, conv, 'gen-req')];
}

async function gen(h, raw, { role = 'cetus', conv = CONV, extra = {}, requestId = 'gen-req' } = {}) {
  return await h.media({ action: 'diagram_visual', spec: raw, ...extra }, ctxFor(role, conv, requestId));
}

async function sendArtifact(h, artifactId, { role = 'cetus', conv = CONV, requestId = 'REQ-1', revision = undefined, page = undefined, extraArgs = {}, ctxExtra = {}, token = TOKEN, key = conv } = {}) {
  const args = { action: 'send_image', key, token, artifactId };
  if (revision !== undefined) args.revision = revision;
  if (page !== undefined) args.page = page;
  Object.assign(args, extraArgs);
  return await h.qq(args, { ...ctxFor(role, conv, requestId), ...ctxExtra });
}

function assertPng(buf) {
  assert.ok(Buffer.isBuffer(buf) && buf.length > 12);
  assert.deepEqual([...buf.subarray(0, 4)], [0x89, 0x50, 0x4e, 0x47]);
  assert.deepEqual([...buf.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
}

function testNoPathLeak(result, root) {
  const s = JSON.stringify(result);
  assert.ok(!s.includes(root || '__no_root__'));
  assert.ok(!("file" in result) && !("filePath" in result) && !("svg" in result) && !("svgFile" in result) && !("base64" in result));
  assert.ok(!s.includes('<svg'));
  assert.ok(!s.includes('base64://'));
}

export async function runQqVisualsTests({ testCase, app, tmpRoot, srv }) {
  await runQqVisualsV0Tests({ testCase, app, tmpRoot });

  await testCase('Visual V1: 六种图形实际渲染中文 PNG、手机字号/高度与 360 宽预览（离线）', async () => {
    const savedFetch = globalThis.fetch; let fetchCalls = 0;
    globalThis.fetch = async () => { fetchCalls += 1; throw new Error('可视化测试禁止真实网络'); };
    const h = makeHarness(tmpRoot, { name: 'v1-six' });
    try {
      const fonts = await ensureVisualFonts();
      assert.ok(fonts.files.length > 0 && fonts.checkBytes > 1200, '字体自检应真实渲染出文字');
      for (const [kind, raw] of Object.entries(SAMPLES)) {
        const r = await gen(h, raw);
        assert.equal(r.ok, true, kind + ': ' + JSON.stringify(r));
        assert.match(r.artifactId, /^vis_[a-z0-9]{8,48}$/);
        assert.equal(r.revision, 1);
        assert.equal(r.width, 1080);
        assert.ok(r.height > 500 && r.height <= 1920, kind + ' 高度 ' + r.height);
        assert.ok(r.bytes > 15000, kind + ' PNG 字节 ' + r.bytes);
        assert.ok(typeof r.alt === 'string' && r.alt.length > 0);
        assert.ok(Array.isArray(r.warnings));
        testNoPathLeak(r, h.root);
        const resolved = h.store.resolveForSend({ role: 'cetus', conversation: CONV, artifactId: r.artifactId });
        assertPng(resolved.buffer);
        assert.equal(resolved.buffer.length, r.bytes);
        assert.equal(resolved.revision.width, 1080);
        assert.equal(resolved.record.role, 'cetus'); assert.equal(resolved.record.conversation, CONV); assert.equal(resolved.record.scope, 'conversation');
        // 直接复核版式与 360 宽预览
        const spec = validateVisualSpec(raw);
        const pr = normalizePresentation(spec.kind, {});
        const composed = composeVisual(spec, pr);
        assert.equal(inspectVisualLayout(composed.layout).length, 0, kind + ' 版式审计');
        assert.ok(composed.layout.bodySize >= 36, kind + ' 正文字号不得小于 36');
        for (const it of composed.layout.items) if (it.type === 'text') assert.ok(it.size >= 36, kind + ' 文字小于 36px: ' + it.size);
        const preview = await renderVisualPng(composed.svg, { width: 360, fontFiles: fonts.files, fontFamily: fonts.family, timeoutMs: 20000 });
        assertPng(preview.buffer);
        assert.equal(preview.width, 360);
        assert.ok(Math.abs(preview.height - Math.round(composed.height * 360 / 1080)) <= 2, kind + ' 360 预览比例');
        assert.ok(preview.buffer.length > 5000, kind + ' 360 预览不是空白');
      }
      const barRes = await gen(h, SAMPLES.bar, { requestId: 'bar-warn' });
      // 不同会话再次生成 bar 才能看到 warnings（上面已生成过，这里看返回 warnings 即可）
      assert.ok(barRes.warnings.includes('SAMPLE_DATA'), '柱图无 source 必须标示例数据: ' + barRes.warnings.join(','));
      const lineRes = await gen(h, SAMPLES.line, { conv: 'private:910009' });
      assert.ok(lineRes.warnings.includes('MISSING_VALUES') && lineRes.warnings.includes('SAMPLE_DATA'));
      assert.equal(fetchCalls, 0, '整个渲染过程不得访问网络');
    } finally { globalThis.fetch = savedFetch; h.cleanup(); }
  });

  await testCase('Visual V1/V2: 10 节点复杂分支可读渲染、非法规格安全降级、缺字体与 Worker 超时', async () => {
    const h = makeHarness(tmpRoot, { name: 'v1-invalid' });
    const hFont = makeHarness(tmpRoot, { name: 'v1-nofont', fontResolver: () => ({ ok: false, files: [], family: '', platform: 'test' }) });
    try {
      const ten = { version: 1, kind: 'flow', title: '十节点分支：多组记录核对', note: '复杂分支示例，尚无结论', nodes: [{ id: 'a', text: '总问题：叫声有地域差异吗？' }, { id: 'b', text: '整理历史录音' }, { id: 'c', text: '补采现场样本' }, { id: 'd', text: '统一文件格式' }, { id: 'e', text: '标注海域与日期' }, { id: 'f', text: '联系合作者' }, { id: 'g', text: '设计采样路线' }, { id: 'h', text: '去除重复片段' }, { id: 'i', text: '检查未知物种' }, { id: 'j', text: '记录设备条件' }], edges: [{ from: 'a', to: 'b' }, { from: 'a', to: 'c' }, { from: 'b', to: 'd' }, { from: 'b', to: 'e' }, { from: 'c', to: 'f' }, { from: 'c', to: 'g' }, { from: 'd', to: 'h' }, { from: 'd', to: 'i' }, { from: 'e', to: 'j' }] };
      const okTen = await gen(h, ten);
      assert.equal(okTen.ok, true, '10 节点分支应可读渲染：' + JSON.stringify(okTen));
      assert.ok(okTen.height <= 1920);
      const tenLayout = composeVisual(validateVisualSpec(ten), normalizePresentation('flow', {}));
      assert.ok(tenLayout.layout.bodySize >= 36);
      assert.equal(inspectVisualLayout(tenLayout.layout).length, 0);

      const bad = [
        ['CYCLE', { version: 1, kind: 'flow', title: '环', nodes: [{ id: 'a', text: '甲' }, { id: 'b', text: '乙' }], edges: [{ from: 'a', to: 'b' }, { from: 'b', to: 'a' }] }],
        ['DANGLING_EDGE', { version: 1, kind: 'flow', title: '悬空', nodes: [{ id: 'a', text: '甲' }, { id: 'b', text: '乙' }], edges: [{ from: 'a', to: 'c' }] }],
        ['DUPLICATE_ID', { version: 1, kind: 'flow', title: '重复', nodes: [{ id: 'a', text: '甲' }, { id: 'a', text: '乙' }], edges: [{ from: 'a', to: 'a' }] }],
        ['DISCONNECTED', { version: 1, kind: 'flow', title: ' disconnected', nodes: [{ id: 'a', text: '甲' }, { id: 'b', text: '乙' }, { id: 'c', text: '丙' }], edges: [{ from: 'a', to: 'b' }] }],
        ['UNKNOWN_FIELD', { version: 1, kind: 'flow', title: '未知字段', evil: 'x', nodes: [{ id: 'a', text: '甲' }, { id: 'b', text: '乙' }], edges: [{ from: 'a', to: 'b' }] }],
        ['UNKNOWN_FIELD', { version: 1, kind: 'flow', title: '路径字段', path: 'C:/secret', nodes: [{ id: 'a', text: '甲' }, { id: 'b', text: '乙' }], edges: [{ from: 'a', to: 'b' }] }],
        ['UNKNOWN_FIELD', { version: 1, kind: 'flow', title: '外链字段', url: 'https://example.com/x', nodes: [{ id: 'a', text: '甲' }, { id: 'b', text: '乙' }], edges: [{ from: 'a', to: 'b' }] }],
        ['UNSUPPORTED_CHAR', { version: 1, kind: 'flow', title: '测试😀表情', nodes: [{ id: 'a', text: '甲' }, { id: 'b', text: '乙' }], edges: [{ from: 'a', to: 'b' }] }],
        ['TEXT_TOO_LONG', { version: 1, kind: 'flow', title: '超'.repeat(31), nodes: [{ id: 'a', text: '甲' }, { id: 'b', text: '乙' }], edges: [{ from: 'a', to: 'b' }] }],
        ['SPEC_TOO_LARGE', { version: 1, kind: 'flow', title: '超'.repeat(6000), nodes: [{ id: 'a', text: '甲' }, { id: 'b', text: '乙' }], edges: [{ from: 'a', to: 'b' }] }],
        ['INVALID_VERSION', { version: 2, kind: 'flow', title: '版本', nodes: [{ id: 'a', text: '甲' }, { id: 'b', text: '乙' }], edges: [{ from: 'a', to: 'b' }] }],
        ['INVALID_SPEC', 'not-an-object'],
        ['INVALID_NUMBER', { version: 1, kind: 'bar', title: '字符串数字', labels: ['甲', '乙'], series: [{ name: 'A', values: ['1', 2] }] }],
        ['NO_DATA', { version: 1, kind: 'bar', title: '全空', labels: ['甲', '乙'], series: [{ name: 'A', values: [null, null] }] }],
        ['LENGTH_MISMATCH', { version: 1, kind: 'line', title: '长度', labels: ['甲', '乙'], series: [{ name: 'A', values: [1, 2, 3] }] }],
        ['DUPLICATE_SERIES_NAME', { version: 1, kind: 'bar', title: '重名', labels: ['甲', '乙'], series: [{ name: 'A', values: [1, 2] }, { name: 'A', values: [3, 4] }] }],
        ['TOO_DEEP', { version: 1, kind: 'tree', title: '过深', root: { text: '1', children: [{ text: '2', children: [{ text: '3', children: [{ text: '4', children: [{ text: '5' }] }] }] }] } }],
        ['CELL_COUNT_MISMATCH', { version: 1, kind: 'compare', title: '列数', columns: ['甲', '乙'], rows: [{ label: '维度', cells: ['只有一个'] }] }],
        ['AMBIGUOUS_TIME', { version: 1, kind: 'timeline', title: '缺时区', events: [{ time: '2026-12-17T09:00', text: '没有时区的时刻' }, { time: '2026-12-18', text: '第二天' }] }],
        ['INVALID_TIME', { version: 1, kind: 'timeline', title: '坏日期', events: [{ time: '2026-02-30', text: '不存在的日期' }, { time: '2026-12-18', text: '第二天' }] }],
        ['TOO_DENSE', { version: 1, kind: 'bar', title: '太密了', unit: '个', labels: Array.from({ length: 12 }, (_, i) => '非常非常长的类别名称'), series: [{ name: 'A', values: Array.from({ length: 12 }, (_, i) => i + 1) }] }],
        ['UNKNOWN_KIND', { version: 1, kind: 'pie', title: '不支持' }],
        ['EMPTY_TEXT', { version: 1, kind: 'flow', title: '   ', nodes: [{ id: 'a', text: '甲' }, { id: 'b', text: '乙' }], edges: [{ from: 'a', to: 'b' }] }],
      ];
      for (const [code, spec] of bad) {
        const r = await h.media({ action: 'diagram_visual', spec }, ctxFor('cetus', 'private:910010', 'bad-req'));
        assert.equal(r.ok, false, '应拒绝：' + code + ' ' + JSON.stringify(spec).slice(0, 80));
        assert.equal(r.code, code, '错误码应为 ' + code + '，实际 ' + r.code + ' / ' + r.error);
        assert.ok(typeof r.hint === 'string' && r.hint.length > 0);
        testNoPathLeak(r, h.root);
      }
      // 脚本文本按纯文本显示（转义），不作为 SVG 标签执行
      const scriptSpec = { version: 1, kind: 'flow', title: '<script>alert(1)</script>', nodes: [{ id: 'a', text: '普通节点 A' }, { id: 'b', text: '普通节点 B' }], edges: [{ from: 'a', to: 'b' }] };
      const composed = composeVisual(validateVisualSpec(scriptSpec), normalizePresentation('flow', {}));
      assert.ok(!composed.svg.includes('<script'), '不得产出脚本标签');
      assert.ok(composed.svg.includes('&lt;script&gt;'), '脚本样文字必须被转义为纯文本');
      const rs = await gen(h, scriptSpec, { conv: 'private:910011' });
      assert.equal(rs.ok, true);
      // 缺字体：明确 FONT_MISSING，不让进程崩；正常实例仍可继续渲染
      const nf = await gen(hFont, SAMPLES.flow);
      assert.equal(nf.ok, false); assert.equal(nf.code, 'FONT_MISSING'); assert.ok(nf.hint.length > 0);
      const after = await gen(h, SAMPLES.flow, { conv: 'private:910012' });
      assert.equal(after.ok, true, '缺字体失败不能影响后续请求');
      // Worker 超时真正终止：极短超时应该 RENDER_TIMEOUT；之后依然能渲染
      const tiny = composeVisual(validateVisualSpec(SAMPLES.tree), normalizePresentation('tree', {}));
      const fonts = await ensureVisualFonts();
      await assert.rejects(() => renderVisualPng(tiny.svg, { width: 1080, fontFiles: fonts.files, fontFamily: fonts.family, timeoutMs: 10 }), (err) => err && err.code === 'RENDER_TIMEOUT');
      const recovered = await renderVisualPng(tiny.svg, { width: 1080, fontFiles: fonts.files, fontFamily: fonts.family, timeoutMs: 20000 });
      assertPng(recovered.buffer);
    } finally { h.cleanup(); hFont.cleanup(); }
  });

  await testCase('Visual V2: 图表数据语义——零基线/负值/缺口/同值/单位轴/图例/来源标注不造事实', async () => {
    const barNeg = { version: 1, kind: 'bar', title: '正负与缺失的示意值', unit: '℃', labels: ['甲站', '乙站', '丙站', '丁站', '戊站'], series: [{ name: '观测值', values: [12, -5, 0, 8, null] }], source: '现场记录 v1' };
    const cb = composeVisual(validateVisualSpec(barNeg), normalizePresentation('bar', {}));
    assert.equal(inspectVisualLayout(cb.layout).length, 0);
    const ax = cb.layout.meta.axis;
    assert.ok(ax.lo <= 0 && ax.hi >= 12);
    assert.ok(ax.ticks.includes(0), '柱图刻度必须包含零基线');
    assert.ok(ax.zeroY >= ax.plotTop && ax.zeroY <= ax.plotBottom);
    const bars = cb.layout.meta.bars;
    assert.equal(bars.length, 3, '非空且非零的 3 个点才画柱；0 与 null 不补造柱');
    assert.equal(bars.some((b) => b.index === 4 || b.index === 2), false);
    assert.equal(bars.filter((b) => b.negative).length, 1);
    const nb = bars.find((b) => b.negative);
    assert.equal(nb.value, -5); assert.ok(nb.y >= ax.zeroY - 0.01 && nb.h > 0, '负值柱必须从零基线向下');
    const pb = bars.find((b) => b.value === 12); assert.ok(pb.y + pb.h <= ax.zeroY + 0.01, '正值柱必须从零基线向上');
    assert.ok(cb.svg.includes('单位：℃')); assert.ok(cb.svg.includes('观测值')); assert.ok(cb.svg.includes('来源（未核验）：现场记录 v1'));
    assert.deepEqual(cb.layout.legend.map((l) => l.name), ['观测值']);
    assert.ok(cb.warnings.includes('SOURCE_UNVERIFIED') && cb.warnings.includes('MISSING_VALUES') && !cb.warnings.includes('SAMPLE_DATA'));
    assert.equal(cb.layout.textBoxes.filter((b) => b.role === 'axis' && b.text === '0').length >= 1, true);

    const lineGap = { version: 1, kind: 'line', title: '缺口与同值的示意值', unit: '个', labels: ['一', '二', '三', '四', '五'], series: [{ name: '近岸点', values: [5, 5, null, 5, 5] }, { name: '离岸点', values: [3, 3, 3, 3, 3] }], source: '' };
    const cl = composeVisual(validateVisualSpec(lineGap), normalizePresentation('line', {}));
    assert.equal(inspectVisualLayout(cl.layout).length, 0);
    const s0 = cl.layout.meta.segments.filter((s) => s.series === 0);
    assert.deepEqual(s0.map((s) => [s.from, s.to]), [[0, 1], [3, 4]], 'null 必须断开折线，不能跨缺口连线');
    assert.equal(cl.layout.meta.points.filter((p) => p.series === 0).length, 4, 'null 不画点，也不补成 0');
    assert.equal(cl.layout.meta.points.some((p) => p.value === 0), false);
    assert.ok(cl.layout.meta.axis.lo < 5 && cl.layout.meta.axis.hi >= 5);
    assert.deepEqual(cl.layout.legend.map((l) => l.name), ['近岸点', '离岸点']);
    assert.ok(cl.warnings.includes('SAMPLE_DATA') && cl.warnings.includes('MISSING_VALUES'));
    assert.ok(cl.svg.includes('示例数据')); assert.ok(!cl.svg.includes('NaN') && !cl.svg.includes('undefined'));

    const lineSame = { version: 1, kind: 'line', title: '所有点同值也应画出刻度', unit: '', labels: ['A', 'B', 'C'], series: [{ name: '恒定', values: [5, 5, 5] }], source: '同一来源' };
    const cs = composeVisual(validateVisualSpec(lineSame), normalizePresentation('line', {}));
    assert.ok(cs.layout.meta.axis.hi > cs.layout.meta.axis.lo, '同值系列必须有合理 y 轴范围');
    assert.ok(cs.layout.meta.axis.lo <= 5 && cs.layout.meta.axis.hi >= 5);
    assert.equal(cs.layout.meta.points.length, 3);
    assert.equal(inspectVisualLayout(cs.layout).length, 0);
    const barZero = { version: 1, kind: 'bar', title: '全零数据也要有合法坐标轴', unit: '次', labels: ['甲', '乙'], series: [{ name: '计数', values: [0, 0] }] };
    const cz = composeVisual(validateVisualSpec(barZero), normalizePresentation('bar', {}));
    assert.ok(cz.layout.meta.axis.lo <= 0 && cz.layout.meta.axis.hi > 0);
    assert.equal(cz.layout.meta.bars.length, 0);
    assert.ok(!cz.svg.includes('NaN') && !cz.svg.includes('undefined'));
    const barNegOnly = { version: 1, kind: 'bar', title: '全负数据零基线在上方', unit: '分', labels: ['甲', '乙'], series: [{ name: '差值', values: [-3, -5] }] };
    const cn = composeVisual(validateVisualSpec(barNegOnly), normalizePresentation('bar', {}));
    assert.ok(cn.layout.meta.axis.hi >= 0 && cn.layout.meta.axis.lo <= -5);
    assert.equal(cn.layout.meta.bars.length, 2);
    assert.ok(cn.layout.meta.bars.every((b) => b.negative && b.y >= cn.layout.meta.axis.zeroY - 0.01));
    // 重复来源多次渲染不产生 NaN/错位，也不把来源当已验证
    const h = makeHarness(tmpRoot, { name: 'v2-chart' });
    try {
      const r1 = await gen(h, barNeg, { requestId: 'chart-1' });
      const r2 = await gen(h, barNeg, { requestId: 'chart-2' });
      assert.equal(r1.ok, true); assert.equal(r2.ok, true); assert.equal(r2.deduplicated, true); assert.equal(r2.revision, r1.revision);
      assert.ok(r1.warnings.includes('SOURCE_UNVERIFIED'));
    } finally { h.cleanup(); }
  });

  await testCase('Visual V3: 自然语言改版版本链、同内容去重、24h 可改/过期、跨会话与跨角色隔离、重启/prune', async () => {
    const h = makeHarness(tmpRoot, { name: 'v3-edit', now: T0 });
    const h2 = makeHarness(tmpRoot, { name: 'v3-prune', now: Date.now() });
    try {
      const baseCompare = { version: 1, kind: 'compare', title: '两种采样方案怎么选', note: '示例对比', columns: ['声学记录', '行为观察'], rows: [{ label: '主要证据', cells: ['水下录音里的频谱节奏与持续时间', '水面行为结合个体照片识别'] }, { label: '最大限制', cells: ['设备与天气会影响实际采集质量', '观察者出现可能改变鲸群行为'] }, { label: '适合回答', cells: ['能否跨海域自动比较录音', '能否关联到具体某一头鲸'] }] };
      const r1 = await gen(h, baseCompare);
      assert.equal(r1.ok, true, JSON.stringify(r1)); assert.equal(r1.revision, 1);
      assert.equal(h.store.getLast({ role: 'cetus', conversation: CONV }).has, true);
      const r1again = await gen(h, baseCompare);
      assert.equal(r1again.deduplicated, true); assert.equal(r1again.artifactId, r1.artifactId); assert.equal(r1again.revision, 1);
      let rec = h.store.resolveForSend({ role: 'cetus', conversation: CONV, artifactId: r1.artifactId }).record;
      assert.equal(rec.revisions.length, 1, '同内容同版式再次渲染不得新建 revision');
      const rev1 = rec.revisions[0];
      const last1 = await h.media({ action: 'diagram_last' }, ctxFor('cetus', CONV));
      assert.equal(last1.has, true); assert.equal(last1.kind, 'compare'); assert.equal(last1.spec.version, 1);
      assert.equal(last1.presentation.layout, 'auto'); assert.ok(last1.expiresAt > T0 && last1.editableUntil === T0 + 24 * 3600 * 1000);
      // “改成两列，字大一点”：同一 artifact，新 revision
      const r2 = await gen(h, null, { extra: { useLast: true, layout: 'two-column', fontSize: 'large' } });
      assert.equal(r2.ok, true, JSON.stringify(r2)); assert.equal(r2.artifactId, r1.artifactId); assert.equal(r2.revision, 2);
      assert.equal(r2.deduplicated, undefined);
      const r3 = await gen(h, null, { extra: { useLast: true, layout: 'two-column', fontScale: 1.15 } });
      assert.equal(r3.deduplicated, true); assert.equal(r3.revision, 2, 'fontSize large 与 fontScale 1.15 应等价去重');
      const r4 = await gen(h, null, { extra: { useLast: true, layout: 'stacked', fontScale: 1.15 } });
      assert.equal(r4.ok, true); assert.equal(r4.artifactId, r1.artifactId); assert.equal(r4.revision, 4 - 1);
      rec = h.store.resolveForSend({ role: 'cetus', conversation: CONV, artifactId: r1.artifactId }).record;
      assert.equal(rec.revisions.length, 3);
      const [rv1, rv2, rv3] = rec.revisions;
      assert.equal(rv1.semanticHash, rv2.semanticHash); assert.equal(rv2.semanticHash, rv3.semanticHash);
      assert.notEqual(rv1.contentHash, rv2.contentHash); assert.notEqual(rv2.contentHash, rv3.contentHash);
      assert.equal(rv2.presentation.fontScale, 1.15); assert.equal(rv2.presentation.layout, 'two-column'); assert.equal(rv3.presentation.layout, 'stacked');
      assert.ok(rv2.height > rv1.height, '字体放大后画布/内容高度应变化，确实换了大字版式');
      // 完整新 spec 替换：内容变、版本继续递增、继承版式
      const changed = JSON.parse(JSON.stringify(baseCompare));
      changed.rows[2].cells[0] = '能否跨海域自动比较录音（改）'; // 24 字素 ≤48
      const r5 = await gen(h, changed, { extra: { useLast: true } });
      assert.equal(r5.ok, true, JSON.stringify(r5)); assert.equal(r5.revision, 4); assert.equal(r5.artifactId, r1.artifactId);
      const rv4 = h.store.resolveForSend({ role: 'cetus', conversation: CONV, artifactId: r1.artifactId }).revision;
      assert.notEqual(rv4.semanticHash, rv3.semanticHash);
      assert.equal(rv4.presentation.layout, 'stacked'); assert.equal(rv4.presentation.fontScale, 1.15);
      const lastAfter = await h.media({ action: 'diagram_last' }, ctxFor('cetus', CONV));
      assert.equal(lastAfter.revision, 4); assert.equal(lastAfter.spec.rows[2].cells[0], changed.rows[2].cells[0]);
      // 手动清除可改引用
      const cleared = await h.media({ action: 'diagram_clear_last' }, ctxFor('cetus', CONV));
      assert.equal(cleared.ok, true); assert.equal(cleared.cleared, true);
      const none = await h.media({ action: 'diagram_last' }, ctxFor('cetus', CONV));
      assert.equal(none.has, false);
      const noLast = await gen(h, null, { extra: { useLast: true } });
      assert.equal(noLast.ok, false); assert.equal(noLast.code, 'NO_LAST_VISUAL');
      assertPng(h.store.resolveForSend({ role: 'cetus', conversation: CONV, artifactId: r1.artifactId }).buffer);
      // 跨会话/跨角色
      const otherConv = 'private:920002';
      assert.equal((await h.media({ action: 'diagram_last' }, ctxFor('cetus', otherConv))).has, false);
      const crossLast = await gen(h, null, { conv: otherConv, extra: { useLast: true, artifactId: r1.artifactId } });
      assert.equal(crossLast.ok, false); assert.ok(['NOT_EDITABLE', 'NO_ACCESS', 'NO_LAST_VISUAL'].includes(crossLast.code));
      const velaSend = await sendArtifact(h, r1.artifactId, { role: 'vela', conv: CONV, requestId: 'CROSS-ROLE' });
      assert.equal(velaSend.ok, false); assert.equal(velaSend.code, 'NO_ACCESS'); assert.equal(h.bot.calls.length, 0); assert.equal(h.gate.calls, 0);
      const otherSend = await sendArtifact(h, r1.artifactId, { role: 'cetus', conv: otherConv, requestId: 'CROSS-CONV' });
      assert.equal(otherSend.ok, false); assert.equal(otherSend.code, 'NO_ACCESS'); assert.equal(h.bot.calls.length, 0);
      // 24h 过期可改、作品 7 天过期
      const exp = await gen(h, SAMPLES.flow, { conv: 'private:920003', requestId: 'exp-create' });
      assert.equal(exp.ok, true);
      h.state.now = T0 + 25 * 3600 * 1000;
      assert.equal((await h.media({ action: 'diagram_last' }, ctxFor('cetus', 'private:920003'))).has, false);
      const expEdit = await gen(h, null, { conv: 'private:920003', extra: { useLast: true, fontScale: 1.15 } });
      assert.equal(expEdit.ok, false); assert.equal(expEdit.code, 'EXPIRED');
      h.state.cfg.snowluma.enabled = true;
      const sent25 = await sendArtifact(h, exp.artifactId, { conv: 'private:920003', requestId: 'SEND-25H' });
      assert.equal(sent25.ok, true, '25h 后仍可发送未过期作品'); assert.equal(sent25.status, 'confirmed');
      const beforeCalls = h.bot.calls.length;
      h.state.now = T0 + 8 * 24 * 3600 * 1000;
      const expiredSend = await sendArtifact(h, exp.artifactId, { conv: 'private:920003', requestId: 'SEND-8D' });
      assert.equal(expiredSend.ok, false); assert.equal(expiredSend.code, 'EXPIRED'); assert.equal(h.bot.calls.length, beforeCalls, '过期不得调用 OneBot');
      // 重启后索引仍可读
      const store2 = new VisualArtifactStore({ root: path.join(h.paths.mediaDir, 'visuals'), getConfig: () => h.state.cfg, now: () => T0 });
      assert.equal(store2.getLast({ role: 'cetus', conversation: 'private:920003' }).revision, 1);
      assertPng(store2.resolveForSend({ role: 'cetus', conversation: 'private:920003', artifactId: exp.artifactId }).buffer);
      // prune 清理与处理中保护、孤儿目录
      const created = await gen(h2, SAMPLES.tree, { conv: 'private:930001', requestId: 'prune-create' });
      assert.equal(created.ok, true);
      const s2root = path.join(h2.paths.mediaDir, 'visuals');
      const store3 = new VisualArtifactStore({ root: s2root, getConfig: () => h2.state.cfg, now: () => h2.state.now });
      assert.equal(store3.getLast({ role: 'cetus', conversation: 'private:930001' }).artifactId, created.artifactId);
      // 孤儿目录（足够老）应清理
      const orphanDir = path.join(store3._objectsDir('cetus'), 'vis_orphan00000000000000');
      fs.mkdirSync(orphanDir, { recursive: true }); fs.writeFileSync(path.join(orphanDir, 'r1.png'), Buffer.from([1, 2, 3]));
      const old = new Date(h2.state.now - 3 * 3600 * 1000); fs.utimesSync(orphanDir, old, old);
      const pr1 = store3.prune({ now: h2.state.now, orphanGraceMs: 3600 * 1000 });
      assert.ok(pr1.orphansRemoved >= 1); assert.equal(fs.existsSync(orphanDir), false);
      // 处理中的作品即使过了 TTL 也不删
      store3.markActive('cetus', created.artifactId);
      const prActive = store3.prune({ now: h2.state.now + 8 * 24 * 3600 * 1000, orphanGraceMs: 0 });
      assert.ok(prActive.skippedActive >= 1);
      assert.equal(fs.existsSync(path.join(store3._objectsDir('cetus'), created.artifactId)), true, '处理中的作品目录不得被清理');
      store3.unmarkActive('cetus', created.artifactId);
      const pr2 = store3.prune({ now: h2.state.now + 8 * 24 * 3600 * 1000, orphanGraceMs: 0 });
      assert.ok(pr2.artifactsRemoved >= 1); assert.equal(fs.existsSync(path.join(store3._objectsDir('cetus'), created.artifactId)), false);
      const idxAfter = JSON.parse(fs.readFileSync(path.join(store3._roleDir('cetus'), 'index.json'), 'utf8'));
      assert.equal(Object.keys(idxAfter.artifacts).length, 0); assert.deepEqual(idxAfter.last, {});
      const dirsAfter = fs.existsSync(store3._objectsDir('cetus')) ? fs.readdirSync(store3._objectsDir('cetus')) : [];
      assert.deepEqual(dirsAfter, [], '索引与文件同清，不能留孤儿索引/目录');
    } finally { h.cleanup(); h2.cleanup(); }
  });

  await testCase('Visual V3: Cetus 私聊、Vela 私聊、已允许群发送；先画别发/自主/无权限/跨角色外发 0 次', async () => {
    const h = makeHarness(tmpRoot, { name: 'v3-send-roles' });
    try {
      const cArt = await gen(h, SAMPLES.flow, { role: 'cetus', conv: 'private:910001', requestId: 'create-cetus' });
      const vArt = await gen(h, SAMPLES.compare, { role: 'vela', conv: 'private:910002', requestId: 'create-vela' });
      const gArt = await gen(h, SAMPLES.tree, { role: 'cetus', conv: 'group:7001', requestId: 'create-group' });
      assert.ok(cArt.ok && vArt.ok && gArt.ok);
      assert.equal(h.bot.calls.length, 0); assert.equal(h.gate.calls, 0, '只生成不得外发');
      h.state.cfg.snowluma.enabled = true;
      // 先别发：只生成 works; sending only when explicitly invoked
      const cBuf = h.store.resolveForSend({ role: 'cetus', conversation: 'private:910001', artifactId: cArt.artifactId }).buffer;
      const vBuf = h.store.resolveForSend({ role: 'vela', conversation: 'private:910002', artifactId: vArt.artifactId }).buffer;
      const gBuf = h.store.resolveForSend({ role: 'cetus', conversation: 'group:7001', artifactId: gArt.artifactId }).buffer;
      const cs = await sendArtifact(h, cArt.artifactId, { role: 'cetus', conv: 'private:910001', requestId: 'SEND-CETUS' });
      const vs = await sendArtifact(h, vArt.artifactId, { role: 'vela', conv: 'private:910002', requestId: 'SEND-VELA' });
      const gs = await sendArtifact(h, gArt.artifactId, { role: 'cetus', conv: 'group:7001', requestId: 'SEND-GROUP' });
      assert.equal(cs.ok, true); assert.equal(cs.status, 'confirmed'); assert.equal(cs.sent, 1); assert.equal(cs.messageId, 'MOCK-910001');
      assert.equal(vs.ok, true); assert.equal(vs.status, 'confirmed'); assert.equal(vs.sent, 1); assert.equal(vs.messageId, 'MOCK-910002');
      assert.equal(gs.ok, true); assert.equal(gs.status, 'confirmed'); assert.equal(gs.sent, 1); assert.equal(gs.messageId, 'MOCK-7001');
      assert.equal(h.bot.calls.length, 3); assert.equal(h.gate.calls, 3);
      assert.deepEqual(h.bot.calls.map((c) => [c.kind, c.id]), [['private', '910001'], ['private', '910002'], ['group', '7001']]);
      for (const [call, expected] of [[h.bot.calls[0], cBuf], [h.bot.calls[1], vBuf], [h.bot.calls[2], gBuf]]) {
        assert.equal(call.segs.length, 1); assert.equal(call.segs[0].type, 'image');
        assert.ok(call.segs[0].data.file.startsWith('base64://'));
        assert.equal(Buffer.compare(Buffer.from(call.segs[0].data.file.slice(9), 'base64'), expected), 0);
      }
      assert.deepEqual(h.gate.metas.map((m) => m.target), ['private:910001', 'private:910002', 'group:7001']);
      assert.deepEqual(h.inbound.map((m) => [m.key, m.messageId]), [['private:910001', 'MOCK-910001'], ['private:910002', 'MOCK-910002'], ['group:7001', 'MOCK-7001']]);
      // 无群权限（错 token 被原鉴权拦），0 外发
      const beforeCalls = h.bot.calls.length, beforeGate = h.gate.calls;
      await assert.rejects(() => sendArtifact(h, gArt.artifactId, { role: 'cetus', conv: 'group:7001', requestId: 'BAD-TOKEN', token: 'wrong' }));
      assert.equal(h.bot.calls.length, beforeCalls); assert.equal(h.gate.calls, beforeGate);
      // 跨角色取图、跨会话、自主/后台：全部拒绝且不泄露内容
      for (const [label, opts] of [
        ['跨角色', { role: 'vela', conv: 'private:910001', requestId: 'X-ROLE' }],
        ['跨会话', { role: 'cetus', conv: 'private:910003', requestId: 'X-CONV' }],
        ['自主', { role: 'cetus', conv: 'private:910001', requestId: 'X-AUTO', ctxExtra: { autonomySelf: true, isOwner: false, trusted: false } }],
        ['后台work', { role: 'cetus', conv: 'private:910001', requestId: 'X-WORK', ctxExtra: { workRunId: 'wr1' } }],
      ]) {
        const res = await sendArtifact(h, cArt.artifactId, opts);
        assert.equal(res.ok, false, label + ' 应拒绝'); assert.equal(res.code, 'NO_ACCESS', label); assert.equal(res.sent, 0, label);
      }
      assert.equal(h.bot.calls.length, beforeCalls); assert.equal(h.gate.calls, beforeGate);
      // Vela 看不到 Cetus 的同会话作品
      const velaLook = await h.media({ action: 'diagram_last' }, ctxFor('vela', 'private:910001'));
      assert.equal(velaLook.has, false);
    } finally { h.cleanup(); }
  });

  await testCase('Visual V3: 缺请求ID/来源互斥/并发与重复幂等/模拟/实际超时/缺回执/明确失败/旧发图兼容', async () => {
    const h = makeHarness(tmpRoot, { name: 'v3-send-idem' });
    try {
      const art = await gen(h, SAMPLES.compare, { conv: CONV, requestId: 'create-idem' });
      assert.equal(art.ok, true);
      h.state.cfg.snowluma.enabled = true;
      const buffer = h.store.resolveForSend({ role: 'cetus', conversation: CONV, artifactId: art.artifactId }).buffer;
      // 缺宿主请求ID：不发送
      let r = await sendArtifact(h, art.artifactId, { requestId: '' });
      assert.equal(r.ok, false); assert.equal(r.code, 'MISSING_REQUEST_ID'); assert.equal(r.sent, 0);
      assert.equal(h.bot.calls.length, 0); assert.equal(h.gate.calls, 0);
      // 互斥与非法编号
      r = await sendArtifact(h, art.artifactId, { requestId: 'MIXED', extraArgs: { filePath: 'D:/x.png' } });
      assert.equal(r.ok, false); assert.equal(r.code, 'INVALID_IMAGE_SOURCE'); assert.equal(h.bot.calls.length, 0);
      r = await sendArtifact(h, '../../etc/passwd', { requestId: 'BADID' });
      assert.equal(r.ok, false); assert.equal(r.code, 'NO_ACCESS'); assert.equal(h.bot.calls.length, 0);
      r = await sendArtifact(h, art.artifactId, { requestId: 'BADPAGE', page: 2 });
      assert.equal(r.ok, false); assert.equal(r.code, 'INVALID_PAGE'); assert.equal(h.bot.calls.length, 0);
      // 并发同请求：gate 与 OneBot 各只调用一次
      h.bot.handler = async () => { await new Promise((res) => setTimeout(res, 30)); return { message_id: 'MOCK-CONC' }; };
      h.state.cfg.qqVisuals.maxConcurrent = 1;
      const [c1, c2] = await Promise.all([
        sendArtifact(h, art.artifactId, { requestId: 'REQ-CONC' }),
        sendArtifact(h, art.artifactId, { requestId: 'REQ-CONC' }),
      ]);
      const confirmed = [c1, c2].filter((x) => x.ok && x.sent === 1 && x.status === 'confirmed');
      const dedup = [c1, c2].filter((x) => x.ok && x.sent === 0 && x.deduplicated === true);
      assert.equal(confirmed.length, 1, '并发同请求只允许一次真正发送'); assert.equal(dedup.length, 1);
      assert.equal(h.bot.calls.length, 1); assert.equal(h.gate.calls, 1);
      assert.equal(confirmed[0].messageId, 'MOCK-CONC'); assert.equal(h.inbound.length, 1);
      // 顺序重复：不重复发
      r = await sendArtifact(h, art.artifactId, { requestId: 'REQ-CONC' });
      assert.equal(r.ok, true); assert.equal(r.deduplicated, true); assert.equal(r.sent, 0); assert.equal(r.status, 'confirmed');
      assert.equal(h.bot.calls.length, 1); assert.equal(h.gate.calls, 1);
      // 模拟成功：不调门禁、不标 confirmed、不写假回执
      h.state.cfg.snowluma.enabled = false;
      r = await sendArtifact(h, art.artifactId, { requestId: 'REQ-SIM' });
      assert.equal(r.ok, true); assert.equal(r.simulated, true); assert.equal(r.status, 'simulated'); assert.equal(r.sent, 0);
      assert.equal(r.messageId, undefined); assert.equal(h.bot.calls.length, 1); assert.equal(h.gate.calls, 1);
      const simKey = VisualArtifactStore.makeDeliveryKey({ role: 'cetus', conversation: CONV, requestId: 'REQ-SIM', artifactId: art.artifactId, revision: 1, page: 1, contentHash: h.store.resolveForSend({ role: 'cetus', conversation: CONV, artifactId: art.artifactId }).revision.contentHash });
      assert.equal(h.store.readDelivery('cetus', simKey).state, 'simulated');
      r = await sendArtifact(h, art.artifactId, { requestId: 'REQ-SIM' });
      assert.equal(r.ok, true); assert.equal(r.simulated, true); assert.equal(r.deduplicated, true); assert.equal(h.bot.calls.length, 1); assert.equal(h.gate.calls, 1);
      h.state.cfg.snowluma.enabled = true;
      // 实际超时/网络不确定：unknown，持久化，不自动补发
      h.bot.handler = async () => { const e = new Error('socket timeout'); e.code = 'ETIMEDOUT'; throw e; };
      r = await sendArtifact(h, art.artifactId, { requestId: 'REQ-TO' });
      assert.equal(r.ok, false); assert.equal(r.code, 'SEND_OUTCOME_UNKNOWN'); assert.equal(r.status, 'unknown'); assert.equal(r.sent, 0);
      assert.equal(h.bot.calls.length, 2); assert.equal(h.gate.calls, 2);
      r = await sendArtifact(h, art.artifactId, { requestId: 'REQ-TO' });
      assert.equal(r.ok, false); assert.equal(r.status, 'unknown'); assert.equal(r.sent, 0); assert.equal(h.bot.calls.length, 2); assert.equal(h.gate.calls, 2);
      // 缺有效回执：不能标已送达，unknown 不重发
      h.bot.handler = async () => ({});
      r = await sendArtifact(h, art.artifactId, { requestId: 'REQ-MISS' });
      assert.equal(r.ok, false); assert.equal(r.code, 'RECEIPT_MISSING'); assert.equal(r.status, 'unknown'); assert.equal(r.sent, 0);
      assert.equal(h.bot.calls.length, 3); assert.equal(h.gate.calls, 3);
      r = await sendArtifact(h, art.artifactId, { requestId: 'REQ-MISS' });
      assert.equal(r.status, 'unknown'); assert.equal(r.ok, false); assert.equal(r.sent, 0); assert.equal(h.bot.calls.length, 3); assert.equal(h.gate.calls, 3);
      // 明确失败：failed 与 unknown 分开，同样不重发同一请求
      h.bot.handler = async () => { const e = new Error('rejected by gateway'); e.code = 'SEND_REJECTED'; throw e; };
      r = await sendArtifact(h, art.artifactId, { requestId: 'REQ-FAIL' });
      assert.equal(r.ok, false); assert.equal(r.status, 'failed'); assert.equal(r.code, 'SEND_REJECTED'); assert.equal(r.sent, 0);
      assert.equal(h.bot.calls.length, 4); assert.equal(h.gate.calls, 4);
      r = await sendArtifact(h, art.artifactId, { requestId: 'REQ-FAIL' });
      assert.equal(r.status, 'failed'); assert.equal(r.sent, 0); assert.equal(h.bot.calls.length, 4); assert.equal(h.gate.calls, 4);
      // 网关自己返回 simulated:true 也不得标已送达；重复同请求不再调用
      h.bot.handler = async () => ({ simulated: true });
      r = await sendArtifact(h, art.artifactId, { requestId: 'REQ-GWSIM' });
      assert.equal(r.ok, true); assert.equal(r.simulated, true); assert.equal(r.status, 'simulated'); assert.equal(r.sent, 0);
      assert.equal(h.bot.calls.length, 5); assert.equal(h.gate.calls, 5);
      r = await sendArtifact(h, art.artifactId, { requestId: 'REQ-GWSIM' });
      assert.equal(r.deduplicated, true); assert.equal(r.simulated, true); assert.equal(h.bot.calls.length, 5); assert.equal(h.gate.calls, 5);
      // 所有真正调用都经过 governor.runSend 且目标/类型正确
      assert.equal(h.gate.calls, h.bot.calls.length); assert.ok(h.gate.metas.every((m) => m.kind === 'image' && m.target === CONV));
      // 旧 send_image 的 base64 来源仍兼容（未触碰旧分支）
      h.bot.handler = async () => ({ message_id: 'MOCK-LEGACY' });
      const legacy = await h.qq({ action: 'send_image', key: CONV, token: TOKEN, base64: 'base64://' + buffer.toString('base64') }, ctxFor('cetus', CONV, 'LEGACY-REQ'));
      assert.equal(legacy.ok, true); assert.equal(legacy.sent, 1); assert.equal(legacy.messageId, 'MOCK-LEGACY');
      assert.equal(h.bot.calls.length, 6); assert.equal(h.gate.calls, 6);
      assert.equal(legacy.source, 'base64');
    } finally { h.cleanup(); }
  });

  await testCase('Visual V1/V3: 默认开关关闭不暴露新动作/受控发送、旧绘图与普通发图保持可用', async () => {
    const h = makeHarness(tmpRoot, { name: 'v3-disabled', overrides: { qqVisuals: { enabled: false } } });
    let legacyFile = '';
    try {
      const r = await gen(h, SAMPLES.flow);
      assert.equal(r.ok, false); assert.equal(r.code, 'VISUALS_DISABLED'); assert.ok(r.hint.length > 0);
      assert.equal((await h.media({ action: 'diagram_last' }, ctxFor('cetus', CONV))).code, 'VISUALS_DISABLED');
      assert.equal((await h.media({ action: 'diagram_clear_last' }, ctxFor('cetus', CONV))).code, 'VISUALS_DISABLED');
      const s = await sendArtifact(h, 'vis_aaaaaaaaaaaaaaaaaaaaaaaa', { requestId: 'DISABLED-SEND' });
      assert.equal(s.ok, false); assert.equal(s.code, 'VISUALS_DISABLED'); assert.equal(s.sent, 0);
      assert.equal(h.bot.calls.length, 0); assert.equal(h.gate.calls, 0);
      // 旧思维导图照常
      const old = await h.media({ action: 'diagram_mindmap', tree: { text: '旧思维导图仍可用', children: [{ text: '子节点' }] } }, ctxFor('cetus', CONV));
      assert.equal(old.ok, true); assert.ok(old.file && old.width > 0 && old.bytes > 0);
      legacyFile = old.file;
      // 普通 send_image（旧 base64 来源）照常
      h.state.cfg.snowluma.enabled = true;
      const png = fs.readFileSync(old.file);
      const sent = await h.qq({ action: 'send_image', key: CONV, token: TOKEN, base64: 'base64://' + png.toString('base64') }, ctxFor('cetus', CONV, 'OLD-REQ'));
      assert.equal(sent.ok, true); assert.equal(sent.sent, 1); assert.equal(sent.messageId, 'MOCK-910001');
      assert.equal(h.bot.calls.length, 1); assert.equal(h.gate.calls, 1);
      // 默认配置样例的新开关必须是 false
      const rawCfg = JSON.parse(fs.readFileSync(new URL('../config.example.json', import.meta.url), 'utf8'));
      assert.equal(rawCfg.qqVisuals.enabled, false);
    } finally { try { if (legacyFile) fs.rmSync(legacyFile, { force: true }); try { fs.rmSync(legacyFile.replace(/\.png$/i, '.svg'), { force: true }); } catch {} } catch {} h.cleanup(); }
  });

  await testCase('Visual 预留: 自主性作品回执接口只接受已保存/有内容差异/符合步骤的作品', async () => {
    const h = makeHarness(tmpRoot, { name: 'receipt' });
    try {
      const r1 = await gen(h, SAMPLES.compare);
      assert.equal(r1.ok, true);
      let resolved = h.store.resolveForSend({ role: 'cetus', conversation: CONV, artifactId: r1.artifactId });
      const rec1 = resolved.record, rev1 = resolved.revision;
      const receipt1 = makeVisualWorkReceipt(rec1, rev1, { stepId: 'step-1', runId: 'run-1', workItemId: 'work-1' });
      assert.equal(receipt1.schema, VISUAL_WORK_RECEIPT_SCHEMA);
      assert.equal(receipt1.saved, true); assert.equal(receipt1.temporary, false); assert.equal(receipt1.role, 'cetus');
      assert.equal(receipt1.artifactId, r1.artifactId); assert.equal(receipt1.revision, 1);
      const opts = { expected: { role: 'cetus', stepId: 'step-1', runId: 'run-1', workItemId: 'work-1' }, prior: [], now: T0 + 1000, authoritative: { record: rec1, revision: rev1 } };
      const ok1 = evaluateVisualWorkReceipt(receipt1, opts);
      assert.equal(ok1.accepted, true); assert.equal(ok1.progress, 1); assert.equal(ok1.receipt.semanticHash, rev1.semanticHash);
      assert.equal(evaluateVisualWorkReceipt(receipt1, { ...opts, prior: [receipt1] }).reason, 'duplicate_receipt');
      assert.equal(evaluateVisualWorkReceipt(receipt1, { ...opts, expected: { ...opts.expected, role: 'vela' } }).reason, 'role_mismatch');
      assert.equal(evaluateVisualWorkReceipt(receipt1, { ...opts, expected: { ...opts.expected, stepId: 'step-2' } }).reason, 'step_mismatch');
      assert.equal(evaluateVisualWorkReceipt(receipt1, { ...opts, expected: { ...opts.expected, runId: 'run-2' } }).reason, 'step_mismatch');
      assert.equal(evaluateVisualWorkReceipt({ ...receipt1, saved: false }, opts).reason, 'not_saved');
      assert.equal(evaluateVisualWorkReceipt({ ...receipt1, temporary: true }, opts).reason, 'temporary_preview');
      assert.equal(evaluateVisualWorkReceipt({ ...receipt1, schema: 'fake' }, opts).reason, 'invalid_receipt');
      assert.equal(evaluateVisualWorkReceipt(receipt1, { ...opts, authoritative: { record: rec1, revision: { ...rev1, semanticHash: 'tampered' } } }).reason, 'unverified');
      assert.equal(evaluateVisualWorkReceipt(receipt1, { ...opts, now: rev1.expiresAt + 1 }).reason, 'expired');
      assert.equal(evaluateVisualWorkReceipt({ ...receipt1, semanticHash: '' }, opts).reason, 'invalid_receipt');
      // 仅换版式/字号：同 semanticHash，不算新内容进展
      const r2 = await gen(h, null, { extra: { useLast: true, fontScale: 1.15 } });
      assert.equal(r2.ok, true); assert.equal(r2.revision, 2);
      resolved = h.store.resolveForSend({ role: 'cetus', conversation: CONV, artifactId: r1.artifactId });
      const rev2 = resolved.revision; const rec2 = resolved.record; assert.equal(rev2.semanticHash, rev1.semanticHash); assert.notEqual(rev2.contentHash, rev1.contentHash);
      const receipt2 = makeVisualWorkReceipt(rec2, rev2, { stepId: 'step-1', runId: 'run-1', workItemId: 'work-1' });
      assert.equal(evaluateVisualWorkReceipt(receipt2, { ...opts, prior: [receipt1], authoritative: { record: rec2, revision: rev2 } }).reason, 'content_unchanged');
      // 内容真有差异：新 revision 可以加进展
      const changed = JSON.parse(JSON.stringify(SAMPLES.compare)); changed.rows[0].cells[0] = '水下录音的频谱、节奏与持续时间对比';
      const r3 = await gen(h, changed, { extra: { useLast: true } });
      assert.equal(r3.ok, true); assert.equal(r3.revision, 3);
      resolved = h.store.resolveForSend({ role: 'cetus', conversation: CONV, artifactId: r1.artifactId });
      const rev3 = resolved.revision; const rec3 = resolved.record; assert.notEqual(rev3.semanticHash, rev2.semanticHash);
      const receipt3 = makeVisualWorkReceipt(rec3, rev3, { stepId: 'step-1', runId: 'run-1', workItemId: 'work-1' });
      const ok3 = evaluateVisualWorkReceipt(receipt3, { ...opts, prior: [receipt1, receipt2], authoritative: { record: rec3, revision: rev3 } });
      assert.equal(ok3.accepted, true); assert.equal(ok3.progress, 1);
      // 重复发图/再次评估同一作品不会再次加进展
      assert.equal(evaluateVisualWorkReceipt(receipt3, { ...opts, prior: [receipt1, receipt2, receipt3], authoritative: { record: rec3, revision: rev3 } }).reason, 'duplicate_receipt');
      // 无 stepId 的模型自述无法生成宿主回执
      assert.throws(() => makeVisualWorkReceipt(rec1, rev1, {}), /stepId/);
    } finally { h.cleanup(); }
  });
}
