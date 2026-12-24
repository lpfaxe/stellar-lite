import assert from 'node:assert/strict';
import { ToolRegistry } from '../tools/registry.js';
import { validateVisualSpec } from '../tools/media/diagram/spec.js';
import { composeVisual } from '../tools/media/diagram/templates.js';
import { measureText } from '../tools/media/diagram/layout.js';
import { visibleMathLength } from '../tools/media/diagram/math.js';
import { resolveDiagramFonts, renderSvgToPngBuffer, assertSafeSvg } from '../tools/media/diagram/render.js';
import { getHelpText } from '../tools/help.js';

let passed = 0; const failures = [];
async function check(name, fn) { try { await fn(); passed += 1; console.log('ok - ' + name); } catch (err) { failures.push(name); console.error('FAIL - ' + name + '\n' + String(err && err.stack || err).slice(0, 4000)); } }
const flow = { version: 1, kind: 'flow', title: '解题的翻译过程（数学排版）', note: '例：$a>0, b>0, a+b=1$，求 $\\frac{1}{a}+\\frac{4}{b}$ 的最小值', nodes: [
  { id: 'a', text: '读题: 已知 $a+b=1$' },
  { id: 'b', text: '目标: $\\frac{1}{a}+\\frac{4}{b}$ 最小' },
  { id: 'c', text: '翻译: 把 $1$ 换成 $a+b$' },
  { id: 'd', text: '乘开: $5+\\frac{b}{a}+\\frac{4a}{b}$' },
  { id: 'e', text: '基本不等式: $\\ge 5+2\\sqrt{4}=9$' },
  { id: 'f', text: '答案: 最小值 $9$' },
], edges: [ { from: 'a', to: 'b', label: '看条件' }, { from: 'b', to: 'c', label: '找缺口' }, { from: 'c', to: 'd' }, { from: 'd', to: 'e', label: '配对' }, { from: 'e', to: 'f' } ] };

await check('数学公式：$...$ 通过 spec 校验，长度按可见字素而不是 TeX 源码计数', async () => {
  const v = validateVisualSpec(flow);
  assert.ok(v.nodes[1].text.includes('\\frac'));
  assert.ok(visibleMathLength(v.nodes[1].text) <= 32);
  const raw = '$\\frac{a+b}{c+d}+\\frac{e+f}{g+h}$';
  assert.ok(Array.from(raw).length > 32);
  assert.ok(visibleMathLength(raw) <= 32, String(visibleMathLength(raw)));
  const s = { ...flow, nodes: [{ id: 'a', text: raw }, { id: 'b', text: '$x$' }], edges: [{ from: 'a', to: 'b' }] };
  assert.ok(validateVisualSpec(s).nodes[0].text.includes('frac'));
  const tooLong = 'a'.repeat(33);
  assert.throws(() => validateVisualSpec({ ...flow, nodes: [{ id: 'a', text: tooLong }, { id: 'b', text: 'b' }], edges: [{ from: 'a', to: 'b' }] }), (e) => e && e.code === 'TEXT_TOO_LONG');
});

await check('数学排版：真实 compose 生成分式/根号/上下标/≥ 而非原样 TeX 文本', async () => {
  const v = validateVisualSpec(flow); const c = composeVisual(v, {});
  assert.equal(c.width, 1080); assert.ok(c.height <= 1920); assert.deepEqual(c.warnings, []);
  assertSafeSvg(c.svg);
  assert.ok(c.svg.includes('≥'), 'should contain ≥');
  assert.ok(c.svg.includes('√'), 'should contain √');
  assert.ok(!c.svg.includes('\\frac'), 'TeX command must be rendered, not shown literally');
  assert.ok(!c.svg.includes('1/a'), 'fraction should not be flat text');
  assert.ok((c.svg.match(/<line /g) || []).length >= 5, 'fraction bars / radicand lines plus flow arrows expected');
  assert.ok(c.svg.includes('Cambria Math'), 'math font fallback should be in font stack');
  const mw = measureText('$\\frac{1}{a}$', 42); assert.ok(Number.isFinite(mw) && mw > 10);
  assert.ok(Number.isFinite(measureText('$x^{2n}+a_{i}$', 42)));
  // 其他图种也复用同一文本测量/渲染链路
  const bar = { version: 1, kind: 'bar', title: '单位换算 $\\frac{m}{s}$', labels: ['$x^2$', '$\\sqrt{y}$'], unit: '$\\frac{m}{s}$', series: [{ name: '$a_n$', values: [1, 2] }] };
  const bc = composeVisual(validateVisualSpec(bar), {}); assert.ok(bc.width === 1080 && bc.height > 0);
  const tree = { version: 1, kind: 'tree', title: '公式结构', root: { text: '$a^2+b^2=c^2$', children: [{ text: '$\\frac{a}{b}$' }, { text: '$\\sqrt{x}$' }] } };
  const tc = composeVisual(validateVisualSpec(tree), {}); assert.ok(tc.svg.includes('√'));
});

await check('数学错误：不支持的命令/缺花括号/根指数给出 MATH_SYNTAX；未配对 $ 按普通文本', async () => {
  for (const expr of ['$\\badcommand{x}$', '$\\frac{1}{2$', '$\\sqrt[3]{x}$']) {
    assert.throws(() => measureText(expr, 42), (e) => e && e.code === 'MATH_SYNTAX', expr);
  }
  assert.ok(measureText('价格 $5', 42) > 0);
  const v = validateVisualSpec({ ...flow, nodes: [{ id: 'a', text: '价格 $5' }, { id: 'b', text: 'b' }], edges: [{ from: 'a', to: 'b' }] });
  const c = composeVisual(v, {}); assert.ok(c.svg.includes('$5'));
});

await check('真实 PNG：新字体栈可用，渲染数学图产出有效非空 PNG', async () => {
  const fonts = resolveDiagramFonts();
  assert.ok(Array.isArray(fonts.files) && fonts.files.length >= 4);
  if (process.platform === 'win32') assert.ok(fonts.files.some((f) => /cambria\.ttc$/i.test(f)));
  const c = composeVisual(validateVisualSpec(flow), {});
  const out = await renderSvgToPngBuffer(c.svg, { width: 1080, fontFiles: fonts.files, fontFamily: fonts.family });
  assert.ok(out && Buffer.isBuffer(out.buffer));
  assert.ok(out.buffer.length > 20000, 'PNG size ' + out.buffer.length);
  assert.equal(out.buffer.subarray(0, 4).toString('hex'), '89504e47');
  const help = getHelpText('media_visual'); assert.ok(help.includes('数学排版')); assert.ok(help.includes('\\frac')); assert.ok(help.includes('MATH_SYNTAX'));
  const registry = new ToolRegistry({ getConfig: () => ({}), handlers: {} });
  const overview = registry.overviewText();
  assert.ok(overview.includes('数学排版'), '常驻工具概览应提示 $...$ 数学排版');
  assert.ok(overview.includes('\\frac'), '常驻工具概览应含 frac 示例');
});

console.log('VISUAL_MATH_TESTS_PASSED=' + passed + ' FAILED=' + failures.length);
if (failures.length) { console.error('FAILED: ' + failures.join(' | ')); process.exitCode = 1; }
