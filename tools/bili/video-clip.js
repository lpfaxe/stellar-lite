import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { validateFetchUrl } from '../../core/security/safe-fetch.js';
import { analyzeAudioEvents } from '../media/audio-events.js';
import { transcribeAudio } from '../media/audio-transcribe.js';
import { biliGetWbi, extractBvid, fetchBiliView } from './api.js';
import { fetchAndCacheSubtitles, formatMmSs } from './subtitles.js';
import { loadTimeline, saveTimeline, makePartId, recordClipEvidence, summarizeTimeline } from '../../core/video/timeline.js';
import { BILI_CACHE_VERSION, biliRoleKey, biliVideoIndexDir, normalizeBiliCid, selectBiliPart } from './target-part.js';

const execFileAsync = promisify(execFile);

const BILI_FFMPEG_HEADERS = [
  'Referer: https://www.bilibili.com/',
  'User-Agent: Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36',
].join('\r\n') + '\r\n';

function cleanupOldFiles(dir, maxKeep = 24) {
  if (!dir || !fs.existsSync(dir)) return;
  const rows = [];
  for (const name of fs.readdirSync(dir)) {
    const full = path.join(dir, name);
    try {
      const st = fs.statSync(full);
      if (st.isFile()) rows.push({ full, mtimeMs: st.mtimeMs });
    } catch {}
  }
  if (rows.length <= maxKeep) return;
  rows.sort((a, b) => b.mtimeMs - a.mtimeMs);
  for (const item of rows.slice(maxKeep)) {
    try { fs.unlinkSync(item.full); } catch {}
  }
}

function streamUrlOf(item) {
  return String(item?.baseUrl || item?.base_url || item?.url || '').trim();
}

export function resolveVideoFfmpegBin(cfg = {}) {
  const explicit = String(cfg?.ffmpegBin || '').trim();
  if (explicit) return explicit;
  // ECS 上 /usr/local/bin/ffmpeg 静态编译版在 Node 子进程访问 HTTPS 流会触发 glibc SIGSEGV；优先使用系统动态库版。
  if (process.platform === 'linux' && fs.existsSync('/usr/bin/ffmpeg')) {
    return '/usr/bin/ffmpeg';
  }
  return 'ffmpeg';
}

export async function fetchBiliPlayStreams({
  bvid,
  cid,
  cookieHeader = '',
  biliGetWbiFn = biliGetWbi,
  validateUrlFn = validateFetchUrl,
} = {}) {
  const play = await biliGetWbiFn(
    'https://api.bilibili.com/x/player/wbi/playurl',
    { bvid, cid, qn: 16, fnval: 16, fourk: 0 },
    { cookieHeader },
  );

  const dashAudios = (Array.isArray(play?.dash?.audio) ? play.dash.audio : [])
    .filter((a) => streamUrlOf(a))
    .slice()
    .sort((a, b) => (Number(a.bandwidth) || 0) - (Number(b.bandwidth) || 0));

  const dashVideos = (Array.isArray(play?.dash?.video) ? play.dash.video : [])
    .filter((v) => streamUrlOf(v))
    .slice()
    .sort((a, b) => {
      const aq = Number(a.id) || 999;
      const bq = Number(b.id) || 999;
      const aPrefer = aq >= 16 && aq <= 32 ? 0 : 1;
      const bPrefer = bq >= 16 && bq <= 32 ? 0 : 1;
      if (aPrefer !== bPrefer) return aPrefer - bPrefer;
      return (Number(a.bandwidth) || 0) - (Number(b.bandwidth) || 0);
    });

  const durlList = (Array.isArray(play?.durl) ? play.durl : []).filter((d) => streamUrlOf(d));

  const chosenAudio = dashAudios[0] || null;
  const chosenVideo = dashVideos[0] || null;
  const chosenDurl = durlList[0] || null;

  const audioUrl = streamUrlOf(chosenAudio) || streamUrlOf(chosenDurl);
  const videoUrl = streamUrlOf(chosenVideo) || streamUrlOf(chosenDurl);

  if (!audioUrl && !videoUrl) {
    throw new Error('未能从 B站 playurl 获取可用音视频流地址');
  }

  // SSRF 防护：确保流地址为公网 HTTP(S)
  if (audioUrl) await validateUrlFn(audioUrl);
  if (videoUrl && videoUrl !== audioUrl) await validateUrlFn(videoUrl);

  return {
    audioUrl,
    videoUrl,
    audioBandwidth: Number(chosenAudio?.bandwidth) || 0,
    videoQuality: Number(chosenVideo?.id) || Number(play?.quality) || 0,
    videoWidth: Number(chosenVideo?.width) || 0,
    videoHeight: Number(chosenVideo?.height) || 0,
    isDurlFallback: !chosenAudio && !chosenVideo && Boolean(chosenDurl),
  };
}

export async function extractBiliVideoClip({
  bvid: rawBvid,
  cookieHeader = '',
  biliDir,
  cfg = {},
  startSec = 0,
  durationSec = 32,
  withFrames = true,
  withAudio = true,
  withAsr = false,
  maxFrames = 4,
  prompt = '',
  fetchViewFn = fetchBiliView,
  fetchSubsFn = fetchAndCacheSubtitles,
  fetchPlayStreamsFn = fetchBiliPlayStreams,
  ffmpegExec = execFileAsync,
  analyzeEventsFn = analyzeAudioEvents,
  transcribeFn = transcribeAudio,
  timeline = false,
  timelinePartId = null,
  page: requestedPage = null,
  cid: requestedCid = null,
  role = '',
  view: prefetchedView = null,
} = {}) {
  const bvid = extractBvid(rawBvid || '');
  if (!bvid) throw new Error('video_clip 需要有效的 BV 号');
  if (!biliDir) throw new Error('video_clip 缺少 biliDir');

  const start = Math.max(0, Math.floor(Number(startSec) || 0));
  const dur = Math.max(1, Math.min(60, Math.round(Number(durationSec) || 32)));
  const wantFrames = withFrames !== false;
  const wantAudio = withAudio !== false;
  const frameCap = wantFrames ? Math.max(0, Math.min(6, Math.round(maxFrames === undefined ? 4 : Number(maxFrames) || 0))) : 0;

  if (!wantFrames && !wantAudio) {
    throw new Error('withFrames 与 withAudio 不能同时为 false');
  }

  const view = prefetchedView || await fetchViewFn(bvid, { cookieHeader });
  const hasPage = requestedPage !== null && requestedPage !== undefined && String(requestedPage).trim() !== '';
  const rawCid = requestedCid === null || requestedCid === undefined ? '' : String(requestedCid).trim();
  if (rawCid && !normalizeBiliCid(rawCid)) throw new Error('video_clip 的分P cid 参数无效');
  // 只有明确带分P目标（page/cid/role）才启用严格多P定位；旧的无目标直调保持原 bvid-only 兼容行为。
  const partMode = Boolean(hasPage || rawCid || String(role || '').trim());
  let choice;
  if (partMode) {
    const selected = selectBiliPart(view, { page: hasPage ? Number(requestedPage) : null, cid: rawCid || null });
    if (!selected.ok) throw new Error(selected.error || 'video_clip 无法定位目标分P');
    choice = selected;
  } else {
    choice = {
      cid: view.cid, page: Number(view.page) || 1,
      pageCount: Array.isArray(view.pages) ? view.pages.length : 1,
      part: '', partTitle: view.title || '', duration: Number(view.duration) || 0,
      partId: makePartId({ cid: view.cid }),
    };
  }
  const chosenCid = choice.cid;
  const roleKey = partMode ? biliRoleKey({ biliDir, role, cfg }) : '';
  const totalDur = Number(choice.duration) || 0;
  if (totalDur > 0 && start >= totalDur) {
    throw new Error(`起始时间 ${start}s 超出所选分P总时长 ${totalDur}s`);
  }
  const actualDur = totalDur > 0 ? Math.min(dur, Math.max(1, totalDur - start)) : dur;
  if (partMode && timelinePartId && timelinePartId !== choice.partId) {
    throw new Error(`timelinePartId 与所选分P冲突：${timelinePartId} != ${choice.partId}`);
  }

  const streams = await fetchPlayStreamsFn({ bvid, cid: chosenCid, cookieHeader });
  const clipsDir = path.join(biliDir, 'clips');
  fs.mkdirSync(clipsDir, { recursive: true });
  // 抽帧/音频临时键带 cid，两个分P同时读取也不会共享文件。
  const cidTag = String(chosenCid);
  const stamp = `${bvid}-c${cidTag}-${start}s-${Date.now().toString(36)}-${Math.random().toString(16).slice(2, 6)}`;
  const wavFile = path.join(clipsDir, `${stamp}.wav`);
  const framePattern = path.join(clipsDir, `${stamp}-f%02d.jpg`);

  const ffmpegBin = resolveVideoFfmpegBin(cfg);
  const frames = [];
  const visionImages = [];
  const errors = [];
  let audioEvents = null;
  let asr = null;

  try {
    if (frameCap > 0 && streams.videoUrl) {
      try {
        const fpsVal = Math.max(0.05, frameCap / Math.max(1, actualDur)).toFixed(4);
        await ffmpegExec(ffmpegBin, [
          '-y', '-hide_banner', '-loglevel', 'error',
          '-headers', BILI_FFMPEG_HEADERS,
          '-ss', String(start),
          '-t', String(actualDur),
          '-i', streams.videoUrl,
          '-an',
          '-vf', `fps=${fpsVal},scale='min(960,iw)':-2`,
          '-frames:v', String(frameCap),
          '-q:v', '4',
          framePattern,
        ], { timeout: 35_000, maxBuffer: 512 * 1024 });

        const prefix = `${stamp}-f`;
        const files = fs.readdirSync(clipsDir)
          .filter((n) => n.startsWith(prefix) && n.endsWith('.jpg'))
          .sort();
        for (let i = 0; i < files.length; i += 1) {
          const fp = path.join(clipsDir, files[i]);
          const buf = fs.readFileSync(fp);
          if (!buf.length) continue;
          const approxSec = Math.round(start + ((i + 0.5) * actualDur) / Math.max(1, files.length));
          frames.push({
            index: i + 1,
            approxSec,
            timeLabel: formatMmSs(approxSec),
            file: fp,
            bytes: buf.length,
          });
          visionImages.push({
            mime: 'image/jpeg',
            base64: buf.toString('base64'),
            label: `${bvid} ${formatMmSs(approxSec)} 实拍抽帧 #${i + 1}`,
          });
        }
      } catch (err) {
        errors.push(`抽帧失败：${err?.message || String(err)}`);
      }
    }

    if (wantAudio && streams.audioUrl) {
      try {
        await ffmpegExec(ffmpegBin, [
          '-y', '-hide_banner', '-loglevel', 'error',
          '-headers', BILI_FFMPEG_HEADERS,
          '-ss', String(start),
          '-t', String(actualDur),
          '-i', streams.audioUrl,
          '-vn',
          '-ac', '1',
          '-ar', '16000',
          '-acodec', 'pcm_s16le',
          wavFile,
        ], { timeout: 35_000, maxBuffer: 512 * 1024 });

        if (!fs.existsSync(wavFile) || fs.statSync(wavFile).size <= 44) {
          audioEvents = { ok: false, code: 'video_clip.empty_audio', error: '截取到的音频片段为空' };
        } else {
          const wavBuf = fs.readFileSync(wavFile);
          audioEvents = await analyzeEventsFn({
            buffer: wavBuf,
            fileName: `${bvid}-c${cidTag}-${start}s.wav`,
            format: 'wav',
            cfg,
            prompt,
            maxDurationSec: actualDur,
            jobId: `bili-${bvid}-c${cidTag}-${start}-${actualDur}`,
          });

          if (withAsr === true && cfg?.audio?.asr?.baseUrl && cfg?.audio?.asr?.apiKey) {
            try {
              asr = await transcribeFn({
                buffer: wavBuf,
                fileName: `${bvid}-c${cidTag}-${start}s.wav`,
                cfg,
                language: cfg?.audio?.asr?.language || 'zh',
              });
            } catch (err) {
              asr = { ok: false, error: err?.message || String(err) };
            }
          }
        }
      } catch (err) {
        audioEvents = {
          ok: false,
          code: 'video_clip.ffmpeg_audio_failed',
          error: `提取音频片段失败：${err?.message || String(err)}`,
        };
      }
    }
  } finally {
    try { if (fs.existsSync(wavFile)) fs.unlinkSync(wavFile); } catch {}
    cleanupOldFiles(clipsDir, 24);
  }

  // 附带该时间窗内缓存或拉取的字幕（无字幕时优雅降级）
  let subtitles = [];
  try {
    const subRes = await fetchSubsFn({ bvid, aid: view.aid, cid: chosenCid, cookieHeader, biliDir, ...(partMode ? { role: roleKey } : {}) });
    const body = Array.isArray(subRes?.body) ? subRes.body : [];
    subtitles = body
      .filter((r) => {
        const s = Number(r?.from) || 0;
        const e = Number(r?.to) || s;
        return e >= start - 2 && s <= start + actualDur + 2;
      })
      .map((r) => `[${formatMmSs(r.from)}] ${String(r.content || '').trim()}`)
      .slice(0, 40);
  } catch {}

  const selectedPartId = timelinePartId || choice.partId || makePartId({ cid: chosenCid });
  const result = {
    ok: frames.length > 0 || Boolean(audioEvents?.ok),
    bvid,
    cid: String(chosenCid),
    ...(partMode ? { roleKey, cacheVersion: BILI_CACHE_VERSION } : {}),
    page: choice.page,
    pageCount: choice.pageCount,
    part: choice.part || '',
    partId: selectedPartId,
    partTitle: choice.partTitle || view.title || '',
    videoTitle: view.title || '',
    title: choice.partTitle || view.title || '',
    cover: view.pic || '',
    author: view.owner?.name || '',
    duration: totalDur,
    startSec: start,
    durationSec: actualDur,
    timeRange: `${formatMmSs(start)}-${formatMmSs(start + actualDur)}`,
    framesCount: frames.length,
    frames: frames.map(({ file: _f, ...rest }) => rest),
    subtitles,
    audioEvents,
    ...(asr ? { asr } : {}),
    ...(errors.length ? { errors } : {}),
    ...(visionImages.length ? { __visionImages: visionImages } : {}),
  };
  if (timeline) {
    // 可选：把本次 clip 的实际抽帧/ASR/音频事件挂回统一时间轴。旧返回字段一个不动。
    const indexDir = partMode ? biliVideoIndexDir({ biliDir, bvid, cid: chosenCid, role: roleKey }) : path.join(biliDir, 'video-index', bvid);
    let tl = null;
    try { tl = loadTimeline(indexDir, selectedPartId); }
    catch (err) { result.timeline = { available: false, code: err?.code || 'timeline_load_failed', error: String(err?.message || err) }; return result; }
    if (!tl) { result.timeline = { available: false, code: 'timeline.not_found', error: '尚未为这个视频建立时间轴；请用 timeline:true 调用 video_index。' }; return result; }
    recordClipEvidence(tl, { ...result, frames }, { startSec: start, endSec: start + actualDur, now: Date.now() });
    try { saveTimeline(indexDir, tl); } catch (err) { result.timelineSaveError = String(err?.message || err); }
    result.timeline = { ...summarizeTimeline(tl), available: true, clipRecorded: { startSec: start, endSec: start + actualDur, frames: frames.length, asr: Boolean(asr?.ok) } };
  }
  return result;
}
