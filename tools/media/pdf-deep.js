import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { atomicWriteJson } from '../../core/config.js';
import { loadPdfJs } from './doc-extract.js';

const execFileAsync = promisify(execFile);
const cmdProbeCache = new Map();
let activePdfSubprocs = 0;
const pdfSubprocWaiters = [];

async function withPdfSubprocLimit(fn, limit = 2) {
  while (activePdfSubprocs >= limit) {
    await new Promise((resolve) => pdfSubprocWaiters.push(resolve));
  }
  activePdfSubprocs += 1;
  try {
    return await fn();
  } finally {
    activePdfSubprocs -= 1;
    const next = pdfSubprocWaiters.shift();
    if (next) next();
  }
}

const DEFAULT_OCR_URL = 'https://api.deepseek.com/v1/tools/ocr';
const MAX_OCR_BYTES = 100 * 1024 * 1024;
const MAX_CHAPTER_SPAN = 30;
const OUTLINE_CACHE_VERSION = 2;

const OCR_BLOCKS_RE = /<[|｜]ref[|｜]>([\s\S]*?)<[|｜]\/ref[|｜]>\s*<[|｜]box[|｜]>\s*\[\[\s*([^\]]+?)\s*\]\]\s*<[|｜]\/box[|｜]>/g;
const OCR_REF_RE = /<[|｜]ref[|｜]>([\s\S]*?)<[|｜]\/ref[|｜]>/g;
const OCR_TYPE_WORDS = new Set([
  'text', 'title', 'table', 'image', 'figure', 'formula', 'equation', 'caption',
  'header', 'footer', 'page_number', 'page-number', 'list', 'reference', 'code', 'other',
]);

function ocrTypeWord(v) {
  return String(v || '').replace(/<[|｜]\/?[^|｜>]+[|｜]>/g, '').trim().toLowerCase();
}

export function stripOcrMarkup(text) {
  return String(text || '')
    .replace(OCR_REF_RE, (_, inner) => (OCR_TYPE_WORDS.has(ocrTypeWord(inner)) ? '' : inner))
    .replace(/<[|｜]box[|｜]>[\s\S]*?<[|｜]\/box[|｜]>/g, '')
    .replace(/<[|｜]\/?[^|｜>]+[|｜]>/g, '')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function extractOcrBlocks(text) {
  const source = String(text || '');
  const out = [];
  const re = new RegExp(OCR_BLOCKS_RE.source, 'g');
  let m;
  while ((m = re.exec(source))) {
    const nums = m[2].split(',').map((x) => Number(String(x).trim()));
    const start = re.lastIndex;
    const next = source.slice(start).search(/<[|｜]ref[|｜]>/);
    const trailing = next >= 0 ? source.slice(start, start + next) : source.slice(start);
    const label = ocrTypeWord(m[1]);
    const typed = OCR_TYPE_WORDS.has(label);
    const body = [typed ? '' : stripOcrMarkup(m[1]), stripOcrMarkup(trailing)].filter(Boolean).join('\n').trim();
    re.lastIndex = next >= 0 ? start + next : source.length;
    if (nums.length !== 4 || nums.some((n) => !Number.isFinite(n))) continue;
    const [x0, y0, x1, y1] = nums.map((n) => Math.max(0, Math.min(1000, n)));
    out.push({ text: body, type: typed ? label : '', x0, y0, x1, y1, w: Math.max(0, x1 - x0), h: Math.max(0, y1 - y0) });
  }
  return out;
}

function tidyPdfText(s) {
  return String(s || '')
    .normalize('NFKC')
    .replace(/\r\n?/g, '\n')
    .replace(/([\u4e00-\u9fff])\s+([\u4e00-\u9fff])/g, '$1$2')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function resolveOcrConfig(cfg = {}) {
  const raw = cfg?.ocr && typeof cfg.ocr === 'object' ? cfg.ocr : {};
  const envProv = String(process.env.STELLAR_OCR_PROVIDER || '').trim().toLowerCase();
  const provRaw = ['local', 'auto', 'deepseek'].includes(envProv) ? envProv : String(raw.provider || 'auto').trim().toLowerCase();
  const provider = ['local', 'auto', 'deepseek'].includes(provRaw) ? provRaw : 'auto';
  const purpose = raw.purpose === 'text_recognition' ? 'text_recognition' : 'rich_layout_recognition';
  const apiUrl = String(raw.apiUrl || DEFAULT_OCR_URL).trim() || DEFAULT_OCR_URL;
  let apiKey = String(process.env.STELLAR_OCR_API_KEY || raw.apiKey || '').trim();
  if (!apiKey && cfg?.model?.apiKey && /deepseek\.com/i.test(String(cfg.model?.baseUrl || ''))) {
    apiKey = String(cfg.model.apiKey).trim();
  }
  return {
    provider,
    purpose,
    apiUrl,
    apiKey,
    timeoutMs: Math.max(10_000, Math.min(240_000, Number(raw.timeoutMs) || 180_000)),
  };
}

function fileCacheKey(filePath) {
  const st = fs.statSync(filePath);
  const hash = crypto.createHash('sha1').update(`${st.size}-${Math.round(st.mtimeMs)}`).digest('hex').slice(0, 16);
  return { key: hash, size: st.size, mtimeMs: st.mtimeMs };
}

function cacheDirFor(paths, key) {
  return path.join(paths.stateDir, 'pdf-cache', key);
}

function readJsonSafe(file) {
  try {
    if (!fs.existsSync(file)) return null;
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function isLikelyTocLine(line) {
  const s = String(line || '').trim();
  if (!s) return false;
  if (/[.…·．‥]{2,}\s*\d{1,4}\s*$/.test(s)) return true;
  return /\s\d{1,4}\s*$/.test(s) && s.length <= 100;
}

function readCachedOcrPages(filePath, { paths = null, cfg = {} } = {}) {
  if (!paths) return null;
  const abs = path.resolve(String(filePath || ''));
  if (!fs.existsSync(abs)) return null;
  try {
    const ocrCfg = resolveOcrConfig(cfg);
    const info = fileCacheKey(abs);
    const cacheFile = path.join(cacheDirFor(paths, info.key), 'deepseek-ocr-' + ocrCfg.purpose + '.json');
    const cached = readJsonSafe(cacheFile);
    if (cached && cached.version === 1 && Array.isArray(cached.pages) && cached.pages.length) return cached.pages;
  } catch {}
  return null;
}

export async function ocrWithDeepSeek(filePath, { paths = null, cfg = {}, fetcher = fetch } = {}) {
  const ocrCfg = resolveOcrConfig(cfg);
  const abs = path.resolve(String(filePath || ''));
  if (!fs.existsSync(abs)) return { ok: false, code: 'ocr_not_found', error: `找不到文件：${abs}` };
  const info = fileCacheKey(abs);
  if (info.size <= 0) return { ok: false, code: 'ocr_empty', error: '文件为空' };
  if (info.size > MAX_OCR_BYTES) {
    return { ok: false, code: 'ocr_too_large', error: `PDF 超过 DeepSeek OCR 100 MiB 上限（当前 ${(info.size / 1048576).toFixed(1)} MiB）` };
  }

  const cacheFile = paths ? path.join(cacheDirFor(paths, info.key), `deepseek-ocr-${ocrCfg.purpose}.json`) : '';
  if (cacheFile) {
    const cached = readJsonSafe(cacheFile);
    if (cached && cached.version === 1 && Array.isArray(cached.pages) && cached.pages.length) {
      return { ok: true, cached: true, ...cached };
    }
  }

  if (!ocrCfg.apiKey) {
    return {
      ok: false,
      code: 'ocr_no_key',
      error: '未配置 DeepSeek OCR API Key（可在 config.json 的 ocr.apiKey 或 model.apiKey 设置）',
    };
  }

  const buf = fs.readFileSync(abs);
  const form = new FormData();
  form.append('file', new Blob([buf], { type: 'application/pdf' }), path.basename(abs));
  form.append('purpose', ocrCfg.purpose);

  let res;
  try {
    res = await fetcher(ocrCfg.apiUrl, {
      method: 'POST',
      headers: { authorization: `Bearer ${ocrCfg.apiKey}` },
      body: form,
      signal: AbortSignal.timeout(ocrCfg.timeoutMs),
    });
  } catch (err) {
    const timedOut = err?.name === 'TimeoutError' || err?.name === 'AbortError';
    return {
      ok: false,
      code: timedOut ? 'ocr_timeout' : 'ocr_network',
      error: timedOut ? `DeepSeek OCR 超时（${Math.round(ocrCfg.timeoutMs / 1000)}s）` : `DeepSeek OCR 请求失败：${err?.message || err}`,
    };
  }

  const rawText = await res.text().catch(() => '');
  let body = null;
  try { body = rawText ? JSON.parse(rawText) : null; } catch {}

  if (!res.ok || body?.error) {
    const detail = body?.error?.message || body?.error?.code || rawText.slice(0, 200);
    const map = {
      401: 'ocr_auth',
      402: 'ocr_balance',
      403: 'ocr_auth',
      408: 'ocr_timeout',
      413: 'ocr_too_large',
      429: 'ocr_rate_limit',
    };
    const code = map[res.status] || (res.status >= 500 ? 'ocr_upstream' : 'ocr_http');
    return { ok: false, code, error: `DeepSeek OCR 错误 (${res.status || 'api'}): ${detail || '请求被拒绝'}` };
  }

  const rawPages = Array.isArray(body?.pages) ? body.pages : [];
  if (!rawPages.length) return { ok: false, code: 'ocr_empty_result', error: 'DeepSeek OCR 未返回任何页面结果' };
  const firstIdx = Number(rawPages[0]?.index);
  const offset = Number.isFinite(firstIdx) && firstIdx === 0 ? 1 : 0;
  const pages = rawPages.map((p, i) => {
    const raw = String(p?.text || '');
    const idx = Number(p?.index);
    return {
      page: Number.isFinite(idx) ? idx + offset : i + 1,
      text: tidyPdfText(stripOcrMarkup(raw)),
      blocks: extractOcrBlocks(raw),
      incomplete: String(p?.finish_reason || p?.finishReason || '').toLowerCase() === 'length',
    };
  });

  const payload = { version: 1, provider: 'deepseek', purpose: ocrCfg.purpose, pageCount: pages.length, pages };
  if (cacheFile) atomicWriteJson(cacheFile, payload);
  return { ok: true, cached: false, ...payload };
}

async function cmdExists(cmd) {
  if (cmdProbeCache.has(cmd)) return cmdProbeCache.get(cmd);
  const finder = process.platform === 'win32' ? 'where' : 'which';
  let found = false;
  try {
    const { stdout } = await execFileAsync(finder, [cmd], { encoding: 'utf8', timeout: 2000 });
    found = Boolean(String(stdout || '').trim());
  } catch {
    found = false;
  }
  cmdProbeCache.set(cmd, found);
  return found;
}

async function tryLocalTesseractPages(filePath, pageNums = []) {
  if (!pageNums.length || !(await cmdExists('pdftoppm')) || !(await cmdExists('tesseract'))) return null;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sl-tess-'));
  const byPage = new Map();
  try {
    for (const p of pageNums.slice(0, 15)) {
      const prefix = path.join(tmpDir, `p_${p}`);
      await withPdfSubprocLimit(() => execFileAsync('pdftoppm', ['-png', '-singlefile', '-r', '150', '-f', String(p), '-l', String(p), filePath, prefix], {
        timeout: 20_000,
      }));
      const pngPath = `${prefix}.png`;
      if (!fs.existsSync(pngPath)) continue;
      let txt = '';
      try {
        const res = await withPdfSubprocLimit(() => execFileAsync('tesseract', [pngPath, 'stdout', '-l', 'chi_sim+eng'], { encoding: 'utf8', timeout: 25_000 }));
        txt = res.stdout || '';
      } catch {
        try {
          const res = await withPdfSubprocLimit(() => execFileAsync('tesseract', [pngPath, 'stdout', '-l', 'eng'], { encoding: 'utf8', timeout: 25_000 }));
          txt = res.stdout || '';
        } catch {}
      }
      byPage.set(p, { page: p, text: tidyPdfText(txt), blocks: [], provider: 'tesseract' });
    }
    return byPage.size ? byPage : null;
  } catch {
    return null;
  } finally {
    try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
}

async function openPdfDoc(filePath) {
  const pdfjs = await loadPdfJs();
  const data = new Uint8Array(fs.readFileSync(filePath));
  return await pdfjs.getDocument({
    data,
    useSystemFonts: false,
    isEvalSupported: false,
    disableFontFace: true,
    verbosity: 0,
  }).promise;
}

async function extractPageTextViaPdfJs(doc, pageNum) {
  const page = await doc.getPage(pageNum);
  const content = await page.getTextContent();
  let text = '';
  let lastY = null;
  for (const item of content.items || []) {
    const str = String(item?.str ?? '');
    if (!str) continue;
    const y = Array.isArray(item.transform) ? item.transform[5] : null;
    if (lastY != null && y != null && Math.abs(y - lastY) > 2.5) text += '\n';
    else if (item.hasEOL) text += '\n';
    text += str;
    lastY = y;
  }
  const cleaned = tidyPdfText(text);
  const visibleChars = cleaned.replace(/\s+/g, '').length;
  return { page: pageNum, text: cleaned, visibleChars };
}

async function resolveOutlinePageIndex(doc, dest) {
  try {
    let ref = dest;
    if (typeof dest === 'string') ref = await doc.getDestination(dest);
    if (Array.isArray(ref) && ref[0]) {
      const idx = await doc.getPageIndex(ref[0]);
      if (Number.isInteger(idx) && idx >= 0) return idx + 1;
    }
  } catch {}
  return 0;
}

export async function pdfOutline(filePath, { paths = null, cfg = {}, ocr = 'auto', fetcher = fetch } = {}) {
  const abs = path.resolve(String(filePath || ''));
  const info = fileCacheKey(abs);
  const outlineCache = paths ? path.join(cacheDirFor(paths, info.key), 'outline.json') : '';
  const cached = outlineCache ? readJsonSafe(outlineCache) : null;
  if (cached && cached.version === OUTLINE_CACHE_VERSION && Array.isArray(cached.chapters)) {
    return { ok: true, cached: true, ...cached };
  }

  const doc = await openPdfDoc(abs);
  const totalPages = Math.max(0, Number(doc.numPages) || 0);
  const chapters = [];
  let source = 'none';

  const rawOutline = await doc.getOutline().catch(() => null);
  if (Array.isArray(rawOutline) && rawOutline.length >= 2) {
    source = 'pdf_outline';
    const flat = [];
    const walk = (nodes, depth = 0) => {
      for (const n of nodes || []) {
        if (depth <= 1 && n?.title) flat.push({ title: String(n.title).trim(), dest: n.dest });
        if (depth === 0 && Array.isArray(n?.items) && n.items.length) walk(n.items, depth + 1);
      }
    };
    walk(rawOutline);
    let idx = 1;
    for (const item of flat.slice(0, 80)) {
      const p = await resolveOutlinePageIndex(doc, item.dest);
      if (p > 0) chapters.push({ num: idx++, title: item.title.slice(0, 80), startPage: p, endPage: 0, confidence: 'outline' });
    }
  }

  const scanCap = Math.min(totalPages, 25);
  let sampleChars = 0;
  const pageTexts = [];
  for (let p = 1; p <= scanCap; p += 1) {
    const pt = await extractPageTextViaPdfJs(doc, p);
    sampleChars += pt.visibleChars;
    pageTexts.push(pt);
  }
  const avgChars = scanCap > 0 ? sampleChars / scanCap : 0;
  const suspectScan = totalPages > 0 && avgChars < 20;
  let ocrUsed = false;
  let ocrCacheUsed = false;
  let ocrError = '';

  if (chapters.length < 2) {
    const chRe = /^(?:第\s*[一二三四五六七八九十百0-9]+\s*[章篇节讲]\s*[^\n]{0,50}|chapter\s+\d+\b[^\n]{0,50})/i;
    const seenStarts = new Set();
    const seenChapters = new Set();
    let tocTextRows = pageTexts;
    let chapterConfidence = suspectScan ? 'ocr_toc' : 'text_toc';
    if (suspectScan && ocr !== 'off') {
      if (ocr === 'deepseek') {
        const res = await ocrWithDeepSeek(abs, { paths, cfg, fetcher });
        if (res.ok) {
          tocTextRows = res.pages;
          ocrUsed = true;
          ocrCacheUsed = Boolean(res.cached);
          chapterConfidence = 'ocr_toc';
        } else {
          ocrError = res.error || res.code || 'OCR 失败';
        }
      } else if (ocr !== 'local') {
        const pages = readCachedOcrPages(abs, { paths, cfg });
        if (pages) {
          tocTextRows = pages;
          ocrUsed = true;
          ocrCacheUsed = true;
          chapterConfidence = 'ocr_cache';
        }
      }
    }
    let idx = 1;
    for (const pt of tocTextRows) {
      for (const line of String(pt.text || '').split('\n').slice(0, 12)) {
        const clean = line.trim();
        const m = chRe.exec(clean);
        if (!m || isLikelyTocLine(clean) || seenStarts.has(pt.page)) continue;
        const zh = /^第\s*([0-9一二三四五六七八九十百]+)\s*([章篇节讲])/.exec(clean);
        const en = /^chapter\s+(\d+)/i.exec(clean);
        const chapterKey = zh ? 'zh:' + zh[1] + ':' + zh[2] : en ? 'en:' + en[1] : clean.replace(/\s+/g, '').slice(0, 24);
        if (seenChapters.has(chapterKey)) continue;
        seenChapters.add(chapterKey);
        seenStarts.add(pt.page);
        chapters.push({ num: idx++, title: clean.slice(0, 80), startPage: pt.page, endPage: 0, confidence: chapterConfidence });
        break;
      }
    }
    if (chapters.length) source = chapterConfidence;
  }

  chapters.sort((a, b) => a.startPage - b.startPage);
  for (let i = 0; i < chapters.length; i += 1) {
    const next = chapters[i + 1];
    chapters[i].endPage = next ? Math.max(chapters[i].startPage, next.startPage - 1) : totalPages;
  }

  const out = {
    version: OUTLINE_CACHE_VERSION,
    totalPages,
    suspectScan,
    source,
    chapterCount: chapters.length,
    chapters,
  };
  if (ocrUsed) out.ocrUsed = true;
  if (ocrCacheUsed) out.ocrCacheUsed = true;
  if (ocrError) out.ocrError = ocrError;
  if (ocrCacheUsed) {
    out.hint = chapters.length
      ? '章节目录来自已有 OCR 缓存，未发起新的 OCR 请求。'
      : '已读取已有 OCR 缓存，但未识别到章标题；可用 pdf_read 的 pages 范围按页读取。';
  } else if (!chapters.length) {
    if (ocrError) {
      out.hint = '扫描型 PDF 的文字目录不可用；显式 OCR 失败：' + ocrError + '。可改用 pdf_read 的 pages 范围并显式指定 ocr。';
    } else if (ocrUsed) {
      out.hint = '已执行显式 OCR，但未从结果中识别到章标题；可用 pdf_read 的 pages 范围按页读取。';
    } else if (suspectScan) {
      out.hint = '这是扫描型 PDF，未发现可用的文字目录；pdf_outline 不会自动发起 OCR。可用 pdf_read 的 pages 范围并显式指定 ocr，或先让该文件生成 OCR 缓存。';
    } else {
      out.hint = '未从 PDF 中识别到章节标题；请改用 pdf_read 的 pages 范围。';
    }
  } else if (ocrUsed) {
    out.hint = '章节目录来自本次显式 OCR。';
  }
  if (outlineCache) atomicWriteJson(outlineCache, out);
  return { ok: true, cached: false, ...out };
}

function parsePageRangeSpec(spec, totalPages) {
  const s = String(spec || '').trim();
  const m = /^(\d+)(?:\s*[-~]\s*(\d+))?$/.exec(s);
  if (!m) return null;
  const start = Math.max(1, Math.min(totalPages || 1, Number(m[1]) || 1));
  const end = Math.max(start, Math.min(totalPages || start, Number(m[2] || start) || start));
  return { startPage: start, endPage: end };
}

export async function pdfReadDeep(filePath, {
  paths = null,
  cfg = {},
  chapter = null,
  pages = '',
  startPage = null,
  endPage = null,
  maxChars = 12000,
  ocr = 'auto',
  fetcher = fetch,
} = {}) {
  const abs = path.resolve(String(filePath || ''));
  const doc = await openPdfDoc(abs);
  const totalPages = Math.max(0, Number(doc.numPages) || 0);
  if (!totalPages) return { ok: false, code: 'pdf_empty', error: 'PDF 页数为 0' };

  let s = Math.max(1, Number(startPage) || 1);
  let e = endPage ? Math.max(s, Number(endPage) || s) : Math.min(totalPages, s + 9);

  if (pages) {
    const parsed = parsePageRangeSpec(pages, totalPages);
    if (!parsed) return { ok: false, code: 'bad_pages', error: `无效页码范围：${pages}（示例："10-18"）` };
    s = parsed.startPage;
    e = parsed.endPage;
  } else if (chapter !== null && chapter !== undefined && chapter !== '') {
    const ol = await pdfOutline(abs, { paths, cfg, ocr, fetcher });
    const want = String(chapter).trim().toLowerCase();
    const hit = ol.chapters.find((c) => String(c.num) === want || c.title.toLowerCase().includes(want));
    if (!hit) {
      return {
        ok: false,
        code: 'chapter_not_found',
        error: `未在目录中找到第「${chapter}」章`,
        chapters: ol.chapters.slice(0, 20),
        hint: '先查看 chapters 返回的页码，或改传 pages:"起始页-结束页"。',
      };
    }
    s = hit.startPage;
    e = hit.endPage || Math.min(totalPages, s + 14);
  }

  s = Math.max(1, Math.min(totalPages, s));
  e = Math.min(totalPages, Math.min(e, s + MAX_CHAPTER_SPAN - 1));

  const rawPages = [];
  const needOcrPages = [];
  for (let p = s; p <= e; p += 1) {
    const pt = await extractPageTextViaPdfJs(doc, p);
    rawPages.push(pt);
    if (pt.visibleChars < 20) needOcrPages.push(p);
  }

  let ocrMap = new Map();
  let ocrProvider = 'none';
  let ocrError = '';

  if (needOcrPages.length && ocr !== 'off') {
    const ocrCfg = resolveOcrConfig(cfg);
    const mode = ['local', 'deepseek', 'auto'].includes(String(ocr || '').toLowerCase()) ? String(ocr).toLowerCase() : ocrCfg.provider;
    if (mode === 'local' || mode === 'auto') {
      const localRes = await tryLocalTesseractPages(abs, needOcrPages);
      if (localRes) {
        ocrMap = localRes;
        ocrProvider = 'tesseract';
      }
    }
    if (!ocrMap.size && (mode === 'deepseek' || mode === 'auto')) {
      const ds = await ocrWithDeepSeek(abs, { paths, cfg, fetcher });
      if (ds.ok) {
        ocrMap = new Map(ds.pages.map((p) => [p.page, p]));
        ocrProvider = 'deepseek';
      } else {
        ocrError = ds.error || ds.code || 'OCR 失败';
        if (mode === 'deepseek') return { ok: false, code: ds.code || 'ocr_failed', error: ds.error, totalPages };
      }
    }
  }

  const blocks = [];
  let totalVisible = 0;
  for (const pt of rawPages) {
    const o = ocrMap.get(pt.page);
    const chosen = (o && o.text && pt.visibleChars < 20) ? o.text : pt.text;
    totalVisible += chosen.replace(/\s+/g, '').length;
    blocks.push(`【第 ${pt.page} 页${o && pt.visibleChars < 20 ? ` · ${ocrProvider}` : ''}】\n${chosen || '（本页无可提取文字）'}`);
  }

  if (totalVisible < 20 && needOcrPages.length === rawPages.length) {
    return {
      ok: false,
      code: ocrError ? 'ocr_failed' : 'suspect_scan',
      suspectScan: true,
      totalPages,
      startPage: s,
      endPage: e,
      error: ocrError || '所选 PDF 页面为扫描件且未配置可用 OCR 引擎，无法提取正文',
      hint: '请在配置中启用 DeepSeek OCR（ocr.apiKey / deepseek model key），或在主机安装 poppler-utils + tesseract-ocr。',
    };
  }

  const fullText = blocks.join('\n\n');
  const cap = Math.max(500, Math.min(Number(maxChars) || 12000, 120000));
  const clipped = fullText.length > cap;
  return {
    ok: true,
    totalPages,
    startPage: s,
    endPage: e,
    ocrUsed: ocrMap.size > 0,
    ocrProvider,
    chars: fullText.length,
    clipped,
    fullText,
    text: clipped ? fullText.slice(0, cap) : fullText,
  };
}

export async function pdfExtractFigure(filePath, {
  paths,
  cfg = {},
  chapter = null,
  page = null,
  figure = '',
  ocr = 'auto',
  fetcher = fetch,
} = {}) {
  const abs = path.resolve(String(filePath || ''));
  const doc = await openPdfDoc(abs);
  const totalPages = Math.max(0, Number(doc.numPages) || 0);
  if (!totalPages) return { ok: false, code: 'pdf_empty', error: 'PDF 页数为 0' };

  let targetPage = Number(page) || 0;
  const figNeedle = String(figure || '').trim().toLowerCase().replace(/^图\s*/, '').replace(/^fig\.?\s*/i, '');

  let s = 1;
  let e = Math.min(totalPages, 25);
  if (chapter !== null && chapter !== undefined && chapter !== '') {
    const ol = await pdfOutline(abs, { paths, cfg, ocr, fetcher });
    const want = String(chapter).trim().toLowerCase();
    const hit = ol.chapters.find((c) => String(c.num) === want || c.title.toLowerCase().includes(want));
    if (hit) {
      s = hit.startPage;
      e = hit.endPage || Math.min(totalPages, s + 20);
    }
  }

  let captionMatch = '';
  if (!targetPage && figNeedle) {
    const figRe = new RegExp(`(?:图|fig(?:ure)?\\.?)\\s*${figNeedle.replace(/[-.]/g, '[-.\\s口]?')}`, 'i');
    for (let p = s; p <= e; p += 1) {
      const pt = await extractPageTextViaPdfJs(doc, p);
      const m = figRe.exec(pt.text || '');
      if (m) {
        targetPage = p;
        captionMatch = m[0];
        break;
      }
    }
    if (!targetPage && ocr !== 'off') {
      const ocrCfg = resolveOcrConfig(cfg);
      if (ocr === 'deepseek' || ocrCfg.provider === 'deepseek' || (ocrCfg.provider === 'auto' && ocrCfg.apiKey)) {
        const ds = await ocrWithDeepSeek(abs, { paths, cfg, fetcher });
        if (ds.ok) {
          for (const op of ds.pages) {
            if (op.page < s || op.page > e) continue;
            const m = figRe.exec(op.text || '');
            if (m) {
              targetPage = op.page;
              captionMatch = m[0];
              break;
            }
          }
        }
      }
    }
  }

  if (!targetPage || targetPage < 1 || targetPage > totalPages) {
    return {
      ok: false,
      code: 'figure_not_found',
      error: figNeedle ? `未能定位图注「${figure}」所在页码` : 'pdf_figure 需要传 page 或 chapter + figure',
      hint: '可直接指定 page 页码（如 page: 12）。',
    };
  }

  if (!(await cmdExists('pdftoppm'))) {
    return {
      ok: false,
      code: 'pdf_render_unavailable',
      page: targetPage,
      error: '当前运行环境未安装 pdftoppm（poppler-utils），无法将 PDF 页面渲染为 PNG 插图',
      hint: '在服务器安装 poppler-utils（apt-get install -y poppler-utils）即可启用 PDF 插图截取。',
    };
  }

  const outDir = path.join(paths.mediaDir, 'pdf-figures');
  fs.mkdirSync(outDir, { recursive: true });
  const prefix = path.join(outDir, `fig-${Date.now().toString(36)}-p${targetPage}`);
  await withPdfSubprocLimit(() => execFileAsync('pdftoppm', ['-png', '-singlefile', '-r', '150', '-f', String(targetPage), '-l', String(targetPage), abs, prefix], {
    timeout: 25_000,
  }));
  const outPng = `${prefix}.png`;
  if (!fs.existsSync(outPng)) {
    return { ok: false, code: 'pdf_render_failed', page: targetPage, error: 'pdftoppm 未生成 PNG 文件' };
  }
  const pngBuf = fs.readFileSync(outPng);
  return {
    ok: true,
    page: targetPage,
    caption: captionMatch || `第 ${targetPage} 页`,
    file: outPng,
    bytes: pngBuf.length,
    __visionImages: [{ mime: 'image/png', base64: pngBuf.toString('base64'), label: `PDF 第${targetPage}页` }],
  };
}
