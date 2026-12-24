// 故事板目录/分页获取。远端目录声明的全部图块都能按缺页补取（旧路径最多 4 张，这里不受 4 限制）。
// 只有图块字节写入本机且校验通过才进入 localAvailable.storyboard；模型看过与否另记 modelSeen。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { recordFailure, resolveFailures, timelineAssetDir, storyboardSheetRelative, safeSegment } from './timeline.js';
import { unionIntervals, totalSeconds } from './intervals.js';

function sha1(text) { return crypto.createHash('sha1').update(String(text)).digest('hex'); }
function sha256(buf) { return crypto.createHash('sha256').update(buf).digest('hex'); }
function sleepDefault(ms) { return new Promise((r) => setTimeout(r, Math.max(0, Number(ms) || 0))); }
function errText(err) { return String(err?.message || err || 'unknown').slice(0, 400); }

export function normalizeStoryboardCatalog(meta = {}, durationSec = 0, now = Date.now()) {
  const images = (Array.isArray(meta.images) ? meta.images : []).map((x) => String(x || '').trim()).filter(Boolean);
  const imgXLen = Math.max(1, Math.round(Number(meta.imgXLen) || 10));
  const imgYLen = Math.max(1, Math.round(Number(meta.imgYLen) || 10));
  const imgXSize = Math.max(1, Math.round(Number(meta.imgXSize) || 160));
  const imgYSize = Math.max(1, Math.round(Number(meta.imgYSize) || 90));
  const perSheet = imgXLen * imgYLen;
  const totalSheets = images.length;
  const capacity = totalSheets * perSheet;
  const rawIndex = (Array.isArray(meta.index) ? meta.index : []).map((x) => Number(x));
  let index = rawIndex.filter((x) => Number.isFinite(x) && x >= 0);
  if (index.length > capacity) index = index.slice(0, capacity);
  let timeSource = 'remote-index';
  if (!index.length && capacity > 0) {
    if (Number(durationSec) > 0) {
      timeSource = 'uniform-estimate';
      index = Array.from({ length: capacity }, (_, i) => Math.round((i * Number(durationSec) / capacity) * 1000) / 1000);
    } else { timeSource = 'unavailable'; index = []; }
  }
  if (!images.length) timeSource = 'unavailable';
  const catalogHash = sha1(JSON.stringify({ images, imgXLen, imgYLen, imgXSize, imgYSize, index, durationSec: Number(durationSec) || 0 }));
  return { available: images.length > 0, images, imgXLen, imgYLen, imgXSize, imgYSize, perSheet, totalSheets, index, declaredFrames: index.length, capacity, timeSource, catalogHash, indexedAt: now };
}

export function catalogFrames(catalog = {}) {
  if (!catalog || !catalog.available) return [];
  const xLen = Math.max(1, Number(catalog.imgXLen) || 10), perSheet = xLen * Math.max(1, Number(catalog.imgYLen) || 10);
  const idx = Array.isArray(catalog.index) ? catalog.index : [];
  const out = [];
  for (let i = 0; i < idx.length; i += 1) {
    const sheetIndex = Math.floor(i / perSheet);
    if (sheetIndex >= (Number(catalog.totalSheets) || 0)) break;
    const frameInSheet = i % perSheet;
    out.push({ frameIndex: i, sheetIndex, frameInSheet, row: Math.floor(frameInSheet / xLen) + 1, col: (frameInSheet % xLen) + 1, timeSec: Number(idx[i]) });
  }
  return out;
}

export function storyboardSheetInfos(catalog = {}, durationSec = 0) {
  const frames = catalogFrames(catalog);
  const bySheet = new Map();
  for (const f of frames) { if (!bySheet.has(f.sheetIndex)) bySheet.set(f.sheetIndex, []); bySheet.get(f.sheetIndex).push(f); }
  const total = Number(catalog.totalSheets) || 0;
  const infos = [];
  for (let s = 0; s < total; s += 1) {
    const fsx = bySheet.get(s) || [];
    let startSec = fsx.length ? fsx[0].timeSec : null;
    let endSec = null;
    if (fsx.length) {
      // 图块的「时间范围」延伸到下一图块首帧（或片尾），仅表示可用的故事板缩略图覆盖跨度，不是逐帧解码。
      const next = bySheet.get(s + 1);
      const candidate = next && next.length ? next[0].timeSec : (Number(durationSec) > 0 ? Number(durationSec) : fsx[fsx.length - 1].timeSec);
      endSec = Math.max(startSec, candidate);
    }
    infos.push({ sheetIndex: s, frameCount: fsx.length, startSec, endSec, firstFrameSec: startSec, lastFrameSec: fsx.length ? fsx[fsx.length - 1].timeSec : null });
  }
  return infos;
}

export function storyboardCoverage(catalog = {}, localSheets = [], durationSec = 0) {
  const infos = storyboardSheetInfos(catalog, durationSec);
  const local = new Set(localSheets.map((x) => Number(x.sheetIndex)));
  const localIntervals = unionIntervals(infos.filter((i) => local.has(i.sheetIndex) && i.startSec !== null).map((i) => ({ startSec: i.startSec, endSec: i.endSec })), { durationSec: durationSec > 0 ? durationSec : Infinity });
  return { declaredSheets: Number(catalog.totalSheets) || 0, declaredFrames: Number(catalog.declaredFrames) || 0, localSheets: [...local].sort((a, b) => a - b), localFrames: infos.filter((i) => local.has(i.sheetIndex)).reduce((n, i) => n + i.frameCount, 0), localSeconds: totalSeconds(localIntervals), localIntervals, timeSource: catalog.timeSource || 'unknown' };
}

export function storyboardSheetPath(baseDir, partId, sheetIndex) {
  return path.join(timelineAssetDir(baseDir, partId), 'sheets', `sheet-${Number(sheetIndex)}.jpg`);
}

function looksLikeImage(buf) {
  if (!buf || buf.length < 4) return false;
  if (buf[0] === 0xff && buf[1] === 0xd8) return true;
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return true;
  if (buf.slice(0, 4).toString('ascii') === 'GIF8') return true;
  if (buf.length >= 12 && buf.slice(0, 4).toString('ascii') === 'RIFF' && buf.slice(8, 12).toString('ascii') === 'WEBP') return true;
  return false;
}

function localSheetValid(baseDir, partId, rec, catalogHash, now, maxAgeMs) {
  if (!rec || rec.catalogHash !== catalogHash) return false;
  if (maxAgeMs > 0 && now - (Number(rec.downloadedAt) || 0) > maxAgeMs) return false;
  const rel = rec.file || storyboardSheetRelative(rec.sheetIndex);
  const full = path.join(timelineAssetDir(baseDir, partId), rel);
  try {
    const st = fs.statSync(full); if (!st.isFile() || st.size !== Number(rec.bytes) || st.size <= 0) return false;
    return sha256(fs.readFileSync(full)) === rec.sha256;
  } catch { return false; }
}

// 顺序按页补齐缺失/过期图块。任何一张失败都会留下 unresolved failure，不把缺口算成 ready；下次调用只补缺口。
export async function acquireStoryboardSheets(timeline, {
  baseDir, fetchBufferFn, pageSize = 4, maxSheets = Infinity, maxPages = Infinity, retries = 1, retryDelayMs = 0,
  refresh = false, maxAgeMs = 0, maxBytes = 4 * 1024 * 1024, timeoutMs = 12000, nowFn = Date.now, sleepFn = sleepDefault, onProgress = null,
  validateImage = true,
} = {}) {
  if (!baseDir) throw new Error('acquireStoryboardSheets 需要 baseDir');
  const cat = timeline.remoteDeclared?.storyboard;
  if (!cat || !cat.available || !(Number(cat.totalSheets) > 0)) return { ok: false, available: false, complete: false, declared: 0, local: 0, attempted: 0, downloaded: 0, reused: 0, failedSheets: [] };
  if (typeof fetchBufferFn !== 'function') throw new Error('acquireStoryboardSheets 需要可注入的 fetchBufferFn');
  const now0 = nowFn();
  const infos = storyboardSheetInfos(cat, timeline.durationSec);
  const oldById = new Map((timeline.localAvailable.storyboard || []).map((r) => [Number(r.sheetIndex), r]));
  const valid = new Map();
  for (const [s, rec] of oldById) if (localSheetValid(baseDir, timeline.partId, rec, cat.catalogHash, now0, maxAgeMs)) valid.set(s, rec);
  timeline.localAvailable.storyboard = [...valid.values()].sort((a, b) => a.sheetIndex - b.sheetIndex);
  const missing = [];
  for (let s = 0; s < Number(cat.totalSheets); s += 1) if (refresh || !valid.has(s)) missing.push(s);
  const reused = valid.size;
  const capacity = Math.max(0, Math.floor(Number(maxSheets)));
  const todo = Number.isFinite(capacity) ? missing.slice(0, capacity) : missing;
  const pageLen = Math.max(1, Math.floor(Number(pageSize) || 4));
  const maxPageCount = Number.isFinite(Number(maxPages)) ? Math.max(0, Math.floor(Number(maxPages))) : Infinity;
  let attempted = 0, downloaded = 0; const failedSheets = []; let lastError = ''; let pages = 0;
  for (let off = 0; off < todo.length && pages < maxPageCount; off += pageLen) {
    pages += 1;
    const page = todo.slice(off, off + pageLen);
    for (const s of page) {
      attempted += 1; const now = nowFn(); const info = infos[s] || { frameCount: 0, startSec: null, endSec: null };
      let okBuffer = null; let lastErr = null;
      for (let attempt = 0; attempt <= Math.max(0, Number(retries) || 0); attempt += 1) {
        try {
          const res = await fetchBufferFn(cat.images[s], maxBytes, { timeoutMs });
          const buf = Buffer.isBuffer(res) ? res : (res instanceof Uint8Array ? Buffer.from(res) : (res && (res.buffer || res.body || res.data) ? Buffer.from(res.buffer || res.body || res.data) : null));
          if (!buf || !buf.length) throw new Error('下载为空');
          if (buf.length > maxBytes) throw new Error('图块超过大小上限 ' + maxBytes + ' 字节');
          if (validateImage && !looksLikeImage(buf)) throw new Error('返回内容不是受支持的图片字节');
          okBuffer = buf; lastErr = null; break;
        } catch (err) { lastErr = err; if (attempt < Number(retries || 0) && retryDelayMs > 0) await sleepFn(retryDelayMs); }
      }
      if (okBuffer) {
        const rel = storyboardSheetRelative(s);
        const full = path.join(timelineAssetDir(baseDir, timeline.partId), rel);
        fs.mkdirSync(path.dirname(full), { recursive: true });
        const tmp = full + '.tmp-' + process.pid + '-' + crypto.randomBytes(4).toString('hex');
        try { fs.writeFileSync(tmp, okBuffer); fs.renameSync(tmp, full); }
        catch (err) { try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch {} lastErr = err; }
        if (!lastErr) {
          const rec = { sheetIndex: s, file: rel, bytes: okBuffer.length, sha256: sha256(okBuffer), downloadedAt: now, catalogHash: cat.catalogHash, frameCount: info.frameCount, startSec: info.startSec, endSec: info.endSec, status: 'ready' };
          timeline.localAvailable.storyboard = [...timeline.localAvailable.storyboard.filter((r) => Number(r.sheetIndex) !== s), rec].sort((a, b) => a.sheetIndex - b.sheetIndex);
          resolveFailures(timeline, (f) => f.source === 'storyboard' && Number(f.sheetIndex) === s && (!f.catalogHash || f.catalogHash === cat.catalogHash), now);
          downloaded += 1; lastError = '';
        }
      }
      if (lastErr) {
        const code = lastErr.code || 'storyboard_fetch_failed';
        lastError = errText(lastErr);
        recordFailure(timeline, { source: 'storyboard', sheetIndex: s, startSec: info.startSec ?? 0, endSec: info.endSec ?? (timeline.durationSec || 0), code, error: lastError, catalogHash: cat.catalogHash, now });
        if (!failedSheets.includes(s)) failedSheets.push(s);
      }
      if (typeof onProgress === 'function') await onProgress(timeline);
    }
  }
  const localSet = new Set((timeline.localAvailable.storyboard || []).map((r) => Number(r.sheetIndex)));
  // 清掉因 catalogHash 变化而失效但磁盘旧文件仍在的本地记录引用（不删除用户数据/媒体）。
  const total = Number(cat.totalSheets) || 0;
  const localCount = [...localSet].filter((s) => s < total).length;
  const complete = total > 0 && localCount >= total;
  return { ok: complete, available: true, complete, declared: total, local: localCount, attempted, downloaded, reused, pages, remaining: Math.max(0, total - localCount), failedSheets, ...(lastError ? { lastError } : {}) };
}
