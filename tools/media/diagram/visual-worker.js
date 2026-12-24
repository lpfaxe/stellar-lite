// 受限 worker：只接受受控 SVG 字符串与字体路径（均由宿主传入），渲染 PNG 后回传内存数据；不访问网络、不写盘。
import { parentPort, workerData } from 'node:worker_threads';
import { renderSvgToPngBuffer, assertSafeSvg } from './render.js';
try {
  const { svg, width, fontFiles, fontFamily } = workerData || {};
  assertSafeSvg(svg);
  const out = await renderSvgToPngBuffer(svg, { width, fontFiles, fontFamily });
  parentPort.postMessage({ ok: true, png: out.buffer, width: out.width, height: out.height });
} catch (err) {
  parentPort.postMessage({ ok: false, code: (err && err.code) || 'RENDER_FAILED', message: String((err && err.message) || err).slice(0, 500) });
}
