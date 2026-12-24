// 生成可复核的中文 QQ 可视化样图与 360 宽手机预览（只写仓库内资产目录，不发送任何消息）。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateVisualSpec, normalizePresentation } from '../tools/media/diagram/spec.js';
import { composeVisual } from '../tools/media/diagram/templates.js';
import { inspectVisualLayout } from '../tools/media/diagram/layout.js';
import { ensureVisualFonts } from '../tools/media/diagram/fonts.js';
import { renderVisualPng } from '../tools/media/diagram/render-png.js';
import { VisualError } from '../tools/media/diagram/errors.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outArg = process.argv.find((x) => x.startsWith('--out='));
const outDir = outArg ? path.resolve(outArg.slice(6)) : path.join(root, 'docs', 'changes', 'assets', '2026-12-17-qq-visuals');
fs.mkdirSync(path.join(outDir, 'previews-360'), { recursive: true });

const flow = { version: 1, kind: 'flow', title: '鲸群研究方法：先核对，再比较', note: '研究步骤示例，尚无实测结论；先确认可比性，再讨论方言。', nodes: [{ id: 'a', text: '提出问题：鲸群有方言吗？' }, { id: 'b', text: '寻找独立记录' }, { id: 'c', text: '核对采样条件' }, { id: 'd', text: '标出未知项' }], edges: [{ from: 'a', to: 'b' }, { from: 'b', to: 'c', label: '可比' }, { from: 'b', to: 'd', label: '不可比' }] };
const tree = { version: 1, kind: 'tree', title: '鲸群叫声研究框架', note: '从问题出发，逐层核对证据；未知项单独标出。', root: { text: '鲸群有方言吗？', children: [{ text: '提出问题' }, { text: '寻找独立记录' }, { text: '核对采样条件', children: [{ text: '海域与季节' }, { text: '设备与采样方式' }] }, { text: '标出未知项' }] } };
const compare = { version: 1, kind: 'compare', title: '两种检测思路对比', note: '内容为示例，不代表实测结论。', columns: ['声学记录', '行为观察'], rows: [{ label: '主要证据', cells: ['水下录音的频谱与节奏', '水面行为与个体身份'] }, { label: '优点', cells: ['可跨海域复用', '能关联具体个体'] }, { label: '局限', cells: ['设备和天气会影响采集', '观察者可能干扰鲸群'] }] };
const timeline = { version: 1, kind: 'timeline', title: '鲸群声音研究时间线', note: '保留输入时区；日期为示例。', events: [{ time: '2026-07-12T09:00+08:00', text: '在东海完成第一轮基线录音，整理采样日志与设备条件。' }, { time: '2026-05-03', text: '建立独立记录清单，标记可比的录音。' }, { time: '2026-10-20T14:30Z', text: '复核跨海域数据，标出仍缺的样本。' }, { time: '2026-12-01', text: '邀请合作者复核分析，记录待验证的假设。' }] };
const bar = { version: 1, kind: 'bar', title: '三处海域的有效录音时长', note: '示例数据，仅用于演示版式，不是实测结果。', unit: '小时', labels: ['东海', '南海', '西太平洋'], series: [{ name: '第一轮', values: [12, 8, 5] }, { name: '第二轮', values: [10, 9, 7] }] };
const line = { version: 1, kind: 'line', title: '叫声多样性指数变化', note: '示例数据；四月近岸点缺失，折线在此断开。', unit: '指数', labels: ['一月', '二月', '三月', '四月', '五月'], series: [{ name: '近岸点', values: [2.1, 2.4, 2.2, null, 2.8] }, { name: '离岸点', values: [3.0, 3.2, 3.4, 3.1, 3.5] }] };
const barMixed = { version: 1, kind: 'bar', title: '正负值与缺口的示意', note: '示例：柱形从零基线向上下延伸；null 不画柱。', unit: '℃', labels: ['甲站', '乙站', '丙站', '丁站', '戊站'], series: [{ name: '差值', values: [12, -5, 0, 8, null] }] };

const jobs = [
  { name: 'flow-research-framework', raw: flow, override: {}, label: '手机框架图（flow）' },
  { name: 'tree-research-outline', raw: tree, override: {}, label: '层级框架（tree）' },
  { name: 'compare-two-column', raw: compare, override: {}, label: '对比图（默认两列）' },
  { name: 'compare-two-column-large', raw: compare, override: { layout: 'two-column', fontSize: 'large' }, label: '对比图（改成两列并字大一点）' },
  { name: 'compare-stacked', raw: compare, override: { layout: 'stacked' }, label: '对比图（上下分组）' },
  { name: 'timeline-events', raw: timeline, override: {}, label: '时间线（保留原时区）' },
  { name: 'bar-sea-hours', raw: bar, override: {}, label: '柱状图（示例数据徽标）' },
  { name: 'bar-mixed-missing', raw: barMixed, override: {}, label: '柱状图（负数零基线/缺口）' },
  { name: 'line-diversity-gap', raw: line, override: {}, label: '折线图（缺失点断开）' },
];
const fonts = await ensureVisualFonts();
const manifest = [];
for (const job of jobs) {
  const spec = validateVisualSpec(job.raw);
  const pr = normalizePresentation(spec.kind, job.override);
  const composed = composeVisual(spec, pr);
  const audit = inspectVisualLayout(composed.layout);
  if (audit.length) throw new Error(job.name + ' 版式审计未通过: ' + audit.join(';'));
  const full = await renderVisualPng(composed.svg, { width: 1080, fontFiles: fonts.files, fontFamily: fonts.family, timeoutMs: 20000, maxConcurrent: 1 });
  const small = await renderVisualPng(composed.svg, { width: 360, fontFiles: fonts.files, fontFamily: fonts.family, timeoutMs: 20000, maxConcurrent: 1 });
  if (full.width !== 1080 || full.height > 1920) throw new Error(job.name + ' 尺寸超限 ' + full.width + 'x' + full.height);
  if (small.width !== 360) throw new Error(job.name + ' 360 预览宽度异常 ' + small.width);
  fs.writeFileSync(path.join(outDir, job.name + '.png'), full.buffer);
  fs.writeFileSync(path.join(outDir, 'previews-360', job.name + '-360.png'), small.buffer);
  manifest.push({ name: job.label, file: job.name + '.png', preview360: 'previews-360/' + job.name + '-360.png', kind: spec.kind, presentation: pr, width: full.width, height: full.height, bytes: full.buffer.length, previewWidth: small.width, previewHeight: small.height, bodySize: composed.layout.bodySize, warnings: composed.warnings, auditErrors: audit, textBoxes: composed.layout.textBoxes.length });
  console.log(job.name, full.width + 'x' + full.height, full.buffer.length + 'B', '360=' + small.width + 'x' + small.height, 'body=' + composed.layout.bodySize, 'warn=' + composed.warnings.join(','));
}
// 失败降级例子：用真正抛出的错误生成脱敏记录
const failures = [];
function capture(label, raw, extra = {}) {
  try {
    const spec = validateVisualSpec(raw);
    const pr = normalizePresentation(spec.kind, extra);
    composeVisual(spec, pr);
    failures.push({ label, rejected: false });
  } catch (err) {
    if (err instanceof VisualError) failures.push({ label, rejected: true, response: { ok: false, code: err.code, hint: err.hint, error: err.message } });
    else throw err;
  }
}
capture('有环流程图', { version: 1, kind: 'flow', title: '有环示例', nodes: [{ id: 'a', text: '甲' }, { id: 'b', text: '乙' }], edges: [{ from: 'a', to: 'b' }, { from: 'b', to: 'a' }] });
capture('图太密', { version: 1, kind: 'bar', title: '太密示例', labels: Array.from({ length: 12 }, () => '非常非常长的类别名称'), series: [{ name: 'A', values: Array.from({ length: 12 }, (_, i) => i + 1) }] });
capture('脚本样文字作为纯文本仍可成功', { version: 1, kind: 'flow', title: '普通文字', nodes: [{ id: 'a', text: '普通节点 A' }, { id: 'b', text: '普通节点 B' }], edges: [{ from: 'a', to: 'b' }] });
fs.writeFileSync(path.join(outDir, 'failure-degrade.json'), JSON.stringify({ note: '失败时返回结构化安全错误与文字提纲；不生成半成品图、不外发。', failures, textFallbackExample: '先核对物种与录音条件，再决定能否比较。目前还缺一组可比录音，所以这一步先留问号。' }, null, 2));
fs.writeFileSync(path.join(outDir, 'manifest.json'), JSON.stringify({ generatedAt: new Date().toISOString(), width: 1080, maxHeight: 1920, minBodyFont: 36, titleFont: 56, bodyFont: 42, noteFont: 38, fonts: { platform: fonts.platform, family: fonts.family, files: fonts.files.length }, samples: manifest, failures }, null, 2));
console.log('WROTE ' + manifest.length + ' samples to ' + outDir);
