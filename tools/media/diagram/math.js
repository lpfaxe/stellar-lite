// 轻量、安全的内联数学排版（仅 diagram_visual 的 $...$）。不执行表达式，不引入外部依赖。
import { VisualError } from './errors.js';
import { escapeXml } from './svg.js';

const SYMBOLS = Object.freeze({
  alpha: 'α', beta: 'β', gamma: 'γ', delta: 'δ', epsilon: 'ε', varepsilon: 'ε', zeta: 'ζ', eta: 'η', theta: 'θ', vartheta: 'ϑ', iota: 'ι', kappa: 'κ', lambda: 'λ', mu: 'μ', nu: 'ν', xi: 'ξ', pi: 'π', rho: 'ρ', sigma: 'σ', tau: 'τ', upsilon: 'υ', phi: 'φ', varphi: 'ϕ', chi: 'χ', psi: 'ψ', omega: 'ω',
  Gamma: 'Γ', Delta: 'Δ', Theta: 'Θ', Lambda: 'Λ', Xi: 'Ξ', Pi: 'Π', Sigma: 'Σ', Phi: 'Φ', Psi: 'Ψ', Omega: 'Ω',
  pm: '±', mp: '∓', times: '×', div: '÷', cdot: '⋅', ast: '∗', star: '⋆', le: '≤', leq: '≤', ge: '≥', geq: '≥', ne: '≠', neq: '≠', approx: '≈', sim: '∼', simeq: '≃', equiv: '≡', propto: '∝', infty: '∞',
  to: '→', rightarrow: '→', leftarrow: '←', Rightarrow: '⇒', Leftarrow: '⇐', leftrightarrow: '↔', Leftrightarrow: '⇔', mapsto: '↦',
  in: '∈', notin: '∉', ni: '∋', subset: '⊂', subseteq: '⊆', supset: '⊃', supseteq: '⊇', cup: '∪', cap: '∩', emptyset: '∅', varnothing: '∅', forall: '∀', exists: '∃',
  partial: '∂', nabla: '∇', sum: '∑', prod: '∏', int: '∫', iint: '∬', iiint: '∭', oint: '∮', angle: '∠', perp: '⊥', parallel: '∥', degree: '°', prime: '′',
  therefore: '∴', because: '∵', ldots: '…', cdots: '⋯', dots: '…', colon: ':', gt: '>', lt: '<',
  quad: ' ', qquad: '  ', thinspace: ' ', medspace: ' ', thickspace: ' ', enspace: ' ',
});
const BB = Object.freeze({ N: 'ℕ', Z: 'ℤ', Q: 'ℚ', R: 'ℝ', C: 'ℂ', H: 'ℍ', P: 'ℙ' });
const GREEK_NAMES = new Set(Object.keys(SYMBOLS));
const MAX_DEPTH = 12;
const seg = typeof Intl !== 'undefined' && Intl.Segmenter ? new Intl.Segmenter('zh-CN', { granularity: 'grapheme' }) : null;
function countGraphemes(s) { const str = String(s ?? ''); return seg ? Array.from(seg.segment(str), (x) => x.segment).length : Array.from(str).length; }

function mathError(message, hint) { return new VisualError('MATH_SYNTAX', message, hint || '数学公式用 $...$ 包裹；支持 \\frac{a}{b}、\\sqrt{x}、x^2、a_n、\\ge、\\pm 等；写错时先退回普通文本，别编造渲染结果。'); }

class Parser {
  constructor(text) { this.chars = Array.from(String(text)); this.i = 0; }
  eof() { return this.i >= this.chars.length; }
  peek() { return this.chars[this.i] || ''; }
  next() { return this.chars[this.i++] || ''; }
  skipSpaces() { while (!this.eof() && /\s/u.test(this.peek())) this.i++; }
  error(msg) { throw mathError(msg); }
  parse() { const row = this.parseRow(null); if (!this.eof()) this.error('数学公式内有多余的 } 或无法解析的内容'); return row; }
  parseRow(stop) {
    const nodes = []; let space = false;
    while (!this.eof() && this.peek() !== stop) {
      if (/\s/u.test(this.peek())) { space = true; this.i++; continue; }
      if (space && nodes.length) nodes.push({ kind: 'space', em: 0.2 });
      space = false;
      if (this.peek() === '}' || this.peek() === '^' || this.peek() === '_') this.error('数学公式里有意外出现的 ' + this.peek());
      nodes.push(this.parseItem());
    }
    if (stop) { if (this.peek() !== stop) this.error('数学公式缺少右花括号 }'); this.i++; }
    return { kind: 'row', nodes };
  }
  parseItem() {
    let base = this.parseAtom();
    let sup = null; let sub = null;
    for (;;) {
      const c = this.peek();
      if (c !== '^' && c !== '_') break;
      this.i++;
      const arg = this.parseScriptArg();
      if (c === '^') sup = arg; else sub = arg;
    }
    return (sup || sub) ? { kind: 'script', base, sup, sub } : base;
  }
  parseScriptArg() {
    if (this.peek() === '{') { this.i++; return this.parseRow('}'); }
    if (this.peek() === '\\') return this.parseCommand();
    if (this.eof()) this.error('^ 或 _ 后缺少内容');
    return { kind: 'text', text: this.next() };
  }
  parseGroupArg() {
    this.skipSpaces();
    if (this.peek() !== '{') this.error('命令需要 {…} 参数，例如 \\frac{1}{a}');
    this.i++;
    return this.parseRow('}');
  }
  readRawGroup() {
    this.skipSpaces();
    if (this.peek() !== '{') this.error('\\text{…} 需要花括号');
    this.i++;
    let depth = 1; let out = '';
    while (!this.eof()) {
      const ch = this.next();
      if (ch === '\\') {
        const nx = this.peek();
        if (nx === '{' || nx === '}' || nx === '$' || nx === '%' || nx === '_' || nx === '#') { out += this.next(); continue; }
        out += ch; continue;
      }
      if (ch === '{') { depth++; out += ch; continue; }
      if (ch === '}') { depth--; if (depth === 0) return out; out += '}'; continue; }
      out += ch;
    }
    this.error('数学公式缺少右花括号 }');
  }
  parseAtom() {
    const c = this.peek();
    if (!c) this.error('数学公式不完整');
    if (c === '\\') return this.parseCommand();
    if (c === '{') { this.i++; return this.parseRow('}'); }
    let start = this.i;
    while (!this.eof() && !/[\\{}^_\s]/u.test(this.peek())) this.i++;
    if (this.i === start) this.error('无法解析数学符号：' + c);
    let raw = this.chars.slice(start, this.i).join('');
    raw = raw.replace(/<=/g, '≤').replace(/>=/g, '≥').replace(/!=/g, '≠').replace(/->/g, '→');
    raw = raw.replace(/-/g, '−');
    return { kind: 'text', text: raw };
  }
  parseCommand() {
    this.i++;
    if (this.eof()) this.error('反斜线后缺少命令');
    let ch = this.peek();
    if (!/[A-Za-z]/.test(ch)) {
      this.i++;
      if (ch === ',' || ch === ';' || ch === ':' || ch === '!' || ch === ' ') return { kind: 'space', em: ch === '!' ? 0 : 0.18 };
      if ('{}%#$_&'.includes(ch)) return { kind: 'text', text: ch };
      if (ch === '\\') return { kind: 'space', em: 0.4 };
      return { kind: 'text', text: ch };
    }
    let name = '';
    while (!this.eof() && /[A-Za-z]/.test(this.peek())) name += this.next();
    if (name === 'frac' || name === 'dfrac' || name === 'tfrac' || name === 'cfrac') {
      const num = this.parseGroupArg(); const den = this.parseGroupArg();
      return { kind: 'frac', num, den };
    }
    if (name === 'sqrt') {
      this.skipSpaces();
      if (this.peek() === '[') this.error('暂不支持根指数 \sqrt[n]{…}，请用 \sqrt{…} 或写成分数指数');
      return { kind: 'sqrt', body: this.parseGroupArg() };
    }
    if (name === 'text' || name === 'mathrm' || name === 'operatorname' || name === 'mathbf' || name === 'textbf') return { kind: 'text', text: this.readRawGroup(), literal: true };
    if (name === 'mathbb') {
      const raw = this.readRawGroup();
      return { kind: 'text', text: Array.from(raw).map((c) => BB[c] || c).join('') };
    }
    if (name === 'left' || name === 'right') { this.skipSpaces(); if (this.peek() === '.') this.i++; return { kind: 'row', nodes: [] }; }
    if (name === 'displaystyle' || name === 'textstyle' || name === 'scriptstyle' || name === 'limits' || name === 'nolimits') return { kind: 'row', nodes: [] };
    if (name === 'quad' || name === 'qquad' || name === 'thinspace' || name === 'medspace' || name === 'thickspace' || name === 'enspace') {
      const em = { quad: 1, qquad: 2, thinspace: 0.1667, medspace: 0.2222, thickspace: 0.2778, enspace: 0.5 }[name];
      return { kind: 'space', em };
    }
    if (Object.prototype.hasOwnProperty.call(SYMBOLS, name)) return { kind: 'text', text: SYMBOLS[name] };
    this.error('不支持的数学命令 \\' + name + '（可用 \\frac、\\sqrt、^、_、希腊字母与常见运算符）');
  }
}

function parseMath(expr) {
  if (!String(expr || '').trim()) throw mathError('$...$ 内不能为空');
  return new Parser(expr).parse();
}

// split into plain and math parts. Unmatched $ is treated as plain text (no regression for currency).
function splitInline(text) {
  const s = String(text ?? ''); const out = []; let i = 0; let start = 0;
  while (i < s.length) {
    if (s[i] === '$') {
      let j = i + 1;
      while (j < s.length) {
        if (s[j] === '$') { let bs = 0; for (let k = j - 1; k >= 0 && s[k] === '\\'; k--) bs++; if (bs % 2 === 0) break; }
        j++;
      }
      if (j >= s.length) break;
      if (i > start) out.push({ type: 'text', text: s.slice(start, i) });
      out.push({ type: 'math', expr: s.slice(i + 1, j) });
      i = j + 1; start = i; continue;
    }
    i++;
  }
  if (start < s.length) out.push({ type: 'text', text: s.slice(start) });
  return out;
}

export function hasMath(text) { return splitInline(text).some((p) => p.type === 'math'); }

// Count only visible graphemes; markup/command names do not consume the per-field limit.
export function visibleMathLength(text) {
  let total = 0;
  for (const part of splitInline(text)) {
    if (part.type === 'text') { total += countGraphemes(part.text); continue; }
    const s = String(part.expr); let i = 0;
    while (i < s.length) {
      if (s[i] === '\\') {
        i++;
        if (i >= s.length) break;
        if (/[A-Za-z]/.test(s[i])) { while (i < s.length && /[A-Za-z]/.test(s[i])) i++; total += 1; }
        else { i++; if (s[i - 1] && !'{}%#$_&'.includes(s[i - 1])) total += 1; }
        continue;
      }
      const ch = s[i];
      if (ch === '{' || ch === '}' || ch === '^' || ch === '_' || /\s/u.test(ch)) { i++; continue; }
      total += 1; i++;
    }
  }
  return total;
}

function fmt(v) { const x = Math.round(Number(v) * 100) / 100; return String(Object.is(x, -0) ? 0 : x); }
function textTag(text, x, cy, size, weight, color, fontFamily) {
  return '<text x="' + fmt(x) + '" y="' + fmt(cy) + '" font-family="' + escapeXml(fontFamily) + '" font-size="' + fmt(size) + '" font-weight="' + String(Number(weight) || 400) + '" fill="' + escapeXml(color) + '" dominant-baseline="central">' + escapeXml(text) + '</text>';
}

function layoutNode(node, ctx, depth = 0) {
  if (depth > MAX_DEPTH) throw mathError('数学公式嵌套太深，请拆成更短的式子');
  const s = ctx.size;
  if (node.kind === 'row') return layoutRow(node.nodes || [], ctx, depth + 1);
  if (node.kind === 'space') return { w: node.em * s, asc: 0, desc: 0, draw: () => '' };
  if (node.kind === 'text') {
    const w = ctx.measure(node.text, s, ctx.weight);
    return { w, asc: s * 0.56, desc: s * 0.54, draw: (x, cy, color) => textTag(node.text, x, cy, s, ctx.weight, color || ctx.color, ctx.fontFamily) };
  }
  if (node.kind === 'frac') {
    const fs = s * 0.56; const subctx = { ...ctx, size: fs };
    const num = layoutNode(node.num, subctx, depth + 1); const den = layoutNode(node.den, subctx, depth + 1);
    const gap = Math.max(1, s * 0.035); const bar = Math.max(1.4, s * 0.045); const pad = s * 0.07;
    const w = Math.max(num.w, den.w) + 2 * pad;
    const asc = Math.max(s * 0.56, bar / 2 + gap + num.asc + num.desc);
    const desc = Math.max(s * 0.54, bar / 2 + gap + den.asc + den.desc);
    return { w, asc, desc, draw: (x, cy, color) => {
      const c = color || ctx.color;
      const nx = x + (w - num.w) / 2; const dx = x + (w - den.w) / 2;
      const ny = cy - bar / 2 - gap - num.desc; const dy = cy + bar / 2 + gap + den.asc;
      return '<g>' + num.draw(nx, ny, c) + '<line x1="' + fmt(x + 2) + '" y1="' + fmt(cy) + '" x2="' + fmt(x + w - 2) + '" y2="' + fmt(cy) + '" stroke="' + escapeXml(c) + '" stroke-width="' + fmt(bar) + '" stroke-linecap="round"/>' + den.draw(dx, dy, c) + '</g>';
    } };
  }
  if (node.kind === 'sqrt') {
    const body = layoutNode(node.body, ctx, depth + 1);
    const glyphSize = s * 1.12; const gw = ctx.measure('√', glyphSize, ctx.weight);
    const w = gw + body.w + s * 0.04;
    const asc = Math.max(body.asc, glyphSize * 0.53) + s * 0.035;
    const desc = Math.max(body.desc, s * 0.54);
    return { w, asc, desc, draw: (x, cy, color) => {
      const c = color || ctx.color; const lineY = cy - asc + s * 0.035;
      return '<g>' + textTag('√', x, cy, glyphSize, ctx.weight, c, ctx.fontFamily) + '<line x1="' + fmt(x + gw * 0.55) + '" y1="' + fmt(lineY) + '" x2="' + fmt(x + w - 1) + '" y2="' + fmt(lineY) + '" stroke="' + escapeXml(c) + '" stroke-width="' + fmt(Math.max(1.4, s * 0.042)) + '" stroke-linecap="round"/>' + body.draw(x + gw, cy, c) + '</g>';
    } };
  }
  if (node.kind === 'script') {
    const base = layoutNode(node.base, ctx, depth + 1);
    const ss = s * 0.62; const subctx = { ...ctx, size: ss };
    const sup = node.sup ? layoutNode(node.sup, subctx, depth + 1) : null;
    const sub = node.sub ? layoutNode(node.sub, subctx, depth + 1) : null;
    const sw = Math.max(sup ? sup.w : 0, sub ? sub.w : 0) + s * 0.03;
    const asc = Math.max(base.asc, sup ? s * 0.30 + sup.asc : 0);
    const desc = Math.max(base.desc, sub ? s * 0.24 + sub.desc : 0);
    return { w: base.w + sw, asc, desc, draw: (x, cy, color) => {
      const c = color || ctx.color; let out = base.draw(x, cy, c); const sx = x + base.w + s * 0.02;
      if (sup) out += sup.draw(sx, cy - s * 0.30, c);
      if (sub) out += sub.draw(sx, cy + s * 0.24, c);
      return '<g>' + out + '</g>';
    } };
  }
  throw mathError('未知的数学排版节点');
}

function layoutRow(nodes, ctx, depth = 0) {
  let x = 0; let asc = 0; let desc = 0; const parts = [];
  for (const n of nodes) { const l = layoutNode(n, ctx, depth + 1); parts.push({ l, x }); x += l.w; asc = Math.max(asc, l.asc); desc = Math.max(desc, l.desc); }
  return { w: x, asc, desc, draw: (x0, cy, color) => parts.map((p) => p.l.draw(x0 + p.x, cy, color)).join('') };
}

export function measureInlineMath(text, fontSize, weight, measurePlain) {
  const src = String(text ?? ''); if (!src.includes('$')) return measurePlain(src, fontSize, weight);
  const ctx = { size: fontSize, weight, color: '#000000', fontFamily: 'sans-serif', measure: measurePlain };
  let w = 0;
  for (const part of splitInline(src)) {
    if (part.type === 'text') w += measurePlain(part.text, fontSize, weight);
    else w += layoutNode(parseMath(part.expr), ctx).w;
  }
  return w;
}

/** Render one already-wrapped text line that may contain $...$ segments.
 * Returns { width, svg }; plain text still goes through the old text path. */
export function renderInlineMathLine(text, { x, y, size, weight = 400, color = '#1F2937', anchor = 'start', fontFamily = 'sans-serif', measurePlain } = {}) {
  const src = String(text ?? ''); const ctx = { size, weight, color, fontFamily, measure: measurePlain };
  const parts = splitInline(src); let w = 0; const laid = [];
  for (const part of parts) {
    const l = part.type === 'text' ? layoutNode({ kind: 'text', text: part.text }, ctx) : layoutNode(parseMath(part.expr), ctx);
    laid.push({ l, x: w }); w += l.w;
  }
  let x0 = Number(x) || 0;
  if (anchor === 'middle') x0 -= w / 2; else if (anchor === 'end') x0 -= w;
  return { width: w, svg: laid.map((p) => p.l.draw(x0 + p.x, y, color)).join('') };
}
