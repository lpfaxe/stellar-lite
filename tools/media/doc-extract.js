import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';
import { pathToFileURL } from 'node:url';
import { extractLegacyOffice, isOle2Buffer } from './legacy-office.js';

export const MAX_INPUT_BYTES = 60 * 1024 * 1024;
export const MAX_LARGE_INPUT_BYTES = 100 * 1024 * 1024;
const MAX_ZIP_ENTRY_BYTES = 32 * 1024 * 1024;

const KIND_LABEL = {
  pdf: 'PDF',
  docx: 'Word 文档（docx）',
  doc: '老式 Word 文档（doc）',
  wps: 'WPS 文字（wps）',
  xlsx: 'Excel 表格（xlsx）',
  xls: '老式 Excel 表格（xls）',
  et: 'WPS 表格（et）',
  pptx: 'PPT 演示（pptx）',
  ppt: '老式 PPT 演示（ppt）',
  dps: 'WPS 演示（dps）',
  odt: 'OpenDocument 文档',
  ods: 'OpenDocument 表格',
  odp: 'OpenDocument 演示',
  csv: 'CSV 表格',
  rtf: 'RTF 文档',
  html: '网页/HTML',
  text: '文本文件',
  zip: '压缩包',
  unknown: '未知格式',
};

const EXT_KIND = {
  '.pdf': 'pdf', '.docx': 'docx', '.doc': 'doc', '.wps': 'wps',
  '.xlsx': 'xlsx', '.xls': 'xls', '.et': 'et',
  '.pptx': 'pptx', '.ppt': 'ppt', '.dps': 'dps',
  '.odt': 'odt', '.ods': 'ods', '.odp': 'odp',
  '.csv': 'csv', '.tsv': 'csv', '.rtf': 'rtf',
  '.txt': 'text', '.md': 'text', '.json': 'text', '.log': 'text',
  '.yml': 'text', '.yaml': 'text', '.xml': 'text',
  '.html': 'html', '.htm': 'html',
};

export function kindLabel(kind) {
  return KIND_LABEL[kind] ?? KIND_LABEL.unknown;
}

function readZipEntries(buf) {
  const EOCD = 0x06054b50;
  let eocd = -1;
  const floor = Math.max(0, buf.length - 66_000);
  for (let i = buf.length - 22; i >= floor; i -= 1) {
    if (buf.readUInt32LE(i) === EOCD) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('压缩包结构异常（找不到目录结尾）');
  const count = buf.readUInt16LE(eocd + 10);
  let off = buf.readUInt32LE(eocd + 16);
  const entries = new Map();
  for (let i = 0; i < count && off + 46 <= buf.length; i += 1) {
    if (buf.readUInt32LE(off) !== 0x02014b50) break;
    const method = buf.readUInt16LE(off + 10);
    const compSize = buf.readUInt32LE(off + 20);
    const rawSize = buf.readUInt32LE(off + 24);
    const nameLen = buf.readUInt16LE(off + 28);
    const extraLen = buf.readUInt16LE(off + 30);
    const commentLen = buf.readUInt16LE(off + 32);
    const localOff = buf.readUInt32LE(off + 42);
    const name = buf.toString('utf8', off + 46, off + 46 + nameLen);
    entries.set(name, { method, compSize, rawSize, localOff });
    off += 46 + nameLen + extraLen + commentLen;
  }
  if (!entries.size) throw new Error('压缩包里没有可读条目');
  return entries;
}

function readZipFile(buf, entries, name) {
  const e = entries.get(name);
  if (!e) return null;
  if (e.rawSize > MAX_ZIP_ENTRY_BYTES) throw new Error('压缩包单条内容过大：' + name);
  const lo = e.localOff;
  if (lo + 30 > buf.length || buf.readUInt32LE(lo) !== 0x04034b50) throw new Error('压缩包条目损坏：' + name);
  const nameLen = buf.readUInt16LE(lo + 26);
  const extraLen = buf.readUInt16LE(lo + 28);
  const start = lo + 30 + nameLen + extraLen;
  const data = buf.subarray(start, start + e.compSize);
  if (e.method === 0) return Buffer.from(data);
  if (e.method === 8) return zlib.inflateRawSync(data, { maxOutputLength: MAX_ZIP_ENTRY_BYTES });
  throw new Error('压缩包里用了不支持的压缩方式(' + e.method + ')：' + name);
}

export function detectKind(buffer, fileName = '') {
  const ext = path.extname(String(fileName || '')).toLowerCase();
  if (buffer && buffer.length >= 5 && buffer.subarray(0, 5).toString('latin1') === '%PDF-') return 'pdf';
  if (buffer && buffer.length >= 4 && buffer[0] === 0x50 && buffer[1] === 0x4b && (buffer[2] === 0x03 || buffer[2] === 0x05 || buffer[2] === 0x07)) {
    try {
      const entries = readZipEntries(buffer);
      const names = [...entries.keys()];
      if (names.includes('word/document.xml')) return 'docx';
      if (names.includes('xl/workbook.xml')) return 'xlsx';
      if (names.includes('ppt/presentation.xml')) return 'pptx';
      if (names.includes('content.xml')) {
        const mime = readZipFile(buffer, entries, 'mimetype')?.toString('utf8') || '';
        if (mime.includes('opendocument.text')) return 'odt';
        if (mime.includes('opendocument.spreadsheet')) return 'ods';
        if (mime.includes('opendocument.presentation')) return 'odp';
      }
      if (EXT_KIND[ext] && ['docx', 'xlsx', 'pptx', 'odt', 'ods', 'odp'].includes(EXT_KIND[ext])) return EXT_KIND[ext];
      return 'zip';
    } catch {
      return EXT_KIND[ext] ?? 'zip';
    }
  }
  if (isOle2Buffer(buffer)) {
    if (EXT_KIND[ext] && ['doc', 'wps', 'xls', 'et', 'ppt', 'dps'].includes(EXT_KIND[ext])) return EXT_KIND[ext];
    return 'doc';
  }
  if (buffer && buffer.length >= 5 && buffer.subarray(0, 5).toString('latin1') === '{\\rtf') return 'rtf';
  const head = buffer ? buffer.subarray(0, 400).toString('utf8').trimStart().toLowerCase() : '';
  if (head.startsWith('<!doctype html') || head.startsWith('<html')) return 'html';
  if (EXT_KIND[ext]) return EXT_KIND[ext];
  return 'text';
}

function decodeXmlEntities(s) {
  return String(s).replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (m, key) => {
    if (key[0] === '#') {
      const hex = key[1] === 'x' || key[1] === 'X';
      const code = hex ? parseInt(key.slice(2), 16) : parseInt(key.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : m;
    }
    const map = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };
    return Object.prototype.hasOwnProperty.call(map, key) ? map[key] : m;
  });
}

function tidy(text) {
  return String(text ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/\u0000/g, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/[\u200b-\u200d\ufeff]/g, '')
    .trim();
}

function stripXml(xml, { paraTags = [], cellTags = [], brTags = [] } = {}) {
  let s = String(xml ?? '').replace(/<\?xml[\s\S]*?\?>/g, '');
  for (const t of brTags) s = s.replace(new RegExp('<' + t + '\\b[^>]*/?>', 'gi'), '\n');
  for (const t of cellTags) s = s.replace(new RegExp('</' + t + '>', 'gi'), '\t');
  for (const t of paraTags) s = s.replace(new RegExp('</' + t + '>', 'gi'), '\n');
  s = s.replace(/<[^>]+>/g, '');
  return tidy(decodeXmlEntities(s));
}

function docxToText(buf) {
  const entries = readZipEntries(buf);
  const parts = [];
  const read = (name) => readZipFile(buf, entries, name)?.toString('utf8') || '';
  const body = read('word/document.xml');
  if (!body) throw new Error('docx 里没有 word/document.xml');
  parts.push(stripXml(body, { paraTags: ['w:p'], brTags: ['w:br', 'w:cr'], cellTags: ['w:tc'] }));
  const extra = [...entries.keys()].filter((n) => /^word\/(header|footer)\d*\.xml$/.test(n)).sort();
  for (const name of extra.slice(0, 6)) {
    const text = stripXml(read(name), { paraTags: ['w:p'], brTags: ['w:br'], cellTags: ['w:tc'] });
    if (text) parts.push((/header/i.test(name) ? '【页眉】\n' : '【页脚】\n') + text);
  }
  return { text: parts.join('\n\n'), meta: {} };
}

function xlsxSharedStrings(buf, entries) {
  const xml = readZipFile(buf, entries, 'xl/sharedStrings.xml');
  if (!xml) return [];
  const out = [];
  const re = /<si\b[^>]*>([\s\S]*?)<\/si>/g;
  let m;
  while ((m = re.exec(xml.toString('utf8')))) {
    const ts = [...m[1].matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)].map((x) => x[1]);
    out.push(decodeXmlEntities(ts.join('')));
  }
  return out;
}

function colIndex(ref) {
  const m = /^([A-Z]+)/i.exec(String(ref || ''));
  if (!m) return -1;
  let n = 0;
  for (const ch of m[1].toUpperCase()) n = n * 26 + (ch.charCodeAt(0) - 64);
  return n - 1;
}

function xlsxToText(buf, { maxRows = 300, maxCols = 30 } = {}) {
  const entries = readZipEntries(buf);
  const wb = readZipFile(buf, entries, 'xl/workbook.xml');
  if (!wb) throw new Error('xlsx 里没有 xl/workbook.xml');
  const relsXml = readZipFile(buf, entries, 'xl/_rels/workbook.xml.rels')?.toString('utf8') ?? '';
  const relMap = new Map();
  for (const m of relsXml.matchAll(/<Relationship\b([^>]*)\/?>/g)) {
    const id = /Id="([^"]*)"/.exec(m[1])?.[1];
    const target = /Target="([^"]*)"/.exec(m[1])?.[1];
    if (id && target) relMap.set(id, target);
  }
  const shared = xlsxSharedStrings(buf, entries);
  const sheets = [];
  for (const m of wb.toString('utf8').matchAll(/<sheet\b([^>]*)\/?>/g)) {
    const attrs = m[1];
    const name = decodeXmlEntities(/name="([^"]*)"/.exec(attrs)?.[1] ?? 'Sheet');
    const rid = /r:id="([^"]*)"/.exec(attrs)?.[1] ?? '';
    sheets.push({ name, rid });
  }
  if (!sheets.length) throw new Error('xlsx 里没有工作表');
  const blocks = [];
  const meta = { sheets: sheets.map((s) => s.name) };
  for (const sheet of sheets) {
    const target = relMap.get(sheet.rid) || ('worksheets/sheet' + (sheets.indexOf(sheet) + 1) + '.xml');
    const full = target.startsWith('/') ? target.slice(1) : 'xl/' + target.replace(/^\.\//, '');
    const xmlBuf = readZipFile(buf, entries, full) ?? readZipFile(buf, entries, 'xl/' + target);
    if (!xmlBuf) { blocks.push('【' + sheet.name + '】（读不到内容）'); continue; }
    const xml = xmlBuf.toString('utf8');
    const rows = [];
    let rowCount = 0;
    for (const rm of xml.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)) {
      if (rowCount >= maxRows) { rows.push('…（表格行数超过 ' + maxRows + ' 行，已截断）'); break; }
      rowCount += 1;
      const cells = [];
      for (const cm of rm[1].matchAll(/<c\b([^>]*)>([\s\S]*?)<\/c>/g)) {
        const attrs = cm[1];
        const ref = /r="([^"]*)"/.exec(attrs)?.[1] ?? '';
        const type = /t="([^"]*)"/.exec(attrs)?.[1] ?? '';
        const idx = colIndex(ref);
        if (idx < 0 || idx >= maxCols) continue;
        const body = cm[2];
        let value = '';
        if (type === 's') {
          const v = /<v>([\s\S]*?)<\/v>/.exec(body)?.[1];
          value = v != null ? (shared[Number(v)] ?? '') : '';
        } else if (type === 'inlineStr') {
          const ts = [...body.matchAll(/<t\b[^>]*>([\s\S]*?)<\/t>/g)].map((x) => decodeXmlEntities(x[1]));
          value = ts.join('');
        } else if (type === 'str') {
          value = decodeXmlEntities(/<v>([\s\S]*?)<\/v>/.exec(body)?.[1] ?? '');
        } else if (type === 'b') {
          value = /<v>([\s\S]*?)<\/v>/.exec(body)?.[1] === '1' ? 'TRUE' : 'FALSE';
        } else {
          const v = /<v>([\s\S]*?)<\/v>/.exec(body)?.[1];
          value = v != null ? decodeXmlEntities(v) : '';
        }
        const text = String(value ?? '').replace(/\s*\n\s*/g, ' ').trim();
        if (text) cells.push({ idx, text });
      }
      if (cells.length) {
        const width = Math.max(...cells.map((c) => c.idx)) + 1;
        const arr = new Array(width).fill('');
        for (const c of cells) arr[c.idx] = c.text;
        rows.push(arr.join(' | '));
      }
    }
    blocks.push('【' + sheet.name + '】\n' + (rows.join('\n') || '（空表）'));
  }
  return { text: blocks.join('\n\n'), meta };
}

function pptxToText(buf) {
  const entries = readZipEntries(buf);
  const pres = readZipFile(buf, entries, 'ppt/presentation.xml')?.toString('utf8') ?? '';
  const relsXml = readZipFile(buf, entries, 'ppt/_rels/presentation.xml.rels')?.toString('utf8') ?? '';
  const relMap = new Map();
  for (const m of relsXml.matchAll(/<Relationship\b([^>]*)\/?>/g)) {
    const id = /Id="([^"]*)"/.exec(m[1])?.[1];
    const target = /Target="([^"]*)"/.exec(m[1])?.[1];
    if (id && target) relMap.set(id, target);
  }
  const slideIds = [...pres.matchAll(/<p:sldId\b([^>]*)\/?>/g)].map((m) => /r:id="([^"]*)"/.exec(m[1])?.[1]).filter(Boolean);
  const slides = [];
  if (slideIds.length) {
    for (const rid of slideIds) {
      const target = relMap.get(rid);
      if (target) slides.push('ppt/' + target.replace(/^\.\//, '').replace(/^\/?ppt\//, ''));
    }
  }
  if (!slides.length) {
    slides.push(...[...entries.keys()].filter((n) => /^ppt\/slides\/slide\d+\.xml$/.test(n))
      .sort((a, b) => Number(/(\d+)/.exec(a)[1]) - Number(/(\d+)/.exec(b)[1])));
  }
  const blocks = [];
  slides.forEach((name, i) => {
    const xml = readZipFile(buf, entries, name)?.toString('utf8') ?? '';
    const text = stripXml(xml, { paraTags: ['a:p'], brTags: ['a:br'] });
    blocks.push('【第 ' + (i + 1) + ' 页】\n' + (text || '（这一页没有文字，可能是图片）'));
  });
  return { text: blocks.join('\n\n'), meta: { slides: slides.length } };
}

function odfToText(buf) {
  const entries = readZipEntries(buf);
  const content = readZipFile(buf, entries, 'content.xml');
  if (!content) throw new Error('文档里没有 content.xml');
  const text = stripXml(content.toString('utf8'), {
    paraTags: ['text:p', 'text:h'],
    cellTags: ['table:table-cell'],
    brTags: ['text:line-break'],
  });
  return { text, meta: {} };
}

export async function loadPdfJs() {
  let lastErr = null;
  try {
    return await import('pdfjs-dist/legacy/build/pdf.mjs');
  } catch (e1) {
    lastErr = e1;
    try {
      return await import('../../../stellar/node_modules/pdfjs-dist/legacy/build/pdf.mjs');
    } catch (e2) {
      lastErr = e2;
      const fallbackUrl = process.env.STELLAR_SOURCE_REPO
        ? pathToFileURL(path.join(process.env.STELLAR_SOURCE_REPO, 'node_modules', 'pdfjs-dist', 'legacy', 'build', 'pdf.mjs')).href
        : '';
      try {
        if (!fallbackUrl) throw new Error('STELLAR_SOURCE_REPO is not set');
        return await import(fallbackUrl);
      } catch (e3) {
        lastErr = e3;
        throw new Error(`PDF 解析组件 pdfjs-dist 不可用：${lastErr?.message ?? String(lastErr)}。请在项目根目录运行 npm install 安装可选依赖，或确认 STELLAR_SOURCE_REPO/node_modules 存在。`);
      }
    }
  }
}

async function pdfToText(buf, { maxPages = 15, startPage = 1, endPage = null } = {}) {
  const pdfjs = await loadPdfJs();
  const doc = await pdfjs.getDocument({
    data: new Uint8Array(buf),
    useSystemFonts: false,
    isEvalSupported: false,
    disableFontFace: true,
    verbosity: 0,
  }).promise;
  const totalPages = Math.max(0, Number(doc.numPages) || 0);
  const s = Math.max(1, Math.min(totalPages || 1, Number(startPage) || 1));
  const reqMax = Math.max(1, Number(maxPages) || 15);
  const rawEnd = endPage !== null && endPage !== undefined && endPage !== ''
    ? Math.max(s, Number(endPage) || s)
    : s + reqMax - 1;
  const e = Math.min(totalPages, Math.min(s + reqMax - 1, rawEnd));
  const out = [];
  let visibleChars = 0;
  for (let p = s; p <= e; p += 1) {
    const page = await doc.getPage(p);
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
    const cleanPage = tidy(text);
    visibleChars += cleanPage.replace(/\s+/g, '').length;
    out.push('【第 ' + p + ' 页】\n' + cleanPage);
  }
  const readPages = e >= s ? (e - s + 1) : 0;
  const charsPerPage = readPages > 0 ? Number((visibleChars / readPages).toFixed(1)) : 0;
  const verdict = visibleChars === 0 || charsPerPage < 20 ? 'suspect_scan' : 'ok';
  return {
    text: out.join('\n\n'),
    meta: {
      pages: totalPages,
      startPage: s,
      endPage: e,
      readPages,
      visibleChars,
      charsPerPage,
      verdict,
      suspectScan: verdict !== 'ok',
    },
  };
}

export async function inspectPdfBuffer(buf, { samplePages = 5, inlineMaxPages = 10, inlineMaxChars = 6000 } = {}) {
  if (!Buffer.isBuffer(buf) || !buf.length) {
    return { ok: false, error: 'PDF 内容为空', hint: '请确认文件不为空。' };
  }
  if (buf.length < 5 || buf.subarray(0, 5).toString('latin1') !== '%PDF-') {
    return { ok: false, error: '该文件不是有效的 PDF（缺少 %PDF- 文件头）', hint: '如果这是 Word/Excel/文本文件，请改用 doc_read。' };
  }
  const pdfjs = await loadPdfJs();
  const doc = await pdfjs.getDocument({
    data: new Uint8Array(buf),
    useSystemFonts: false,
    isEvalSupported: false,
    disableFontFace: true,
    verbosity: 0,
  }).promise;
  const totalPages = Math.max(0, Number(doc.numPages) || 0);
  const capSample = Math.max(1, Math.min(20, Number(samplePages) || 5));
  const checkPages = totalPages <= inlineMaxPages ? totalPages : Math.min(totalPages, capSample);
  const res = await pdfToText(buf, { maxPages: checkPages, startPage: 1, endPage: checkPages });
  const text = tidy(String(res.text || '').normalize('NFKC'));
  const { visibleChars, charsPerPage, verdict, suspectScan } = res.meta;

  if (suspectScan) {
    return {
      ok: true,
      pages: totalPages,
      sampledPages: res.meta.readPages,
      visibleChars,
      charsPerPage,
      verdict: 'suspect_scan',
      suspectScan: true,
      inline: false,
      recommend: 'ocr_or_screenshot',
      hint: `前 ${res.meta.readPages} 页平均每页仅 ${charsPerPage} 个可见字符（< 20），高度疑似扫描件/图片版 PDF；切勿当成已读完正文，请告诉主人需要 OCR 或关键页截图。`,
    };
  }
  if (totalPages <= inlineMaxPages && visibleChars <= inlineMaxChars) {
    return {
      ok: true,
      pages: totalPages,
      sampledPages: res.meta.readPages,
      visibleChars,
      charsPerPage,
      verdict: 'ok',
      suspectScan: false,
      inline: true,
      inlineText: text,
      recommend: 'inline_done',
      hint: '小文件文本层完整，已直接返回全文，无需再次调用 pdf_read。',
    };
  }
  return {
    ok: true,
    pages: totalPages,
    sampledPages: res.meta.readPages,
    visibleChars,
    charsPerPage,
    verdict: 'ok',
    suspectScan: false,
    inline: false,
    recommend: 'paged_read',
    hint: `共 ${totalPages} 页且文字层正常（抽样 ${charsPerPage} 字/页），请用 pdf_read 传入 startPage / endPage 按需分段阅读。`,
  };
}

function decodeTextBuffer(buf) {
  if (!buf || !buf.length) return '';
  if (buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) return buf.toString('utf8', 3);
  if (buf[0] === 0xff && buf[1] === 0xfe) return new TextDecoder('utf-16le').decode(buf.subarray(2));
  if (buf[0] === 0xfe && buf[1] === 0xff) return new TextDecoder('utf-16be').decode(buf.subarray(2));
  const utf8 = buf.toString('utf8');
  if (!utf8.includes('\uFFFD')) return utf8;
  try { return new TextDecoder('gbk').decode(buf); } catch { return utf8; }
}

function rtfToText(raw) {
  let s = String(raw).replace(/\{\\\*[\s\S]*?\}/g, '');
  s = s.replace(/\\'([0-9a-fA-F]{2})/g, (_, hex) => {
    try { return new TextDecoder('gbk').decode(Buffer.from([parseInt(hex, 16)])); } catch { return ''; }
  });
  return tidy(s.replace(/\\par\b/g, '\n').replace(/\\tab\b/g, '\t').replace(/\\line\b/g, '\n').replace(/\\[a-zA-Z]+-?\d* ?/g, '').replace(/[{}]/g, ''));
}

function htmlToText(raw) {
  const s = String(raw)
    .replace(/<script\b[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[\s\S]*?<\/style>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(br|p|div|li|tr|h[1-6])\b[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ');
  return tidy(decodeXmlEntities(s).replace(/[ \t]{2,}/g, ' '));
}

const LEGACY_OLE_KINDS = new Set(['doc', 'wps', 'xls', 'et', 'ppt', 'dps']);

export async function extractDocument(opts = {}) {
  const fileName = String(opts.fileName || (opts.filePath ? path.basename(opts.filePath) : ''));
  const ext = path.extname(fileName).toLowerCase();
  const maxAllowedBytes = ['.pdf', '.ppt', '.pptx', '.dps'].includes(ext) ? MAX_LARGE_INPUT_BYTES : MAX_INPUT_BYTES;
  let buffer = opts.buffer;
  if (!buffer && opts.filePath) {
    const stat = await fsp.stat(opts.filePath);
    if (stat.size > maxAllowedBytes) {
      return { ok: false, kind: 'unknown', error: `文件过大（${(stat.size / 1048576).toFixed(1)} MB），超出 ${Math.round(maxAllowedBytes / 1048576)} MB 上限` };
    }
    buffer = await fsp.readFile(opts.filePath);
  }
  if (!buffer || !buffer.length) return { ok: false, kind: 'unknown', error: '文件是空的（0 字节）' };
  const kind = detectKind(buffer, fileName);
  const maxChars = Math.max(500, Math.min(Number(opts.maxChars) || 12000, 120000));
  let text = '';
  let meta = {};
  try {
    if (LEGACY_OLE_KINDS.has(kind)) {
      const leg = await extractLegacyOffice({
        buffer,
        filePath: opts.filePath || '',
        fileName,
        kind,
        maxRows: opts.maxRows,
      });
      if (leg?.convertedBuffer && leg.convertedKind) {
        if (leg.convertedKind === 'xlsx') ({ text, meta } = xlsxToText(leg.convertedBuffer, { maxRows: opts.maxRows }));
        else if (leg.convertedKind === 'pptx') ({ text, meta } = pptxToText(leg.convertedBuffer));
        else ({ text, meta } = docxToText(leg.convertedBuffer));
        meta = { ...meta, convertedVia: leg.via || 'soffice' };
      } else if (leg?.ok) {
        text = leg.text;
        meta = leg.meta || {};
      } else {
        return {
          ok: false,
          kind,
          kindLabel: kindLabel(kind),
          code: leg?.code || 'legacy_unreadable',
          error: leg?.error || `未能从 .${kind} 提取正文`,
        };
      }
    } else {
      switch (kind) {
        case 'pdf':
          ({ text, meta } = await pdfToText(buffer, { maxPages: opts.maxPages, startPage: opts.startPage, endPage: opts.endPage }));
          text = String(text).normalize('NFKC');
          break;
        case 'docx': ({ text, meta } = docxToText(buffer)); break;
        case 'xlsx': ({ text, meta } = xlsxToText(buffer, { maxRows: opts.maxRows })); break;
        case 'pptx': ({ text, meta } = pptxToText(buffer)); break;
        case 'odt': case 'ods': case 'odp': ({ text, meta } = odfToText(buffer)); break;
        case 'rtf': text = rtfToText(decodeTextBuffer(buffer)); break;
        case 'html': text = htmlToText(decodeTextBuffer(buffer)); break;
        case 'csv': {
          const raw = decodeTextBuffer(buffer);
          const rows = raw.split(/\r?\n/).slice(0, Math.min(Number(opts.maxRows) || 300, 2000));
          text = rows.map((r) => r.split(/\t|,/).map((c) => c.replace(/^"|"$/g, '').trim()).join(' | ')).join('\n');
          meta = { rows: raw.split(/\r?\n/).length };
          break;
        }
        case 'zip':
          return { ok: false, kind, error: '这是一个普通压缩包，目前无法直接读取压缩包里的文件' };
        default:
          text = decodeTextBuffer(buffer);
          break;
      }
    }
  } catch (err) {
    return { ok: false, kind, error: String(err?.message ?? err) };
  }
  text = tidy(text);
  const suspectScan = kind === 'pdf' && Boolean(meta?.suspectScan);
  const scanHint = suspectScan
    ? `该 PDF 每页可见字数仅 ${meta.charsPerPage ?? 0}（< 20），高度疑似扫描件/图片版，仅凭页眉页脚不可当作已读完正文；请向主人说明需要 OCR 或关键页截图。`
    : '';
  if (!text || (suspectScan && Number(meta?.visibleChars || 0) === 0)) {
    return {
      ok: false,
      kind,
      kindLabel: kindLabel(kind),
      suspectScan,
      error: suspectScan ? 'PDF 页面几乎没有可提取文字（疑似纯图片/扫描件）' : '文件里没有可提取的文字内容',
      ...(scanHint ? { hint: scanHint } : {}),
      meta,
    };
  }
  const clipped = text.length > maxChars;
  return {
    ok: true,
    kind,
    kindLabel: kindLabel(kind),
    fullText: text,
    text: clipped ? text.slice(0, maxChars) : text,
    chars: text.length,
    clipped,
    meta,
    ...(suspectScan ? {
      suspectScan: true,
      warning: '疑似扫描件：提取到的字数极少（可能只是页眉/页脚/页码）',
      hint: scanHint,
    } : {}),
  };
}
