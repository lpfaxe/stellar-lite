// QQ 可视化布局：先量文字再排坐标，输出受控绘图指令与可自动审计的文字框/连线。
import { VisualError } from './errors.js';
import { graphemes, graphemeLength } from './spec.js';
import { measureInlineMath } from './math.js';

export const VISUAL_WIDTH = 1080;
export const MARGIN = 60;
export const CONTENT_W = VISUAL_WIDTH - MARGIN * 2;
export const BOTTOM_PAD = 56;
export const MAX_VISUAL_HEIGHT = 1920;
export const COLORS = Object.freeze({
  bg: '#FAF8F4', ink: '#1F2937', muted: '#475569', faint: '#64748B',
  teal: '#0F766E', orange: '#C2410C', tealSoft: '#E7F4F1', orangeSoft: '#FDEEE2',
  white: '#FFFFFF', line: '#CBD5E1', grid: '#E2E8F0', border: '#D9D4CA',
  darkInk: '#111827', rust: '#9A3412', cardLine: '#D8D2C6',
});

const NO_START = new Set(Array.from('，。！？；：、）》」』】…—·％%.,!?;:)]}'));
const NO_END = new Set(Array.from('（《「『【([{'));

function fmt(n) {
  const v = Math.round(Number(n) * 100) / 100;
  return (Object.is(v, -0) ? 0 : v).toString();
}

/** 保守字宽估算（单位 em）：CJK/全角按 1em，ASCII 按较宽一侧估算，保证不溢出卡片。 */
export function charWidthEm(ch) {
  const cp = ch.codePointAt(0) || 0;
  if (cp >= 0x2E80 || (cp >= 0x3000 && cp <= 0x303F) || (cp >= 0xFF00 && cp <= 0xFFEF)) return 1;
  if (ch === ' ') return 0.32;
  if ('ilI.,:;!|'.includes(ch)) return 0.32;
  if ('\'\"\u0060'.includes(ch)) return 0.34;
  if ('fjrt()[]{}'.includes(ch)) return 0.42;
  if ('mwMW'.includes(ch)) return 0.88;
  if (/[A-Z]/.test(ch)) return 0.72;
  if (/[0-9]/.test(ch)) return 0.62;
  if (/[a-z]/.test(ch)) return 0.58;
  if ('-–—−+=<>~^%#@&*?/\\_'.includes(ch)) return 0.66;
  if (cp >= 0x2000 && cp <= 0x2BFF) return 0.86;
  return 0.72;
}

export function plainMeasureText(text, fontSize, weight = 400) {
  let em = 0;
  for (const g of graphemes(String(text ?? ''))) {
    for (const ch of g) em += charWidthEm(ch);
  }
  return em * fontSize * (Number(weight) >= 600 ? 1.02 : 1);
}

export function measureText(text, fontSize, weight = 400) {
  const s = String(text ?? '');
  if (s.includes('$')) return measureInlineMath(s, fontSize, weight, plainMeasureText);
  return plainMeasureText(s, fontSize, weight);
}

/** 按实际字素换行：中文逐字可断、英文单词尽量不拆、标点避头尾；返回 overflow，绝不悄悄截断。 */
export function wrapText(text, maxWidth, fontSize, { weight = 400, maxLines = 100 } = {}) {
  const source = String(text ?? '').replace(/\s+/gu, ' ').trim();
  if (!source) return { lines: [''], width: 0, overflow: false };
  const lines = [];
  let cur = '';
  let pendingSpace = false;
  const width = (s) => measureText(s, fontSize, weight);
  const add = (token, allowOverflow = false) => {
    const sep = cur && pendingSpace ? ' ' : '';
    const cand = cur + sep + token;
    if (width(cand) <= maxWidth || (allowOverflow && !cur)) {
      cur = cand; pendingSpace = false; return true;
    }
    return false;
  };
  for (const tok of tokenizeForWrap(source)) {
    if (tok === ' ') { if (cur) pendingSpace = true; continue; }
    if (add(tok)) continue;
    if (tok.length >= 2 && tok.startsWith('$') && tok.endsWith('$')) {
      if (width(tok) > maxWidth) throw new VisualError('MATH_TOO_WIDE', '数学公式在最小字号下仍比这一行更宽', '把公式拆成更短的部分，或拆成多个节点/多行。');
      if (cur) { lines.push(cur.trimEnd()); cur = ''; pendingSpace = false; }
      cur = tok; pendingSpace = false; continue;
    }
    if (width(tok) > maxWidth) {
      for (const g of graphemes(tok)) {
        if (add(g)) continue;
        if (!cur) { cur = g; pendingSpace = false; continue; }
        if (NO_START.has(g)) {
          const arr = graphemes(cur);
          if (arr.length > 1) { const last = arr.pop(); lines.push(arr.join('').trimEnd()); cur = last + g; }
          else cur += g;
          pendingSpace = false;
        } else {
          const arr = graphemes(cur);
          let carry = '';
          if (arr.length > 1 && NO_END.has(arr[arr.length - 1])) carry = arr.pop();
          lines.push(arr.join('').trimEnd());
          cur = carry + g; pendingSpace = false;
        }
      }
      continue;
    }
    if (!cur) { cur = tok; pendingSpace = false; continue; }
    if (NO_START.has(tok)) {
      const arr = graphemes(cur);
      if (arr.length > 1) { const last = arr.pop(); lines.push(arr.join('').trimEnd()); cur = last + tok; }
      else cur += tok;
      pendingSpace = false;
      continue;
    }
    const arr = graphemes(cur);
    let carry = '';
    if (arr.length && NO_END.has(arr[arr.length - 1])) carry = arr.pop();
    const head = arr.join('').trimEnd();
    if (head) lines.push(head);
    cur = carry + tok;
    pendingSpace = false;
  }
  if (cur.trim()) lines.push(cur.trimEnd());
  if (!lines.length) lines.push('');
  const w = Math.max(...lines.map((l) => width(l)));
  return { lines, width: w, overflow: lines.length > maxLines };
}

function tokenizeForWrap(source) {
  const out = [];
  const pushPlain = (part) => {
    let word = '';
    const flush = () => { if (word) { out.push(word); word = ''; } };
    for (const g of graphemes(part)) {
      if (/^[A-Za-z0-9]$/.test(g)) { word += g; continue; }
      flush(); out.push(g);
    }
    flush();
  };
  for (const part of String(source).split(/(\$[^$]*\$)/g)) {
    if (!part) continue;
    if (part.length >= 2 && part.startsWith('$') && part.endsWith('$')) out.push(part);
    else pushPlain(part);
  }
  return out;
}

function roundRectPath(x, y, w, h, rx) {
  const r = Math.max(0, Math.min(rx, w / 2, h / 2));
  if (!r) return 'M ' + fmt(x) + ' ' + fmt(y) + ' H ' + fmt(x + w) + ' V ' + fmt(y + h) + ' H ' + fmt(x) + ' Z';
  return 'M ' + fmt(x + r) + ' ' + fmt(y) + ' H ' + fmt(x + w - r) + ' Q ' + fmt(x + w) + ' ' + fmt(y) + ' ' + fmt(x + w) + ' ' + fmt(y + r)
    + ' V ' + fmt(y + h - r) + ' Q ' + fmt(x + w) + ' ' + fmt(y + h) + ' ' + fmt(x + w - r) + ' ' + fmt(y + h)
    + ' H ' + fmt(x + r) + ' Q ' + fmt(x) + ' ' + fmt(y + h) + ' ' + fmt(x) + ' ' + fmt(y + h - r)
    + ' V ' + fmt(y + r) + ' Q ' + fmt(x) + ' ' + fmt(y) + ' ' + fmt(x + r) + ' ' + fmt(y) + ' Z';
}

export class Scene {
  constructor(width = VISUAL_WIDTH) {
    this.width = width;
    this.height = 0;
    this.items = [];
    this.textBoxes = [];
    this.edges = [];
    this.legend = [];
    this.warnings = [];
    this.meta = {};
  }
  rect(x, y, w, h, { rx = 0, fill = COLORS.white, stroke = 'none', strokeWidth = 0, dash = '', opacity = 1 } = {}) {
    this.items.push({ type: 'rect', x, y, w, h, rx, fill, stroke, strokeWidth, dash, opacity });
  }
  circle(cx, cy, r, { fill = COLORS.teal, stroke = 'none', strokeWidth = 0 } = {}) {
    this.items.push({ type: 'circle', cx, cy, r, fill, stroke, strokeWidth });
  }
  line(x1, y1, x2, y2, { stroke = COLORS.line, strokeWidth = 2, dash = '' } = {}) {
    this.items.push({ type: 'line', x1, y1, x2, y2, stroke, strokeWidth, dash });
  }
  textLines({ x, y, lines, size, lineHeight = Math.round(size * 1.4), color = COLORS.ink, weight = 400, anchor = 'start' }) {
    this.items.push({ type: 'text', x, y, lines, size, lineHeight, color, weight, anchor });
  }
  registerBox(id, x, y, w, h, text, role = 'text') {
    this.textBoxes.push({ id, x: Number(x), y: Number(y), w: Math.max(1, Number(w)), h: Math.max(1, Number(h)), text: String(text ?? ''), role });
  }
  textAuto(id, { x, y, lines, size, lineHeight = Math.round(size * 1.4), color = COLORS.ink, weight = 400, anchor = 'start', role = 'text', register = true }) {
    const w = Math.max(1, Math.max(...lines.map((l) => measureText(l, size, weight))));
    const h = lines.length * lineHeight;
    this.textLines({ x, y, lines, size, lineHeight, color, weight, anchor });
    if (register) {
      const bx = anchor === 'middle' ? x - w / 2 : anchor === 'end' ? x - w : x;
      this.registerBox(id, bx, y, w, h, lines.join(' '), role);
    }
    return { x, y, w, h };
  }
  boxText(id, { x, y, w, h, lines, size, lineHeight = Math.round(size * 1.4), color = COLORS.ink, weight = 400, align = 'left', padX = 0, padY = 0, role = 'text', text }) {
    const tx = align === 'center' ? x + w / 2 : align === 'right' ? x + w - padX : x + padX;
    const anchor = align === 'center' ? 'middle' : align === 'right' ? 'end' : 'start';
    this.textLines({ x: tx, y: y + padY, lines, size, lineHeight, color, weight, anchor });
    this.registerBox(id, x, y, w, h, text === undefined ? lines.join(' ') : text, role);
    return { x, y, w, h };
  }
  addArrow(points, color, id) {
    const d = 'M ' + points.map((p) => fmt(p.x) + ' ' + fmt(p.y)).join(' L ');
    this.items.push({ type: 'path', d, stroke: color, strokeWidth: 4, fill: 'none', lineJoin: 'round' });
    if (points.length >= 2) {
      const b = points[points.length - 1];
      const a = points[points.length - 2];
      const dx = b.x - a.x, dy = b.y - a.y;
      const len = Math.hypot(dx, dy) || 1;
      const ux = dx / len, uy = dy / len;
      const tip = { x: b.x, y: b.y };
      const bx = b.x - ux * 15, by = b.y - uy * 15;
      const px = -uy * 8, py = ux * 8;
      this.items.push({ type: 'polygon', points: [tip, { x: bx + px, y: by + py }, { x: bx - px, y: by - py }], fill: color });
    }
    this.edges.push({ id, segments: points.slice(1).map((p, i) => ({ x1: points[i].x, y1: points[i].y, x2: p.x, y2: p.y })), labelBoxId: null });
  }
  finalize(spec, presentation, bodySize) {
    this.height = Math.ceil(this.meta.bottom + BOTTOM_PAD);
    return {
      width: this.width, height: this.height, kind: spec.kind, bodySize, presentation,
      items: this.items, textBoxes: this.textBoxes, edges: this.edges, legend: this.legend,
      warnings: this.warnings, meta: this.meta,
    };
  }
}

function addHeader(scene, spec, scale) {
  const contentW = CONTENT_W;
  const titleSize = scale >= 1.1 ? 60 : 56;
  const titleLH = Math.round(titleSize * 1.22);
  const tr = wrapText(spec.title, contentW, titleSize, { weight: 700, maxLines: 3 });
  if (tr.overflow) throw new VisualError('TOO_DENSE', '标题在最小高度内放不下', '标题压到 30 个字素内，或拆成两张图。');
  const titleTop = 56;
  scene.textAuto('title', { x: MARGIN, y: titleTop, lines: tr.lines, size: titleSize, lineHeight: titleLH, color: COLORS.darkInk, weight: 700, role: 'title' });
  let y = titleTop + tr.lines.length * titleLH + 8;
  scene.rect(MARGIN, y, 96, 8, { rx: 4, fill: COLORS.teal });
  y += 8;
  if (spec.note) {
    y += 26;
    const noteSize = scale >= 1.1 ? 44 : 38;
    const noteLH = Math.round(noteSize * 1.4);
    const padX = 28, padY = 20;
    const nr = wrapText(spec.note, contentW - 2 * padX - 14, noteSize, { maxLines: 4 });
    if (nr.overflow) throw new VisualError('TOO_DENSE', '备注在最小高度内放不下', '把备注压到 64 个字素内，或拆到正文/下一张图。');
    const cardH = nr.lines.length * noteLH + 2 * padY;
    scene.rect(MARGIN, y, contentW, cardH, { rx: 18, fill: COLORS.tealSoft });
    scene.rect(MARGIN, y, 8, cardH, { rx: 4, fill: COLORS.teal });
    scene.boxText('note', { x: MARGIN + padX + 4, y: y + padY, w: contentW - 2 * padX - 12, h: nr.lines.length * noteLH, lines: nr.lines, size: noteSize, lineHeight: noteLH, color: '#334155', padX: 0, padY: 0, role: 'note' });
    y += cardH;
  }
  return y + 36;
}

// ===================== flow =====================
function layoutFlow(scene, spec, scale, bodySize, layoutMode) {
  const contentW = CONTENT_W;
  const nodes = spec.nodes, edges = spec.edges;
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const incoming = new Map(nodes.map((n) => [n.id, []]));
  const outgoing = new Map(nodes.map((n) => [n.id, []]));
  const indeg = new Map(nodes.map((n) => [n.id, 0]));
  for (const e of edges) { outgoing.get(e.from).push(e); incoming.get(e.to).push(e.from); indeg.set(e.to, indeg.get(e.to) + 1); }
  const topo = [];
  {
    const d = new Map(indeg); const q = nodes.filter((n) => d.get(n.id) === 0).map((n) => n.id);
    while (q.length) { const u = q.shift(); topo.push(u); for (const e of outgoing.get(u)) { const v = e.to; d.set(v, d.get(v) - 1); if (d.get(v) === 0) q.push(v); } }
  }
  if (topo.length !== nodes.length) throw new VisualError('CYCLE', '流程图存在环');
  const level = new Map(nodes.map((n) => [n.id, 0]));
  for (const u of topo) for (const e of outgoing.get(u)) level.set(e.to, Math.max(level.get(e.to), level.get(u) + 1));
  const byLevel = new Map();
  for (const n of nodes) { const lv = level.get(n.id); if (!byLevel.has(lv)) byLevel.set(lv, []); byLevel.get(lv).push(n.id); }
  // 每层最多两列；同层超过 2 个则按输入顺序每两个一组拆成多个 band（例如 1 父 3 子）。
  const rawBands = [];
  for (const lv of [...byLevel.keys()].sort((a, b) => a - b)) {
    const ids = byLevel.get(lv);
    if (ids.length <= 2) rawBands.push({ ids, level: lv });
    else for (let i = 0; i < ids.length; i += 2) rawBands.push({ ids: ids.slice(i, i + 2), level: lv });
  }
  const bandOf = new Map();
  rawBands.forEach((b, i) => b.ids.forEach((id) => bandOf.set(id, i)));
  const spans = edges.map((e) => Math.abs(bandOf.get(e.to) - bandOf.get(e.from)));
  const needsGutter = spans.some((d) => d > 1);
  const gutterW = needsGutter ? 52 : 0;
  const areaW = contentW - gutterW;
  const colGap = 56;
  const colW = Math.floor((areaW - colGap) / 2);
  const areaRight = MARGIN + areaW;
  const gutterX = areaRight + Math.round(gutterW / 2);
  const innerPadX = 24, padY = 20;
  const lineH = Math.round(bodySize * 1.4);
  const labelSize = Math.max(36, bodySize - 4);
  const labelLH = Math.round(labelSize * 1.25);
  const labelPadX = 14, labelPadY = 10;

  const geo = new Map();
  for (const band of rawBands) {
    const two = band.ids.length === 2;
    for (let ci = 0; ci < band.ids.length; ci += 1) {
      const id = band.ids[ci];
      const node = byId.get(id);
      let centerX, maxInner, boxW;
      if (two) {
        centerX = MARGIN + ci * (colW + colGap) + colW / 2;
        maxInner = colW - 2 * innerPadX;
        boxW = colW;
      } else {
        centerX = MARGIN + areaW / 2;
        maxInner = areaW - 2 * innerPadX;
        boxW = null;
      }
      const wr = wrapText(node.text, maxInner, bodySize);
      const maxLineW = Math.max(...wr.lines.map((l) => measureText(l, bodySize, 400)));
      if (!two) { boxW = Math.min(areaW, Math.max(300, Math.ceil(maxLineW + 2 * innerPadX))); }
      const h = wr.lines.length * lineH + 2 * padY;
      geo.set(id, { id, text: node.text, lines: wr.lines, centerX, x: centerX - boxW / 2, y: 0, w: boxW, h, colorKey: 'teal' });
    }
  }
  // 分支配色：根 teal；双列左 teal 右 orange；单列继承首个父节点配色。
  const accent = new Map();
  nodes.filter((n) => indeg.get(n.id) === 0).forEach((n, i) => accent.set(n.id, i === 0 ? 'teal' : 'orange'));
  for (const band of rawBands) {
    for (let ci = 0; ci < band.ids.length; ci += 1) {
      const id = band.ids[ci];
      if (accent.has(id)) continue;
      if (band.ids.length === 2) accent.set(id, ci === 0 ? 'teal' : 'orange');
      else { const pa = incoming.get(id).map((u) => accent.get(u)).find(Boolean); accent.set(id, pa || 'teal'); }
    }
  }
  for (const [id, g] of geo) g.colorKey = accent.get(id) || 'teal';

  // 边标签预排版（最多 2 行，宽度 300），确定每条边占用的 lane 高度。
  const edgeMeta = edges.map((e, i) => {
    if (!e.label) return null;
    const wr = wrapText(e.label, 300, labelSize, { weight: 600, maxLines: 2 });
    if (wr.overflow) throw new VisualError('TOO_DENSE', '连线标签太长：' + e.label, '把连线标签压到约 10 个汉字以内，或移到节点/备注里。');
    const pillW = Math.ceil(Math.max(...wr.lines.map((l) => measureText(l, labelSize, 600))) + 2 * labelPadX);
    const pillH = wr.lines.length * labelLH + 2 * labelPadY;
    return { lines: wr.lines, pillW, pillH };
  });
  const gapCount = rawBands.length - 1;
  const gapTasks = Array.from({ length: gapCount }, () => []);
  edges.forEach((e, i) => {
    const a = bandOf.get(e.from), c = bandOf.get(e.to);
    const meta = edgeMeta[i];
    if (c === a + 1) {
      gapTasks[a].push({ edgeIndex: i, kind: 'normal', labelHere: Boolean(meta), laneH: meta ? Math.max(72, 32 + meta.pillH) : 30 });
    } else {
      gapTasks[a].push({ edgeIndex: i, kind: 'skipStart', labelHere: false, laneH: 30 });
      gapTasks[c - 1].push({ edgeIndex: i, kind: 'skipEnd', labelHere: Boolean(meta), laneH: meta ? Math.max(72, 32 + meta.pillH) : 30 });
    }
  });
  const gapPlans = gapTasks.map((tasks) => {
    const total = tasks.reduce((s, t) => s + t.laneH, 0);
    return { tasks, total, gapH: Math.max(72, total + 24) };
  });
  let y = scene.meta.contentTop;
  rawBands.forEach((band, bi) => {
    const bandH = Math.max(...band.ids.map((id) => geo.get(id).h));
    band.top = y; band.height = bandH; band.bottom = y + bandH;
    for (const id of band.ids) { const g = geo.get(id); g.y = y + (bandH - g.h) / 2; }
    y += bandH;
    if (bi < gapCount) {
      const plan = gapPlans[bi];
      const extra = plan.gapH - (plan.total + 24);
      let cursor = y + 12 + extra / 2;
      for (const task of plan.tasks) {
        task.lineY = cursor + (task.labelHere ? 12 : 15);
        task.top = cursor;
        cursor += task.laneH;
      }
      y += plan.gapH;
    }
  });
  // 记录每条边的 lane
  const edgeLanes = edges.map(() => ({}));
  for (const plan of gapPlans) for (const t of plan.tasks) {
    if (t.kind === 'normal') edgeLanes[t.edgeIndex].normal = t;
    else if (t.kind === 'skipStart') edgeLanes[t.edgeIndex].start = t;
    else edgeLanes[t.edgeIndex].end = t;
  }

  // 先画边与箭头（放数组前部，之后节点压住端点），再画节点与标签。
  const labelJobs = [];
  edges.forEach((e, i) => {
    const pg = geo.get(e.from), cg = geo.get(e.to);
    const a = bandOf.get(e.from), c = bandOf.get(e.to);
    const meta = edgeMeta[i];
    let points, laneY, comesFromRight;
    if (c === a + 1) {
      const lane = edgeLanes[i].normal;
      const pBottom = pg.y + pg.h;
      const cTop = cg.y;
      laneY = lane.lineY;
      if (Math.abs(pg.centerX - cg.centerX) < 0.5) points = [{ x: pg.centerX, y: pBottom }, { x: cg.centerX, y: cTop }];
      else points = [{ x: pg.centerX, y: pBottom }, { x: pg.centerX, y: laneY }, { x: cg.centerX, y: laneY }, { x: cg.centerX, y: cTop }];
      comesFromRight = pg.centerX > cg.centerX;
    } else {
      const startLane = edgeLanes[i].start, endLane = edgeLanes[i].end;
      const pBottom = pg.y + pg.h;
      const cTop = cg.y;
      laneY = endLane.lineY;
      points = [
        { x: pg.centerX, y: pBottom }, { x: pg.centerX, y: startLane.lineY },
        { x: gutterX, y: startLane.lineY }, { x: gutterX, y: endLane.lineY },
        { x: cg.centerX, y: endLane.lineY }, { x: cg.centerX, y: cTop },
      ];
      comesFromRight = true;
    }
    const color = COLORS[accent.get(e.to) || 'teal'];
    scene.addArrow(points, color, 'flow-edge-' + i);
    if (meta) labelJobs.push({ edgeIndex: i, meta, child: cg, parentX: c === a + 1 ? pg.centerX : gutterX, comesFromRight, laneY, color });
  });

  for (const band of rawBands) for (const id of band.ids) {
    const g = geo.get(id);
    const col = COLORS[g.colorKey];
    const soft = g.colorKey === 'orange' ? COLORS.orangeSoft : COLORS.tealSoft;
    const isRoot = indeg.get(id) === 0;
    if (isRoot) {
      scene.rect(g.x, g.y, g.w, g.h, { rx: 22, fill: col, stroke: col, strokeWidth: 3 });
      scene.boxText('flow-node-' + id, { x: g.x, y: g.y, w: g.w, h: g.h, lines: g.lines, size: bodySize, lineHeight: lineH, color: COLORS.white, weight: 700, align: 'center', padY: padY, role: 'node' });
    } else {
      scene.rect(g.x, g.y, g.w, g.h, { rx: 22, fill: COLORS.white, stroke: col, strokeWidth: 3 });
      scene.rect(g.x, g.y + 16, 7, Math.max(12, g.h - 32), { rx: 3.5, fill: soft });
      scene.boxText('flow-node-' + id, { x: g.x, y: g.y, w: g.w, h: g.h, lines: g.lines, size: bodySize, lineHeight: lineH, color: COLORS.ink, weight: 500, align: 'center', padY: padY, role: 'node' });
    }
  }

  for (const job of labelJobs) {
    const { meta, child, parentX, comesFromRight, laneY, color } = job;
    const edgeIdx = job.edgeIndex;
    const label = edges[edgeIdx].label;
    const cx = child.centerX;
    const pillTop = laneY + 8;
    const pillW = meta.pillW, pillH = meta.pillH;
    const rightSpace = (MARGIN + contentW - 4) - (cx + 16);
    const leftSpace = (cx - 16) - (MARGIN + 4);
    let px = null, placedSide = false;
    const tryRight = () => { if (rightSpace >= pillW) { px = cx + 16; placedSide = true; return true; } return false; };
    const tryLeft = () => { if (leftSpace >= pillW) { px = cx - 16 - pillW; placedSide = true; return true; } return false; };
    if (Math.abs(parentX - cx) < 0.5) {
      if (!tryRight()) tryLeft();
    } else if (comesFromRight) {
      if (!tryLeft()) tryRight();
    } else {
      if (!tryRight()) tryLeft();
    }
    if (!placedSide) {
      // 放在水平连线下方、两端竖线之间，避免箭头穿字。
      const lo = Math.min(parentX, cx), hi = Math.max(parentX, cx);
      if (hi - lo >= pillW + 28) { px = (lo + hi) / 2 - pillW / 2; placedSide = true; }
    }
    if (!placedSide) throw new VisualError('TOO_DENSE', '连线标签「' + label + '」无处安放', '缩短连线标签，或把说明写进节点、备注。');
    px = Math.max(MARGIN + 2, Math.min(MARGIN + contentW - 2 - pillW, px));
    const fill = color === COLORS.orange ? COLORS.orangeSoft : COLORS.tealSoft;
    scene.rect(px, pillTop, pillW, pillH, { rx: 14, fill, stroke: color, strokeWidth: 2 });
    scene.boxText('flow-edge-label-' + edgeIdx, { x: px, y: pillTop, w: pillW, h: pillH, lines: meta.lines, size: labelSize, lineHeight: labelLH, color: COLORS.ink, weight: 600, align: 'center', padX: labelPadX, padY: labelPadY, role: 'edge-label' });
    const edge = scene.edges.find((ed) => ed.id === 'flow-edge-' + edgeIdx);
    if (edge) edge.labelBoxId = 'flow-edge-label-' + edgeIdx;
  }
  scene.meta.bottom = y;
  return [];
}

// ===================== tree =====================
function layoutTree(scene, spec, scale, bodySize, layoutMode) {
  const root = spec.root;
  const twoCol = layoutMode === 'two-column';
  const contentW = CONTENT_W;
  let y = scene.meta.contentTop;
  // root 大卡
  const rootPadX = 32, rootPadY = 24, rootLH = Math.round(bodySize * 1.4);
  const rootSize = bodySize + 4;
  const rr = wrapText(root.text, contentW - 2 * rootPadX, rootSize, { weight: 700 });
  const rootH = rr.lines.length * rootLH + 2 * rootPadY;
  scene.rect(MARGIN, y, contentW, rootH, { rx: 24, fill: COLORS.teal, stroke: COLORS.teal, strokeWidth: 3 });
  scene.boxText('tree-root', { x: MARGIN, y, w: contentW, h: rootH, lines: rr.lines, size: rootSize, lineHeight: rootLH, color: COLORS.white, weight: 700, align: 'center', padY: rootPadY, role: 'node' });
  y += rootH + 26;
  const groups = root.children || [];
  if (!groups.length) { scene.meta.bottom = y - 26; return []; }

  const colGap = 24;
  const groupW = twoCol ? Math.floor((contentW - colGap) / 2) : contentW;
  const padX = 24, padY = 22;
  const headingSize = Math.max(36, bodySize);
  const headingLH = Math.round(headingSize * 1.32);
  const rowLH = Math.round(bodySize * 1.4);
  const descPadY = 9;

  const descLists = groups.map((g, gi) => {
    const rows = [];
    let idx = 0;
    const walk = (node, depth) => {
      idx += 1;
      rows.push({ id: 'tree-' + gi + '-' + idx, text: node.text, depth });
      for (const c of node.children || []) walk(c, depth + 1);
    };
    for (const c of g.children || []) walk(c, 1);
    return rows;
  });
  const groupInfo = groups.map((g, gi) => {
    const accent = gi % 2 === 0 ? COLORS.teal : COLORS.orange;
    const soft = gi % 2 === 0 ? COLORS.tealSoft : COLORS.orangeSoft;
    const hw = groupW - 2 * padX - 6;
    const hr = wrapText(g.text, hw, headingSize, { weight: 700 });
    const headerH = hr.lines.length * headingLH + 2 * 18;
    const innerRight = groupW - padX;
    const rows = [];
    let rowsH = 0;
    for (const row of descLists[gi]) {
      const extra = (row.depth - 1) * 28;
      const bulletX = padX + 14 + extra;
      const textX = bulletX + 28;
      const maxW = Math.max(120, innerRight - textX - 8);
      const wr = wrapText(row.text, maxW, bodySize);
      const lineW = Math.max(...wr.lines.map((l) => measureText(l, bodySize, 400)));
      const rowH = wr.lines.length * rowLH + 2 * descPadY;
      rows.push({ ...row, bulletX, textX, lines: wr.lines, lineW, rowH, top: rowsH });
      rowsH += rowH;
    }
    const rowsTop = 3 + headerH + 6;
    const outerH = rows.length ? rowsTop + rowsH + 10 : 3 + headerH + 8;
    return { gi, accent, soft, hr, headerH, rows, rowsTop, outerH };
  });

  if (!twoCol) {
    for (const info of groupInfo) {
      const x = MARGIN;
      scene.rect(x, y, groupW, info.outerH, { rx: 22, fill: COLORS.white, stroke: info.accent, strokeWidth: 3 });
      scene.rect(x + 3, y + 3, groupW - 6, info.headerH, { rx: 18, fill: info.soft });
      scene.boxText('tree-' + info.gi + '-heading', { x: x + padX + 3, y: y + 3 + 18, w: groupW - 2 * padX - 12, h: info.hr.lines.length * headingLH, lines: info.hr.lines, size: headingSize, lineHeight: headingLH, color: COLORS.ink, weight: 700, padX: 0, padY: 0, role: 'node' });
      for (const row of info.rows) {
        const rowTop = y + info.rowsTop + row.top;
        const dotY = rowTop + descPadY + rowLH / 2;
        scene.circle(x + row.bulletX, dotY, 7, { fill: info.accent });
        scene.line(x + row.bulletX, dotY, x + row.bulletX + 20, dotY, { stroke: info.accent, strokeWidth: 3 });
        scene.boxText(row.id, { x: x + row.textX, y: rowTop + descPadY, w: row.lineW, h: row.lines.length * rowLH, lines: row.lines, size: bodySize, lineHeight: rowLH, color: COLORS.ink, weight: 400, padX: 0, padY: 0, role: 'node' });
      }
      y += info.outerH + 24;
    }
    scene.meta.bottom = y - 24;
    return [];
  }
  // two-column grid rows; row-major.
  for (let i = 0; i < groupInfo.length; i += 2) {
    const row = groupInfo.slice(i, i + 2);
    const rowH = Math.max(...row.map((g) => g.outerH));
    for (let j = 0; j < row.length; j += 1) {
      const info = row[j];
      const x = MARGIN + j * (groupW + colGap);
      scene.rect(x, y, groupW, info.outerH, { rx: 22, fill: COLORS.white, stroke: info.accent, strokeWidth: 3 });
      scene.rect(x + 3, y + 3, groupW - 6, info.headerH, { rx: 18, fill: info.soft });
      scene.boxText('tree-' + info.gi + '-heading', { x: x + padX + 3, y: y + 3 + 18, w: groupW - 2 * padX - 12, h: info.hr.lines.length * headingLH, lines: info.hr.lines, size: headingSize, lineHeight: headingLH, color: COLORS.ink, weight: 700, padX: 0, padY: 0, role: 'node' });
      for (const rowNode of info.rows) {
        const rowTop = y + info.rowsTop + rowNode.top;
        const dotY = rowTop + descPadY + rowLH / 2;
        scene.circle(x + rowNode.bulletX, dotY, 7, { fill: info.accent });
        scene.line(x + rowNode.bulletX, dotY, x + rowNode.bulletX + 20, dotY, { stroke: info.accent, strokeWidth: 3 });
        scene.boxText(rowNode.id, { x: x + rowNode.textX, y: rowTop + descPadY, w: rowNode.lineW, h: rowNode.lines.length * rowLH, lines: rowNode.lines, size: bodySize, lineHeight: rowLH, color: COLORS.ink, weight: 400, padX: 0, padY: 0, role: 'node' });
      }
    }
    y += rowH + 24;
  }
  scene.meta.bottom = y - 24;
  return [];
}

// ===================== compare =====================
function layoutCompare(scene, spec, scale, bodySize, layoutMode) {
  const contentW = CONTENT_W;
  const lineH = Math.round(bodySize * 1.4);
  const colGap = 24;
  const colW = Math.floor((contentW - colGap) / 2);
  const cellPadX = 26, cellPadY = 20;
  const dimSize = Math.max(36, bodySize - 4);
  const dimLH = Math.round(dimSize * 1.36);
  const headPadX = 24, headPadY = 18;
  let mode = layoutMode;
  if (mode === 'auto') {
    let maxLines = 0;
    for (const row of spec.rows) for (const cell of row.cells) {
      const wr = wrapText(cell, colW - 2 * cellPadX, bodySize);
      maxLines = Math.max(maxLines, wr.lines.length);
    }
    mode = maxLines > 2 ? 'stacked' : 'two-column';
  }
  let y = scene.meta.contentTop;
  const accents = [COLORS.teal, COLORS.orange];
  const softs = [COLORS.tealSoft, COLORS.orangeSoft];
  const strokes = ['#88CFC4', '#F1B186'];

  if (mode === 'two-column') {
    // column headers
    const heads = spec.columns.map((name, ci) => {
      const wr = wrapText(name, colW - 2 * headPadX, bodySize, { weight: 700, maxLines: 2 });
      if (wr.overflow) throw new VisualError('TOO_DENSE', '比较对象名称太长', '把列名压到 18 个字素内，或改用上下分组版式。');
      return { lines: wr.lines, h: wr.lines.length * lineH + 2 * headPadY };
    });
    const headH = Math.max(heads[0].h, heads[1].h);
    for (let ci = 0; ci < 2; ci += 1) {
      const x = MARGIN + ci * (colW + colGap);
      scene.rect(x, y, colW, headH, { rx: 20, fill: softs[ci], stroke: accents[ci], strokeWidth: 3 });
      scene.boxText('compare-col-' + ci, { x: x + headPadX, y: y + headPadY, w: colW - 2 * headPadX, h: heads[ci].lines.length * lineH, lines: heads[ci].lines, size: bodySize, lineHeight: lineH, color: COLORS.ink, weight: 700, padX: 0, padY: 0, role: 'column' });
    }
    y += headH + 26;
    spec.rows.forEach((row, ri) => {
      const dr = wrapText(row.label, contentW, dimSize, { weight: 700 });
      scene.textAuto('compare-dim-' + ri, { x: MARGIN, y, lines: dr.lines, size: dimSize, lineHeight: dimLH, color: COLORS.darkInk, weight: 700, role: 'dimension' });
      y += dr.lines.length * dimLH + 10;
      const cells = row.cells.map((text, ci) => {
        const wr = wrapText(text, colW - 2 * cellPadX, bodySize);
        return { lines: wr.lines, h: wr.lines.length * lineH + 2 * cellPadY };
      });
      const cardH = Math.max(cells[0].h, cells[1].h);
      for (let ci = 0; ci < 2; ci += 1) {
        const x = MARGIN + ci * (colW + colGap);
        scene.rect(x, y, colW, cardH, { rx: 20, fill: ci === 0 ? '#F5FBF9' : '#FFFAF4', stroke: strokes[ci], strokeWidth: 3 });
        scene.boxText('compare-' + ri + '-' + ci, { x: x + cellPadX, y: y + cellPadY, w: colW - 2 * cellPadX, h: cells[ci].lines.length * lineH, lines: cells[ci].lines, size: bodySize, lineHeight: lineH, color: COLORS.ink, weight: 400, padX: 0, padY: 0, role: 'cell' });
      }
      y += cardH + 28;
    });
    scene.meta.bottom = y - 28;
    return [];
  }
  // stacked: 每个维度下，两个对象上下分组
  const chipSize = Math.max(36, bodySize - 4);
  const chipLH = Math.round(chipSize * 1.32);
  spec.rows.forEach((row, ri) => {
    const dr = wrapText(row.label, contentW, dimSize, { weight: 700 });
    scene.textAuto('compare-dim-' + ri, { x: MARGIN, y, lines: dr.lines, size: dimSize, lineHeight: dimLH, color: COLORS.darkInk, weight: 700, role: 'dimension' });
    y += dr.lines.length * dimLH + 12;
    for (let ci = 0; ci < 2; ci += 1) {
      const padX = 26, padY = 20;
      const name = spec.columns[ci];
      const chipW = Math.ceil(measureText(name, chipSize, 700) + 28);
      const chipH = chipLH + 14;
      if (chipW > contentW - 2 * padX) throw new VisualError('TOO_DENSE', '比较对象名称太长，放不进标签', '把列名压到 18 个字素内。');
      const wr = wrapText(row.cells[ci], contentW - 2 * padX, bodySize);
      const textH = wr.lines.length * lineH;
      const cardH = padY + chipH + 14 + textH + padY;
      scene.rect(MARGIN, y, contentW, cardH, { rx: 20, fill: ci === 0 ? '#F5FBF9' : '#FFFAF4', stroke: accents[ci], strokeWidth: 3 });
      const chipX = MARGIN + padX;
      scene.rect(chipX, y + padY, chipW, chipH, { rx: 14, fill: accents[ci] });
      scene.boxText('compare-' + ri + '-' + ci + '-chip', { x: chipX, y: y + padY, w: chipW, h: chipH, lines: [name], size: chipSize, lineHeight: chipLH, color: COLORS.white, weight: 700, align: 'center', role: 'column' });
      scene.boxText('compare-' + ri + '-' + ci, { x: MARGIN + padX, y: y + padY + chipH + 14, w: contentW - 2 * padX, h: textH, lines: wr.lines, size: bodySize, lineHeight: lineH, color: COLORS.ink, weight: 400, padX: 0, padY: 0, role: 'cell' });
      y += cardH + 14;
    }
    y += 18;
  });
  scene.meta.bottom = y - 32;
  return [];
}

// ===================== timeline =====================
function layoutTimeline(scene, spec, scale, bodySize, layoutMode) {
  const contentW = CONTENT_W;
  const lineX = MARGIN + 30;
  const cardX = MARGIN + 88;
  const cardW = contentW - 88;
  const padX = 28, padY = 22;
  const timeSize = Math.max(36, bodySize - 4);
  const timeLH = Math.round(timeSize * 1.34);
  const textLH = Math.round(bodySize * 1.4);
  const gap = 24;
  let y = scene.meta.contentTop;
  const cards = [];
  for (let i = 0; i < spec.events.length; i += 1) {
    const ev = spec.events[i];
    const tw = wrapText(ev.time, cardW - 2 * padX, timeSize, { weight: 700 });
    const bw = wrapText(ev.text, cardW - 2 * padX, bodySize);
    const timeH = tw.lines.length * timeLH;
    const textH = bw.lines.length * textLH;
    const cardH = padY + timeH + 10 + textH + padY;
    const dotY = y + padY + timeLH / 2;
    cards.push({ i, y, cardH, dotY, tw, bw, timeH, textH });
    y += cardH + gap;
  }
  const bottom = y - gap;
  // 竖线、圆点、卡片
  const firstDot = cards[0].dotY, lastDot = cards[cards.length - 1].dotY;
  scene.line(lineX, firstDot, lineX, lastDot, { stroke: COLORS.teal, strokeWidth: 5 });
  for (const c of cards) {
    scene.circle(lineX, c.dotY, 11, { fill: COLORS.teal, stroke: COLORS.white, strokeWidth: 4 });
    scene.rect(cardX, c.y, cardW, c.cardH, { rx: 20, fill: COLORS.white, stroke: COLORS.cardLine, strokeWidth: 2 });
    scene.boxText('timeline-time-' + c.i, { x: cardX + padX, y: c.y + padY, w: cardW - 2 * padX, h: c.timeH, lines: c.tw.lines, size: timeSize, lineHeight: timeLH, color: COLORS.orange, weight: 700, padX: 0, padY: 0, role: 'time' });
    scene.boxText('timeline-text-' + c.i, { x: cardX + padX, y: c.y + padY + c.timeH + 10, w: cardW - 2 * padX, h: c.textH, lines: c.bw.lines, size: bodySize, lineHeight: textLH, color: COLORS.ink, weight: 400, padX: 0, padY: 0, role: 'node' });
  }
  scene.meta.bottom = bottom;
  return [];
}

// ===================== charts =====================
function niceStep(range, maxTicks) {
  const raw = range / Math.max(1, maxTicks - 1);
  if (!(raw > 0) || !Number.isFinite(raw)) return 1;
  const mag = Math.pow(10, Math.floor(Math.log10(raw)));
  const norm = raw / mag;
  const mult = norm <= 1 ? 1 : norm <= 2 ? 2 : norm <= 2.5 ? 2.5 : norm <= 5 ? 5 : 10;
  return mult * mag;
}
function decimalsForStep(step) {
  if (!Number.isFinite(step) || step <= 0) return 0;
  let v = step, d = 0;
  while (Math.abs(v - Math.round(v)) > 1e-7 && d < 6) { v *= 10; d += 1; }
  return d;
}
function cleanNum(n) { const r = Math.round(n * 1e12) / 1e12; return Object.is(r, -0) ? 0 : r; }
function makeScale(values, { includeZero = false, maxTicks = 5 } = {}) {
  let lo = Math.min(...values), hi = Math.max(...values);
  if (includeZero) { lo = Math.min(0, lo); hi = Math.max(0, hi); }
  if (lo === hi) {
    if (includeZero) { if (hi === 0) { lo = 0; hi = 1; } }
    else { const pad = Math.abs(lo) * 0.1 || 1; lo -= pad; hi += pad; }
  }
  const span = hi - lo || 1;
  const step = niceStep(span, maxTicks);
  let niceLo = Math.floor(lo / step + 1e-9) * step;
  let niceHi = Math.ceil(hi / step - 1e-9) * step;
  if (includeZero) { if (niceLo > 0) niceLo = 0; if (niceHi < 0) niceHi = 0; }
  if (niceHi === niceLo) niceHi = niceLo + step;
  const ticks = [];
  for (let v = niceLo; v <= niceHi + step * 1e-7; v += step) ticks.push(cleanNum(v));
  if (ticks.length > 8) {
    // 极端情况下减少一些标签，只保留均匀刻度
    const stride = Math.ceil(ticks.length / 6);
    const thinned = ticks.filter((_, i) => i % stride === 0 || i === ticks.length - 1);
    return { lo: niceLo, hi: niceHi, step, ticks: thinned, decimals: decimalsForStep(step) };
  }
  return { lo: niceLo, hi: niceHi, step, ticks, decimals: decimalsForStep(step) };
}
function formatTick(v, decimals) {
  const abs = Math.abs(v);
  if (abs >= 1e7) return v.toExponential(1).replace('e+', 'e');
  let s = v.toFixed(Math.min(6, Math.max(0, decimals)));
  if (s.includes('.')) s = s.replace(/\.?0+$/, '');
  if (s === '-0' || s === '') s = '0';
  return s;
}

function addLegend(scene, series, colors, axisSize, startY) {
  const legendTextLH = Math.round(axisSize * 1.45);
  const swatchW = 34, gap = 12, between = 46;
  const entries = series.map((s, i) => ({ name: s.name, color: colors[i], w: swatchW + gap + Math.ceil(measureText(s.name, axisSize, 600)) }));
  const totalW = entries.reduce((s, e) => s + e.w, 0) + between * (entries.length - 1);
  let y = startY;
  if (totalW <= CONTENT_W) {
    let x = MARGIN;
    for (let i = 0; i < entries.length; i += 1) {
      const e = entries[i];
      if (scene.meta.kind === 'line') {
        scene.line(x, y + legendTextLH / 2, x + swatchW, y + legendTextLH / 2, { stroke: e.color, strokeWidth: 5 });
        scene.circle(x + swatchW / 2, y + legendTextLH / 2, 8, { fill: COLORS.white, stroke: e.color, strokeWidth: 4 });
      } else {
        scene.rect(x, y + legendTextLH / 2 - 13, swatchW, 26, { rx: 5, fill: e.color });
      }
      scene.textAuto('legend-' + i, { x: x + swatchW + gap, y, lines: [e.name], size: axisSize, lineHeight: legendTextLH, color: COLORS.ink, weight: 600, role: 'legend' });
      scene.legend.push({ name: e.name, color: e.color });
      x += e.w + between;
    }
    return y + legendTextLH;
  }
  for (let i = 0; i < entries.length; i += 1) {
    const e = entries[i];
    const x = MARGIN;
    if (scene.meta.kind === 'line') {
      scene.line(x, y + legendTextLH / 2, x + swatchW, y + legendTextLH / 2, { stroke: e.color, strokeWidth: 5 });
      scene.circle(x + swatchW / 2, y + legendTextLH / 2, 8, { fill: COLORS.white, stroke: e.color, strokeWidth: 4 });
    } else {
      scene.rect(x, y + legendTextLH / 2 - 13, swatchW, 26, { rx: 5, fill: e.color });
    }
    scene.textAuto('legend-' + i, { x: x + swatchW + gap, y, lines: [e.name], size: axisSize, lineHeight: legendTextLH, color: COLORS.ink, weight: 600, role: 'legend' });
    scene.legend.push({ name: e.name, color: e.color });
    y += legendTextLH + 4;
  }
  return y - 4;
}

function layoutChart(scene, spec, scale, bodySize, layoutMode) {
  const kind = spec.kind;
  scene.meta.kind = kind;
  const colors = [COLORS.teal, COLORS.orange];
  const axisSize = Math.max(36, bodySize - 4);
  const axisLH = Math.round(axisSize * 1.4);
  const plotH = 480;
  const warnings = [];
  const allValues = spec.series.flatMap((s) => s.values).filter((v) => v !== null);
  if (!spec.source) warnings.push('SAMPLE_DATA'); else warnings.push('SOURCE_UNVERIFIED');
  if (spec.series.some((s) => s.values.some((v) => v === null))) warnings.push('MISSING_VALUES');
  scene.warnings.push(...warnings);

  let y = scene.meta.contentTop;
  y = addLegend(scene, spec.series, colors, axisSize, y);
  y += 22;
  if (spec.unit) {
    scene.textAuto('chart-unit', { x: MARGIN, y, lines: ['单位：' + spec.unit], size: axisSize, lineHeight: axisLH, color: COLORS.muted, weight: 600, role: 'axis' });
    y += axisLH + 8;
  }
  const axisScale = makeScale(allValues, { includeZero: kind === 'bar', maxTicks: 5 });
  const tickLabels = axisScale.ticks.map((v) => formatTick(v, axisScale.decimals));
  const tickMaxW = Math.max(...tickLabels.map((l) => measureText(l, axisSize, 400)));
  const plotLeft = Math.max(MARGIN + tickMaxW + 18, MARGIN + 70);
  const plotRight = MARGIN + CONTENT_W - 4;
  const plotW = plotRight - plotLeft;
  const n = spec.labels.length, m = spec.series.length;
  const slotW = plotW / n;
  const plotTop = y + Math.ceil(axisLH / 2) + 8;
  const plotBottom = plotTop + plotH;
  const yOf = (v) => plotBottom - ((v - axisScale.lo) / (axisScale.hi - axisScale.lo)) * plotH;
  const zeroY = yOf(0);
  scene.meta.axis = { lo: axisScale.lo, hi: axisScale.hi, ticks: [...axisScale.ticks], zeroY, plotTop, plotBottom, plotLeft, plotRight };
  // 图表底板与网格
  scene.rect(plotLeft - 8, plotTop - 6, plotW + 16, plotH + 12, { rx: 18, fill: '#FFFEFB', stroke: '#E9E3D7', strokeWidth: 2 });
  for (let i = 0; i < axisScale.ticks.length; i += 1) {
    const tick = axisScale.ticks[i];
    const ty = yOf(tick);
    const isZero = Math.abs(tick) < 1e-9;
    scene.line(plotLeft, ty, plotRight, ty, { stroke: isZero ? '#64748B' : COLORS.grid, strokeWidth: isZero ? 3 : 2 });
    const tw = measureText(tickLabels[i], axisSize, 400);
    scene.textLines({ x: plotLeft - 14, y: ty - axisLH / 2, lines: [tickLabels[i]], size: axisSize, lineHeight: axisLH, color: COLORS.muted, weight: 400, anchor: 'end' });
    scene.registerBox('chart-ytick-' + i, plotLeft - 14 - tw, ty - axisLH / 2, tw, axisLH, tickLabels[i], 'axis');
  }
  scene.line(plotLeft, plotTop, plotLeft, plotBottom, { stroke: '#94A3B8', strokeWidth: 2 });
  scene.line(plotLeft, plotBottom, plotRight, plotBottom, { stroke: '#94A3B8', strokeWidth: 2 });

  const centers = spec.labels.map((_, i) => plotLeft + (i + 0.5) * slotW);
  let xLabelH = 0;
  // x 轴标签：按每个槽宽先换行，最多 3 行
  const xLabelLines = spec.labels.map((label, i) => {
    const wr = wrapText(label, Math.max(40, slotW - 12), axisSize, { maxLines: 3 });
    if (wr.overflow) throw new VisualError('TOO_DENSE', '横轴标签「' + label + '」太长或太密', '缩短横轴标签，或减少数据点/拆图。');
    return wr;
  });
  const maxXLabelH = Math.max(...xLabelLines.map((wr) => wr.lines.length * axisLH));
  xLabelH = maxXLabelH;
  for (let i = 0; i < n; i += 1) {
    const wr = xLabelLines[i];
    const lineW = Math.max(...wr.lines.map((l) => measureText(l, axisSize, 400)));
    scene.textAuto('chart-xlabel-' + i, { x: centers[i], y: plotBottom + 16, lines: wr.lines, size: axisSize, lineHeight: axisLH, color: COLORS.muted, weight: 400, anchor: 'middle', role: 'axis' });
  }

  if (kind === 'bar') {
    const barRects = [];
    const groupOuter = Math.min(slotW * 0.72, 120);
    const barGap = m > 1 ? 5 : 0;
    const barW = Math.max(3, Math.floor((groupOuter - barGap * (m - 1)) / m));
    const groupW = barW * m + barGap * (m - 1);
    for (let i = 0; i < n; i += 1) {
      const groupStart = centers[i] - groupW / 2;
      for (let si = 0; si < m; si += 1) {
        const v = spec.series[si].values[i];
        if (v === null) continue;
        const vy = yOf(v);
        const top = Math.min(zeroY, vy);
        const h = Math.abs(vy - zeroY);
        if (h < 0.5) continue;
        const x = groupStart + si * (barW + barGap);
        scene.rect(x, top, barW, h, { rx: Math.min(6, barW / 2, h / 2), fill: colors[si] });
        barRects.push({ series: si, index: i, value: v, x, y: top, w: barW, h, negative: v < 0 });
      }
    }
    scene.meta.bars = barRects;
  } else {
    const r = 9;
    const linePoints = [];
    const lineSegments = [];
    for (let si = 0; si < m; si += 1) {
      const vals = spec.series[si].values;
      const pts = vals.map((v, i) => (v === null ? null : { x: centers[i], y: yOf(v) }));
      for (let i = 1; i < n; i += 1) {
        const a = pts[i - 1], b = pts[i];
        if (a && b) { scene.line(a.x, a.y, b.x, b.y, { stroke: colors[si], strokeWidth: 5 }); lineSegments.push({ series: si, from: i - 1, to: i }); }
      }
      for (let i = 0; i < n; i += 1) {
        const p = pts[i];
        if (!p) continue;
        scene.circle(p.x, p.y, r, { fill: COLORS.white, stroke: colors[si], strokeWidth: 5 });
        linePoints.push({ series: si, index: i, x: p.x, y: p.y, value: vals[i] });
      }
    }
    scene.meta.points = linePoints;
    scene.meta.segments = lineSegments;
  }
  // 底部来源/示例标记
  let bottom = plotBottom + 16 + xLabelH + 26;
  const footerSize = Math.max(36, bodySize - 4);
  const footerLH = Math.round(footerSize * 1.38);
  if (!spec.source) {
    const pillText = '示例数据';
    const pillW = Math.ceil(measureText(pillText, footerSize, 700) + 28);
    const pillH = footerLH + 12;
    scene.rect(MARGIN, bottom, pillW, pillH, { rx: 14, fill: COLORS.orange });
    scene.boxText('chart-sample-badge', { x: MARGIN, y: bottom + 6, w: pillW, h: footerLH, lines: [pillText], size: footerSize, lineHeight: footerLH, color: COLORS.white, weight: 700, align: 'center', role: 'footer' });
    const noteX = MARGIN + pillW + 16;
    const noteW = CONTENT_W - pillW - 16;
    const wr = wrapText('数值仅为示例，不代表实测结果', noteW, footerSize, { weight: 600, maxLines: 2 });
    if (wr.overflow) throw new VisualError('TOO_DENSE', '示例数据说明放不下', '放大一点字号或减少内容。');
    scene.boxText('chart-sample-note', { x: noteX, y: bottom + 6, w: noteW, h: wr.lines.length * footerLH, lines: wr.lines, size: footerSize, lineHeight: footerLH, color: COLORS.rust, weight: 600, padX: 0, padY: 0, role: 'footer' });
    bottom += Math.max(pillH, wr.lines.length * footerLH + 12);
  } else {
    const wr = wrapText('来源（未核验）：' + spec.source, CONTENT_W, footerSize, { weight: 400, maxLines: 3 });
    if (wr.overflow) throw new VisualError('TOO_DENSE', '来源说明太长', '把 source 压到 120 个字素内，或放到备注。');
    scene.textAuto('chart-source', { x: MARGIN, y: bottom, lines: wr.lines, size: footerSize, lineHeight: footerLH, color: COLORS.muted, weight: 400, role: 'footer' });
    bottom += wr.lines.length * footerLH;
  }
  scene.meta.bottom = bottom;
  return [];
}

const LAYOUTERS = { flow: layoutFlow, tree: layoutTree, compare: layoutCompare, timeline: layoutTimeline, bar: layoutChart, line: layoutChart };

/** 供 composeVisual / 测试调用：只做排版，不渲染 PNG。 */
export function buildVisualLayout(spec, presentation, { bodySize } = {}) {
  const scale = presentation && typeof presentation.fontScale === 'number' ? presentation.fontScale : 1;
  const size = bodySize || Math.round(42 * scale);
  const scene = new Scene();
  scene.meta = { kind: spec.kind };
  scene.meta.contentTop = addHeader(scene, spec, scale);
  const fn = LAYOUTERS[spec.kind];
  if (!fn) throw new VisualError('UNKNOWN_KIND', '不支持的图形类型：' + spec.kind);
  fn(scene, spec, scale, size, presentation ? presentation.layout : 'auto');
  const layout = scene.finalize(spec, presentation, size);
  if (layout.height > MAX_VISUAL_HEIGHT) {
    throw new VisualError('TOO_DENSE', '内容太多，最小字号下仍超过 1920 像素高（' + layout.height + '）', '精简文字、减少节点/维度/数据点，或拆成两张图。');
  }
  return layout;
}

// ===================== 自动审计 =====================
function rectsOverlap(a, b, tol = 0.5) {
  return a.x < b.x + b.w - tol && b.x < a.x + a.w - tol && a.y < b.y + b.h - tol && b.y < a.y + a.h - tol;
}
function segmentIntersectsRect(seg, box, inset = 2) {
  const x0 = box.x + inset, x1 = box.x + box.w - inset, y0 = box.y + inset, y1 = box.y + box.h - inset;
  if (x1 <= x0 || y1 <= y0) return false;
  let t0 = 0, t1 = 1;
  const dx = seg.x2 - seg.x1, dy = seg.y2 - seg.y1;
  for (const [p, q] of [[-dx, seg.x1 - x0], [dx, x1 - seg.x1], [-dy, seg.y1 - y0], [dy, y1 - seg.y1]]) {
    if (Math.abs(p) < 1e-12) { if (q < 0) return false; continue; }
    const r = q / p;
    if (p < 0) { if (r > t1) return false; if (r > t0) t0 = r; }
    else { if (r < t0) return false; if (r < t1) t1 = r; }
  }
  return t0 <= t1;
}

/** 自动检查越界、文本框交叠、箭头穿字、图例缺失、空画布；返回错误列表（不抛）。 */
export function inspectVisualLayout(layout) {
  const errors = [];
  if (!layout || !layout.width || !layout.height) return ['EMPTY_CANVAS'];
  if (!Array.isArray(layout.textBoxes) || layout.textBoxes.length < 2) errors.push('EMPTY_CANVAS');
  const boxes = layout.textBoxes || [];
  for (const b of boxes) {
    if (!Number.isFinite(b.x) || !Number.isFinite(b.y) || !(b.w > 0) || !(b.h > 0)) errors.push('BAD_BOX:' + b.id);
    else if (b.x < -0.6 || b.y < -0.6 || b.x + b.w > layout.width + 0.6 || b.y + b.h > layout.height + 0.6) errors.push('OUT_OF_BOUNDS:' + b.id);
  }
  for (let i = 0; i < boxes.length; i += 1) for (let j = i + 1; j < boxes.length; j += 1) {
    if (rectsOverlap(boxes[i], boxes[j])) errors.push('TEXT_OVERLAP:' + boxes[i].id + '×' + boxes[j].id);
  }
  for (const e of layout.edges || []) {
    for (const seg of e.segments || []) {
      for (const b of boxes) {
        if (segmentIntersectsRect(seg, b)) errors.push('ARROW_THROUGH_TEXT:' + e.id + '×' + b.id);
      }
    }
  }
  if (layout.kind === 'bar' || layout.kind === 'line') {
    const n = Array.isArray(layout.legend) ? layout.legend.length : 0;
    if (!n) errors.push('LEGEND_MISSING');
    else {
      for (const e of layout.legend) if (!e || !e.name || !e.color) errors.push('LEGEND_INVALID');
    }
  }
  return [...new Set(errors)];
}

export function assertVisualLayout(layout) {
  const errors = inspectVisualLayout(layout);
  if (errors.length) {
    const first = errors.slice(0, 4).join('; ');
    throw new VisualError('TOO_DENSE', '版式自动检查未通过：' + first, '请精简文字或换一种版式后再试。');
  }
  return true;
}
