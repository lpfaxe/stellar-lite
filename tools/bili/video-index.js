import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteJson } from '../../core/config.js';
import { safeFetchBuffer } from '../../core/security/safe-fetch.js';
import { biliGet, extractBvid, fetchBiliView } from './api.js';
import { buildSubtitleOutline, fetchAndCacheSubtitles, formatMmSs } from './subtitles.js';
import { createTimeline, loadTimeline, saveTimeline, makePartId, setRemoteMetadata, recordRemoteSubtitlesDeclaration, recordSubtitles, summarizeTimeline, recordModelInput } from '../../core/video/timeline.js';
import { normalizeStoryboardCatalog, acquireStoryboardSheets, storyboardSheetInfos, storyboardSheetPath } from '../../core/video/storyboard.js';
import { selectTimelineVisuals, searchTimelineEvidence } from '../../core/video/selection.js';
import { timelineAssetDir, storyboardSheetRelative } from '../../core/video/timeline.js';
import { BILI_CACHE_VERSION, biliPartsMapPath, biliRoleKey, biliVideoIndexDir, biliVideoIndexRoot, normalizeBiliCid, selectBiliPart } from './target-part.js';

const VISUAL_QUERY_RE = /(?:画面|镜头|图表|界面|截图|演示|长什么样|展示|ppt|屏幕|代码|框图|板书|帧)/i;

function makeEvidenceId(bvid, startSec, content) {
  const hash = crypto.createHash('sha1').update(`${bvid}:${startSec}:${content}`).digest('hex').slice(0, 8);
  return `EVID_${hash}`;
}

export function extractVideoshotMeta(raw = {}) {
  const d = raw?.data && typeof raw.data === 'object' ? raw.data : raw;
  const images = (Array.isArray(d?.image) ? d.image : [])
    .map((u) => {
      const s = String(u || '').trim();
      if (!s) return '';
      return s.startsWith('http') ? s : `https:${s}`;
    })
    .filter(Boolean);
  const imgXLen = Math.max(1, Number(d?.img_x_len) || 10);
  const imgYLen = Math.max(1, Number(d?.img_y_len) || 10);
  const imgXSize = Math.max(32, Number(d?.img_x_size) || 160);
  const imgYSize = Math.max(18, Number(d?.img_y_size) || 90);
  const index = Array.isArray(d?.index) ? d.index.map((x) => Number(x) || 0) : [];
  return {
    available: images.length > 0,
    images,
    imgXLen,
    imgYLen,
    imgXSize,
    imgYSize,
    perSheet: imgXLen * imgYLen,
    index,
  };
}

export function locateStoryboardFrame(meta = {}, sec = 0, durationSec = 0) {
  const images = Array.isArray(meta.images) ? meta.images : [];
  if (!images.length) return null;
  const xLen = Math.max(1, Number(meta.imgXLen) || 10);
  const yLen = Math.max(1, Number(meta.imgYLen) || 10);
  const perSheet = xLen * yLen;
  const targetSec = Math.max(0, Number(sec) || 0);
  const idxArr = Array.isArray(meta.index) ? meta.index : [];

  let frameIdx = 0;
  let timestampSec = targetSec;
  if (idxArr.length) {
    let bestDist = Infinity;
    for (let i = 0; i < idxArr.length; i += 1) {
      const dist = Math.abs(idxArr[i] - targetSec);
      if (dist < bestDist) {
        bestDist = dist;
        frameIdx = i;
        timestampSec = idxArr[i];
      }
    }
  } else {
    const totalFrames = images.length * perSheet;
    const dur = Math.max(1, Number(durationSec) || totalFrames * 5);
    const ratio = Math.max(0, Math.min(0.9999, targetSec / dur));
    frameIdx = Math.min(totalFrames - 1, Math.floor(ratio * totalFrames));
    timestampSec = Math.round(ratio * dur);
  }

  const sheetIndex = Math.min(images.length - 1, Math.floor(frameIdx / perSheet));
  const frameInSheet = frameIdx % perSheet;
  const row = Math.floor(frameInSheet / xLen) + 1;
  const col = (frameInSheet % xLen) + 1;
  return {
    sheetIndex,
    frameIndex: frameIdx,
    frameInSheet,
    row,
    col,
    grid: `${xLen}x${yLen}`,
    timestampSec,
    timeLabel: formatMmSs(timestampSec),
    imageUrl: images[sheetIndex],
  };
}

export function computeTextCoverage(body = [], durationSec = 0) {
  const dur = Number(durationSec) || 0;
  if (!Array.isArray(body) || !body.length || dur <= 0) return 0;
  const intervals = [];
  for (const row of body) {
    const a = Math.max(0, Number(row?.from) || 0);
    const b = Math.min(dur, Math.max(a, Number(row?.to) || a));
    if (b > a) intervals.push([a, b]);
  }
  if (!intervals.length) return 0;
  intervals.sort((x, y) => x[0] - y[0]);
  let covered = 0;
  let [curStart, curEnd] = intervals[0];
  for (let i = 1; i < intervals.length; i += 1) {
    const [s, e] = intervals[i];
    if (s <= curEnd) {
      if (e > curEnd) curEnd = e;
    } else {
      covered += curEnd - curStart;
      curStart = s;
      curEnd = e;
    }
  }
  covered += curEnd - curStart;
  return Number(Math.min(1, covered / dur).toFixed(4));
}

function timelineDetailLevel(detailLevel = 'fast') { return ['detailed', 'detail', 'deep'].includes(String(detailLevel || '').toLowerCase()) ? 'detailed' : 'fast'; }
function loadTimelineForIndex(indexDir, manifest) { return loadTimeline(indexDir, makePartId({ cid: manifest?.cid })); }
function seedTimelineSheetsFromLegacy(tl, indexDir, localSheets = [], catalog) {
  const assetDir = timelineAssetDir(indexDir, tl.partId); const infos = storyboardSheetInfos(catalog, tl.durationSec);
  const existing = new Map((tl.localAvailable.storyboard || []).map((s) => [Number(s.sheetIndex), s]));
  for (const ls of localSheets) {
    const s = Number(ls?.sheetIndex); if (!Number.isFinite(s) || s < 0 || s >= catalog.totalSheets) continue;
    if (existing.get(s)?.catalogHash === catalog.catalogHash) continue;
    const legacyPath = path.join(indexDir, ls.fileName || `sheet-${s}.jpg`);
    let buf; try { buf = fs.readFileSync(legacyPath); } catch { continue; } if (!buf.length) continue;
    const rel = storyboardSheetRelative(s); const dst = path.join(assetDir, rel); fs.mkdirSync(path.dirname(dst), { recursive: true });
    try { fs.copyFileSync(legacyPath, dst); } catch { continue; }
    const info = infos[s] || { frameCount: 0, startSec: null, endSec: null };
    existing.set(s, { sheetIndex: s, file: rel, bytes: buf.length, sha256: crypto.createHash('sha256').update(buf).digest('hex'), downloadedAt: Date.now(), catalogHash: catalog.catalogHash, frameCount: info.frameCount, startSec: info.startSec, endSec: info.endSec, status: 'ready', seededFrom: 'legacy' });
  }
  tl.localAvailable.storyboard = [...existing.values()].sort((a, b) => a.sheetIndex - b.sheetIndex);
}

async function acquireTimelineStoryboards(tl, indexDir, fetchBufferFn, timelineOptions = {}, nowFn = Date.now) {
  const userOnProgress = timelineOptions.onProgress;
  const acq = await acquireStoryboardSheets(tl, { ...timelineOptions, baseDir: indexDir, fetchBufferFn, nowFn, onProgress: async (t) => { saveTimeline(indexDir, t); if (typeof userOnProgress === 'function') await userOnProgress(t); } });
  saveTimeline(indexDir, tl); return acq;
}

function timelineResultView(tl, { reused = false, acquisition = null } = {}) {
  return { ...summarizeTimeline(tl), reused: Boolean(reused), ...(acquisition ? { acquisition: { attempted: acquisition.attempted, downloaded: acquisition.downloaded, reusedSheets: acquisition.reused, remainingSheets: acquisition.remaining, failedSheets: acquisition.failedSheets, complete: acquisition.complete, ...(acquisition.lastError ? { lastError: acquisition.lastError } : {}) } } : {}) };
}

async function syncTimelineAfterBuild({ indexDir, bvid, view, duration, body, subRes, storyboard, localSheets, timelinePartId, timelineOptions, fetchBufferFn, nowFn, partId: chosenPartId = null, cid: chosenCid = null, page: chosenPage = 1, title: chosenTitle = null }) {
  const partId = timelinePartId || chosenPartId || makePartId({ cid: chosenCid ?? view.cid }); const now = nowFn();
  const cidForTimeline = chosenCid ?? view.cid; const titleForTimeline = chosenTitle ?? (view.title || '');
  let tl = loadTimeline(indexDir, partId);
  if (!tl) tl = createTimeline({ contentId: bvid, partId, cid: cidForTimeline, page: chosenPage || 1, durationSec: duration, title: titleForTimeline, now });
  setRemoteMetadata(tl, { durationSec: duration, title: titleForTimeline, cid: cidForTimeline, aid: view.aid, now });
  const catalog = normalizeStoryboardCatalog(storyboard, duration, now); tl.remoteDeclared.storyboard = catalog;
  recordRemoteSubtitlesDeclaration(tl, { available: body.length > 0, count: body.length, lan: subRes?.lan || '', now });
  recordSubtitles(tl, body, { origin: 'remote', lan: subRes?.lan || '', srtPath: subRes?.srtPath || '', now });
  seedTimelineSheetsFromLegacy(tl, indexDir, localSheets, catalog);
  saveTimeline(indexDir, tl);
  const acquisition = await acquireTimelineStoryboards(tl, indexDir, fetchBufferFn, timelineOptions, nowFn);
  return { tl, acquisition };
}
function summarizeManifest(manifest, { reused = false } = {}) {
  const target = `bvid="${manifest.bvid}"` + (manifest.cid ? `, cid="${manifest.cid}"` : '') + (Number(manifest.page) > 1 ? `, p=${manifest.page}` : '');
  return {
    ok: true,
    reused,
    bvid: manifest.bvid,
    cid: String(manifest.cid ?? ''),
    page: Number(manifest.page) || 1,
    pageCount: Number(manifest.pageCount) || 1,
    part: manifest.part || '',
    partTitle: manifest.partTitle || manifest.title || '',
    partId: manifest.partId || makePartId({ cid: manifest.cid }),
    videoTitle: manifest.videoTitle || manifest.title || '',
    roleKey: manifest.role || '',
    cacheVersion: Number(manifest.version) || 1,
    title: manifest.title,
    cover: manifest.cover,
    author: manifest.author,
    duration: manifest.duration,
    capabilities: manifest.capabilities,
    counts: manifest.counts,
    textCoverageRatio: manifest.textCoverageRatio,
    srtPath: manifest.srtPath || '',
    chapters: manifest.chapters || [],
    hint: `已就绪（${manifest.capabilities.subtitles === 'ready' ? '字幕' : '无字幕'} + ${manifest.capabilities.storyboard === 'ready' ? '故事板画面' : '无故事板'}），追问细节或看某时间点画面请调用 bili(action="video_query", ${target}, query="..." 或 atSec=..., mode="auto"|"text"|"visual")；若需看高清抽帧或识别非人声音效/环境音请调 bili(action="video_clip", ${target}, startSec=0, durationSec=32)。`,
  };
}

export async function buildBiliVideoIndex({
  bvid: rawBvid,
  cookieHeader = '',
  biliDir,
  refresh = false,
  fetchViewFn = fetchBiliView,
  fetchSubsFn = fetchAndCacheSubtitles,
  biliGetFn = biliGet,
  fetchBufferFn = safeFetchBuffer,
  timeline = false,
  timelinePartId = null,
  timelineOptions = {},
  timelineNowFn = Date.now,
  page: requestedPage = null,
  cid: requestedCid = null,
  role = '',
  cfg = null,
  view: prefetchedView = null,
} = {}) {
  const bvid = extractBvid(rawBvid || '');
  if (!bvid) throw new Error('video_index 需要有效的 BV 号');
  const hasPage = requestedPage !== null && requestedPage !== undefined && String(requestedPage).trim() !== '';
  const rawCid = requestedCid === null || requestedCid === undefined ? '' : String(requestedCid).trim();
  if (rawCid && !normalizeBiliCid(rawCid)) throw new Error('video_index 分P cid 参数无效');
  // 带分P目标（page/cid/role）时用新版 role+BV+cid+version 缓存键并先严格定位；旧的无目标直调仍走旧缓存键。
  const partMode = Boolean(hasPage || rawCid || String(role || '').trim());
  const roleKey = partMode ? biliRoleKey({ biliDir, role, cfg }) : '';
  let view = prefetchedView || null;
  let choice = null;
  let indexDir = path.join(biliDir, 'video-index', bvid);
  if (partMode) {
    if (!view) view = await fetchViewFn(bvid, { cookieHeader });
    const selected = selectBiliPart(view, { page: hasPage ? Number(requestedPage) : null, cid: rawCid || null });
    if (!selected.ok) throw new Error(selected.error || 'video_index 无法定位目标分P');
    choice = selected;
    indexDir = biliVideoIndexDir({ biliDir, bvid, cid: choice.cid, role: roleKey });
    if (timelinePartId && timelinePartId !== choice.partId) throw new Error(`timelinePartId 与所选分P冲突：${timelinePartId} != ${choice.partId}`);
  }
  const manifestFile = path.join(indexDir, 'manifest.json');

  if (!refresh && fs.existsSync(manifestFile)) {
    try {
      const existing = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
      const sameIdentity = partMode
        ? Boolean(existing && existing.version === BILI_CACHE_VERSION && existing.role === roleKey && existing.bvid === bvid && String(existing.cid ?? '') === String(choice.cid) && Number(existing.page) === Number(choice.page) && existing.capabilities?.metadata === 'ready')
        : Boolean(existing && existing.bvid === bvid && existing.capabilities?.metadata === 'ready');
      if (sameIdentity) {
        if (!timeline) return summarizeManifest(existing, { reused: true });
        // 特性开启：既有 manifest 仍沿用；已有时间轴只校验/补缺失图块，不重新拉元数据。
        const tl = loadTimelineForIndex(indexDir, existing);
        if (tl) {
          const acquisition = await acquireTimelineStoryboards(tl, indexDir, fetchBufferFn, timelineOptions, timelineNowFn);
          return { ...summarizeManifest(existing, { reused: true }), timeline: timelineResultView(tl, { reused: true, acquisition }) };
        }
        // 旧索引没有时间轴：继续走一次有注入依赖的建索引流程，用旧 manifest 的首批 4 张图块做种子。
      }
    } catch (err) {
      if (err?.code === 'timeline_corrupt' || err?.code === 'timeline_invalid' || err?.code === 'timeline_part_mismatch') throw err;
    }
  }

  fs.mkdirSync(indexDir, { recursive: true });
  if (!view) view = await fetchViewFn(bvid, { cookieHeader });
  const aid = view.aid;
  const cid = partMode ? choice.cid : view.cid;
  const duration = partMode ? (Number(choice.duration) || 0) : (Number(view.duration) || 0);
  const chosenTitle = partMode ? (choice.partTitle || view.title || '') : (view.title || '');
  const partMeta = partMode ? {
    page: choice.page, pageCount: choice.pageCount, part: choice.part || '', partId: choice.partId,
    partTitle: choice.partTitle || view.title || '', videoTitle: view.title || '',
  } : {
    page: Number(view.page) || 1, pageCount: Array.isArray(view.pages) ? view.pages.length : 1, part: '',
    partId: timelinePartId || makePartId({ cid }), partTitle: view.title || '', videoTitle: view.title || '',
  };

  let subRes = { found: false, body: [], lan: '', srtPath: '' };
  try {
    subRes = await fetchSubsFn({ bvid, aid, cid, cookieHeader, biliDir, ...(partMode ? { role: roleKey } : {}) });
  } catch {}

  const body = Array.isArray(subRes?.body) ? subRes.body : [];
  const chapters = buildSubtitleOutline(body, 300);
  const utterances = body.map((row, i) => {
    const startSec = Number(row?.from) || 0;
    const endSec = Number(row?.to) || startSec;
    const text = String(row?.content || '').trim();
    return {
      idx: i,
      evidenceId: makeEvidenceId(bvid, startSec, text),
      startSec,
      endSec,
      timeLabel: formatMmSs(startSec),
      text,
    };
  }).filter((u) => u.text);

  let storyboard = { available: false, images: [], imgXLen: 10, imgYLen: 10, imgXSize: 160, imgYSize: 90, perSheet: 100, index: [] };
  let localSheets = [];
  try {
    const vsRaw = await biliGetFn(`https://api.bilibili.com/x/player/videoshot?bvid=${bvid}&cid=${cid}&index=1`, { cookieHeader });
    storyboard = extractVideoshotMeta(vsRaw);
    // 旧 manifest 兼容：仍取首批至多 4 张保存在 indexDir 根下（默认关闭 feature 的旧查询依赖它们）。
    for (let i = 0; i < Math.min(4, storyboard.images.length); i += 1) {
      try {
        const dl = await fetchBufferFn(storyboard.images[i], 4 * 1024 * 1024, { timeoutMs: 12000 });
        const sheetName = `sheet-${i}.jpg`;
        const sheetPath = path.join(indexDir, sheetName);
        fs.writeFileSync(sheetPath, dl.buffer);
        localSheets.push({ sheetIndex: i, fileName: sheetName, bytes: dl.buffer.length });
      } catch {}
    }
  } catch {}

  let timelineIndex = null;
  if (timeline) {
    timelineIndex = await syncTimelineAfterBuild({ indexDir, bvid, view, duration, body, subRes, storyboard, localSheets, timelinePartId, timelineOptions, fetchBufferFn, nowFn: timelineNowFn, partId: partMeta.partId, cid, page: partMeta.page, title: chosenTitle });
  }

  const textCoverageRatio = computeTextCoverage(body, duration);
  const manifest = {
    version: partMode ? BILI_CACHE_VERSION : 1,
    ...(partMode ? { role: roleKey, page: partMeta.page, pageCount: partMeta.pageCount, part: partMeta.part, partId: partMeta.partId, partTitle: partMeta.partTitle, videoTitle: partMeta.videoTitle } : {}),
    bvid,
    aid,
    cid,
    title: chosenTitle,
    cover: view.pic || '',
    author: view.owner?.name || '',
    duration,
    desc: String(view.desc || '').slice(0, 600),
    createdAt: Date.now(),
    capabilities: {
      metadata: 'ready',
      subtitles: utterances.length ? 'ready' : 'unavailable',
      storyboard: localSheets.length ? 'ready' : 'unavailable',
    },
    counts: {
      chapters: chapters.length,
      utterances: utterances.length,
      storyboardSheets: localSheets.length,
      storyboardFrames: storyboard.index.length || (localSheets.length * storyboard.perSheet),
    },
    textCoverageRatio,
    subtitleLan: subRes?.lan || '',
    srtPath: subRes?.srtPath || '',
    chapters,
    utterances,
    storyboard: {
      imgXLen: storyboard.imgXLen,
      imgYLen: storyboard.imgYLen,
      imgXSize: storyboard.imgXSize,
      imgYSize: storyboard.imgYSize,
      index: storyboard.index,
      localSheets,
    },
  };

  atomicWriteJson(manifestFile, manifest);
  if (partMode) {
    // 目录只记录该角色下已验证的分P身份；查询不带显式 p 时只可回退到明确标记为第1P的索引，绝不拿别的P顶替。
    try {
      const partsFile = biliPartsMapPath({ biliDir, bvid, role: roleKey });
      let partsDoc = { version: BILI_CACHE_VERSION, bvid, role: roleKey, parts: {} };
      try { const old = JSON.parse(fs.readFileSync(partsFile, 'utf8')); if (old?.version === BILI_CACHE_VERSION && old.bvid === bvid && old.role === roleKey && old.parts && typeof old.parts === 'object') partsDoc = old; } catch {}
      partsDoc.parts[String(cid)] = { cid: String(cid), page: partMeta.page, part: partMeta.part, partTitle: partMeta.partTitle, duration, updatedAt: Date.now() };
      atomicWriteJson(partsFile, partsDoc);
    } catch {}
  }
  const built = summarizeManifest(manifest, { reused: false });
  if (timelineIndex) built.timeline = timelineResultView(timelineIndex.tl, { reused: false, acquisition: timelineIndex.acquisition });
  return built;
}

export function queryBiliVideoIndex({
  bvid: rawBvid,
  biliDir,
  query = '',
  atSec = null,
  mode = 'auto',
  limit = 3,
  timeline = false,
  detailLevel = 'fast',
  page: requestedPage = null,
  cid: requestedCid = null,
  role = '',
  cfg = null,
} = {}) {
  const bvid = extractBvid(rawBvid || '');
  if (!bvid) throw new Error('video_query 需要有效的 BV 号');
  const hasPage = requestedPage !== null && requestedPage !== undefined && String(requestedPage).trim() !== '';
  const rawCid = requestedCid === null || requestedCid === undefined ? '' : String(requestedCid).trim();
  if (rawCid && !normalizeBiliCid(rawCid)) throw new Error('video_query 分P cid 参数无效');
  const explicitPart = Boolean(hasPage || rawCid);
  const roleKey = biliRoleKey({ biliDir, role, cfg });
  const legacyDir = path.join(biliDir, 'video-index', bvid);
  const legacyManifest = path.join(legacyDir, 'manifest.json');
  let indexDir = ''; let manifestFile = ''; let expectedPage = hasPage ? Number(requestedPage) : null;
  let resolvedCid = rawCid;
  let requireIdentity = explicitPart;
  const partHint = `bvid="${bvid}"` + (rawCid ? `, cid="${rawCid}"` : '') + (hasPage ? `, p=${expectedPage}` : '');
  const notFound = (detail = '') => ({
    ok: false, code: 'video_index.not_found',
    error: `尚未为 ${bvid}${detail || (explicitPart ? ` 的目标分P（${partHint}）` : '')} 建立视频索引`,
    hint: `请先调用 bili(action="video_index", ${partHint}) 建立该分P的本地字幕与故事板索引，再执行追问。`,
  });
  if (rawCid) {
    resolvedCid = rawCid;
    indexDir = biliVideoIndexDir({ biliDir, bvid, cid: rawCid, role: roleKey });
    manifestFile = path.join(indexDir, 'manifest.json');
  } else {
    // 无显式 cid 时先看旧版 bvid-only 索引（只用于无显式目标的旧调用）；否则只接受该角色目录中身份完整的新版索引。
    if (!hasPage && fs.existsSync(legacyManifest)) {
      indexDir = legacyDir; manifestFile = legacyManifest; requireIdentity = false;
    } else {
      const wantedPage = hasPage ? expectedPage : 1;
      let foundCid = ''; let ambiguous = false;
      try {
        const partsFile = biliPartsMapPath({ biliDir, bvid, role: roleKey });
        if (fs.existsSync(partsFile)) {
          const doc = JSON.parse(fs.readFileSync(partsFile, 'utf8'));
          if (doc?.version === BILI_CACHE_VERSION && doc.bvid === bvid && doc.role === roleKey && doc.parts && typeof doc.parts === 'object') {
            const matches = Object.values(doc.parts).filter((x) => Number(x?.page) === wantedPage);
            if (matches.length === 1) foundCid = normalizeBiliCid(matches[0].cid);
            else if (matches.length > 1) ambiguous = true;
          }
        }
      } catch {}
      if (ambiguous) return { ok: false, code: 'video_index.part_conflict', error: `分P目录冲突：第 ${wantedPage} P 对应多个 cid，已拒绝读取` };
      if (!foundCid) {
        try {
          const root = biliVideoIndexRoot({ biliDir, bvid, role: roleKey });
          if (fs.existsSync(root)) {
            const found = [];
            for (const name of fs.readdirSync(root)) {
              const m = /^cid-(\d+)$/.exec(name); if (!m) continue;
              try {
                const mf = JSON.parse(fs.readFileSync(path.join(root, name, 'manifest.json'), 'utf8'));
                if (mf?.version === BILI_CACHE_VERSION && mf.role === roleKey && mf.bvid === bvid && String(mf.cid ?? '') === m[1] && Number(mf.page) === wantedPage) found.push(m[1]);
              } catch {}
            }
            if (found.length === 1) foundCid = found[0];
            else if (found.length > 1) return { ok: false, code: 'video_index.part_conflict', error: `分P目录冲突：第 ${wantedPage} P 对应多个 cid，已拒绝读取` };
          }
        } catch {}
      }
      if (!foundCid) return notFound(hasPage ? '' : '（默认第 1 P 或旧版索引）');
      resolvedCid = foundCid; expectedPage = wantedPage; requireIdentity = true;
      indexDir = biliVideoIndexDir({ biliDir, bvid, cid: foundCid, role: roleKey });
      manifestFile = path.join(indexDir, 'manifest.json');
    }
  }
  if (!fs.existsSync(manifestFile)) return notFound();
  const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
  if (requireIdentity) {
    const identityOk = manifest && manifest.version === BILI_CACHE_VERSION && manifest.role === roleKey && manifest.bvid === bvid
      && String(manifest.cid ?? '') === String(resolvedCid) && (!expectedPage || Number(manifest.page) === expectedPage);
    if (!identityOk) {
      return { ok: false, code: 'video_index.part_mismatch', error: `索引分P/角色/版本身份与请求不一致，拒绝复用：请求 cid=${resolvedCid || '?'} p=${expectedPage || '?'} role=${roleKey}` };
    }
  }
  const cap = Math.max(1, Math.min(8, Number(limit) || 3));
  const reqMode = ['auto', 'text', 'visual'].includes(String(mode || '').toLowerCase())
    ? String(mode).toLowerCase()
    : 'auto';
  const hasAtSec = atSec !== null && atSec !== undefined && atSec !== '' && Number.isFinite(Number(atSec));
  const targetSec = hasAtSec ? Math.max(0, Number(atSec)) : null;
  const utterances = Array.isArray(manifest.utterances) ? manifest.utterances : [];

  const hits = [];
  if (hasAtSec) {
    const winHalf = 25;
    const around = utterances.filter((u) => u.startSec >= targetSec - winHalf && u.startSec <= targetSec + winHalf);
    if (around.length) {
      hits.push({
        evidenceId: around[0].evidenceId,
        timeRange: `${formatMmSs(Math.max(0, targetSec - winHalf))}~${formatMmSs(targetSec + winHalf)}`,
        startSec: around[0].startSec,
        endSec: around[around.length - 1].endSec,
        text: around.map((u) => `[${u.timeLabel}] ${u.text}`).join('\n').slice(0, 1200),
      });
    }
  } else if (String(query || '').trim()) {
    const terms = String(query).trim().toLowerCase().split(/\s+/).filter(Boolean);
    const scored = [];
    for (let i = 0; i < utterances.length; i += 1) {
      const lc = utterances[i].text.toLowerCase();
      let score = 0;
      for (const t of terms) if (lc.includes(t)) score += 1;
      if (score > 0) scored.push({ idx: i, time: utterances[i].startSec, score });
    }
    scored.sort((a, b) => b.score - a.score);
    for (const m of scored) {
      if (hits.some((h) => Math.abs(h.startSec - m.time) < 40)) continue;
      const around = utterances.filter((u) => u.startSec >= m.time - 25 && u.startSec <= m.time + 25);
      hits.push({
        evidenceId: utterances[m.idx].evidenceId,
        timeRange: `${formatMmSs(Math.max(0, m.time - 25))}~${formatMmSs(m.time + 25)}`,
        startSec: m.time,
        endSec: around[around.length - 1]?.endSec ?? m.time,
        score: m.score,
        text: around.map((u) => `[${u.timeLabel}] ${u.text}`).join('\n').slice(0, 1200),
      });
      if (hits.length >= cap) break;
    }
  }

  const wantVisual = reqMode === 'visual'
    || (reqMode === 'auto' && (hasAtSec || !utterances.length || VISUAL_QUERY_RE.test(String(query || ''))));

  const visualFrames = [];
  const visionImages = [];
  const sb = manifest.storyboard || {};
  const localSheets = Array.isArray(sb.localSheets) ? sb.localSheets : [];
  if (wantVisual && localSheets.length) {
    const targetTimes = [];
    if (hasAtSec) targetTimes.push(targetSec);
    else if (hits.length) {
      for (const h of hits.slice(0, 2)) targetTimes.push(h.startSec);
    } else {
      const dur = Math.max(30, Number(manifest.duration) || 60);
      targetTimes.push(Math.round(dur * 0.2), Math.round(dur * 0.6));
    }

    const attachedSheets = new Set();
    const metaForLocate = {
      images: localSheets.map((s) => s.fileName),
      imgXLen: sb.imgXLen || 10,
      imgYLen: sb.imgYLen || 10,
      index: sb.index || [],
    };
    for (const ts of targetTimes) {
      const loc = locateStoryboardFrame(metaForLocate, ts, manifest.duration);
      if (!loc) continue;
      visualFrames.push(loc);
      const sheetRec = localSheets[loc.sheetIndex];
      if (sheetRec && !attachedSheets.has(sheetRec.fileName) && visionImages.length < 2) {
        const sheetPath = path.join(indexDir, sheetRec.fileName);
        if (fs.existsSync(sheetPath)) {
          attachedSheets.add(sheetRec.fileName);
          visionImages.push({
            mime: 'image/jpeg',
            base64: fs.readFileSync(sheetPath).toString('base64'),
            label: `${bvid} 故事板图${loc.sheetIndex + 1}（${loc.grid} 网格，目标 ${loc.timeLabel} 位于第 ${loc.row} 行第 ${loc.col} 列）`,
          });
        }
      }
    }
  }

  const resultCid = String(manifest.cid ?? '');
  const resultPage = Number(manifest.page) || 1;
  const resultTarget = `bvid="${bvid}"` + (resultCid ? `, cid="${resultCid}"` : '') + (resultPage > 1 ? `, p=${resultPage}` : '');
  const result = {
    ok: true,
    bvid,
    cid: resultCid,
    page: resultPage,
    pageCount: Number(manifest.pageCount) || 1,
    part: manifest.part || '',
    partTitle: manifest.partTitle || manifest.title || '',
    partId: manifest.partId || makePartId({ cid: manifest.cid }),
    videoTitle: manifest.videoTitle || manifest.title || '',
    roleKey: manifest.role || '',
    cacheVersion: Number(manifest.version) || 1,
    title: manifest.title,
    duration: Number(manifest.duration) || 0,
    author: manifest.author,
    cover: manifest.cover,
    mode: reqMode,
    capabilities: manifest.capabilities,
    textCoverageRatio: manifest.textCoverageRatio,
    hits,
    visualFrames,
    ...(hits.length === 0 && !visionImages.length ? { note: '当前索引中未命中对应片段，请换关键词或指定 atSec，也可以看 chapters 目录。', chapters: manifest.chapters } : {}),
    hint: `如需高清抽帧或识别该时段拍门/脚步/环境音等非人声音效，可调用 bili(action="video_clip", ${resultTarget}, startSec=${hasAtSec ? targetSec : (hits[0]?.startSec ?? 0)}, durationSec=32)。`,
    ...(visionImages.length ? { __visionImages: visionImages } : {}),
  };
  if (!timeline) return result;
  // 可选时间轴增强：完全同步、只读本地文件，不增加网络/模型/付费调用；默认关闭的路径已在上面原样返回。
  let tl = null;
  try { tl = loadTimelineForIndex(indexDir, manifest); }
  catch (err) { result.timeline = { available: false, code: err?.code || 'timeline_load_failed', error: String(err?.message || err) }; return result; }
  if (!tl) { result.timeline = { available: false, code: 'timeline.not_found', error: '这份旧索引还没有时间轴；请用 timeline:true 再调用一次 video_index 建立。' }; return result; }
  const textSearch = searchTimelineEvidence(tl, { query, atSec: hasAtSec ? targetSec : null, limit: cap });
  for (const h of textSearch.hits) {
    if (result.hits.length >= cap) break;
    const plain = String(h.text || '').replace(/^\[[^\]]+\]\s*/, '');
    if (result.hits.some((x) => Math.abs(Number(x.startSec) - h.startSec) < 1 && String(x.text || '').includes(plain.slice(0, 40)))) continue;
    result.hits.push(h);
  }
  if (result.hits.length > 0 && result.note) delete result.note;
  const level = timelineDetailLevel(detailLevel);
  let selection = null; let inputId = null;
  if (wantVisual) {
    selection = selectTimelineVisuals(tl, { baseDir: indexDir, query, atSec: hasAtSec ? targetSec : null, mode: reqMode, detailLevel: level });
    result.visualFrames = selection.visualFrames;
    if (selection.images.length) result.__visionImages = selection.images; else delete result.__visionImages;
    inputId = selection.inputId;
  } else if (textSearch.hits.length) {
    const inp = recordModelInput(tl, { detailLevel: level, query, atSec: hasAtSec ? targetSec : null, evidenceIds: textSearch.hits.map((h) => h.evidenceId).filter(Boolean), sheets: [], keyframes: [], images: [], coverage: [], cost: { known: false, currency: null, note: '本查询未调用付费模型；金额未知，沿用既有费用账本，不在时间轴重复累计。' }, cache: { localIndexRead: true, paidModelCalls: 0, remoteFetches: 0 }, now: Date.now() });
    inputId = inp.id;
  }
  try { saveTimeline(indexDir, tl); } catch (err) { result.timelineSaveError = String(err?.message || err); }
  result.timeline = {
    ...summarizeTimeline(tl), available: true, inputId, seen: false, detailLevel: level,
    selection: selection ? { images: selection.images.length, keyframes: selection.keyframes, sheets: selection.sheets, coverageSeconds: selection.coverageSeconds, coverage: selection.coverage, coverageCaveat: selection.coverageCaveat, evidenceIds: selection.evidenceIds, inputPending: selection.inputPending } : null,
    cost: { known: false, currency: null, note: '本查询未调用付费模型；沿用既有费用账本，不在时间轴重复累计。金额未知。' },
    cache: { localIndexRead: true, paidModelCalls: 0, remoteFetches: 0 },
  };
  return result;
}
