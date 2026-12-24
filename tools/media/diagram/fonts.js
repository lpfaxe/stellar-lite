// 可视化字体解析与启动自检：测量/渲染都用同一组字体文件；缺字或缺失时给出可操作诊断。
import crypto from 'node:crypto';
import { resolveDiagramFonts, renderSvgToPngBuffer } from './render.js';
import { VisualError } from './errors.js';

export function resolveVisualFonts(options = {}) {
  const r = resolveDiagramFonts(options);
  return { ok: Array.isArray(r.files) && r.files.length > 0, ...r };
}

const checks = new Map();
export async function ensureVisualFonts(resolver = resolveVisualFonts) {
  let f;
  try { f = resolver(); } catch (err) { f = null; }
  if (!f || !f.ok || !Array.isArray(f.files) || !f.files.length) {
    throw new VisualError('FONT_MISSING', '没有找到可用的中文字体，无法生成清晰的中文图', 'Windows 确认 C:/Windows/Fonts/msyh.ttc 存在；Linux 安装 fonts-noto-cjk（Noto Sans CJK SC）并确认字体目录可读；也可用 STELLAR_VISUAL_FONT_DIRS 指定字体目录。');
  }
  const key = f.files.join('|') + '#' + (f.family || '');
  if (checks.has(key)) return await checks.get(key);
  const promise = (async () => {
    const family = String(f.family || 'sans-serif').replace(/[<>"']/g, '');
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="820" height="120"><rect width="820" height="120" fill="#ffffff"/>'
      + '<text x="20" y="82" font-family="' + family + '" font-size="46" font-weight="700" fill="#111827">鲸群、求知欲、−12.5%、℃</text></svg>';
    let out;
    try {
      out = await renderSvgToPngBuffer(svg, { width: 820, fontFiles: f.files, fontFamily: f.family });
    } catch (err) {
      checks.delete(key);
      if (err && err.code === 'RENDER_UNAVAILABLE') throw new VisualError('RENDER_UNAVAILABLE', '本地 SVG 渲染组件不可用', '确认 @resvg/resvg-js 已安装（入口 index.js）。');
      throw new VisualError('FONT_MISSING', '中文字体自检渲染失败：' + (err && err.message ? err.message : String(err)), '检查可用的中文字体文件是否可读；Linux 建议安装 fonts-noto-cjk，Windows 确认微软雅黑可读。');
    }
    const buf = out && out.buffer;
    if (!buf || buf.length < 1200 || buf[0] !== 0x89 || buf[1] !== 0x50 || buf[2] !== 0x4e || buf[3] !== 0x47) {
      checks.delete(key);
      throw new VisualError('FONT_MISSING', '中文字体自检未产生有效文字图像', '渲染结果为空，通常是字体没有加载成功；安装/修复中文字体后重试。');
    }
    const digest = crypto.createHash('sha256').update(buf).digest('hex');
    return { ...f, checkHash: digest, checkBytes: buf.length };
  })();
  checks.set(key, promise);
  return await promise;
}
