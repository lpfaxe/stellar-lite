// QQ 空间原生视频：从动态 raw feed 提取 video 信息 → 安全下载 → 通用抽帧/音频识别（带短期结果缓存）。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { safeFetchBuffer } from '../../core/security/safe-fetch.js';
import { normalizeWatchDetailLevel } from '../../core/video/watch-flow.js';
import { watchVideo } from '../video/watch.js';

export const QZONE_VIDEO_MAX_BYTES_DEFAULT = 32 * 1024 * 1024;
export const QZONE_VIDEO_MAX_BYTES_LIMIT = 64 * 1024 * 1024;
export const QZONE_VIDEO_DOWNLOAD_TIMEOUT_MS = 45000;
export const QZONE_VIDEO_CACHE_TTL_MS = 10 * 60 * 1000;
export const QZONE_VIDEO_CACHE_MAX = 12;
const defaultCache = new Map();

export function clearQzoneVideoCache() { defaultCache.clear(); }

function clampInt(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(n)));
}

function normalizeUrl(u) {
  let s = typeof u === 'string' ? u.trim() : '';
  if (!s) return '';
  if (s.startsWith('//')) s = 'https:' + s;
  return /^https?:\/\//i.test(s) ? s : '';
}

function durationSecOf(video) {
  const raw = Number(video?.video_time ?? video?.duration ?? 0);
  if (!Number.isFinite(raw) || raw <= 0) return 0;
  return Math.round((raw >= 1000 ? raw / 1000 : raw) * 10) / 10;
}

export function extractQzoneVideos(feed = {}) {
  const items = Array.isArray(feed?.cell_media?.media_items) ? feed.cell_media.media_items : [];
  const videos = [];
  for (const item of items) {
    const v = item?.video;
    if (!v || typeof v !== 'object') continue;
    const candidates = [];
    const add = (rawUrl, width, height, spec) => {
      const u = normalizeUrl(rawUrl);
      if (!u || candidates.some((c) => c.url === u)) return;
      candidates.push({ url: u, width: Number(width) || 0, height: Number(height) || 0, spec: spec === undefined ? null : spec });
    };
    if (typeof v.url === 'string') add(v.url, v.width, v.height, 'direct');
    if (typeof v.video_url === 'string') add(v.video_url, v.width, v.height, null);
    if (Array.isArray(v.video_url)) {
      for (const entry of v.video_url) {
        if (typeof entry === 'string') { add(entry, v.width, v.height, null); continue; }
        const u = entry?.url?.url ?? entry?.url ?? entry?.play_url;
        const w = entry?.url?.width ?? entry?.width ?? v.width;
        const h = entry?.url?.height ?? entry?.height ?? v.height;
        add(u, w, h, entry?.spec === undefined ? null : entry.spec);
      }
    }
    const sorted = candidates.slice().sort((a, b) => (b.width * b.height) - (a.width * a.height));
    const best = sorted[0] || null;
    const cover = v.cover?.default_url?.url
      || (Array.isArray(v.cover?.photo_url) ? (v.cover.photo_url[0]?.url?.url || (typeof v.cover.photo_url[0]?.url === 'string' ? v.cover.photo_url[0].url : '')) : '')
      || (typeof v.cover?.url?.url === 'string' ? v.cover.url.url : '')
      || (typeof v.cover?.url === 'string' ? v.cover.url : '');
    videos.push({
      index: videos.length,
      id: String(v.id || ''),
      url: best ? best.url : '',
      candidates: sorted,
      width: Number(best?.width || v.width) || 0,
      height: Number(best?.height || v.height) || 0,
      durationSec: durationSecOf(v),
      hasRaw: v.has_raw === true,
      playType: Array.isArray(v.play_type) ? v.play_type[0] ?? null : (v.play_type ?? null),
      coverUrl: normalizeUrl(cover),
    });
  }
  return videos;
}

function meaningful(v) {
  if (!v) return false;
  if (typeof v === 'string') return v.trim().length > 0;
  if (Array.isArray(v)) return v.length > 0;
  if (typeof v === 'object') return Object.keys(v).length > 0;
  return true;
}

export function explainQzoneNoVideo(feed = {}) {
  const hasShare = meaningful(feed?.cell_foward_info) || meaningful(feed?.cell_forward_info) || meaningful(feed?.cell_original) || meaningful(feed?.cell_share);
  if (hasShare) {
    return {
      code: 'qzone.video_unsupported_share',
      error: '这条动态没有可读取的原生视频（可能是转发或第三方视频卡片）',
      hint: '目前只支持 QQ 空间原生上传的视频；转发自腾讯视频/抖音/视频号等的卡片可能拿不到原视频文件，请让对方直接上传视频或提供可访问的视频链接。',
    };
  }
  return {
    code: 'qzone.video_not_found',
    error: '这条动态里没有找到原生视频',
    hint: '仅支持带原生视频的空间动态；可用 qzone(action="detail") 确认动态内容，或请对方上传原生视频。',
  };
}

export function looksLikeVideoBuffer(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return false;
  if (buf.subarray(4, 8).toString('latin1') === 'ftyp') return true;
  if (buf.subarray(0, 64).toString('latin1').includes('ftyp')) return true;
  if (buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) return true; // EBML/WebM/MKV
  if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'AVI ') return true;
  if (buf.toString('ascii', 0, 3) === 'FLV') return true;
  return false;
}

function extFromUrl(rawUrl) {
  try { const m = path.extname(new URL(rawUrl).pathname).toLowerCase(); if (/^\.(mp4|m4v|mov|webm|mkv|flv|avi|3gp)$/.test(m)) return m; } catch {}
  return '.mp4';
}

async function defaultFetchVideoBuffer(url, { maxBytes, timeoutMs }) {
  return await safeFetchBuffer(url, maxBytes, { allowNonImage: true, timeoutMs });
}

export async function watchQzoneVideo({
  feed = {},
  tid = '',
  cfg = {},
  args = {},
  fetchVideoBuffer = defaultFetchVideoBuffer,
  watchVideoFn = watchVideo,
  cache = defaultCache,
  now = Date.now,
  paths = null,
} = {}) {
  const videos = extractQzoneVideos(feed);
  if (!videos.length) return { ok: false, tid, ...explainQzoneNoVideo(feed) };
  const pickIndex = clampInt(args.index ?? args.videoIndex, 0, 0, Math.max(0, videos.length - 1));
  const video = videos[pickIndex];
  if (!video || !video.url) {
    return { ok: false, tid, code: 'qzone.video_url_missing', error: '识别到原生视频但没有可用的下载地址', hint: '视频可能仍在转码、已过期或需要网页登录态；可稍后重试或让对方重新上传。', videoCount: videos.length };
  }
  const startSec = Math.max(0, Math.round(Number(args.startSec) || 0));
  const totalDur = Number(video.durationSec) || 0;
  if (totalDur > 0 && startSec >= totalDur) {
    return { ok: false, tid, code: 'qzone.video_range_invalid', error: '起始时间 ' + startSec + 's 超出视频总时长 ' + totalDur + 's', hint: '请把 startSec 调到视频时长以内。', videoDurationSec: totalDur };
  }
  const durationRaw = args.durationSec ?? args.seconds;
  const maxBytes = clampInt(args.maxBytes, QZONE_VIDEO_MAX_BYTES_DEFAULT, 1024 * 1024, QZONE_VIDEO_MAX_BYTES_LIMIT);
  const timeoutMs = clampInt(args.timeoutMs, QZONE_VIDEO_DOWNLOAD_TIMEOUT_MS, 5000, 120000);
  const maxFrames = clampInt(args.maxFrames, 4, 0, 6);
  const withFrames = args.withFrames !== false;
  const withAudio = args.withAudio !== false;
  const withAsr = args.withAsr !== false;
  const prompt = String(args.prompt || '').slice(0, 500);
  const refresh = args.refresh === true || args.force === true;
  const detailLevel = normalizeWatchDetailLevel(args.detailLevel ?? args.timelineDetail);
  const atSecNum = args.atSec !== undefined && args.atSec !== null && args.atSec !== '' ? Number(args.atSec) : null;
  const atSec = Number.isFinite(atSecNum) && atSecNum >= 0 ? atSecNum : null;
  const query = String(args.query || '').trim();
  const vc = cfg && typeof cfg.videoWatch === 'object' && cfg.videoWatch ? cfg.videoWatch : {};
  const roleId = String(vc.roleId || (paths && paths.dataDir ? path.basename(path.resolve(paths.dataDir)) : '') || cfg.characterId || 'default');
  const cacheKey = JSON.stringify([tid || '', video.id || String(pickIndex), startSec, Number.isFinite(Number(durationRaw)) ? Number(durationRaw) : '', maxFrames, withFrames, withAudio, withAsr, prompt, detailLevel, atSec, query]);
  if (!refresh && cache && typeof cache.get === 'function') {
    const hit = cache.get(cacheKey);
    if (hit && Number(hit.expiresAt) > Number(now())) return { ...hit.value, cached: true };
    if (hit) cache.delete(cacheKey);
  }
  let dl;
  try { dl = await fetchVideoBuffer(video.url, { maxBytes, timeoutMs }); }
  catch (err) {
    const msg = String(err && err.message || err);
    let code = 'qzone.video_download_failed';
    if (/大小限制|too_large|too large|maxOutputLength|exceed/i.test(msg)) code = 'qzone.video_too_large';
    else if (/禁止访问内网|本机地址|内网|SSRF|仅允许 http|URL 无效/i.test(msg)) code = 'qzone.video_forbidden_url';
    else if (/超时|timeout|ETIMEDOUT/i.test(msg)) code = 'qzone.video_timeout';
    return { ok: false, tid, code, error: '下载空间视频失败：' + msg.slice(0, 300), hint: code === 'qzone.video_too_large' ? '视频超过大小上限；可调大 maxBytes（上限 64MB）或请对方上传较短视频。' : '请稍后重试；若链接过期，可重新读取动态后再试。' };
  }
  const buf = Buffer.isBuffer(dl) ? dl : (Buffer.isBuffer(dl && dl.buffer) ? dl.buffer : null);
  if (!buf || !buf.length) return { ok: false, tid, code: 'qzone.video_empty', error: '下载到的视频内容为空', hint: '可能是链接失效或站点返回空响应；请重新读取动态后重试。' };
  if (buf.length > maxBytes) return { ok: false, tid, code: 'qzone.video_too_large', error: '视频超过大小上限（' + maxBytes + ' 字节）', hint: '可调大 maxBytes（上限 64MB）或请对方上传较短视频。' };
  if (!looksLikeVideoBuffer(buf)) return { ok: false, tid, code: 'qzone.video_invalid_media', error: '下载到的内容不是有效视频（可能是登录页/错误页或链接过期）', hint: '请稍后重试，并确认空间登录态与访问权限。' };

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'stellar-qzone-video-'));
  try {
    const videoPath = path.join(tmpRoot, 'source' + extFromUrl(video.url));
    fs.writeFileSync(videoPath, buf);
    let result;
    try {
      result = await watchVideoFn({
        videoPath, cfg, startSec, durationSec: durationRaw, videoDurationSec: totalDur,
        withFrames, withAudio, withAsr, maxFrames, prompt,
        labelPrefix: '空间视频 ' + (tid ? String(tid).slice(0, 8) : '#' + (pickIndex + 1)) + (videos.length > 1 ? ' #' + (pickIndex + 1) : ''),
        workDir: tmpRoot,
        timelineOptions: {
          ...(detailLevel === 'fast' ? {maxChunks:1} : {}),
          roleId, scope: 'private', contentId: 'qzone:' + String(tid || 'unknown') + ':' + String(video.id || 'index-' + pickIndex), cid: 'qzone:' + String(tid || 'unknown') + ':' + String(video.id || 'index-' + pickIndex),
          partId: String(vc.partId || 'main'), title: String(vc.title || '空间视频 ' + String(tid || '').slice(0, 12)),
          detailLevel, refresh: refresh === true, ...(atSec !== null ? { atSec } : {}), ...(query ? { query } : {}),
        },
      });
    } catch (err) {
      return { ok: false, tid, code: 'qzone.video_watch_failed', error: '视频解析失败：' + String(err && err.message || err).slice(0, 400), hint: '请确认 ffmpeg 可用、视频格式受支持；若持续失败可换一条视频或稍后重试。' };
    }
    if (!result || typeof result !== 'object') return { ok: false, tid, code: 'qzone.video_watch_failed', error: '视频解析未返回有效结果', hint: '请稍后重试。' };
    const out = {
      ...result,
      tid, videoIndex: pickIndex, videoCount: videos.length,
      availableVideos: videos.map((v) => ({ index: v.index, width: v.width, height: v.height, durationSec: v.durationSec, hasRaw: v.hasRaw, playType: v.playType })),
      source: 'qzone', cached: false,
      ...(result.ok ? {} : { code: result.code || 'qzone.video_watch_failed' }),
    };
    if (out.ok && cache && typeof cache.set === 'function') {
      cache.set(cacheKey, { expiresAt: Number(now()) + QZONE_VIDEO_CACHE_TTL_MS, value: out });
      while (cache.size > QZONE_VIDEO_CACHE_MAX) cache.delete(cache.keys().next().value);
    }
    return out;
  } finally {
    try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
  }
}
