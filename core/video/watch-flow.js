import { ensurePrivateTree, privateRoot } from './private-root.js';
// Unified video watch flow: local media -> queued timeline scan -> optional local OCR/ASR -> evidence merge -> cache/persistence.
// Libraries (scanner, timeline, OCR/ASR, evidence merge, media cache, heavy queue) are orchestrated here for real tool callers.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { scanVideoTimeline } from './scanner.js';
import { createFfmpegEngine } from './ffmpeg-engine.js';
import {
  createTimeline, ensureTimelineShape, loadTimeline, saveTimeline, timelineAssetDir, timelineFilePath,
  summarizeTimeline, recordSubtitles, recordSpeechEvidence, recordOcrEvidence, recordFailure,
} from './timeline.js';
import { mergeMediaEvidence } from '../media/evidence-merge.js';
import { isLoopbackUrl } from '../media/local-capabilities.js';
import { managedRecognition } from '../media/managed-models.js';
import { MediaCache } from '../media/media-cache.js';
import { HeavyTaskQueue, defaultHeavyLockPath, resolveCpuThreads } from '../media/resource-coordinator.js';
import { runLocalOcrFrames } from '../media/ocr-local.js';
import { transcribeAudioChunks } from '../media/chunked-transcribe.js';

const execFileAsync = promisify(execFile);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const LITE_ROOT = path.resolve(HERE, '..', '..');

export const WATCH_FLOW_SCHEMA = 'stellar.video.watch-flow.v1';
export const WATCH_SCAN_FACTS_SCHEMA = 'stellar.video.watch-scan-facts.v1';
export const WATCH_SCAN_CACHE_ALGORITHM = 'video-watch-scan-v1';
export const WATCH_TASK_KIND = 'video-watch';
export const DEFAULT_WATCH_CACHE_ROOT = privateRoot();

export function normalizeWatchDetailLevel(value) {
  const s = String(value || '').trim().toLowerCase();
  return ['detailed', 'detail', 'deep'].includes(s) ? 'detailed' : 'fast';
}
export function normalizeAtSec(value, durationSec = 0) {
  if (value === undefined || value === null || value === '') return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return null;
  const d = Number(durationSec);
  return d > 0 ? Math.min(n, d) : n;
}

function safePart(value, fallback = 'default') {
  const s = String(value || '').replace(/[^a-zA-Z0-9._-]/g, '_').replace(/^\.+/, '_').slice(0, 60);
  return s || fallback;
}
function shortHash(value, len = 12) { return crypto.createHash('sha256').update(String(value)).digest('hex').slice(0, len); }
function cloneJson(value) { return value === undefined ? undefined : JSON.parse(JSON.stringify(value)); }
function roundMs(v) { return Math.max(0, Math.round(Number(v) || 0)); }
function elapsedMs(start) { return roundMs(performance.now() - start); }
function memoryMetrics() {
  const m = process.memoryUsage(); let maxRssKb = 0;
  try { maxRssKb = Number(process.resourceUsage().maxRSS) || 0; } catch {}
  return { rssBytes: Number(m.rss) || 0, heapUsedBytes: Number(m.heapUsed) || 0, maxRssKb };
}

export function resolveVideoWatchLayout(input = {}, cfg = {}) {
  const vc = cfg && typeof cfg.videoWatch === 'object' && cfg.videoWatch ? cfg.videoWatch : {};
  const roleId = String(input.roleId || vc.roleId || cfg.characterId || 'default').trim() || 'default';
  const root = path.resolve(String(input.rootDir || vc.rootDir || DEFAULT_WATCH_CACHE_ROOT));
  const cacheDir = path.resolve(String(input.cacheDir || vc.cacheDir || path.join(root, 'private', safePart(roleId), 'cache')));
  const sharedPublicDir = path.resolve(String(input.sharedPublicDir || vc.sharedPublicDir || path.join(root, 'shared-public')));
  const timelineRoot = path.resolve(String(input.storageDir || input.timelineDir || vc.timelineDir || path.join(root, 'private', safePart(roleId), 'timelines')));
  const lockPath = path.resolve(String(input.lockPath || vc.lockPath || defaultHeavyLockPath()));
  const stateFile = path.resolve(String(input.stateFile || vc.stateFile || path.join(root, 'queues', safePart(roleId) + '.json')));
  const threads = Math.max(1, Math.min(3, Math.trunc(Number(input.threads ?? vc.threads ?? resolveCpuThreads(cfg)) || 2)));
  return { roleId, root, cacheDir, sharedPublicDir, timelineRoot, lockPath, stateFile, threads };
}

export function resolveFfmpegBin(input = {}, cfg = {}) {
  if (input.ffmpegBin) return String(input.ffmpegBin);
  if (cfg && cfg.ffmpegBin) return String(cfg.ffmpegBin);
  if (process.platform === 'linux' && fs.existsSync('/usr/bin/ffmpeg')) return '/usr/bin/ffmpeg';
  return 'ffmpeg';
}
export function resolveFfprobeBin(ffmpegBin, explicit = '') {
  if (explicit) return String(explicit);
  const base = path.basename(String(ffmpegBin || 'ffmpeg'));
  const dir = path.dirname(String(ffmpegBin || 'ffmpeg'));
  const replaced = base.replace(/ffmpeg/ig, 'ffprobe');
  if (replaced !== base && dir && dir !== '.') return path.join(dir, replaced);
  return 'ffprobe';
}

export async function probeLocalMedia(file, options = {}) {
  const bin = options.ffprobeBin || resolveFfprobeBin(options.ffmpegBin || 'ffmpeg', options.explicitFfprobeBin || '');
  try {
    const { stdout } = await execFileAsync(bin, ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file], { timeout: options.timeoutMs || 20000, windowsHide: true, maxBuffer: 4 * 1024 * 1024, encoding: 'utf8' });
    const j = JSON.parse(String(stdout || '{}'));
    const streams = Array.isArray(j.streams) ? j.streams : [];
    const videos = streams.filter((s) => s && s.codec_type === 'video' && !(s.disposition && s.disposition.attached_pic === 1));
    const audios = streams.filter((s) => s && s.codec_type === 'audio');
    const nums = [Number(j.format && j.format.duration), ...streams.map((s) => Number(s.duration))].filter((n) => Number.isFinite(n) && n > 0);
    const durationSec = nums.length ? Math.max(...nums) : 0;
    const v = videos[0] || null;
    const hasVideo = Boolean(v);
    return { available: true, hasVideo, hasAudio: audios.length > 0, durationSec, width: v ? Number(v.width) || null : null, height: v ? Number(v.height) || null : null, code: hasVideo ? '' : 'video.no_stream' };
  } catch (err) {
    return { available: false, hasVideo: false, hasAudio: false, durationSec: 0, width: null, height: null, code: 'video.probe_failed', error: String(err && (err.stderr || err.message) || err).slice(0, 800) };
  }
}

async function hashFile(file) {
  return await new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256'); const s = fs.createReadStream(file);
    s.on('data', (d) => h.update(d)); s.on('end', () => resolve(h.digest('hex'))); s.on('error', reject);
  });
}

function normalizeSubtitles(rows) { return Array.isArray(rows) ? rows.filter((r) => r && typeof r === 'object') : []; }

function mergedEvidenceOf(tl) {
  const asr = (tl.speech || []).map((x) => ({ ...x, source: 'asr' }));
  const ocr = (tl.ocr || []).map((x) => ({ ...x, source: 'ocr' }));
  return mergeMediaEvidence({ subtitles: tl.subtitles || [], asr, ocr });
}

function eventsOverlapWindow(e, startSec, endSec) {
  const a = Number(e.startSec ?? e.timeSec ?? 0); const b = Number(e.endSec ?? a);
  if (b <= a) return a >= startSec && a <= endSec;
  return b >= startSec && a <= endSec;
}
function summarizeOcrResult(res) {
  if (!res) return { status: 'deferred', available: null, message: '快速模式未运行本地 OCR；显式 detailLevel:"detailed" 才读取关键帧文字' };
  if (res.available === false) return { status: 'unavailable', available: false, code: res.code || 'ocr.local_unavailable', error: res.error || '', stats: res.stats || null };
  const providers = [...new Set((Array.isArray(res.evidence) ? res.evidence : []).map((e) => String(e && e.provider || '').trim()).filter(Boolean))];
  const provider = providers.length ? providers.join(',') : (res.provider || '');
  return { status: res.status || (res.ok ? 'ok' : 'failed'), available: true, ok: Boolean(res.ok), code: res.code || '', provider, evidenceCount: Array.isArray(res.evidence) ? res.evidence.length : 0, stats: res.stats || null };
}
function summarizeAsrResult(res) {
  if (!res) return { status: 'deferred', available: null, message: '快速模式未运行本地 ASR；显式 detailLevel:"detailed" 才转写语音' };
  if (res.available === false) return { status: 'unavailable', available: false, code: res.code || 'audio.local_unavailable', error: res.error || '', stats: res.stats || null };
  return { status: res.ok ? 'ok' : (res.partial ? 'partial' : 'failed'), available: true, ok: Boolean(res.ok), code: res.code || '', provider: res.provider || '', text: String(res.text || ''), segments: Array.isArray(res.segments) ? res.segments : [], coverage: res.coverage || null, stats: res.stats || null };
}

export function scanOptionsFromInput(input = {}, durationSec = 0) {
  const num = (v, d) => { const n = Number(v); return Number.isFinite(n) ? n : d; };
  const keyframes = input.keyframes !== false;
  // Opt-in short vertical profile (Douyin only): keeps Bilibili/QQ-zone defaults unchanged.
  const shortForm = input.shortForm === true || input.douyinShortForm === true;
  const hints = keyframes && normalizeWatchDetailLevel(input.detailLevel) === 'detailed'
    && input.subtitleHints !== false && (durationSec >= 60 || (shortForm && durationSec >= 10));
  const adaptive = hints && input.maxKeyframes === undefined;
  const frameLimit = adaptive ? (shortForm ? Math.min(24, Math.max(8, Math.ceil(durationSec / 2))) : Math.min(24, Math.max(6, Math.ceil(durationSec / 15)))) : 6;
  const params = input.params && typeof input.params === 'object' ? cloneJson(input.params) : {};
  if (hints) {
    params.subtitleHints = true;
    params.adaptiveFrames = adaptive;
    if (shortForm) {
      params.shortForm = true;
      params.width ??= 36;
      params.height ??= 64;
      params.subtitleRegion ??= { top: 0.30, bottom: 0.80 };
    } else {
      params.width ??= 128;
      params.height ??= 72;
    }
  }
  return {
    chunkSec: num(input.chunkSec, 75), overlapSec: num(input.overlapSec, 1), sampleFps: num(input.sampleFps, 5),
    width: input.width !== undefined && input.width !== null ? num(input.width, undefined) : undefined,
    height: input.height !== undefined && input.height !== null ? num(input.height, undefined) : undefined,
    params,
    profile: String(input.profile || 'auto'), refresh: input.refresh === true,
    maxChunks: input.maxChunks === undefined ? null : num(input.maxChunks, null), retries: num(input.retries, 1), retryDelayMs: num(input.retryDelayMs, 0),
    keyframes, maxKeyframes: num(input.maxKeyframes, keyframes ? frameLimit : 0), keyframeWidth: num(input.keyframeWidth, 640), keyframeQuality: num(input.keyframeQuality, 4),
    detectSilence: input.detectSilence !== false, noiseDb: num(input.noiseDb, -35), minSilenceSec: num(input.minSilenceSec, 0.5),
  };
}

async function modelKey(service, hook, explicit) {
  // Unversioned providers may still run, but cannot safely reuse recognition results.
  if (typeof hook === 'function' || !service) return explicit ? shortHash(JSON.stringify(['local', explicit]), 64) : null;
  if (!isLoopbackUrl(service)) return null;
  try {
    const res = await fetch(String(service).replace(/\/+$/, '') + '/health',
      { redirect: 'error', signal: AbortSignal.timeout(1500) });
    if (!res.ok) return null;
    const info = await res.json();
    if (!info.ok || !/^[a-f0-9]{64}$/i.test(info.fingerprint)) return null;
    return shortHash(JSON.stringify([service, info.backend, info.model, info.fingerprint]), 64);
  } catch { return null; }
}

function scanCacheParams(scan, durationSec) {
  return { schema: WATCH_FLOW_SCHEMA, scanSchema: 'stellar.video.scan.v1', frames: ['windows-v2', scan.keyframes, scan.maxKeyframes, scan.keyframeWidth, scan.keyframeQuality], chunkSec: scan.chunkSec, overlapSec: scan.overlapSec, sampleFps: scan.sampleFps, width: scan.width ?? null, height: scan.height ?? null, profile: scan.profile, params: scan.params, detectSilence: scan.detectSilence, noiseDb: scan.noiseDb, minSilenceSec: scan.minSilenceSec, durationSec: Math.round(durationSec * 1000) / 1000 };
}

function scanFactsFromTimeline(tl, layout) {
  const raw = cloneJson(tl.scan || {});
  delete raw.file; delete raw.fingerprint;
  const assetDir = timelineAssetDir(layout.timelineBase, tl.partId);
  const keyframes = (tl.localAvailable && Array.isArray(tl.localAvailable.keyframes) ? tl.localAvailable.keyframes : []).map((k) => {
    const rec = cloneJson(k);
    try { rec.dataBase64 = fs.readFileSync(path.join(assetDir, k.file)).toString('base64'); } catch {}
    return rec;
  });
  return { schema: WATCH_SCAN_FACTS_SCHEMA, scan: raw, visualEvents: cloneJson(tl.visualEvents || []), checkpoints: cloneJson(tl.checkpoints || []), evidencePoints: cloneJson(tl.evidencePoints || []), silent: cloneJson(tl.silent || []), keyframes };
}

function hydrateTimelineFromFacts(tl, facts, layout, payload) {
  ensureTimelineShape(tl);
  const scan = cloneJson(facts.scan || {});
  scan.file = payload.file;
  scan.fingerprint = [payload.file, payload.stat.size, Math.round(payload.stat.mtimeMs)].join('|');
  tl.scan = scan;
  tl.visualEvents = cloneJson(facts.visualEvents || []); tl.checkpoints = cloneJson(facts.checkpoints || []); tl.evidencePoints = cloneJson(facts.evidencePoints || []); tl.silent = cloneJson(facts.silent || []);
  const assetDir = timelineAssetDir(layout.timelineBase, tl.partId);
  const keyframes = [];
  for (const k of Array.isArray(facts.keyframes) ? facts.keyframes : []) {
    const rec = cloneJson(k); const data = rec.dataBase64; delete rec.dataBase64;
    if (data) {
      const out = path.join(assetDir, rec.file || '');
      try { if (rec.file && (!fs.existsSync(out) || fs.statSync(out).size !== rec.bytes)) { fs.mkdirSync(path.dirname(out), { recursive: true }); fs.writeFileSync(out, Buffer.from(data, 'base64')); } } catch {}
    }
    keyframes.push(rec);
  }
  tl.localAvailable = tl.localAvailable || {}; tl.localAvailable.keyframes = keyframes;
}

function frameScanFromState(tl, scanResult, { cached = false, resumed = false } = {}) {
  const chunks = tl.scan && Array.isArray(tl.scan.chunks) ? tl.scan.chunks : [];
  const done = chunks.filter((c) => c && c.status === 'done').length;
  if (scanResult) return { status: scanResult.stopped ? 'stopped' : (scanResult.complete ? 'done' : (scanResult.partial ? 'partial' : 'failed')), complete: Boolean(scanResult.complete), processedThisRun: Number(scanResult.processedThisRun) || 0, chunksTotal: chunks.length, chunksDone: done, remainingChunks: chunks.length - done, resumed: Boolean(resumed), failedThisRun: Number(scanResult.failedThisRun) || 0, keyframesAdded: Number(scanResult.keyframesAdded) || 0 };
  return { status: cached ? 'done' : 'skipped', complete: Boolean(cached) && chunks.length > 0 && done === chunks.length, processedThisRun: 0, chunksTotal: chunks.length, chunksDone: done, remainingChunks: chunks.length - done, resumed: false };
}

function buildView(tl, { payload, detailLevel, atSec, query, cached, scanResult, resumed, localOcr, localAsr, metrics, cacheInfo, subtitleCount = 0 }) {
  const summary = summarizeTimeline(tl);
  const fullEvents = Array.isArray(tl.visualEvents) ? tl.visualEvents : [];
  const evidence = mergedEvidenceOf(tl);
  const assetDir = timelineAssetDir(payload.layout.timelineBase, tl.partId);
  const keyframes = (tl.localAvailable && Array.isArray(tl.localAvailable.keyframes) ? tl.localAvailable.keyframes : []).map((k) => ({ ...k, exists: Boolean(k.file) && fs.existsSync(path.join(assetDir, k.file)) }));
  const total = Number(tl.durationSec) || 0; const pad = 2.5;
  let atView = null;
  if (atSec !== null) {
    const a = Math.max(0, atSec - pad); const b = Math.min(total || atSec + pad, atSec + pad);
    const overlap = (x) => { const s = Number(x.startSec ?? x.timeSec ?? 0); const e = Number(x.endSec ?? s); if (e <= s) return s >= a && s <= b; return e >= a && s <= b; };
    atView = { centerSec: atSec, startSec: Math.round(a * 1000) / 1000, endSec: Math.round(b * 1000) / 1000, visualEvents: fullEvents.filter((e) => eventsOverlapWindow(e, a, b)), subtitles: (tl.subtitles || []).filter(overlap), speech: (tl.speech || []).filter(overlap), ocr: (tl.ocr || []).filter(overlap), keyframes: keyframes.filter((k) => Number(k.timeSec) >= a && Number(k.timeSec) <= b), conflicts: evidence.conflicts.filter(overlap) };
  }
  let queryView = null;
  if (query) {
    const q = query.toLowerCase(); const matches = [];
    const pushMatches = (rows, kind) => { for (const row of rows || []) { if (String(row.text || row.type || '').toLowerCase().includes(q)) matches.push({ kind, ...row }); } };
    pushMatches(tl.subtitles, 'subtitle'); pushMatches(tl.speech, 'speech'); pushMatches(tl.ocr, 'ocr'); pushMatches(fullEvents.map((e) => ({ ...e, text: e.type || '' })), 'visual');
    queryView = { text: query, matches };
  }
  const frameScan = frameScanFromState(tl, scanResult, { cached, resumed });
  const ocr = localOcr || summarizeOcrResult(null);
  const asr = localAsr || summarizeAsrResult(null);
  const recognitionDegraded = detailLevel === "detailed" && [asr,ocr].some(r => r.status !== "ok");
  const videoStream = { ...payload.mediaInfo, available: true, hasVideo: true, code: '' };
  const timeline = { available: true, schema: WATCH_FLOW_SCHEMA, mode: detailLevel, detailLevel, cached: Boolean(cached), status: (scanResult && !scanResult.complete) ? 'partial' : 'ready', summary, durationSec: total, videoStream, events: fullEvents, visualEvents: fullEvents, checkpoints: tl.checkpoints || [], silent: tl.silent || [], keyframes, evidence, atSec: atView, query: queryView, frameScan, recognitionDegraded, localOcr: ocr, localAsr: asr, cache: cacheInfo, metrics, subtitleCount };
  return timeline;
}

function publicVideoStream(mediaInfo) {
  return { available: true, hasVideo: Boolean(mediaInfo.hasVideo), hasAudio: Boolean(mediaInfo.hasAudio), durationSec: Number(mediaInfo.durationSec) || 0, width: mediaInfo.width ?? null, height: mediaInfo.height ?? null, code: '' };
}

function noStreamResult(input, layout, file, mediaInfo, content, detailLevel, atSec, query, started) {
  const zeroMetrics = { elapsedMs: elapsedMs(started), probeMs: 0, queueWaitMs: 0, scanMs: 0, asrMs: 0, ocrMs: 0, ...memoryMetrics() };
  const vc = { available: false, hasVideo: false, hasAudio: Boolean(mediaInfo.hasAudio), durationSec: Number(mediaInfo.durationSec) || 0, width: null, height: null, code: 'video.no_stream', message: '没有可读取的视频流；仅保留已有故事板/字幕/音频等证据，未运行帧扫描。' };
  let tl = null; let timelineFile = '';
  try {
    fs.mkdirSync(layout.timelineBase, { recursive: true });
    tl = loadTimeline(layout.timelineBase, content.partId) || createTimeline({ contentId: content.contentId, partId: content.partId, cid: content.cid, page: input.page, durationSec: Number(mediaInfo.durationSec) || Number(input.durationSec) || 0, title: content.title, sourceVersion: content.sourceVersion });
    ensureTimelineShape(tl);
    const subs = normalizeSubtitles(input.subtitles); if (subs.length) recordSubtitles(tl, subs, { origin: 'remote' });
    saveTimeline(layout.timelineBase, tl); timelineFile = timelineFilePath(layout.timelineBase, tl.partId);
  } catch (err) { /* no stream reporting must still work even if optional timeline persistence fails */ }
  const merged = tl ? mergedEvidenceOf(tl) : mergeMediaEvidence({ subtitles: normalizeSubtitles(input.subtitles), asr: [], ocr: [] });
  const unavailable = { status: 'unavailable', available: false, code: 'video.no_stream', message: vc.message };
  const view = { available: true, schema: WATCH_FLOW_SCHEMA, mode: detailLevel, detailLevel, cached: false, status: 'no_video_stream', message: vc.message, summary: tl ? summarizeTimeline(tl) : null, durationSec: vc.durationSec, videoStream: vc, events: [], visualEvents: [], checkpoints: [], silent: [], keyframes: [], evidence: merged, atSec: null, query: null, frameScan: { status: 'skipped_no_video_stream', complete: false, processedThisRun: 0, chunksTotal: 0, chunksDone: 0, remainingChunks: 0, resumed: false }, localOcr: unavailable, localAsr: unavailable, metrics: zeroMetrics };
  return { ok: false, status: 'no_video_stream', code: 'video.no_stream', error: vc.message, message: vc.message, mode: detailLevel, detailLevel, cached: false, contentId: content.contentId, cid: content.cid, partId: content.partId, durationSec: vc.durationSec, timelineFile, timeline: view, videoStream: vc, events: [], visualEvents: [], checkpoints: [], silent: [], keyframes: [], evidence: merged, localOcr: unavailable, localAsr: unavailable, resource: { kind: 'HeavyTaskQueue', taskId: '', threads: layout.threads, recovered: false, ran: false }, metrics: zeroMetrics };
}

const QUEUE_REGISTRY = new Map();
function getQueueState(layout, cfg, input) {
  const key = [layout.lockPath, layout.stateFile, layout.roleId].join('|');
  let state = QUEUE_REGISTRY.get(key);
  if (!state) {
    const runtime = { byKey: new Map(), restoredIds: new Set() };
    const queue = new HeavyTaskQueue({ lockPath: layout.lockPath, roleId: layout.roleId, stateFile: layout.stateFile, threads: layout.threads, lockRetryMs: Number(input.lockRetryMs) || 25, heartbeatMs: Number(input.heartbeatMs) || 5000, staleLockMs: Number(input.staleLockMs) || 30000 });
    queue.registerExecutor(WATCH_TASK_KIND, (payload, ctx) => {
      const rt = runtime.byKey.get(payload && payload.dedupeKey) || { cfg: (payload && payload.cfg) || {}, input: Object.assign({}, payload && payload.input, { cfg: (payload && payload.cfg) || {} }), fallback: true };
      return executeHeavyJob(payload, ctx, rt);
    });
    state = { key, queue, runtime, recoverPromise: null };
    QUEUE_REGISTRY.set(key, state);
  }
  return state;
}

export async function runVideoWatchFlow(input = {}) {
  const started = performance.now();
  const detailLevel = normalizeWatchDetailLevel(input.detailLevel);
  const cfg = input.cfg && typeof input.cfg === 'object' ? input.cfg : {};
  const file = path.resolve(String(input.file || input.videoPath || ''));
  const baseFailure = (code, error, extra = {}) => ({ ok: false, status: 'failed', code, error, mode: detailLevel, detailLevel, contentId: String(input.contentId || ''), cid: String(input.cid || input.contentId || ''), partId: String(input.partId || 'main'), timeline: null, metrics: { elapsedMs: elapsedMs(started), ...memoryMetrics() }, ...extra });
  if (!file || !fs.existsSync(file)) return baseFailure('video.source_missing', '视频分析需要有效的本地可读视频文件：' + (file || '(missing)'));
  let stat; try { stat = fs.statSync(file); if (!stat.isFile() || stat.size <= 0) return baseFailure('video.source_missing', '视频分析需要非空的本地可读视频文件'); } catch (err) { return baseFailure('video.source_missing', String(err && err.message || err)); }
  const layout = resolveVideoWatchLayout(input, cfg);
  try {
    await ensurePrivateTree(layout.root);
    for(const dest of [layout.cacheDir,layout.timelineRoot,path.dirname(layout.stateFile),layout.sharedPublicDir]) {
      const rel=path.relative(layout.root,dest);
      if(rel.startsWith('..') || path.isAbsolute(rel)) throw new Error('outside private root');
      let p=layout.root;
      for (const part of rel.split(path.sep)) {
        p=path.join(p,part);
        const st=fs.lstatSync(p,{throwIfNoEntry:false});
        if(!st) break;
        if(st.isSymbolicLink() || !st.isDirectory()) throw new Error('unsafe cache');
      }
    }
  } catch { return baseFailure('video.cache_unprotected','无法确认视频缓存目录权限，已停止写入。'); }
  const ffmpegBin = resolveFfmpegBin(input, cfg);
  const ffmpegExec = typeof input.ffmpegExec === 'function' ? input.ffmpegExec : execFileAsync;
  const probeStarted = performance.now();
  let mediaInfo;
  if (typeof input.probeMedia === 'function') mediaInfo = await input.probeMedia(file); else mediaInfo = await probeLocalMedia(file, { ffmpegBin, ffprobeBin: input.ffprobeBin, timeoutMs: Number(input.probeTimeoutMs) || 20000 });
  const probeMs = elapsedMs(probeStarted);
  if (!mediaInfo || mediaInfo.available === false) return baseFailure('video.probe_failed', '无法读取本地视频元数据：' + String(mediaInfo && mediaInfo.error || '').slice(0, 500), { videoStream: mediaInfo || null });
  const actualDuration = Number(mediaInfo.durationSec) > 0 ? Number(mediaInfo.durationSec) : Number(input.durationSec);
  if (!(actualDuration > 0)) return baseFailure('video.duration_unavailable', '无法确定本地视频时长，不能规划时间轴分块');
  const hex = input.contentVersion ? '' : await hashFile(file);
  if (input.expectedHash && input.expectedHash !== hex) return baseFailure('video.source_changed','素材已改变，拒绝关联。');
  const sourceVersion = input.sourceVersion ? String(input.sourceVersion) : 'sha256:' + hex;
  const contentId = String(input.contentId || input.cid || ('local:' + hex)).trim() || ('local:' + hex);
  const cid = String(input.cid || contentId).trim();
  const partId = String(input.partId || 'main');
  const title = String(input.title || '');
  const contentDir = safePart(contentId) + '_' + shortHash(contentId, 12);
  const timelineBase = path.join(layout.timelineRoot, contentDir);
  layout.timelineBase = timelineBase;
  const scan = scanOptionsFromInput({ ...input, detailLevel }, actualDuration);
  const atSecRaw = normalizeAtSec(input.atSec, actualDuration); const atSec = atSecRaw === null ? null : atSecRaw;
  const query = String(input.query || '').trim();
  const subtitles = normalizeSubtitles(input.subtitles);
  const content = { contentId, cid, partId, title, sourceVersion };
  if (!mediaInfo.hasVideo) return noStreamResult(input, { ...layout, timelineBase }, file, mediaInfo, content, detailLevel, atSec, query, started);
  const payloadLayout = { ...layout, timelineBase };
  const payload = { schema: WATCH_FLOW_SCHEMA, file, stat: { size: stat.size, mtimeMs: stat.mtimeMs }, mediaInfo: publicVideoStream(mediaInfo), durationSec: actualDuration, contentId, cid, partId, page: input.page, title, sourceVersion, contentVersion: sourceVersion, scope: input.scope === 'public' ? 'public' : 'private', layout: payloadLayout, scan, cacheParams: scanCacheParams(scan, actualDuration), dedupeKey: '' };
  const cacheAlgo = WATCH_SCAN_CACHE_ALGORITHM;
  const cacheKeyBase = { scope: payload.scope, contentVersion: sourceVersion, cid, algorithm: cacheAlgo, params: payload.cacheParams, ...(payload.scope === 'private' ? { roleId: layout.roleId } : {}) };
  // Different detailed callers may have different callbacks, model versions or chunk plans.
  const recognitionRun = detailLevel === 'detailed' ? crypto.randomUUID() : undefined;
  const dedupeMaterial = { recognitionRun, schema: WATCH_FLOW_SCHEMA, scope: payload.scope, roleId: payload.scope === 'private' ? layout.roleId : undefined, contentVersion: sourceVersion, cid, partId, contentId, detailLevel, refresh: input.refresh === true, atSec, query, subtitlesHash: shortHash(JSON.stringify(subtitles), 16), scan: payload.cacheParams };
  const dedupeKey = 'video-watch:' + shortHash(JSON.stringify(dedupeMaterial), 24);
  payload.dedupeKey = dedupeKey;
  const state = getQueueState(layout, cfg, input);
  const rt = { input: { ...input, file, cfg }, cfg, ffmpegBin, ffmpegExec, ffprobeBin: input.ffprobeBin, engine: input.engine, runLocalOcrFrame: input.runLocalOcrFrame, runLocalAsrCommand: input.runLocalAsrCommand, onEvent: input.onEvent, startedAt: started, probeMs, actualDuration, content, detailLevel, atSec, query, subtitles, cacheKeyBase, scope: payload.scope };
  state.runtime.byKey.set(dedupeKey, rt);
  if (!state.recoverPromise) state.recoverPromise = (async () => { const restored = await state.queue.recover(); for (const r of restored) state.runtime.restoredIds.add(r.id); return restored; })();
  await state.recoverPromise;
  if (input.signal && input.signal.aborted) return baseFailure('video.cancelled', '视频分析已取消');
  const taskId = 'vw-' + layout.roleId + '-' + shortHash(dedupeKey + ':' + process.pid + ':' + Date.now(), 14);
  const sub = state.queue.submit({ id: taskId, kind: WATCH_TASK_KIND, dedupeKey, priority: Number.isFinite(Number(input.priority)) ? Number(input.priority) : 10, auto: input.auto === true, timeoutMs: Number(input.timeoutMs) > 0 ? Number(input.timeoutMs) : 0, estimatedBytes: Number(input.estimatedBytes) > 0 ? Number(input.estimatedBytes) : 0, payload, metadata: { contentId, cid, partId, scope: payload.scope }, run: (ctx) => executeHeavyJob(payload, ctx, rt) });
  const onAbort = () => { try { state.queue.cancel(sub.id); } catch {} };
  if (input.signal) input.signal.addEventListener('abort', onAbort, { once: true });
  let outcome;
  try { outcome = await sub.promise; } finally { if (input.signal) { try { input.signal.removeEventListener('abort', onAbort); } catch {} } }
  if (!outcome || outcome.status !== 'done') {
    const codeMap = { cancelled: 'video.cancelled', timeout: 'video.timeout', failed: 'video.flow_failed' };
    const status = outcome && outcome.status === 'cancelled' ? 'cancelled' : (outcome && outcome.status === 'timeout' ? 'timeout' : 'failed');
    return { ...baseFailure(codeMap[outcome && outcome.status] || 'video.flow_failed', String(outcome && outcome.error && outcome.error.message || '视频时间轴任务未完成'), { taskId: sub.id }), status, deduped: Boolean(sub.deduped) };
  }
  const result = outcome.result || {};
  const recovered = state.runtime.restoredIds.has(outcome.id);
  const resource = { ...(result.resource || {}), taskId: outcome.id, kind: 'HeavyTaskQueue', status: 'done', recovered };
  const out = { ...result, resource, deduped: Boolean(sub.deduped) };
  if (out.timeline) out.timeline = { ...out.timeline, resource };
  return out;
}

async function executeHeavyJob(payload, ctx, rt) {
  const input = rt && rt.input ? rt.input : { cfg: {} };
  const cfg = rt && rt.cfg ? rt.cfg : {};
  const layout = payload.layout; const scope = payload.scope === 'public' ? 'public' : 'private';
  const started = performance.now();
  const metrics = { elapsedMs: 0, probeMs: Number(rt && rt.probeMs) || 0, queueWaitMs: rt && Number.isFinite(rt.startedAt) ? Math.max(0, roundMs(started - rt.startedAt)) : 0, scanMs: 0, asrMs: 0, ocrMs: 0, rssBytes: 0, heapUsedBytes: 0, maxRssKb: 0 };
  const detailLevel = rt.detailLevel || normalizeWatchDetailLevel(input.detailLevel);
  fs.mkdirSync(layout.timelineBase, { recursive: true });
  let tl = loadTimeline(layout.timelineBase, payload.partId);
  if (!tl) tl = createTimeline({ contentId: payload.contentId, partId: payload.partId, cid: payload.cid, page: payload.page, durationSec: payload.durationSec, title: payload.title, sourceVersion: payload.sourceVersion });
  else ensureTimelineShape(tl);
  const subs = Array.isArray(rt.subtitles) ? rt.subtitles : normalizeSubtitles(input.subtitles);
  if (subs.length) recordSubtitles(tl, subs, { origin: 'remote' });
  const cache = new MediaCache({ cacheDir: layout.cacheDir, sharedPublicDir: layout.sharedPublicDir, roleId: layout.roleId, softLimitBytes: input.cacheSoftLimitBytes, minFreeDiskBytes: input.cacheMinFreeDiskBytes, largeFileBytes: input.cacheLargeFileBytes });
  const cacheKey = rt.cacheKeyBase || { scope, contentVersion: payload.contentVersion, cid: payload.cid, algorithm: WATCH_SCAN_CACHE_ALGORITHM, params: payload.cacheParams, ...(scope === 'private' ? { roleId: layout.roleId } : {}) };
  const getKey = { ...cacheKey }; if (scope === 'private') getKey.roleId = layout.roleId;
  const cacheInfo = { hit: false, scope, id: undefined };
  let cachedFacts = null; let cached = false;
  if (input.refresh !== true) {
    try { const got = await cache.get(getKey); if (got && got.hit && got.value && got.value.schema === WATCH_SCAN_FACTS_SCHEMA) { cached = true; cachedFacts = got.value; cacheInfo.hit = true; cacheInfo.id = got.id; cacheInfo.bytes = got.bytes; cacheInfo.scope = got.scope; } } catch (err) { cacheInfo.error = String(err && err.message || err).slice(0, 300); }
  }
  let scanResult = null; let resumed = false;
  if (cached) {
    hydrateTimelineFromFacts(tl, cachedFacts, layout, payload);
    saveTimeline(layout.timelineBase, tl);
  } else {
    resumed = Boolean(tl.scan && Array.isArray(tl.scan.chunks) && tl.scan.chunks.some((c) => c && c.status === 'done'));
    const scanStarted = performance.now();
    const opts = payload.scan || scanOptionsFromInput(input);
    const scannerInput = { file: payload.file, engine: rt.engine || undefined, ffmpegBin: rt.ffmpegBin || 'ffmpeg', baseDir: layout.timelineBase, chunkSec: opts.chunkSec, overlapSec: opts.overlapSec, sampleFps: opts.sampleFps, params: opts.params, profile: opts.profile, refresh: input.refresh === true, maxChunks: opts.maxChunks === null ? Infinity : opts.maxChunks, retries: opts.retries, retryDelayMs: opts.retryDelayMs, nowFn: typeof input.nowFn === 'function' ? input.nowFn : Date.now, onProgress: typeof rt.input.onProgress === 'function' ? async (t, c) => { try { if (typeof rt.onEvent === 'function') await rt.onEvent('scan-progress', { index: c.index, status: c.status }); } catch {} try { await rt.input.onProgress(t, c); } catch {} } : undefined, signal: ctx.signal, keyframes: opts.keyframes, maxKeyframes: opts.maxKeyframes, keyframeWidth: opts.keyframeWidth, keyframeQuality: opts.keyframeQuality, detectSilence: opts.detectSilence, noiseDb: opts.noiseDb, minSilenceSec: opts.minSilenceSec };
    if (opts.width !== undefined) scannerInput.width = opts.width;
    if (opts.height !== undefined) scannerInput.height = opts.height;
    scanResult = await scanVideoTimeline(tl, scannerInput);
    metrics.scanMs = elapsedMs(scanStarted);
    if (ctx.signal && ctx.signal.aborted) throw Object.assign(new Error(ctx.signal.reason && ctx.signal.reason.message || '视频分析已取消'), { code: 'video.cancelled', name: 'AbortError' });
    if (scanResult && scanResult.ok === true && scanResult.complete === true) {
      try { const put = await cache.put({ ...cacheKey, ...(scope === 'private' ? { roleId: layout.roleId } : {}), value: scanFactsFromTimeline(tl, layout) }); cacheInfo.put = { ok: Boolean(put && put.ok), stored: Boolean(put && put.stored), bytes: put && put.bytes, code: put && put.code || '' }; } catch (err) { cacheInfo.put = { ok: false, stored: false, error: String(err && err.message || err).slice(0, 300) }; }
    }
  }
  let localOcr = summarizeOcrResult(null); let localAsr = summarizeAsrResult(null);
  if (detailLevel === 'detailed' && !(ctx.signal && ctx.signal.aborted)) {
    const identityBase = { contentVersion: payload.contentVersion, cid: payload.cid, scope, ...(scope === 'private' ? { roleId: layout.roleId } : {}) };
    const managed = managedRecognition(cfg,ctx);
    // This watch timeline holds the latest full-file inference. Keep subtitles and scan evidence.
    tl.speech = [];
    tl.ocr = [];
    delete tl.processing.speech;
    delete tl.processing.ocr;
    const asrStarted = performance.now();
    let asrRes = null;
    try {
      const worker = !rt.runLocalAsrCommand && await managed?.('asr',payload.mediaInfo.hasAudio);
      if (worker?.code) throw Object.assign(new Error(worker.code),{code:worker.code});
      const asrKey = worker?.fingerprint || await modelKey(cfg.audio?.chunked?.serviceUrl,rt.runLocalAsrCommand,input.asrModelFingerprint);
      const asrExtractChunk = async (args) => {
        const ff = rt.ffmpegExec || execFileAsync; const args2 = ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', '-ss', String(args.startSec), '-t', String(args.durationSec), '-i', args.filePath, '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', '-threads', String(args.threads || ctx.threads || 2), args.outPath];
        await ff(rt.ffmpegBin || 'ffmpeg', args2, { timeout: args.timeoutMs || 30000, windowsHide: true, maxBuffer: 8 * 1024 * 1024 });
        return args.outPath;
      };
      const asrOptions = { filePath: payload.file, cfg, durationSec: payload.durationSec, threads: ctx.threads, cache: asrKey ? cache : null, cacheIdentity: { ...identityBase, algorithm: 'local-asr-v2', params: { modelFingerprint: asrKey, backend: typeof rt.runLocalAsrCommand === 'function' ? 'hook' : 'configured', chunkSec: Number(input.asrChunkSec) || undefined } }, extractChunk: asrExtractChunk, signal: ctx.signal };
      if (worker) Object.assign(asrOptions,{runCommand:worker.run,signal:worker.signal});
      if (typeof rt.runLocalAsrCommand === 'function') asrOptions.runCommand = rt.runLocalAsrCommand;
      if (input.asrChunkSec !== undefined) asrOptions.chunkSec = input.asrChunkSec;
      if (input.asrOverlapSec !== undefined) asrOptions.overlapSec = input.asrOverlapSec;
      asrRes = await transcribeAudioChunks(asrOptions);
      localAsr = summarizeAsrResult(asrRes);
      if (worker?.code) localAsr.code=worker.code;
      if (asrRes && asrRes.available !== false) {
        if (Array.isArray(asrRes.segments) && asrRes.segments.length) recordSpeechEvidence(tl, { ...asrRes, ok: true, partial: Boolean(asrRes.partial) }, { origin: 'local_asr', startSec: 0, endSec: payload.durationSec });
        if (!asrRes.ok && !asrRes.partial) recordFailure(tl, { source: 'asr', startSec: 0, endSec: payload.durationSec, code: asrRes.code || 'asr.failed', error: String(asrRes.error || '本地语音识别失败').slice(0, 500) });
        saveTimeline(layout.timelineBase, tl);
      }
    } catch (err) { localAsr = { status: 'failed', available: true, ok: false, code: err && err.code || 'audio.local_failed', error: String(err && err.message || err).slice(0, 500), segments: [], stats: null }; recordFailure(tl, { source: 'asr', startSec: 0, endSec: payload.durationSec, code: localAsr.code, error: localAsr.error }); try { saveTimeline(layout.timelineBase, tl); } catch {} }
    metrics.asrMs = elapsedMs(asrStarted);
    const ocrStarted = performance.now();
    try {
      const assetDir = timelineAssetDir(layout.timelineBase, tl.partId);
      const frames = (tl.localAvailable && Array.isArray(tl.localAvailable.keyframes) ? tl.localAvailable.keyframes : []).map((k) => ({ frameId: k.id, timeSec: Number(k.timeSec) || 0, startSec: Number(k.timeSec) || 0, endSec: Number(k.timeSec) || 0, imagePath: path.join(assetDir, k.file), imageSha256: k.sha256 })).filter((f) => f.imagePath && fs.existsSync(f.imagePath));
      const worker = !rt.runLocalOcrFrame && await managed?.('ocr',frames.length);
      if (worker?.code) throw Object.assign(new Error(worker.code),{code:worker.code});
      const ocrKey = worker?.fingerprint || await modelKey(cfg.media?.ocr?.localServiceUrl || cfg.ocr?.localServiceUrl,rt.runLocalOcrFrame,input.ocrModelFingerprint);
      const ocrOptions = { cfg, frames, threads: ctx.threads, cache: ocrKey ? cache : null, cacheIdentity: { ...identityBase, algorithm: 'local-ocr-v2', params: { modelFingerprint: ocrKey, backend: typeof rt.runLocalOcrFrame === 'function' ? 'hook' : 'configured' } }, signal: ctx.signal };
      if (worker) Object.assign(ocrOptions,{runFrame:worker.run,signal:worker.signal});
      if (typeof rt.runLocalOcrFrame === 'function') ocrOptions.runFrame = rt.runLocalOcrFrame;
      const ocrRes = await runLocalOcrFrames(frames, ocrOptions);
      localOcr = summarizeOcrResult(ocrRes);
      if (worker?.code) localOcr.code=worker.code;
      if (ocrRes && ocrRes.available !== false && Array.isArray(ocrRes.evidence) && ocrRes.evidence.length) { recordOcrEvidence(tl, ocrRes.evidence, { origin: 'local_ocr', provider: ocrRes.provider }); saveTimeline(layout.timelineBase, tl); }
      if (ocrRes && ocrRes.available !== false && (ocrRes.status === 'failed' || ocrRes.status === 'partial')) recordFailure(tl, { source: 'ocr', startSec: 0, endSec: payload.durationSec, code: ocrRes.code || 'ocr.partial', error: '本地 OCR 部分或全部未成功' });
    } catch (err) { localOcr = { status: 'failed', available: true, ok: false, code: err && err.code || 'ocr.local_failed', error: String(err && err.message || err).slice(0, 500), stats: null }; recordFailure(tl, { source: 'ocr', startSec: 0, endSec: payload.durationSec, code: localOcr.code, error: localOcr.error }); }
    metrics.ocrMs = elapsedMs(ocrStarted);
    if (ctx.signal && ctx.signal.aborted) throw Object.assign(new Error('视频分析已取消'), { code: 'video.cancelled', name: 'AbortError' });
    try { saveTimeline(layout.timelineBase, tl); } catch {}
  }
  Object.assign(metrics, memoryMetrics()); metrics.elapsedMs = roundMs(performance.now() - rt.startedAt);
  const timeline = buildView(tl, { payload, detailLevel, atSec: rt.atSec ?? null, query: rt.query || '', cached, scanResult, resumed, localOcr, localAsr, metrics, cacheInfo, subtitleCount: subs.length });
  const timelineFile = timelineFilePath(layout.timelineBase, tl.partId);
  const resource = { kind: 'HeavyTaskQueue', taskId: ctx.id, threads: ctx.threads, recovered: false };
  const ok = timeline.status === 'ready';
  return { ok, status: timeline.status, code: ok ? '' : 'video.scan_incomplete', mode: detailLevel, detailLevel, cached, contentId: payload.contentId, cid: payload.cid, partId: payload.partId, durationSec: payload.durationSec, timelineFile, timeline, timelineCache: { ...cacheInfo }, videoStream: publicVideoStream(payload.mediaInfo), events: timeline.events, visualEvents: timeline.visualEvents, checkpoints: timeline.checkpoints, silent: timeline.silent, keyframes: timeline.keyframes, evidence: timeline.evidence, mediaEvidence: timeline.evidence, localOcr, localAsr, resource, metrics, atSec: timeline.atSec, query: timeline.query };
}
export default runVideoWatchFlow;
