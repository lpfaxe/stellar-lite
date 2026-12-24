// QQ 可视化规格校验：只接收纯文本/数据对象，拒绝未知字段、脚本结构、路径与畸形数值。
// 所有长度按用户可见字素计数；坐标、字体、颜色完全由宿主程序决定。
import { VisualError } from './errors.js';
import { visibleMathLength } from './math.js';

export const VISUAL_KINDS = Object.freeze(['flow', 'tree', 'compare', 'timeline', 'bar', 'line']);
export const MAX_SPEC_BYTES = 16 * 1024;
export const LIMITS = Object.freeze({
  title: 30, note: 64, nodeText: 32, compareColumn: 18, compareLabel: 16, compareCell: 48,
  timelineTime: 32, timelineText: 48, chartLabel: 16, seriesName: 18, unit: 12, source: 120,
});

const segmenter = typeof Intl !== 'undefined' && Intl.Segmenter ? new Intl.Segmenter('zh-CN', { granularity: 'grapheme' }) : null;
export function graphemes(text) {
  const s = String(text ?? '');
  if (segmenter) return Array.from(segmenter.segment(s), (x) => x.segment);
  return Array.from(s);
}
export function graphemeLength(text) { return graphemes(text).length; }

const EMOJI_RE = /\p{Extended_Pictographic}|\uFE0F|\u200D/u;
function fail(code, message, hint) { throw new VisualError(code, message, hint || '检查 diagram_visual 的 spec；只接受纯文本与结构化数据。'); }
function isPlain(v) { return v !== null && typeof v === 'object' && !Array.isArray(v) && (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null); }

function cleanText(value, path, max, { required = true } = {}) {
  if (typeof value !== 'string') fail('BAD_TEXT', path + ' 必须是文本字符串', '文字字段只接受 JSON 字符串。');
  let s = typeof value.toWellFormed === 'function' ? value.toWellFormed() : value;
  s = s.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/gu, ' ').trim();
  if (!s) {
    if (required) fail('EMPTY_TEXT', path + ' 不能为空', '补上要展示的文字。');
    return '';
  }
  if (EMOJI_RE.test(s)) fail('UNSUPPORTED_CHAR', path + ' 含 emoji/变体符号，可能缺字', '请改用纯文字描述（例如“对勾”“箭头”“重点”），不要使用 emoji。');
  const lengthForLimit = s.includes('$') ? visibleMathLength(s) : graphemeLength(s);
  if (lengthForLimit > max) fail('TEXT_TOO_LONG', path + ' 超过 ' + max + ' 个字素', '把文字压到 ' + max + ' 个字素内，或把长说明移到备注/下一张图。');
  return s;
}

function allowKeys(obj, allowed, path) {
  for (const k of Object.keys(obj)) {
    if (!allowed.includes(k)) fail('UNKNOWN_FIELD', path + ' 含未知字段：' + String(k).slice(0, 40), '只允许字段：' + allowed.join(', '));
  }
}

function asArray(value, path, min, max, code = 'INVALID_FIELD') {
  if (!Array.isArray(value)) fail(code, path + ' 必须是数组', '按工具说明传入数组。');
  if (value.length < min || value.length > max) fail(code === 'INVALID_FIELD' ? 'OUT_OF_RANGE' : code, path + ' 数量须为 ' + min + '–' + max + '（实际 ' + value.length + '）', '调整条目数量后再试。');
  return value;
}

function normalizeFlow(raw, base) {
  allowKeys(raw, ['version', 'kind', 'title', 'note', 'nodes', 'edges'], 'spec');
  const rawNodes = asArray(raw.nodes, 'spec.nodes', 2, 10, 'TOO_MANY_NODES');
  const ids = new Set();
  const nodes = rawNodes.map((n, i) => {
    const p = 'spec.nodes[' + i + ']';
    if (!isPlain(n)) fail('BAD_NODE', p + ' 必须是 {id,text} 对象');
    allowKeys(n, ['id', 'text'], p);
    if (typeof n.id !== 'string' || !/^[A-Za-z][A-Za-z0-9_-]{0,23}$/.test(n.id)) fail('INVALID_ID', p + '.id 不合法', 'id 用 1–24 位字母数字（字母开头，可含 _ -），如 a、b、step1。');
    if (ids.has(n.id)) fail('DUPLICATE_ID', '节点 id 重复：' + n.id, '每个节点 id 必须唯一。');
    ids.add(n.id);
    const text = cleanText(n.text, p + '.text', LIMITS.nodeText);
    return { id: n.id, text };
  });
  const rawEdges = asArray(raw.edges, 'spec.edges', 0, 14, 'TOO_MANY_EDGES');
  const seen = new Set();
  const adj = new Map(nodes.map((n) => [n.id, []]));
  const und = new Map(nodes.map((n) => [n.id, []]));
  const indeg = new Map(nodes.map((n) => [n.id, 0]));
  const edges = rawEdges.map((e, i) => {
    const p = 'spec.edges[' + i + ']';
    if (!isPlain(e)) fail('BAD_EDGE', p + ' 必须是 {from,to,label?} 对象');
    allowKeys(e, ['from', 'to', 'label'], p);
    if (typeof e.from !== 'string' || typeof e.to !== 'string') fail('INVALID_EDGE', p + ' 的 from/to 必须是节点 id 字符串');
    if (!ids.has(e.from) || !ids.has(e.to)) fail('DANGLING_EDGE', p + ' 引用了不存在的节点', 'from/to 必须是 spec.nodes 里已有的 id。');
    if (e.from === e.to) fail('CYCLE', p + ' 是自环', '流程图必须是有向无环图，去掉指向自己的边。');
    const key = e.from + '\u0000' + e.to;
    if (seen.has(key)) fail('DUPLICATE_EDGE', p + ' 重复连线', '同一对 from→to 只保留一条边。');
    seen.add(key);
    adj.get(e.from).push(e.to); und.get(e.from).push(e.to); und.get(e.to).push(e.from);
    indeg.set(e.to, indeg.get(e.to) + 1);
    const out = { from: e.from, to: e.to };
    if (e.label !== undefined && e.label !== null) {
      const label = cleanText(e.label, p + '.label', 16, { required: false });
      if (label) out.label = label;
    }
    return out;
  });
  // Kahn 判环
  const q = [];
  for (const n of nodes) if (indeg.get(n.id) === 0) q.push(n.id);
  let seenCount = 0;
  while (q.length) {
    const u = q.shift(); seenCount += 1;
    for (const v of adj.get(u)) { indeg.set(v, indeg.get(v) - 1); if (indeg.get(v) === 0) q.push(v); }
  }
  if (seenCount !== nodes.length) fail('CYCLE', '流程图存在环', '去掉回路，只保留从上到下的步骤。');
  // 无向连通
  const vis = new Set([nodes[0].id]); const queue = [nodes[0].id];
  while (queue.length) { const u = queue.shift(); for (const v of und.get(u)) if (!vis.has(v)) { vis.add(v); queue.push(v); } }
  if (vis.size !== nodes.length) fail('DISCONNECTED', '流程图不连通', '每个节点都要通过边与其它节点相连。');
  return { ...base, nodes, edges };
}

function normalizeTree(raw, base) {
  allowKeys(raw, ['version', 'kind', 'title', 'note', 'root'], 'spec');
  let count = 0;
  function walk(n, depth, path) {
    if (depth > 3) fail('TOO_DEEP', path + ' 超过 4 层（根 + 3 层）', '把更深的节点合并到上层，树最多 4 层。');
    if (!isPlain(n)) fail('BAD_TREE', path + ' 必须是 {text,children?} 节点');
    allowKeys(n, ['text', 'children'], path);
    count += 1;
    if (count > 16) fail('TOO_MANY_NODES', '树节点超过 16 个', '删掉次要分支，或拆成两张图。');
    const text = cleanText(n.text, path + '.text', LIMITS.nodeText);
    let children = [];
    if (n.children !== undefined) {
      if (!Array.isArray(n.children)) fail('BAD_TREE', path + '.children 必须是节点数组');
      if (n.children.length > 12) fail('TOO_WIDE', path + ' 子节点超过 12 个', '把同级节点分组，或拆成两张图。');
      children = n.children.map((c, i) => walk(c, depth + 1, path + '.children[' + i + ']'));
    }
    return { text, children };
  }
  if (raw.root === undefined) fail('BAD_TREE', 'spec.root 缺失', '传入 {text,children} 根节点。');
  const root = walk(raw.root, 0, 'spec.root');
  return { ...base, root };
}

function normalizeCompare(raw, base) {
  allowKeys(raw, ['version', 'kind', 'title', 'note', 'columns', 'rows'], 'spec');
  const rawCols = asArray(raw.columns, 'spec.columns', 2, 2, 'INVALID_FIELD');
  const columns = rawCols.map((c, i) => cleanText(c, 'spec.columns[' + i + ']', LIMITS.compareColumn));
  const rawRows = asArray(raw.rows, 'spec.rows', 1, 6, 'INVALID_FIELD');
  const rows = rawRows.map((row, i) => {
    const p = 'spec.rows[' + i + ']';
    if (!isPlain(row)) fail('BAD_ROW', p + ' 必须是 {label,cells} 对象');
    allowKeys(row, ['label', 'cells'], p);
    const label = cleanText(row.label, p + '.label', LIMITS.compareLabel);
    if (!Array.isArray(row.cells)) fail('BAD_ROW', p + '.cells 必须是长度 2 的数组');
    if (row.cells.length !== columns.length) fail('CELL_COUNT_MISMATCH', p + '.cells 数量必须与 columns 一致（2 个）', '每个比较维度给两个比较对象各写一个单元格。');
    const cells = row.cells.map((c, j) => cleanText(c, p + '.cells[' + j + ']', LIMITS.compareCell));
    return { label, cells };
  });
  return { ...base, columns, rows };
}

function daysInMonth(y, m) { return new Date(Date.UTC(y, m, 0)).getUTCDate(); }
function parseDateParts(y, m, d) {
  if (!Number.isInteger(y) || y < 1000 || y > 9999 || m < 1 || m > 12 || d < 1 || d > daysInMonth(y, m)) return false;
  return true;
}
export function parseTimelineInstant(text) {
  const s = String(text || '').trim();
  let m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (m) {
    const y = +m[1], mo = +m[2], d = +m[3];
    if (!parseDateParts(y, mo, d)) fail('INVALID_TIME', '无效日期：' + text, '使用真实日历日期，格式 YYYY-MM-DD。');
    return Date.UTC(y, mo - 1, d);
  }
  m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?(Z|[+-]\d{2}:\d{2})$/.exec(s);
  if (m) {
    const y = +m[1], mo = +m[2], d = +m[3], hh = +m[4], mi = +m[5], ss = m[6] ? +m[6] : 0, ms = m[7] ? +(m[7] + '00').slice(0, 3) : 0;
    if (!parseDateParts(y, mo, d) || hh > 23 || mi > 59 || ss > 59) fail('INVALID_TIME', '无效日期或时刻：' + text, '检查年月日与时分秒，格式 YYYY-MM-DDTHH:mm[:ss][时区]。');
    let offsetMin = 0;
    if (m[8] !== 'Z') {
      const sign = m[8][0] === '-' ? -1 : 1; const oh = +m[8].slice(1, 3); const om = +m[8].slice(4, 6);
      if (oh > 14 || om > 59) fail('INVALID_TIME', '时区偏移无效：' + text, '时区写 Z 或 ±HH:MM（如 +08:00）。');
      offsetMin = sign * (oh * 60 + om);
    }
    return Date.UTC(y, mo - 1, d, hh, mi, ss, ms) - offsetMin * 60000;
  }
  if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(s)) fail('AMBIGUOUS_TIME', '时间缺少明确时区：' + text, '请补上时区（如 2026-12-17T09:00+08:00）或只写日期 YYYY-MM-DD；不会替你猜时区。');
  fail('INVALID_TIME', '无法识别的日期/时间：' + text, '支持 YYYY-MM-DD，或带时区的 YYYY-MM-DDTHH:mm[:ss][Z|±HH:MM]。');
}

function normalizeTimeline(raw, base) {
  allowKeys(raw, ['version', 'kind', 'title', 'note', 'events'], 'spec');
  const rawEvents = asArray(raw.events, 'spec.events', 2, 8, 'INVALID_FIELD');
  const events = rawEvents.map((e, i) => {
    const p = 'spec.events[' + i + ']';
    if (!isPlain(e)) fail('BAD_EVENT', p + ' 必须是 {time,text} 对象');
    allowKeys(e, ['time', 'text'], p);
    const time = cleanText(e.time, p + '.time', LIMITS.timelineTime);
    const ms = parseTimelineInstant(time);
    const text = cleanText(e.text, p + '.text', LIMITS.timelineText);
    return { time, text, ms, order: i };
  });
  events.sort((a, b) => a.ms - b.ms || a.order - b.order);
  return { ...base, events: events.map(({ time, text }) => ({ time, text })) };
}

function normalizeChart(raw, base, kind) {
  allowKeys(raw, ['version', 'kind', 'title', 'note', 'unit', 'labels', 'series', 'source'], 'spec');
  let unit = '';
  if (raw.unit !== undefined && raw.unit !== null) unit = cleanText(raw.unit, 'spec.unit', LIMITS.unit, { required: false });
  const labels = asArray(raw.labels, 'spec.labels', 2, 12, 'INVALID_LABELS').map((l, i) => cleanText(l, 'spec.labels[' + i + ']', LIMITS.chartLabel));
  const rawSeries = asArray(raw.series, 'spec.series', 1, 2, 'TOO_MANY_SERIES');
  const names = new Set();
  const series = rawSeries.map((s, i) => {
    const p = 'spec.series[' + i + ']';
    if (!isPlain(s)) fail('BAD_SERIES', p + ' 必须是 {name,values} 对象');
    allowKeys(s, ['name', 'values'], p);
    const name = cleanText(s.name, p + '.name', LIMITS.seriesName);
    if (names.has(name)) fail('DUPLICATE_SERIES_NAME', '系列名称重复：' + name, '每个系列取不同的名字，图例才能对应。');
    names.add(name);
    if (!Array.isArray(s.values)) fail('BAD_VALUES', p + '.values 必须是数组');
    if (s.values.length !== labels.length) fail('LENGTH_MISMATCH', p + '.values 长度必须与 labels 一致（' + labels.length + '）', '每组 2–12 个点，每个标签对应一个值。');
    const values = s.values.map((v, j) => {
      if (v === null) return null;
      if (typeof v !== 'number' || !Number.isFinite(v) || Math.abs(v) > 1e12) fail('INVALID_NUMBER', p + '.values[' + j + '] 必须是有限数值或 null', '不要传数字字符串、NaN 或 Infinity；缺数据用 null。');
      return v === 0 ? 0 : v;
    });
    return { name, values };
  });
  if (!series.some((s) => s.values.some((v) => v !== null))) fail('NO_DATA', '所有数据点都是 null', '至少提供一个真实数值；没有数据就不要画数据图。');
  let source = '';
  if (raw.source !== undefined && raw.source !== null) source = cleanText(raw.source, 'spec.source', LIMITS.source, { required: false });
  return { ...base, unit, labels, series, source };
}

export function validateVisualSpec(raw) {
  if (!isPlain(raw)) fail('INVALID_SPEC', 'spec 必须是 JSON 对象', '按工具说明传入 {version:1,kind,title,...}，不要传字符串或数组。');
  let bytes = 0;
  try { bytes = Buffer.byteLength(JSON.stringify(raw), 'utf8'); } catch { fail('INVALID_SPEC', 'spec 无法序列化为 JSON'); }
  if (bytes > MAX_SPEC_BYTES) fail('SPEC_TOO_LARGE', 'spec 超过 16 KiB（' + bytes + ' 字节）', '删减文字或拆成两张图。');
  allowKeys(raw, ['version', 'kind', 'title', 'note', 'nodes', 'edges', 'root', 'columns', 'rows', 'events', 'unit', 'labels', 'series', 'source'], 'spec');
  if (raw.version !== 1) fail('INVALID_VERSION', 'spec.version 必须为 1');
  if (typeof raw.kind !== 'string' || !VISUAL_KINDS.includes(raw.kind)) fail('UNKNOWN_KIND', '未知图形类型：' + String(raw.kind).slice(0, 30), '可用 kind：' + VISUAL_KINDS.join(', '));
  const title = cleanText(raw.title, 'spec.title', LIMITS.title);
  const note = raw.note === undefined || raw.note === null ? '' : cleanText(raw.note, 'spec.note', LIMITS.note, { required: false });
  const base = { version: 1, kind: raw.kind, title };
  if (note) base.note = note;
  if (raw.kind === 'flow') return normalizeFlow(raw, base);
  if (raw.kind === 'tree') return normalizeTree(raw, base);
  if (raw.kind === 'compare') return normalizeCompare(raw, base);
  if (raw.kind === 'timeline') return normalizeTimeline(raw, base);
  return normalizeChart(raw, base, raw.kind);
}

const PRESENTATION_LAYOUTS = Object.freeze({
  flow: ['auto', 'vertical', 'two-column'],
  tree: ['auto', 'vertical', 'two-column'],
  compare: ['auto', 'two-column', 'stacked'],
  timeline: ['auto', 'vertical'],
  bar: ['auto'], line: ['auto'],
});
const FONT_PRESETS = Object.freeze({ normal: 1, large: 1.15, xlarge: 1.25 });

/** 把模型给的版式意图收敛成受控枚举；不含颜色/CSS/尺寸像素等任意值。 */
export function normalizePresentation(kind, override = {}, base = null) {
  const allowedLayouts = PRESENTATION_LAYOUTS[kind] || ['auto'];
  const out = { layout: 'auto', fontScale: 1 };
  if (base && typeof base === 'object') {
    if (allowedLayouts.includes(base.layout)) out.layout = base.layout;
    if (typeof base.fontScale === 'number' && Number.isFinite(base.fontScale) && base.fontScale >= 0.85 && base.fontScale <= 1.25) out.fontScale = base.fontScale;
  }
  if (override === undefined || override === null) return out;
  if (!isPlain(override)) fail('INVALID_PRESENTATION', 'presentation 必须是对象', '例如 presentation:{layout:"two-column",fontScale:1.15}。');
  allowKeys(override, ['layout', 'fontScale', 'fontSize'], 'presentation');
  if (override.layout !== undefined && override.layout !== null) {
    if (typeof override.layout !== 'string' || !allowedLayouts.includes(override.layout)) fail('INVALID_PRESENTATION', '不支持的版式：' + String(override.layout).slice(0, 30), '此图可用 layout：' + allowedLayouts.join(', '));
    out.layout = override.layout;
  } else if (override.layout === null) out.layout = 'auto';
  let a = null, b = null;
  if (override.fontSize !== undefined && override.fontSize !== null) {
    if (typeof override.fontSize === 'number') a = override.fontSize;
    else if (typeof override.fontSize === 'string' && Object.prototype.hasOwnProperty.call(FONT_PRESETS, override.fontSize)) a = FONT_PRESETS[override.fontSize];
    else fail('INVALID_SCALE', 'fontSize 只支持 normal/large/xlarge 或 0.85–1.25 的数字', '例如 fontSize:"large" 或 fontScale:1.15。');
  }
  if (override.fontScale !== undefined && override.fontScale !== null) {
    if (typeof override.fontScale !== 'number' || !Number.isFinite(override.fontScale)) fail('INVALID_SCALE', 'fontScale 必须是数字');
    b = override.fontScale;
  }
  if (a !== null && b !== null && Math.abs(a - b) > 1e-9) fail('INVALID_PRESENTATION', 'fontScale 与 fontSize 冲突', '只传其中一个即可。');
  const scale = a !== null ? a : b;
  if (scale !== null) {
    if (scale < 0.85 || scale > 1.25) fail('INVALID_SCALE', 'fontScale 须在 0.85–1.25 之间', '想更大用 1.15 或 1.25。');
    out.fontScale = Math.round(scale * 100) / 100;
  }
  return out;
}

/** 从工具 args 提取版式覆盖（args.presentation 对象与顶层 layout/fontScale/fontSize 等价，顶层优先）。 */
export function presentationOverrideFromArgs(args = {}) {
  const top = {};
  for (const k of ['layout', 'fontScale', 'fontSize']) if (args[k] !== undefined) top[k] = args[k];
  if (args.presentation === undefined || args.presentation === null) return top;
  if (!isPlain(args.presentation)) fail('INVALID_PRESENTATION', 'presentation 必须是对象', '例如 presentation:{layout:"two-column"}。');
  return { ...args.presentation, ...top };
}

export function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(stableStringify).join(',') + ']';
  const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + stableStringify(value[k])).join(',') + '}';
}
