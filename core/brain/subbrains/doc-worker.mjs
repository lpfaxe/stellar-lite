// Ephemeral isolated document parser worker.
// ZERO network imports or calls (egressCalls: 0 guaranteed).
// Receives a single IPC job, returns structured page/chapter evidence, then exits cleanly.
import fs from 'node:fs';
import path from 'node:path';
import { extractDocument, loadPdfJs } from '../../../tools/media/doc-extract.js';

const DEFAULT_LIMITS = {
  maxFileBytes: 32 * 1024 * 1024,
  maxPages: 200,
  maxExtractedChars: 600_000,
  maxImagePixels: 16_000_000,
};

const CHAPTER_RE = /^(?:第\s*([0-9一二三四五六七八九十百千]+)\s*([章篇讲])([^\n]{0,60})|chapter\s+(\d+)\b([^\n]{0,60}))/i;
const SECTION_RE = /^(?:第\s*([0-9一二三四五六七八九十百]+)\s*([节条点])\s*([^\n]{0,60})|(\d+\.\d+(?:\.\d+)?)\s+([^\n]{0,60})|([一二三四五六七八九十]+)[、.．]\s*([^\n]{0,60}))/i;
const TOC_LINE_RE = /(?:[.…·．‥]{2,}\s*\d{1,4}\s*$|^(?:第\s*[0-9一二三四五六七八九十百]+\s*[章节篇讲]|chapter\s+\d+)\b.*\s+\d{1,4}\s*$)/i;
const PRINTED_PAGE_RE = /^(?:第\s*(\d{1,5})\s*页|[-—–]\s*(\d{1,5})\s*[-—–]|page\s*(\d{1,5})|(\d{1,5}))$/i;

function tidyText(s) {
  return String(s || '')
    .normalize('NFKC')
    .replace(/\r\n?/g, '\n')
    .replace(/([\u4e00-\u9fff])[ \t]+([\u4e00-\u9fff])/g, '$1$2')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n[ \t]+/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function isLikelyTocLine(line) {
  const s = String(line || '').trim();
  if (!s) return false;
  if (/[.…·．‥]{2,}\s*\d{1,4}\s*$/.test(s)) return true;
  if (TOC_LINE_RE.test(s) && s.length <= 120) return true;
  return /\s\d{1,4}\s*$/.test(s) && CHAPTER_RE.test(s) && s.length <= 120;
}

function detectPrintedPageNumber(lines) {
  if (!lines.length) return null;
  const candidates = [lines[lines.length - 1], lines[0]];
  for (const raw of candidates) {
    const s = String(raw || '').trim();
    if (!s || s.length > 20) continue;
    const m = PRINTED_PAGE_RE.exec(s);
    if (m) {
      const n = Number(m[1] || m[2] || m[3] || m[4]);
      if (Number.isInteger(n) && n > 0 && n <= 99999) return n;
    }
  }
  return null;
}

function readLocalOcrCache(ocrCacheDir, contentSha256) {
  if (!ocrCacheDir || !contentSha256) return null;
  try {
    const candidates = [
      path.join(ocrCacheDir, `${contentSha256}.json`),
      path.join(ocrCacheDir, contentSha256.slice(0, 16), 'deepseek-ocr-rich_layout_recognition.json'),
      path.join(ocrCacheDir, contentSha256.slice(0, 16), 'deepseek-ocr-text_recognition.json'),
    ];
    for (const file of candidates) {
      if (!fs.existsSync(file)) continue;
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (Array.isArray(parsed?.pages) && parsed.pages.length) {
        const map = new Map();
        for (const p of parsed.pages) {
          const pn = Number(p?.page);
          const txt = tidyText(p?.text || '');
          if (pn > 0 && txt) map.set(pn, txt);
        }
        if (map.size) return map;
      }
    }
  } catch {}
  return null;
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

async function parsePdf(buf, { fileName, limits, ocrCacheDir, contentSha256 }) {
  if (buf.length < 5 || !buf.subarray(0, 5).equals(Buffer.from('%PDF-'))) {
    return { ok: false, code: 'pdf_corrupted', error: 'PDF 文件头损坏或并非有效 PDF 文件。', egressCalls: 0 };
  }
  const pdfjs = await loadPdfJs();
  let doc;
  try {
    doc = await pdfjs.getDocument({
      data: new Uint8Array(buf),
      useSystemFonts: false,
      isEvalSupported: false,
      disableFontFace: true,
      verbosity: 0,
    }).promise;
  } catch (err) {
    const name = String(err?.name || '');
    const msg = String(err?.message || err || '');
    if (name === 'PasswordException' || /password/i.test(msg)) {
      return { ok: false, code: 'pdf_encrypted', error: 'PDF 已加密，需要密码才能读取。', egressCalls: 0 };
    }
    return { ok: false, code: 'pdf_corrupted', error: `PDF 解析失败（文件可能损坏）：${msg.slice(0, 160)}`, egressCalls: 0 };
  }

  try {
    const totalPages = Math.max(0, Number(doc.numPages) || 0);
    if (totalPages === 0) {
      return { ok: false, code: 'pdf_empty', error: 'PDF 页数为 0。', egressCalls: 0 };
    }
    if (limits.rejectOverPageLimit && totalPages > limits.maxPages) {
      return { ok: false, code: 'page_limit_exceeded', totalPages, maxPages: limits.maxPages, error: `PDF 共 ${totalPages} 页，超出单次 ${limits.maxPages} 页上限。`, egressCalls: 0 };
    }

    const pagesToRead = Math.min(totalPages, limits.maxPages);
    const truncatedByPageLimit = totalPages > pagesToRead;
    const imageOps = new Set([
      pdfjs.OPS?.paintImageXObject,
      pdfjs.OPS?.paintInlineImageXObject,
      pdfjs.OPS?.paintImageMaskXObject,
    ].filter((x) => x !== undefined));

    const localOcrMap = readLocalOcrCache(ocrCacheDir, contentSha256);
    const pages = [];
    let totalExtractedChars = 0;
    let truncatedByCharLimit = false;
    let ocrUsed = false;

    for (let p = 1; p <= pagesToRead; p += 1) {
      const page = await doc.getPage(p);
      const content = await page.getTextContent();
      let rawText = '';
      let lastY = null;
      for (const item of content.items || []) {
        const str = String(item?.str ?? '');
        if (!str) continue;
        const y = Array.isArray(item.transform) ? item.transform[5] : null;
        if (lastY !== null && y !== null && Math.abs(y - lastY) > 2.5) rawText += '\n';
        else if ((lastY === null || y === null) && item.hasEOL) rawText += '\n';
        else if (rawText && !rawText.endsWith('\n') && !rawText.endsWith(' ') && !str.startsWith(' ')) rawText += ' ';
        rawText += str;
        lastY = y;
      }
      let text = tidyText(rawText);
      let visibleChars = text.replace(/\s+/g, '').length;
      let hasImages = false;
      if (visibleChars < 20 && imageOps.size > 0) {
        try {
          const ops = await page.getOperatorList();
          if (Array.isArray(ops?.fnArray)) {
            hasImages = ops.fnArray.some((fn) => imageOps.has(fn));
          }
        } catch {}
      }

      const lines = text ? text.split('\n').map((l) => l.trim()).filter(Boolean) : [];
      const tocLineCount = lines.filter(isLikelyTocLine).length;
      const hasTocHeading = lines.slice(0, 3).some((l) => /^(?:目\s*录|contents?)$/i.test(l));
      let pageType = 'text';
      let unreadable = false;
      let ocrApplied = false;

      if (visibleChars === 0 && !hasImages) {
        pageType = 'blank';
      } else if (visibleChars < 20 && hasImages) {
        pageType = 'scan';
        const cachedTxt = localOcrMap?.get(p);
        if (cachedTxt) {
          text = cachedTxt;
          visibleChars = text.replace(/\s+/g, '').length;
          ocrApplied = true;
          ocrUsed = true;
        } else {
          unreadable = true;
        }
      } else if (hasTocHeading || (tocLineCount >= 2 && tocLineCount / Math.max(1, lines.length) >= 0.35)) {
        pageType = 'toc';
      }

      const nonBlankLines = text ? text.split('\n').map((l) => l.trim()).filter(Boolean) : [];
      const printedPage = pageType === 'blank' ? null : detectPrintedPageNumber(nonBlankLines);
      const pageNumberMismatch = printedPage !== null && printedPage !== p;

      let keptText = text;
      if (totalExtractedChars + keptText.length > limits.maxExtractedChars) {
        const allow = Math.max(0, limits.maxExtractedChars - totalExtractedChars);
        keptText = keptText.slice(0, allow);
        truncatedByCharLimit = true;
      }
      totalExtractedChars += keptText.length;

      pages.push({
        page: p,
        printedPage,
        pageNumberMismatch,
        pageType,
        hasImages,
        visibleChars,
        unreadable,
        ocrApplied,
        text: keptText,
      });
    }

    // Build chapter outline: bookmarks first, then non-TOC heading scan, else page chunks
    const chapters = [];
    let outlineSource = 'none';
    const rawOutline = await doc.getOutline().catch(() => null);
    if (Array.isArray(rawOutline) && rawOutline.length >= 2) {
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
        const pg = await resolveOutlinePageIndex(doc, item.dest);
        if (pg > 0 && pg <= totalPages) {
          chapters.push({ num: idx++, title: item.title.slice(0, 80), startPage: pg, endPage: 0, source: 'pdf_outline', sections: [] });
        }
      }
      if (chapters.length >= 2) outlineSource = 'pdf_outline';
      else chapters.length = 0;
    }

    if (chapters.length === 0) {
      const seenKeys = new Set();
      const seenStarts = new Set();
      let idx = 1;
      for (const pg of pages) {
        if (pg.pageType === 'toc' || pg.pageType === 'blank' || pg.unreadable) continue;
        const lines = pg.text.split('\n').map((l) => l.trim()).filter(Boolean);
        for (const line of lines.slice(0, 10)) {
          if (isLikelyTocLine(line)) continue;
          const m = CHAPTER_RE.exec(line);
          if (!m || seenStarts.has(pg.page)) continue;
          const chKey = m[1] ? `zh:${m[1]}:${m[2]}` : `en:${m[4]}`;
          if (seenKeys.has(chKey)) continue;
          seenKeys.add(chKey);
          seenStarts.add(pg.page);
          chapters.push({
            num: idx++,
            title: line.slice(0, 80),
            startPage: pg.page,
            endPage: 0,
            source: pg.ocrApplied ? 'ocr_cache' : 'text_heading',
            sections: [],
          });
          break;
        }
      }
      if (chapters.length > 0) outlineSource = ocrUsed ? 'mixed_heading' : 'text_heading';
    }

    let tocMissing = false;
    if (chapters.length === 0) {
      tocMissing = true;
      outlineSource = 'page_chunks';
      const chunkSize = Math.max(1, Math.min(5, Math.ceil(pages.length / 4)));
      let idx = 1;
      for (let start = 1; start <= pages.length; start += chunkSize) {
        const end = Math.min(pages.length, start + chunkSize - 1);
        chapters.push({ num: idx++, title: `第 ${start}–${end} 页`, startPage: start, endPage: end, source: 'page_chunks', sections: [] });
      }
    } else {
      chapters.sort((a, b) => a.startPage - b.startPage);
      for (let i = 0; i < chapters.length; i += 1) {
        const next = chapters[i + 1];
        chapters[i].endPage = next ? Math.max(chapters[i].startPage, next.startPage - 1) : totalPages;
      }
    }

    // Extract subsections inside each chapter range
    for (const ch of chapters) {
      const chPages = pages.filter((p) => p.page >= ch.startPage && p.page <= ch.endPage && p.pageType !== 'toc' && p.pageType !== 'blank' && !p.unreadable);
      const sections = [];
      for (const pg of chPages) {
        const lines = pg.text.split('\n').map((l) => l.trim()).filter(Boolean);
        for (let li = 0; li < lines.length; li += 1) {
          const line = lines[li];
          if (isLikelyTocLine(line)) continue;
          if (CHAPTER_RE.test(line)) continue;
          if (SECTION_RE.test(line)) {
            const snippet = lines.slice(li, Math.min(lines.length, li + 4)).join(' ').slice(0, 320);
            sections.push({ index: sections.length + 1, title: line.slice(0, 80), page: pg.page, excerpt: snippet });
          }
        }
      }
      ch.sections = sections.slice(0, 20);
    }

    const textPages = pages.filter((p) => p.pageType === 'text' || p.ocrApplied).map((p) => p.page);
    const scanPages = pages.filter((p) => p.pageType === 'scan').map((p) => p.page);
    const blankPages = pages.filter((p) => p.pageType === 'blank').map((p) => p.page);
    const tocPages = pages.filter((p) => p.pageType === 'toc').map((p) => p.page);
    const unreadablePages = pages.filter((p) => p.unreadable).map((p) => p.page);
    const mismatchPages = pages.filter((p) => p.pageNumberMismatch).map((p) => ({ physical: p.page, printed: p.printedPage }));

    return {
      ok: true,
      kind: 'pdf',
      fileName,
      totalPages,
      parsedPages: pages.length,
      truncatedByPageLimit,
      truncatedByCharLimit,
      outlineSource,
      tocMissing,
      ocrUsed,
      ocrSource: ocrUsed ? 'local_cache' : 'none',
      pages,
      chapters,
      coverage: {
        totalPages,
        parsedPages: pages.length,
        textPages,
        scanPages,
        blankPages,
        tocPages,
        unreadablePages,
        partialCoverage: unreadablePages.length > 0 || truncatedByPageLimit || truncatedByCharLimit,
        pageNumberMismatch: mismatchPages.length > 0,
        mismatchPages: mismatchPages.slice(0, 20),
      },
      egressCalls: 0,
    };
  } finally {
    try { await doc.destroy(); } catch {}
  }
}

async function parseOtherDoc(buf, { fileName, limits }) {
  const res = await extractDocument({
    buffer: buf,
    fileName,
    maxChars: limits.maxExtractedChars,
    maxPages: limits.maxPages,
  });
  if (!res.ok) {
    return { ok: false, code: res.code || 'doc_parse_failed', error: res.error || '文档解析失败。', egressCalls: 0 };
  }
  const raw = String(res.fullText || res.text || '');
  const lines = raw.split('\n');
  const sections = [];
  const headingRe = /^(?:#{1,3}\s+(.+)|第\s*[0-9一二三四五六七八九十百]+\s*[章篇节]\s*(.*))$/;
  let cur = null;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (headingRe.test(line)) {
      if (cur) { cur.endLine = i; sections.push(cur); }
      cur = { num: sections.length + 1, title: line.slice(0, 80), startPage: i + 1, endPage: i + 1, startLine: i + 1, endLine: i + 1, source: 'text_heading', sections: [], textLines: [] };
    } else if (cur && line) {
      cur.textLines.push(line);
    }
  }
  if (cur) { cur.endLine = lines.length; sections.push(cur); }
  const pages = [{ page: 1, printedPage: 1, pageNumberMismatch: false, pageType: 'text', hasImages: false, visibleChars: raw.replace(/\s+/g, '').length, unreadable: false, ocrApplied: false, text: raw }];
  const chapters = sections.length
    ? sections.map((s) => ({ num: s.num, title: s.title, startPage: 1, endPage: 1, startLine: s.startLine, endLine: s.endLine, source: 'text_heading', sections: [] }))
    : [{ num: 1, title: fileName, startPage: 1, endPage: 1, startLine: 1, endLine: lines.length, source: 'single_doc', sections: [] }];

  return {
    ok: true,
    kind: res.kind || 'doc',
    fileName,
    totalPages: 1,
    parsedPages: 1,
    truncatedByPageLimit: false,
    truncatedByCharLimit: Boolean(res.clipped),
    outlineSource: sections.length ? 'text_heading' : 'single_doc',
    tocMissing: sections.length === 0,
    ocrUsed: false,
    ocrSource: 'none',
    pages,
    chapters,
    coverage: {
      totalPages: 1,
      parsedPages: 1,
      textPages: [1],
      scanPages: [],
      blankPages: [],
      tocPages: [],
      unreadablePages: [],
      partialCoverage: Boolean(res.clipped),
      pageNumberMismatch: false,
      mismatchPages: [],
    },
    egressCalls: 0,
  };
}

function sendAndExit(payload) {
  if (typeof process.send === 'function') {
    process.send(payload, () => process.exit(0));
  } else {
    process.stdout.write(JSON.stringify(payload) + '\n', () => process.exit(0));
  }
}

process.on('message', async (msg) => {
  const id = String(msg?.id || '');
  try {
    const fileName = String(msg?.fileName || 'document');
    const limits = { ...DEFAULT_LIMITS, ...(msg?.limits || {}) };
    const buf = Buffer.from(String(msg?.bufferBase64 || ''), 'base64');
    if (!buf.length) {
      sendAndExit({ id, result: { ok: false, code: 'file_empty', error: '文件内容为空。', egressCalls: 0 } });
      return;
    }
    if (buf.length > limits.maxFileBytes) {
      sendAndExit({ id, result: { ok: false, code: 'file_too_large', error: `文件超出 ${(limits.maxFileBytes / 1048576).toFixed(1)} MB 上限。`, egressCalls: 0 } });
      return;
    }
    const ext = path.extname(fileName).toLowerCase();
    const result = ext === '.pdf'
      ? await parsePdf(buf, { fileName, limits, ocrCacheDir: msg?.ocrCacheDir || '', contentSha256: String(msg?.contentSha256 || '') })
      : await parseOtherDoc(buf, { fileName, limits });
    sendAndExit({ id, result });
  } catch (err) {
    sendAndExit({ id, result: { ok: false, code: 'worker_error', error: String(err?.message || err || '解析异常').slice(0, 200), egressCalls: 0 } });
  }
});
