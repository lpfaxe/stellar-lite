import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteJson } from '../../core/config.js';
import { safeFetchBuffer } from '../../core/security/safe-fetch.js';
import { biliGet, extractBvid, fetchBiliView } from './api.js';
import { buildSubtitleOutline, fetchAndCacheSubtitles, formatMmSs } from './subtitles.js';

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

function summarizeManifest(manifest, { reused = false } = {}) {
  return {
    ok: true,
    reused,
    bvid: manifest.bvid,
    title: manifest.title,
    author: manifest.author,
    duration: manifest.duration,
    capabilities: manifest.capabilities,
    counts: manifest.counts,
    textCoverageRatio: manifest.textCoverageRatio,
    srtPath: manifest.srtPath || '',
    chapters: manifest.chapters || [],
    hint: `已就绪（${manifest.capabilities.subtitles === 'ready' ? '字幕' : '无字幕'} + ${manifest.capabilities.storyboard === 'ready' ? '故事板画面' : '无故事板'}），追问细节或看某时间点画面请调用 bili(action="video_query", bvid="${manifest.bvid}", query="..." 或 atSec=..., mode="auto"|"text"|"visual")。`,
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
} = {}) {
  const bvid = extractBvid(rawBvid || '');
  if (!bvid) throw new Error('video_index 需要有效的 BV 号');
  const indexDir = path.join(biliDir, 'video-index', bvid);
  const manifestFile = path.join(indexDir, 'manifest.json');

  if (!refresh && fs.existsSync(manifestFile)) {
    try {
      const existing = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
      if (existing && existing.bvid === bvid && existing.capabilities?.metadata === 'ready') {
        return summarizeManifest(existing, { reused: true });
      }
    } catch {}
  }

  fs.mkdirSync(indexDir, { recursive: true });
  const view = await fetchViewFn(bvid, { cookieHeader });
  const aid = view.aid;
  const cid = view.cid;
  const duration = Number(view.duration) || 0;

  let subRes = { found: false, body: [], lan: '', srtPath: '' };
  try {
    subRes = await fetchSubsFn({ bvid, aid, cid, cookieHeader, biliDir });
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

  const textCoverageRatio = computeTextCoverage(body, duration);
  const manifest = {
    version: 1,
    bvid,
    aid,
    cid,
    title: view.title || '',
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
  return summarizeManifest(manifest, { reused: false });
}

export function queryBiliVideoIndex({
  bvid: rawBvid,
  biliDir,
  query = '',
  atSec = null,
  mode = 'auto',
  limit = 3,
} = {}) {
  const bvid = extractBvid(rawBvid || '');
  if (!bvid) throw new Error('video_query 需要有效的 BV 号');
  const indexDir = path.join(biliDir, 'video-index', bvid);
  const manifestFile = path.join(indexDir, 'manifest.json');
  if (!fs.existsSync(manifestFile)) {
    return {
      ok: false,
      code: 'video_index.not_found',
      error: `尚未为 ${bvid} 建立视频索引`,
      hint: `请先调用 bili(action="video_index", bvid="${bvid}") 建立本地字幕与故事板索引，再执行追问。`,
    };
  }
  const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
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

  return {
    ok: true,
    bvid,
    title: manifest.title,
    mode: reqMode,
    capabilities: manifest.capabilities,
    textCoverageRatio: manifest.textCoverageRatio,
    hits,
    visualFrames,
    ...(hits.length === 0 && !visionImages.length ? { note: '当前索引中未命中对应片段，请换关键词或指定 atSec，也可以看 chapters 目录。', chapters: manifest.chapters } : {}),
    ...(visionImages.length ? { __visionImages: visionImages } : {}),
  };
}
