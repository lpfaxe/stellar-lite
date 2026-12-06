import fs from 'node:fs';
import path from 'node:path';
import { safeFetchBuffer } from '../../core/security/safe-fetch.js';
import { atomicWriteJson } from '../../core/config.js';
import { renderSvgToPng } from './diagram/render.js';

function detectImageMime(buf) {
  if (!buf || buf.length < 12) return '';
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) return 'image/gif';
  if (buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46 && buf.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  return '';
}

function mimeExt(mime) {
  if (mime === 'image/png') return 'png';
  if (mime === 'image/gif') return 'gif';
  if (mime === 'image/webp') return 'webp';
  return 'jpg';
}

function escapeXml(s) {
  return String(s ?? '').replace(/[<>&'"]/g, (ch) => (
    ch === '<' ? '&lt;' : ch === '>' ? '&gt;' : ch === '&' ? '&amp;' : ch === '\'' ? '&apos;' : '&quot;'
  ));
}

export function buildContactSheetSvg(items = [], { cols = 4, thumbW = 240, thumbH = 180, pad = 12, title = '' } = {}) {
  const list = Array.isArray(items) ? items : [];
  const c = Math.max(1, Math.min(6, Number(cols) || 4));
  const rows = Math.max(1, Math.ceil(list.length / c));
  const headerH = title ? 34 : 12;
  const width = pad * 2 + c * thumbW + Math.max(0, c - 1) * pad;
  const height = headerH + rows * thumbH + Math.max(0, rows - 1) * pad + pad;

  const parts = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`,
    `<rect width="${width}" height="${height}" fill="#14181f"/>`,
  ];
  if (title) {
    parts.push(`<text x="${pad}" y="24" fill="#eef2f6" font-size="14" font-family="sans-serif" font-weight="600">${escapeXml(title.slice(0, 60))}</text>`);
  }

  for (let i = 0; i < list.length; i += 1) {
    const item = list[i];
    const col = i % c;
    const row = Math.floor(i / c);
    const x = pad + col * (thumbW + pad);
    const y = headerH + row * (thumbH + pad);
    parts.push(`<rect x="${x}" y="${y}" width="${thumbW}" height="${thumbH}" rx="8" fill="#1e2430" stroke="#303848" stroke-width="1"/>`);
    if (item?.dataUri) {
      parts.push(`<image x="${x + 2}" y="${y + 2}" width="${thumbW - 4}" height="${thumbH - 4}" href="${item.dataUri}" preserveAspectRatio="xMidYMid meet"/>`);
    }
    const label = `#${item?.idx ?? i + 1}`;
    parts.push(`<rect x="${x + 8}" y="${y + 8}" width="${Math.max(38, label.length * 11 + 14)}" height="24" rx="6" fill="#0d1117" fill-opacity="0.86" stroke="#60a5fa" stroke-width="1"/>`);
    parts.push(`<text x="${x + 15}" y="${y + 25}" fill="#f8fafc" font-size="14" font-family="monospace" font-weight="700">${escapeXml(label)}</text>`);
  }
  parts.push('</svg>');
  return { svg: parts.join('\n'), width, height };
}

export async function preloadWebImages({
  query = '',
  urls = [],
  webimgDir,
  maxItems = 12,
  fetcher = (u) => safeFetchBuffer(u, 2 * 1024 * 1024, { timeoutMs: 12_000 }),
} = {}) {
  const uniqueUrls = [...new Set((Array.isArray(urls) ? urls : []).filter((u) => /^https?:\/\//i.test(String(u))))];
  const targetCap = Math.max(1, Math.min(16, Number(maxItems) || 12));
  const items = [];
  const metaItems = [];

  for (const url of uniqueUrls) {
    if (items.length >= targetCap) break;
    try {
      const res = await fetcher(url);
      const buf = Buffer.isBuffer(res?.buffer) ? res.buffer : (Buffer.isBuffer(res) ? res : null);
      const mime = detectImageMime(buf);
      if (!buf || !mime) continue;
      const idx = items.length + 1;
      const b64 = buf.toString('base64');
      items.push({ idx, url, mime, buffer: buf, dataUri: `data:${mime};base64,${b64}` });
      metaItems.push({ idx, url, mime, bytes: buf.length, base64: b64 });
    } catch {}
  }

  if (!items.length) {
    return {
      ok: false,
      code: 'preload_empty',
      error: '候选图片均无法下载或非有效图片格式',
    };
  }

  fs.mkdirSync(webimgDir, { recursive: true });
  const batchId = `wb_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  const sheet = buildContactSheetSvg(items, {
    cols: items.length <= 4 ? items.length : 4,
    title: query ? `搜图联系表: ${query}` : '搜图联系表',
  });
  const rendered = await renderSvgToPng(sheet.svg, { width: sheet.width, prefix: `sheet-${batchId}` });
  const sheetPng = fs.readFileSync(rendered.file);
  atomicWriteJson(path.join(webimgDir, `preload-${batchId}.json`), {
    batchId,
    query,
    createdAt: Date.now(),
    sheetFile: rendered.file,
    items: metaItems,
  });

  return {
    ok: true,
    batchId,
    query,
    count: items.length,
    sheetFile: rendered.file,
    items: metaItems.map(({ idx, url, mime, bytes }) => ({ idx, url, mime, bytes })),
    hint: `已生成带编号的 #1-#${items.length} 联系表，看图后调用 media(action="webimg_pick", batchId="${batchId}", indices=[1,2]) 只将满意的几张正式落盘。`,
    __visionImages: [{ mime: 'image/png', base64: sheetPng.toString('base64'), label: `搜图联系表(${batchId})` }],
  };
}

export function pickWebImages({ batchId = '', indices = [], webimgDir, images = null, saveToImages = false } = {}) {
  const cleanId = String(batchId || '').trim();
  if (!/^[a-z0-9_-]{4,48}$/i.test(cleanId)) {
    throw new Error('webimg_pick 需要有效的 batchId');
  }
  const metaPath = path.join(webimgDir, `preload-${cleanId}.json`);
  if (!fs.existsSync(metaPath)) {
    throw new Error(`找不到预加载批次 ${cleanId}，可能已被清理`);
  }
  const batch = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
  const wanted = [...new Set((Array.isArray(indices) ? indices : [indices]).map((x) => Number(x)).filter((n) => Number.isInteger(n) && n >= 1))].slice(0, 5);
  if (!wanted.length) throw new Error('webimg_pick 需要至少 1 个 1 起编号的 indices');

  const picked = [];
  for (const idx of wanted) {
    const entry = (batch.items || []).find((x) => x.idx === idx);
    if (!entry || !entry.base64) continue;
    const buf = Buffer.from(entry.base64, 'base64');
    const ext = mimeExt(entry.mime);
    const fname = `pick-${cleanId}-${idx}.${ext}`;
    const outFile = path.join(webimgDir, fname);
    fs.writeFileSync(outFile, buf);
    let savedImageName = '';
    if (saveToImages && images) {
      try {
        const saved = images.saveBuffer(buf, { name: fname, mediaType: entry.mime });
        savedImageName = saved?.file || saved?.name || fname;
      } catch {}
    }
    picked.push({ idx, file: outFile, bytes: buf.length, url: entry.url, savedImageName });
  }
  if (!picked.length) throw new Error('指定的编号未命中任何有效图片');
  return { ok: true, batchId: cleanId, count: picked.length, picked };
}
