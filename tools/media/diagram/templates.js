// 把布局指令画成内部受控 SVG（只有 rect/circle/line/text/path/polygon），再交给 resvg。
import { VisualError } from './errors.js';
import { escapeXml } from './svg.js';
import { buildVisualLayout, assertVisualLayout, COLORS, VISUAL_WIDTH, plainMeasureText } from './layout.js';
import { renderInlineMathLine } from './math.js';
import { assertSafeSvg } from './render.js';

function n(v) { const x = Math.round(Number(v) * 100) / 100; return (Object.is(x, -0) ? 0 : x).toString(); }
function attrs(obj) {
  return Object.entries(obj).filter(([, v]) => v !== undefined && v !== null && v !== '' && v !== false).map(([k, v]) => ' ' + k + '=\"' + escapeXml(String(v)) + '\"').join('');
}
const FONT_STACK = "'Microsoft YaHei', 'Cambria Math', 'Segoe UI Symbol', 'Noto Sans CJK SC', 'Noto Sans SC', 'WenQuanYi Zen Hei', sans-serif";

function itemToSvg(item) {
  if (item.type === 'rect') {
    return '<rect' + attrs({
      x: n(item.x), y: n(item.y), width: n(item.w), height: n(item.h), rx: item.rx ? n(item.rx) : '',
      fill: item.fill || COLORS.white, stroke: item.stroke && item.stroke !== 'none' ? item.stroke : '',
      'stroke-width': item.strokeWidth ? n(item.strokeWidth) : '', 'stroke-dasharray': item.dash || '',
      opacity: item.opacity !== undefined && item.opacity < 1 ? n(item.opacity) : '',
    }) + '/>';
  }
  if (item.type === 'circle') {
    return '<circle' + attrs({ cx: n(item.cx), cy: n(item.cy), r: n(item.r), fill: item.fill || COLORS.teal, stroke: item.stroke && item.stroke !== 'none' ? item.stroke : '', 'stroke-width': item.strokeWidth ? n(item.strokeWidth) : '' }) + '/>';
  }
  if (item.type === 'line') {
    return '<line' + attrs({ x1: n(item.x1), y1: n(item.y1), x2: n(item.x2), y2: n(item.y2), stroke: item.stroke || COLORS.line, 'stroke-width': n(item.strokeWidth || 2), 'stroke-linecap': 'round', 'stroke-dasharray': item.dash || '' }) + '/>';
  }
  if (item.type === 'path') {
    return '<path' + attrs({ d: item.d, fill: item.fill && item.fill !== 'none' ? item.fill : 'none', stroke: item.stroke || 'none', 'stroke-width': n(item.strokeWidth || 2), 'stroke-linejoin': 'round', 'stroke-linecap': 'round' }) + '/>';
  }
  if (item.type === 'polygon') {
    return '<polygon' + attrs({ points: (item.points || []).map((p) => n(p.x) + ',' + n(p.y)).join(' '), fill: item.fill || COLORS.ink }) + '/>';
  }
  if (item.type === 'text') {
    const lh = item.lineHeight || Math.round(item.size * 1.4);
    return item.lines.map((line, i) => {
      const cy = item.y + lh * i + lh / 2;
      if (String(line).includes('$')) {
        return renderInlineMathLine(line, { x: item.x, y: cy, size: item.size, weight: item.weight || 400, color: item.color || COLORS.ink, anchor: item.anchor || 'start', fontFamily: FONT_STACK, measurePlain: plainMeasureText }).svg;
      }
      return '<text' + attrs({
        x: n(item.x), y: n(cy), 'font-family': FONT_STACK, 'font-size': n(item.size), 'font-weight': n(item.weight || 400),
        fill: item.color || COLORS.ink, 'text-anchor': item.anchor || 'start', 'dominant-baseline': 'middle',
      }) + '>' + escapeXml(line) + '</text>';
    }).join('');
  }
  return '';
}

/** 从布局生成 SVG 字符串；仅受控标签与转义文本。 */
export function renderLayoutSvg(layout) {
  const body = (layout.items || []).map(itemToSvg).join('');
  const height = Math.ceil(layout.height);
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="' + n(layout.width) + '" height="' + n(height) + '" viewBox="0 0 ' + n(layout.width) + ' ' + n(height) + '">'
    + '<rect x="0" y="0" width="' + n(layout.width) + '" height="' + n(height) + '" fill="' + (layout.background || COLORS.bg) + '"/>'
    + body + '</svg>';
  assertSafeSvg(svg);
  return svg;
}

/** 规格已校验后的完整绘制：选合适字号 → 版式审计 → SVG。 */
export function composeVisual(spec, presentation) {
  const scale = presentation && typeof presentation.fontScale === 'number' ? presentation.fontScale : 1;
  const base = Math.round(42 * scale);
  const candidates = [...new Set([base, Math.max(36, base - 4), 38, 36].filter((v) => v >= 36 && v <= base).map((v) => Math.round(v)))];
  let lastErr = null;
  for (const bodySize of candidates) {
    try {
      const layout = buildVisualLayout(spec, presentation, { bodySize });
      assertVisualLayout(layout);
      const svg = renderLayoutSvg(layout);
      const warnings = [...new Set(layout.warnings || [])];
      return { svg, layout, width: layout.width, height: layout.height, bodySize, warnings };
    } catch (err) {
      if (err instanceof VisualError && (err.code === 'TOO_DENSE' || err.code === 'LAYOUT_INVALID' || err.code === 'TEXT_TOO_LONG')) { lastErr = err; continue; }
      throw err;
    }
  }
  throw lastErr || new VisualError('TOO_DENSE', '内容放不下', '精简文字、减少节点或拆成两张图。');
}

/** 简单描述，供回执 alt 使用（纯文本，不含路径）。 */
export function altTextFor(spec) {
  const base = spec.title || '';
  if (spec.note) return (base + '：' + spec.note).slice(0, 180);
  return base.slice(0, 120);
}
