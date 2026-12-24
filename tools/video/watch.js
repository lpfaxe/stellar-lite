// 通用短视频观看：抽关键帧（供多模态模型看图）+ 抽音轨（语音转写 + 音效/环境声识别）。
// 输入本地视频文件（由调用方负责安全下载与大小/时长限制）；ffmpeg 与音频分析器均可注入测试。
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { analyzeAudioEvents } from '../media/audio-events.js';
import { transcribeAudio } from '../media/audio-transcribe.js';
import { resolveVideoFfmpegBin } from '../bili/video-clip.js';
import { runVideoWatchFlow } from '../../core/video/watch-flow.js';

const execFileAsync = promisify(execFile);
export const DEFAULT_VIDEO_MAX_FRAMES = 4;
export const MAX_VIDEO_MAX_FRAMES = 6;
export const DEFAULT_VIDEO_WINDOW_SEC = 60;
export const MAX_VIDEO_WINDOW_SEC = 180;
export const DEFAULT_ASR_SEGMENT_SEC = 25;

function clampInt(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(n)));
}

export function formatVideoTime(sec) {
  const total = Math.max(0, Math.round(Number(sec) || 0));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const p = (n) => String(n).padStart(2, '0');
  return h > 0 ? p(h) + ':' + p(m) + ':' + p(s) : p(m) + ':' + p(s);
}

function buildWavHeader({ channels, sampleRate, bits, dataLength }) {
  const header = Buffer.alloc(44);
  const blockAlign = channels * (bits / 8);
  const byteRate = sampleRate * blockAlign;
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + dataLength, 4);
  header.write('WAVE', 8, 'ascii');
  header.write('fmt ', 12, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(byteRate, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bits, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(dataLength, 40);
  return header;
}

export function parseWavPcm(buffer) {
  const buf = Buffer.isBuffer(buffer) ? buffer : null;
  if (!buf || buf.length < 44 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') return null;
  let off = 12;
  let fmt = null;
  let data = null;
  while (off + 8 <= buf.length) {
    const id = buf.toString('ascii', off, off + 4);
    const size = buf.readUInt32LE(off + 4);
    const body = off + 8;
    if (id === 'fmt ' && body + 16 <= buf.length) {
      fmt = { format: buf.readUInt16LE(body), channels: buf.readUInt16LE(body + 2), sampleRate: buf.readUInt32LE(body + 4), bits: buf.readUInt16LE(body + 14) };
      fmt.blockAlign = buf.readUInt16LE(body + 12) || fmt.channels * (fmt.bits / 8);
    }
    if (id === 'data') {
      data = { offset: body, size: Math.min(size, buf.length - body) };
      break;
    }
    off = body + size + (size % 2);
  }
  if (!fmt || !data || !fmt.blockAlign || !fmt.sampleRate) return null;
  return { ...fmt, dataOffset: data.offset, dataSize: data.size };
}

// 将 16k/mono/pcm_s16le 的 WAV 按时间段切片（仍带合法 WAV 头），用于得到分段时间戳。
export function sliceWavForAsr(wavBuffer, { segmentSec = DEFAULT_ASR_SEGMENT_SEC, startOffsetSec = 0 } = {}) {
  const buf = Buffer.isBuffer(wavBuffer) ? wavBuffer : Buffer.from(wavBuffer || []);
  const pcm = parseWavPcm(buf);
  const sec = Math.max(5, Math.min(60, Number(segmentSec) || DEFAULT_ASR_SEGMENT_SEC));
  const base = Math.max(0, Number(startOffsetSec) || 0);
  if (!pcm || pcm.format !== 1 || pcm.bits !== 16 || pcm.channels < 1) {
    const dur = pcm ? pcm.dataSize / (pcm.sampleRate * pcm.blockAlign) : 0;
    return [{ buffer: buf, startSec: Math.round(base * 10) / 10, endSec: Math.round((base + dur) * 10) / 10 }];
  }
  const framesTotal = Math.floor(pcm.dataSize / pcm.blockAlign);
  const framesPerChunk = Math.max(1, Math.floor(sec * pcm.sampleRate));
  const out = [];
  for (let startFrame = 0; startFrame < framesTotal; startFrame += framesPerChunk) {
    const count = Math.min(framesPerChunk, framesTotal - startFrame);
    const byteStart = pcm.dataOffset + startFrame * pcm.blockAlign;
    const byteLength = count * pcm.blockAlign;
    const data = Buffer.from(buf.subarray(byteStart, byteStart + byteLength));
    const header = buildWavHeader({ channels: pcm.channels, sampleRate: pcm.sampleRate, bits: pcm.bits, dataLength: byteLength });
    out.push({
      buffer: Buffer.concat([header, data]),
      startSec: Math.round((base + startFrame / pcm.sampleRate) * 10) / 10,
      endSec: Math.round((base + (startFrame + count) / pcm.sampleRate) * 10) / 10,
    });
  }
  return out;
}

export async function transcribeTimedWav(wavBuffer, {
  startSec = 0,
  segmentSec = DEFAULT_ASR_SEGMENT_SEC,
  cfg = {},
  fileNameBase = 'video',
  transcribeFn = transcribeAudio,
} = {}) {
  const slices = sliceWavForAsr(wavBuffer, { segmentSec, startOffsetSec: startSec });
  const segments = [];
  const errors = [];
  let provider = '';
  let model = '';
  for (let i = 0; i < slices.length; i += 1) {
    const part = slices[i];
    let r = null;
    try {
      r = await transcribeFn({
        buffer: part.buffer,
        fileName: fileNameBase + '-' + Math.round(part.startSec) + 's.wav',
        cfg,
        language: cfg?.audio?.asr?.language || 'zh',
      });
    } catch (err) {
      errors.push({ index: i + 1, startSec: part.startSec, endSec: part.endSec, code: 'audio.asr_error', error: String(err?.message || err).slice(0, 400) });
      continue;
    }
    if (r && r.ok) {
      const text = String(r.text || '').trim();
      if (text) segments.push({
        index: segments.length + 1,
        startSec: part.startSec,
        endSec: part.endSec,
        timeLabel: formatVideoTime(part.startSec) + '-' + formatVideoTime(part.endSec),
        text,
      });
      if (r.provider) provider = r.provider;
      if (r.model) model = r.model;
    } else {
      errors.push({ index: i + 1, startSec: part.startSec, endSec: part.endSec, code: r?.code || 'audio.asr_failed', error: String(r?.error || '语音转写失败').slice(0, 400) });
      if (['audio.disabled', 'audio.asr_not_configured', 'audio.empty'].includes(r?.code)) break;
    }
  }
  if (!segments.length) {
    const first = errors[0] || {};
    return {
      ok: false,
      code: first.code || 'video.asr_failed',
      error: first.error || '语音转写未返回有效文字',
      hint: first.code === 'audio.asr_not_configured' ? '尚未配置音频转写后端 audio.asr；抽帧结果仍可用，可稍后配置后再试。' : '语音转写不可用或失败；抽帧与音效结果仍不影响。',
      ...(errors.length ? { errors } : {}),
    };
  }
  return {
    ok: true,
    provider: provider || 'audio.asr',
    ...(model ? { model } : {}),
    segments,
    text: segments.map((s) => s.text).join('\n'),
    segmentCount: segments.length,
    partial: errors.length > 0,
    ...(errors.length ? { errors } : {}),
  };
}

export async function watchVideo({
  videoPath,
  cfg = {},
  startSec = 0,
  durationSec,
  videoDurationSec = 0,
  withFrames = true,
  withAudio = true,
  withAsr = true,
  maxFrames = DEFAULT_VIDEO_MAX_FRAMES,
  prompt = '',
  labelPrefix = '',
  workDir = '',
  ffmpegExec = execFileAsync,
  resolveFfmpegBinFn = resolveVideoFfmpegBin,
  analyzeEventsFn = analyzeAudioEvents,
  transcribeFn = transcribeAudio,
  asrSegmentSec = DEFAULT_ASR_SEGMENT_SEC,
  timelineOptions = null,
} = {}) {
  if (!videoPath || !fs.existsSync(videoPath) || !fs.statSync(videoPath).isFile()) throw new Error('watchVideo 需要有效的本地视频文件');
  const wantFrames = withFrames !== false;
  const wantAudio = withAudio !== false;
  if (!wantFrames && !wantAudio) throw new Error('withFrames 与 withAudio 不能同时为 false');
  const total = Number(videoDurationSec) > 0 ? Number(videoDurationSec) : 0;
  const start = Math.max(0, Math.round(Number(startSec) || 0));
  if (total > 0 && start >= total) throw new Error('起始时间 ' + start + 's 超出视频总时长 ' + total + 's');
  const requested = Number.isFinite(Number(durationSec)) && Number(durationSec) > 0 ? Math.round(Number(durationSec)) : DEFAULT_VIDEO_WINDOW_SEC;
  const cap = Math.max(1, Math.min(MAX_VIDEO_WINDOW_SEC, requested));
  const actualDur = total > 0 ? Math.min(cap, Math.max(1, total - start)) : cap;
  const truncated = total > 0 && start + actualDur < total - 0.5;
  const frameCap = wantFrames ? clampInt(maxFrames, DEFAULT_VIDEO_MAX_FRAMES, 0, MAX_VIDEO_MAX_FRAMES) : 0;
  const ffmpegBin = resolveFfmpegBinFn(cfg);
  const ownsRoot = !workDir;
  const root = workDir || fs.mkdtempSync(path.join(os.tmpdir(), 'stellar-video-'));
  fs.mkdirSync(root, { recursive: true });
  const runDir = ownsRoot ? root : path.join(root, 'run-' + Date.now().toString(36) + '-' + Math.random().toString(16).slice(2, 7));
  fs.mkdirSync(runDir, { recursive: true });
  const stamp = 'v-' + Date.now().toString(36) + '-' + Math.random().toString(16).slice(2, 5);
  const framePattern = path.join(runDir, stamp + '-f%02d.jpg');
  const wavFile = path.join(runDir, stamp + '.wav');
  const frames = [];
  const visionImages = [];
  const errors = [];
  let audioEvents = null;
  let asr = null;
  try {
    if (frameCap > 0) {
      try {
        const fpsVal = Math.max(0.05, frameCap / Math.max(1, actualDur)).toFixed(4);
        await ffmpegExec(ffmpegBin, [
          '-y', '-hide_banner', '-loglevel', 'error',
          '-ss', String(start), '-t', String(actualDur), '-i', videoPath,
          '-an', '-vf', "fps=" + fpsVal + ",scale='min(960,iw)':-2", '-frames:v', String(frameCap), '-q:v', '4', framePattern,
        ], { timeout: 45000, maxBuffer: 512 * 1024 });
        const prefix = stamp + '-f';
        const files = fs.readdirSync(runDir).filter((n) => n.startsWith(prefix) && n.endsWith('.jpg')).sort();
        for (let i = 0; i < files.length; i += 1) {
          const buf = fs.readFileSync(path.join(runDir, files[i]));
          if (!buf.length) continue;
          const approxSec = Math.round(start + ((i + 0.5) * actualDur) / Math.max(1, files.length));
          const label = (labelPrefix ? labelPrefix + ' ' : '') + formatVideoTime(approxSec) + ' 实拍抽帧 #' + (i + 1);
          frames.push({ index: i + 1, approxSec, timeLabel: formatVideoTime(approxSec), bytes: buf.length });
          visionImages.push({ mime: 'image/jpeg', base64: buf.toString('base64'), label });
        }
        if (!frames.length) errors.push('抽帧未产生图片');
      } catch (err) {
        errors.push('抽帧失败：' + String(err?.message || err).slice(0, 400));
      }
    }
    if (wantAudio) {
      let audioError = null;
      try {
        await ffmpegExec(ffmpegBin, [
          '-y', '-hide_banner', '-loglevel', 'error',
          '-ss', String(start), '-t', String(actualDur), '-i', videoPath,
          '-vn', '-ac', '1', '-ar', '16000', '-acodec', 'pcm_s16le', wavFile,
        ], { timeout: 45000, maxBuffer: 512 * 1024 });
      } catch (err) {
        audioError = err;
      }
      const hasWav = fs.existsSync(wavFile) && fs.statSync(wavFile).size > 44;
      if (!hasWav || audioError) {
        const rawMsg = String(audioError?.message || audioError?.stderr || '截取到的音频片段为空');
        const noStream = /does not contain any stream|matches no streams|Output file .* does not contain any streams|Stream map .* matches no streams|Output file #0 does not contain any stream/i.test(rawMsg);
        audioEvents = { ok: false, code: noStream ? 'video.no_audio' : (audioError ? 'video.ffmpeg_audio_failed' : 'video.empty_audio'), error: noStream ? '视频没有音轨或只有静音数据' : '提取音频片段失败：' + rawMsg.slice(0, 400) };
        if (withAsr) asr = { ok: false, code: noStream ? 'video.no_audio' : 'video.audio_unavailable', error: '未取得有效音频，无法做语音转写' };
      } else {
        const wavBuf = fs.readFileSync(wavFile);
        try {
          audioEvents = await analyzeEventsFn({
            buffer: wavBuf, fileName: labelPrefix ? labelPrefix.replace(/\s+/g, '-') + '.wav' : 'video.wav', format: 'wav', cfg, prompt,
            maxDurationSec: Math.min(60, Math.max(1, Math.ceil(actualDur))),
            jobId: 'video-' + (labelPrefix || 'clip').replace(/\s+/g, '-') + '-' + start + '-' + Math.round(actualDur),
          });
        } catch (err) {
          audioEvents = { ok: false, code: 'video.audio_events_failed', error: '音效识别失败：' + String(err?.message || err).slice(0, 400) };
        }
        if (withAsr) {
          try {
            asr = await transcribeTimedWav(wavBuf, { startSec: start, segmentSec: asrSegmentSec, cfg, fileNameBase: labelPrefix ? labelPrefix.replace(/\s+/g, '-') : 'video', transcribeFn });
          } catch (err) {
            asr = { ok: false, code: 'video.asr_failed', error: '语音转写失败：' + String(err?.message || err).slice(0, 400) };
          }
        }
      }
    }
  } finally {
    try { fs.rmSync(ownsRoot ? root : runDir, { recursive: true, force: true }); } catch {}
  }
  const ok = frames.length > 0 || Boolean(audioEvents?.ok) || Boolean(asr?.ok);
  const result = {
    ok,
    framesCount: frames.length,
    frames,
    ...(visionImages.length ? { __visionImages: visionImages } : {}),
    ...(wantAudio ? { audioEvents, ...(asr ? { asr } : {}) } : {}),
    ...(errors.length ? { errors } : {}),
    startSec: start,
    durationSec: actualDur,
    timeRange: formatVideoTime(start) + '-' + formatVideoTime(start + actualDur),
    ...(total > 0 ? { videoDurationSec: total } : {}),
    truncated,
    withFrames: wantFrames,
    withAudio: wantAudio,
    withAsr: Boolean(withAsr),
  };
  if (timelineOptions && typeof timelineOptions === 'object') {
    try {
      const flow = await runVideoWatchFlow({ ...timelineOptions, file: videoPath, cfg });
      result.timeline = flow.timeline;
      result.detailLevel = flow.detailLevel;
      result.mode = flow.mode;
      result.status = flow.status;
      result.code = flow.code || '';
      result.timelineFile = flow.timelineFile;
      result.timelineCache = flow.timelineCache;
      result.resource = flow.resource;
      result.metrics = flow.metrics;
      result.events = flow.events;
      result.visualEvents = flow.visualEvents;
      result.checkpoints = flow.checkpoints;
      result.silent = flow.silent;
      result.keyframes = flow.keyframes;
      result.evidence = flow.evidence;
      result.localOcr = flow.localOcr;
      result.localAsr = flow.localAsr;
      result.videoStream = flow.videoStream;
      if (flow.error) result.timelineError = flow.error;
      if (flow.atSec !== undefined) result.atSec = flow.atSec;
      if (flow.query !== undefined) result.query = flow.query;
    } catch (err) {
      result.timelineError = String(err?.message || err).slice(0, 800);
      result.timeline = null;
    }
  }
  return result;
}
