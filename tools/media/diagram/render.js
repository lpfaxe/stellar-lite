// 把 SVG 渲染成 PNG。只写 stellar/generate/diagram/，原子落盘，不碰用户其它目录。
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ROOT = path.resolve(__dirname, '..', '..', '..');
export const GENERATE_DIR = path.join(ROOT, 'data', 'media', 'diagram');
export const MAX_SVG_BYTES = 2 * 1024 * 1024;

export const RENDER_FONT_FILES = Object.freeze([
  'C:/Windows/Fonts/msyh.ttc',
  'C:/Windows/Fonts/msyhbd.ttc',
  'C:/Windows/Fonts/simhei.ttf',
  'C:/Windows/Fonts/simsun.ttc',
  'C:/Windows/Fonts/cambria.ttc',
  'C:/Windows/Fonts/seguisym.ttf',
]);

const LINUX_FONT_RE = /(NotoSansCJK|NotoSansSC|NotoSansTC|NotoSerifCJK|SourceHanSans|SourceHanSerif|wqy-zenhei|wqy-microhei|DroidSansFallback|ukai|uming)/i;
function walkFontFiles(dir, out, depth = 0) {
  if (depth > 4) return;
  let entries;
  try { entries = fsSync.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const ent of entries) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) walkFontFiles(full, out, depth + 1);
    else if (ent.isFile() && /\.(ttf|otf|ttc)$/i.test(ent.name) && LINUX_FONT_RE.test(ent.name)) out.push(full);
  }
}
function familyFromFontFiles(files) {
  const names = files.map((f) => path.basename(f)).join(' ');
  if (/msyh|simhei|simsun/i.test(names)) return 'Microsoft YaHei';
  if (/PingFang/i.test(names)) return 'PingFang SC';
  if (/NotoSansCJK/i.test(names)) return 'Noto Sans CJK SC';
  if (/NotoSansSC/i.test(names)) return 'Noto Sans SC';
  if (/SourceHanSans/i.test(names)) return 'Source Han Sans CN';
  if (/wqy-zenhei/i.test(names)) return 'WenQuanYi Zen Hei';
  if (/wqy-microhei/i.test(names)) return 'WenQuanYi Micro Hei';
  if (/DroidSansFallback/i.test(names)) return 'Droid Sans Fallback';
  return 'sans-serif';
}
/** 按平台找可用中文字体；新可视化与旧绘图共用，缺失时由调用方给出可操作诊断。 */
export function resolveDiagramFonts({ platform = process.platform, env = process.env, home = os.homedir() } = {}) {
  const files = [];
  if (platform === 'win32') {
    for (const f of RENDER_FONT_FILES) if (fsSync.existsSync(f)) files.push(f);
  } else if (platform === 'darwin') {
    for (const f of ['/System/Library/Fonts/PingFang.ttc', '/System/Library/Fonts/STHeiti Medium.ttc', '/Library/Fonts/Arial Unicode.ttf']) if (fsSync.existsSync(f)) files.push(f);
  } else {
    const dirs = [
      ...(env.STELLAR_VISUAL_FONT_DIRS ? String(env.STELLAR_VISUAL_FONT_DIRS).split(path.delimiter).filter(Boolean) : []),
      '/usr/share/fonts', '/usr/local/share/fonts', '/usr/share/fonts/truetype', '/usr/share/fonts/opentype',
      path.join(home, '.fonts'), path.join(home, '.local/share/fonts'),
    ];
    for (const d of [...new Set(dirs)]) walkFontFiles(d, files);
  }
  const unique = [...new Set(files)].filter((f) => fsSync.existsSync(f));
  // 常规体排在前面，粗体/等宽其次；避免加载太多导致 resvg 慢。
  unique.sort((a, b) => (/regular|normal|zenhei|microhei|msyh\./i.test(path.basename(b)) ? 1 : 0) - (/regular|normal|zenhei|microhei|msyh\./i.test(path.basename(a)) ? 1 : 0));
  return { files: unique.slice(0, 8), family: familyFromFontFiles(unique), platform };
}

export class RenderError extends Error {
  constructor(code, message, hint = '') {
    super(message);
    this.name = 'RenderError';
    this.code = code;
    this.hint = hint;
  }
}

/** 生成侧只允许自己拼的 SVG；仍然拒绝脚本/外链/事件属性，避免将来被别处复用。 */
export function assertSafeSvg(svg) {
  const s = String(svg ?? '');
  if (!s.startsWith('<svg')) throw new RenderError('BAD_SVG', 'SVG 必须以 <svg 开头');
  if (Buffer.byteLength(s, 'utf8') > MAX_SVG_BYTES) throw new RenderError('SVG_TOO_LARGE', 'SVG 超过 2MB');
  const bad = [
    [/<script/i, 'script'],
    [/<foreignObject/i, 'foreignObject'],
    [/\son[a-z]+\s*=/i, 'on* 事件属性'],
    [/javascript:/i, 'javascript:'],
    [/<iframe/i, 'iframe'],
    [/<image[^>]+href\s*=\s*["']?(?:https?:|file:)/i, '外部图片'],
  ];
  for (const [re, name] of bad) {
    if (re.test(s)) throw new RenderError('UNSAFE_SVG', 'SVG 含不允许的内容：' + name);
  }
  return true;
}

function stamp(date = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return date.getFullYear() + p(date.getMonth() + 1) + p(date.getDate()) + '-' + p(date.getHours()) + p(date.getMinutes()) + p(date.getSeconds());
}

async function writeAtomic(file, data) {
  const tmp = file + '.tmp-' + process.pid + '-' + crypto.randomBytes(4).toString('hex');
  let handle;
  try {
    handle = await fs.open(tmp, 'w', 0o600);
    await handle.writeFile(data);
    await handle.sync();
    await handle.close();
    handle = null;
    await fs.rename(tmp, file);
  } catch (err) {
    try { if (handle) await handle.close(); } catch { /* ignore */ }
    try { await fs.rm(tmp, { force: true }); } catch { /* ignore */ }
    throw err;
  }
}

async function loadResvg() {
  try {
    const mod = await import('@resvg/resvg-js');
    const Resvg = mod?.Resvg || mod?.default?.Resvg;
    if (Resvg) return Resvg;
  } catch {}
  const fallbacks = [
    new URL('../../../../stellar/node_modules/@resvg/resvg-js/index.js', import.meta.url).href,
    new URL('../../../../stellar/node_modules/@resvg/resvg-js/index.mjs', import.meta.url).href,
    ...(process.env.STELLAR_SOURCE_REPO && path.isAbsolute(process.env.STELLAR_SOURCE_REPO) ? ['index.js','index.mjs'].map(file => pathToFileURL(path.join(process.env.STELLAR_SOURCE_REPO, 'node_modules', '@resvg', 'resvg-js', file)).href) : []),
  ];
  let lastErr = null;
  for (const url of fallbacks) {
    try {
      const mod = await import(url);
      const Resvg = mod?.Resvg || mod?.default?.Resvg;
      if (Resvg) return Resvg;
    } catch (err) {
      lastErr = err;
    }
  }
  throw new RenderError(
    'RENDER_UNAVAILABLE',
    '本地渲染组件 @resvg/resvg-js 不可用：' + (lastErr && lastErr.message ? lastErr.message : '未找到模块'),
    '可在 stellar-lite 安装 @resvg/resvg-js，或确认 STELLAR_SOURCE_REPO/node_modules 存在。',
  );
}

/** 纯内存渲染：不写盘、不接受路径或 URL。供受限 worker 与旧函数复用。 */
export async function renderSvgToPngBuffer(svg, { width = 1080, fontFiles = null, fontFamily = '' } = {}) {
  assertSafeSvg(svg);
  const w = Math.max(160, Math.min(2400, Math.round(Number(width) || 1080)));
  const Resvg = await loadResvg();
  const resolved = resolveDiagramFonts();
  const files = Array.isArray(fontFiles) && fontFiles.length ? fontFiles : (resolved.files.length ? resolved.files : RENDER_FONT_FILES);
  const family = fontFamily || resolved.family || 'Microsoft YaHei';
  try {
    const resvg = new Resvg(svg, {
      fitTo: { mode: 'width', value: w },
      background: '#ffffff',
      font: { loadSystemFonts: true, fontFiles: files, defaultFontFamily: family },
    });
    const rendered = resvg.render();
    const png = rendered.asPng();
    return { buffer: png, width: rendered.width, height: rendered.height };
  } catch (err) {
    if (err instanceof RenderError) throw err;
    throw new RenderError('RENDER_FAILED', 'PNG 渲染失败：' + (err && err.message ? err.message : String(err)), '检查 SVG 与字体配置；缺中文请安装微软雅黑或 Noto Sans CJK SC。');
  }
}

/**
 * 渲染并落盘。返回的 file 是 PNG 绝对路径，svgFile 是同时保留的 SVG（方便排查）。
 * 文件名只由前缀/时间/内容哈希决定，不接受调用方给路径。旧的三类绘图仍走这里。
 */
export async function renderSvgToPng(svg, { width = 512, prefix = 'diagram', prune = true, fontFiles = null, fontFamily = '' } = {}) {
  assertSafeSvg(svg);
  const w = Math.max(160, Math.min(2400, Math.round(Number(width) || 512)));
  await fs.mkdir(GENERATE_DIR, { recursive: true });
  const safePrefix = String(prefix || 'diagram').replace(/[^a-z0-9_-]/gi, '').slice(0, 24) || 'diagram';
  const hash = crypto.createHash('sha1').update(svg).digest('hex').slice(0, 8);
  const name = safePrefix + '-' + stamp() + '-' + hash;
  const pngFile = path.join(GENERATE_DIR, name + '.png');
  const svgFile = path.join(GENERATE_DIR, name + '.svg');
  const rendered = await renderSvgToPngBuffer(svg, { width: w, fontFiles, fontFamily });
  const png = rendered.buffer;
  await writeAtomic(svgFile, Buffer.from(svg, 'utf8'));
  await writeAtomic(pngFile, png);
  if (prune) await pruneOutputs().catch(() => {});
  return {
    file: pngFile,
    svgFile,
    width: rendered.width,
    height: rendered.height,
    bytes: png.length,
  };
}

/** 只保留最近 200 组、最多 7 天，防止 generate/ 无限增长。 */
export async function pruneOutputs({ maxFiles = 200, maxAgeDays = 7, now = Date.now() } = {}) {
  let names;
  try { names = await fs.readdir(GENERATE_DIR); } catch { return { removed: 0 }; }
  const entries = [];
  for (const name of names) {
    if (!/\.(png|svg)$/i.test(name)) continue;
    const file = path.join(GENERATE_DIR, name);
    try {
      const st = await fs.stat(file);
      entries.push({ file, mtime: st.mtimeMs });
    } catch { /* ignore */ }
  }
  entries.sort((a, b) => b.mtime - a.mtime);
  const cutoff = now - maxAgeDays * 24 * 3600 * 1000;
  let removed = 0;
  const pngs = entries.filter((e) => /\.png$/i.test(e.file));
  const keepBases = new Set(pngs.slice(0, maxFiles).map((e) => path.basename(e.file).replace(/\.png$/i, '')));
  for (const e of entries) {
    const base = path.basename(e.file).replace(/\.(png|svg)$/i, '');
    const tooOld = e.mtime < cutoff;
    const overLimit = !keepBases.has(base);
    if (!tooOld && !overLimit) continue;
    try { await fs.rm(e.file, { force: true }); removed += 1; } catch { /* ignore */ }
  }
  return { removed };
}
