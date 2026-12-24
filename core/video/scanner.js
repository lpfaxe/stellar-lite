// 顺序分块视频像素扫描编排：不把原始帧留在内存/磁盘，只把少量事件/检查点与关键帧写入时间轴。
// 每块有重叠；只有完整解码成功的块才计入 coverage，失败块留 failure 区间且下次只补未完成块。
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { FrameAnalyzer, DEFAULT_FRAME_SCAN_PARAMS, FRAME_ANALYZER_VERSION } from './frame-analyzer.js';
import { createFfmpegEngine, scanEngineInfo } from './ffmpeg-engine.js';
import { timelineAssetDir, keyframeRelative, recordFailure, resolveFailures, recordSilentEvidence, saveTimeline, refreshProcessing, summarizeTimeline } from './timeline.js';
import { unionIntervals, totalSeconds, formatTimecode } from './intervals.js';

export const VIDEO_SCAN_SCHEMA = 'stellar.video.scan.v1';
export const VIDEO_SCAN_ALGORITHM_VERSION = 'video-scan-1';

function roundSec(n) { return Math.round((Number(n) || 0) * 1e6) / 1e6; }
function sha1(s) { return crypto.createHash('sha1').update(String(s)).digest('hex'); }
function sha256(buf) { return crypto.createHash('sha256').update(buf).digest('hex'); }
function errText(err) { return String(err?.message || err || 'unknown error').slice(0, 500); }
function sleepDefault(ms) { return new Promise((r) => setTimeout(r, Math.max(0, Number(ms) || 0))); }

// 默认 75s/块，1s 重叠；分块起点按固定间距推进，最后一块可短于 chunkSec。
export function planScanChunks(durationSec, { chunkSec = 75, overlapSec = 1 } = {}) {
  const dur = Number(durationSec); const len = Number(chunkSec); const ov = Number(overlapSec);
  if (!Number.isFinite(dur) || dur <= 0) return [];
  if (!Number.isFinite(len) || len <= 0) throw new Error('chunkSec 必须为正数');
  if (!Number.isFinite(ov) || ov < 0 || ov >= len) throw new Error('overlapSec 必须在 [0, chunkSec) 内');
  const chunks = []; let start = 0; let index = 0;
  while (start < dur - 1e-6) {
    const end = Math.min(dur, start + len);
    chunks.push({ index, startSec: roundSec(start), endSec: roundSec(end) });
    index += 1; if (end >= dur - 1e-6) break;
    const next = end - ov; if (next <= start + 1e-6) throw new Error('分块未向前推进'); start = next;
  }
  return chunks;
}

function scanParams(input = {}) {
  const p = { ...DEFAULT_FRAME_SCAN_PARAMS, ...(input.params || {}), ...(input.profile ? { profile: input.profile } : {}) };
  for (const k of ['width', 'height', 'diffThreshold', 'flashMaxSec', 'flashReturnThreshold', 'gradualThreshold', 'staticCheckpointSec', 'midpointMinSec', 'maxAdjacentGapSec']) {
    const n = Number(p[k]); if (!Number.isFinite(n) || n < 0) throw new Error('扫描参数无效：' + k); p[k] = n;
  }
  p.width = Math.max(1, Math.round(p.width)); p.height = Math.max(1, Math.round(p.height)); p.profile = p.profile === 'slides' ? 'slides' : 'auto';
  return p;
}

function dedupeScanEvents(events) {
  const sorted = [...events].sort((a, b) => a.startSec - b.startSec || String(a.type).localeCompare(String(b.type)));
  const out = [];
  for (const e of sorted) {
    const prev = out.find((x) => x.type === e.type && Math.abs(x.startSec - e.startSec) <= 0.25 && (e.type !== 'flash' || Math.abs((x.endSec ?? x.startSec) - (e.endSec ?? e.startSec)) <= 0.35));
    if (prev) { prev.peakDiff = Math.max(Number(prev.peakDiff) || 0, Number(e.peakDiff) || 0); if (e.endSec != null && (prev.endSec == null || e.endSec > prev.endSec)) prev.endSec = e.endSec; continue; }
    out.push({ ...e });
  }
  return out;
}

// 从已完成块重建合并视图：重叠区事件/检查点去重；块内 start/中途 end 不冒充全片检查点。
export function mergeScanResults(timeline) {
  const sc = timeline.scan; if (!sc || !Array.isArray(sc.chunks)) return timeline;
  const dur = Math.max(0, Number(timeline.durationSec) || 0);
  const done = sc.chunks.filter((c) => c.status === 'done' && c.result);
  sc.coverage = unionIntervals(done.map((c) => ({ startSec: c.startSec, endSec: c.endSec })), { durationSec: dur > 0 ? dur : Infinity });
  const allEvents = [];
  for (const c of done) for (const e of (c.result.events || [])) allEvents.push({ ...e, chunkIndex: c.index });
  for (const c of done) {
    const tail = c.result?.pendingTail; if (!tail || !tail.type) continue;
    const next = sc.chunks.find((x) => x.index === c.index + 1);
    if (next && next.status === 'done') continue;
    allEvents.push({ type: tail.type, startSec: tail.startSec, endSec: tail.endSec, durationSec: roundSec(tail.endSec - tail.startSec), inDiff: tail.inDiff, peakDiff: tail.peakDiff, gapBeforeSec: tail.gapBeforeSec, uncertain: true, boundaryPending: true, chunkIndex: c.index });
  }
  const mergedEvents = dedupeScanEvents(allEvents).map((e) => ({ ...e, id: 've_' + sha1(e.type + '|' + e.startSec + '|' + (e.endSec ?? '')).slice(0, 12), source: 'ffmpeg-scan' }));
  timeline.visualEvents = [...(timeline.visualEvents || []).filter((e) => e.source !== 'ffmpeg-scan'), ...mergedEvents].sort((a, b) => a.startSec - b.startSec);
  const cps = [];
  for (const c of done) {
    const isLast = c.endSec >= dur - 0.05;
    for (const p of (c.result.checkpoints || [])) {
      if (p.reason === 'start' && c.index > 0) continue;
      if (p.reason === 'end' && !isLast) continue;
      cps.push({ ...p, chunkIndex: c.index });
    }
  }
  cps.sort((a, b) => a.timeSec - b.timeSec || String(a.reason).localeCompare(String(b.reason)));
  const mergedCps = [];
  for (const p of cps) if (!mergedCps.some((x) => Math.abs(x.timeSec - p.timeSec) <= 0.04)) mergedCps.push(p);
  timeline.checkpoints = [...(timeline.checkpoints || []).filter((p) => p.source !== 'ffmpeg-scan' && p.chunkIndex === undefined), ...mergedCps.map((p) => ({ ...p, source: 'ffmpeg-scan' }))].sort((a, b) => (a.timeSec ?? 0) - (b.timeSec ?? 0));
  const freshPoints = [];
  for (const e of mergedEvents) freshPoints.push({ id: 'ep_scan_' + sha1('ev|' + e.type + '|' + e.startSec).slice(0, 12), timeSec: e.startSec, kind: 'event', type: e.type, source: 'ffmpeg-scan' });
  for (const c of mergedCps) freshPoints.push({ id: 'ep_scan_' + sha1('cp|' + c.reason + '|' + c.timeSec).slice(0, 12), timeSec: c.timeSec, kind: 'checkpoint', reason: c.reason, ...(c.score ? {score:c.score} : {}), source: 'ffmpeg-scan' });
  freshPoints.sort((a, b) => a.timeSec - b.timeSec || a.kind.localeCompare(b.kind));
  timeline.evidencePoints = [...(timeline.evidencePoints || []).filter((p) => p.source !== 'ffmpeg-scan'), ...freshPoints].sort((a, b) => a.timeSec - b.timeSec);
  return timeline;
}

// Look for a new, stable high-contrast line in the lower part of the image.
// This is a sampling hint, never a claim that text was actually recognized.
function subtitleHints(width, height, region) {
  let topRatio = Number(region && region.top), bottomRatio = Number(region && region.bottom);
  if (!(Number.isFinite(topRatio) && Number.isFinite(bottomRatio) && topRatio >= 0 && topRatio < bottomRatio && bottomRatio <= 1)) { topRatio = 0.55; bottomRatio = 0.96; }
  const top = Math.max(0, Math.floor(height * topRatio));
  const bottom = Math.min(height, Math.ceil(height * bottomRatio));
  const size = Math.max(0, (bottom - top) * width);
  let previous, pending, last = -Infinity;
  const points = [];
  function push({ pixels, timeSec }) {
    const edges = new Uint8Array(size);
    let gain = 0, loss = 0, best = 0;
    for (let y = top; y < bottom; y++) {
      let line = 0;
      for (let x = 1; x < width; x++) {
        const i = (y * width + x) * 3;
        const k = (y - top) * width + x;
        const delta = Math.abs(pixels[i] - pixels[i-3] + 2*(pixels[i+1] - pixels[i-2]) + pixels[i+2] - pixels[i-1]);
        const edge = edges[k] = +(delta >= 112);
        if (edge && !previous?.[k]) { gain++; line++; }
        if (!edge && previous?.[k]) loss++;
      }
      best = Math.max(line, best);
    }
    // Confirm on the next sample so a single-frame flash cannot trigger OCR.
    if (!(size > 0)) { previous = null; pending = null; return; }
    if (pending && timeSec > pending.at && timeSec - pending.at <= 0.5
        && gain + loss <= pending.gain * 0.65 && timeSec - last >= 0.6) {
      points.push({ timeSec: roundSec(timeSec), reason: 'subtitle-candidate', score: pending.score });
      last = timeSec;
    }
    pending = previous && best >= Math.max(5,width*0.055) && gain >= width*0.15 && gain < size*0.22
      ? { at: timeSec, gain, score: best * best / gain } : null;
    previous = edges;
  }
  return { push, points };
}

export function candidateKeyframes(timeline, limit) {
  const prioOf = (p) => {
    if (p.reason === 'subtitle-candidate') return 0;
    if (p.kind === 'event') return ({ flash: 1, cut: 1, 'slide-change': 1, 'gradual-change': 3 }[p.type] || 4);
    return ({ 'long-static': 2, 'scene-midpoint': 3, 'flash-return': 4, 'flash-start': 1, end: 5, periodic: 6 }[p.reason] || 7);
  };
  const pts = [...(timeline.evidencePoints || [])].filter((p) => Number.isFinite(Number(p.timeSec)) && p.source === 'ffmpeg-scan').sort((a, b) => prioOf(a) - prioOf(b) || (b.score || 0) - (a.score || 0) || a.timeSec - b.timeSec);
  const picked = [];
  const duration = Number(timeline.durationSec);
  const count = Math.min(Math.floor(limit), Math.ceil(duration / 0.25));
  if (!(count > 0 && Number.isFinite(count))) return picked;
  // Reserve one slot per time window. Only select from completed scan ranges.
  const width = duration / count;
  const coverage = timeline.scan?.coverage ?? [{ startSec: 0, endSec: duration }];
  const usable = t => coverage.some(c => t >= c.startSec && t < c.endSec)
    && (!picked.length || t - picked.at(-1).timeSec >= 0.25);
  for (let i = 0; i < count; i++) {
    const mid = (i + 0.5) * width;
    const p = pts.find(x => Math.abs(x.timeSec - mid) <= width * 0.4 && usable(x.timeSec));
    if (p) picked.push({ timeSec: Number(p.timeSec), reason: p.kind === 'event' ? p.type : p.reason });
    else if (usable(mid)) picked.push({ timeSec: roundSec(mid), reason: 'window-midpoint' });
  }
  return picked;
}

async function materializeKeyframes(timeline, { file, engine, baseDir, maxKeyframes, maxWidth, quality, nowFn, persist, signal }) {
  if (!baseDir) return { added: 0, existing: timeline.localAvailable.keyframes.length };
  const existing = timeline.localAvailable.keyframes;
  const room = Math.max(0, Math.floor(Number(maxKeyframes) || 0) - existing.length);
  if (room <= 0) return { added: 0, existing: existing.length };
  const candidates = candidateKeyframes(timeline, maxKeyframes).filter((c) => !existing.some((k) => Math.abs(Number(k.timeSec) - c.timeSec) < 0.25));
  if (!candidates.length) return { added: 0, existing: existing.length };
  const assetDir = timelineAssetDir(baseDir, timeline.partId); const dir = path.join(assetDir, 'keyframes'); fs.mkdirSync(dir, { recursive: true });
  let added = 0; let seq = existing.length;
  for (const cand of candidates) {
    if (added >= room) break; if (signal?.aborted) break;
    const rel = keyframeRelative(cand.timeSec, seq); const outPath = path.join(assetDir, rel);
    try {
      if (typeof engine.extractKeyframe !== 'function') throw Object.assign(new Error('注入引擎不支持关键帧抽取'), { code: 'keyframe_unsupported' });
      const res = await engine.extractKeyframe({ file, timeSec: cand.timeSec, outPath, maxWidth, quality });
      if (res && res.ok === false) throw Object.assign(new Error(res.error || '关键帧抽取失败'), { code: res.code || 'keyframe_failed' });
      if (!fs.existsSync(outPath)) throw Object.assign(new Error('关键帧抽取未产生文件'), { code: 'keyframe_empty' });
      const buf = fs.readFileSync(outPath); if (!buf.length) throw Object.assign(new Error('关键帧文件为空'), { code: 'keyframe_empty' });
      const rec = { id: 'kf_' + sha1(rel).slice(0, 12), timeSec: roundSec(cand.timeSec), timeLabel: formatTimecode(cand.timeSec), reason: cand.reason || 'checkpoint', file: rel, bytes: buf.length, sha256: sha256(buf), createdAt: nowFn() };
      timeline.localAvailable.keyframes.push(rec); added += 1; seq += 1;
      if (persist) await persist();
    } catch (err) {
      recordFailure(timeline, { source: 'keyframe', startSec: cand.timeSec, endSec: cand.timeSec, code: err?.code || 'keyframe_failed', error: errText(err), now: nowFn() });
    }
  }
  return { added, existing: timeline.localAvailable.keyframes.length };
}

export async function scanVideoTimeline(timeline, {
  file, engine = null, ffmpegBin = 'ffmpeg', baseDir = null, chunkSec = 75, overlapSec = 1, sampleFps = 5, width, height, params = {}, profile = 'auto',
  refresh = false, maxChunks = Infinity, retries = 1, retryDelayMs = 0, sleepFn = sleepDefault, nowFn = Date.now, saveFn = null, onProgress = null, signal = null,
  keyframes = true, maxKeyframes = 6, keyframeWidth = 640, keyframeQuality = 4, detectSilence = true, noiseDb = -35, minSilenceSec = 0.5,
} = {}) {
  if (!file || !fs.existsSync(file)) throw new Error('扫描需要可读取的本地视频文件：' + String(file || ''));
  const dur = Number(timeline.durationSec) || 0; if (!(dur > 0)) throw Object.assign(new Error('时间轴缺少 durationSec，无法规划分块'), { code: 'scan_missing_duration' });
  const P = scanParams({ params, profile, ...(width ? { width } : {}), ...(height ? { height } : {}) });
  const fps = Number(sampleFps); const useFps = Number.isFinite(fps) && fps > 0 ? fps : null;
  const plan = planScanChunks(dur, { chunkSec, overlapSec });
  const st = fs.statSync(file); const absFile = path.resolve(file);
  const fingerprint = [absFile, st.size, Math.round(st.mtimeMs)].join('|');
  const planKey = JSON.stringify({ chunkSec: Number(chunkSec), overlapSec: Number(overlapSec), durationSec: dur });
  const paramsKey = JSON.stringify({ P, useFps });
  if (engine && typeof engine.scanRange !== 'function') throw new Error('扫描引擎需要 scanRange 方法');
  const eng = engine || createFfmpegEngine({ ffmpegBin, width: P.width, height: P.height });
  const now = nowFn();
  const old = timeline.scan;
  const samePlan = old && old.schema === VIDEO_SCAN_SCHEMA && old.fingerprint === fingerprint && old.planKey === planKey && old.paramsKey === paramsKey && Array.isArray(old.chunks) && old.chunks.length === plan.length;
  if (!samePlan) {
    timeline.scan = { schema: VIDEO_SCAN_SCHEMA, algorithmVersion: VIDEO_SCAN_ALGORITHM_VERSION, analyzerVersion: FRAME_ANALYZER_VERSION, engine: { name: eng.name || 'injected', version: scanEngineInfo(eng) }, fingerprint, file: absFile, planKey, paramsKey, chunkSec: Number(chunkSec), overlapSec: Number(overlapSec), params: { ...P }, sampleFps: useFps, temporal: { sampleFps: useFps, downsampled: Boolean(useFps), ...(useFps ? { sampleIntervalSec: roundSec(1 / useFps), mayMissShorterThanSec: roundSec(1 / useFps), note: '每 ' + roundSec(1 / useFps) + ' 秒采样一帧做低分辨率帧差；短于采样间隔且刚好落在采样间的瞬时变化可能漏检，事件时间精度约 ±' + roundSec(1 / useFps) + ' 秒。' } : { note: '按源时间戳逐帧顺序分析；仍不承诺理解每帧内容。' }) }, chunks: plan.map((c) => ({ ...c, status: 'pending', attempts: 0 })), coverage: [], audio: { status: 'not_run' }, createdAt: now, updatedAt: now };
    timeline.visualEvents = (timeline.visualEvents || []).filter((e) => e.source !== 'ffmpeg-scan'); timeline.checkpoints = (timeline.checkpoints || []).filter((p) => p.source !== 'ffmpeg-scan' && p.chunkIndex === undefined); timeline.evidencePoints = (timeline.evidencePoints || []).filter((p) => p.source !== 'ffmpeg-scan');
  } else if (refresh) {
    for (const c of timeline.scan.chunks) { c.status = 'pending'; c.result = null; c.error = null; c.finishedAt = null; }
    timeline.scan.coverage = []; timeline.scan.audio = { status: 'not_run' };
  }
  const sc = timeline.scan; sc.engine = { name: eng.name || 'injected', version: scanEngineInfo(eng) }; sc.updatedAt = now;
  let dirty = false;
  async function persist() {
    sc.updatedAt = nowFn(); refreshProcessing(timeline);
    if (baseDir) saveTimeline(baseDir, timeline);
    else if (typeof saveFn === 'function') await saveFn(timeline);
  }
  let processed = 0, failedThisRun = 0, stopped = false;
  for (let i = 0; i < sc.chunks.length; i += 1) {
    const chunk = sc.chunks[i]; if (chunk.status === 'done') continue;
    if (processed >= Math.max(0, Number(maxChunks) || 0)) break;
    if (signal?.aborted) { stopped = true; break; }
    processed += 1; let lastErr = null;
    const attemptsAllowed = 1 + Math.max(0, Math.floor(Number(retries) || 0));
    for (let attempt = 0; attempt < attemptsAllowed; attempt += 1) { // 失败时 lastErr 非空也要继续重试；成功路径已在 try 尾部 break。
      if (signal?.aborted) { stopped = true; break; }
      chunk.attempts = (Number(chunk.attempts) || 0) + 1; chunk.startedAt = nowFn(); chunk.status = 'running';
      try {
        const analyzer = new FrameAnalyzer(P);
        const hints = P.subtitleHints ? subtitleHints(P.width, P.height, P.subtitleRegion) : null;
        for await (const f of eng.scanRange({ file, startSec: chunk.startSec, endSec: chunk.endSec, width: P.width, height: P.height, maxFps: useFps })) {
          if (signal?.aborted) throw Object.assign(new Error('扫描已取消'), { code: 'scan_aborted', name: 'AbortError' });
          analyzer.push(f);
          hints?.push(f);
        }
        // finish() 会把尚未回返的 pending 当成 end-of-video sustained event；非全片末块只是块边界，
        // 不能据此宣布真 cut（可能在 flashMax 窗口内是闪一下）。把这种尾部判断留给下一重叠块，并记 pendingTail 供失败缺口降级。
        const pendingBeforeFinish = analyzer.pending ? { startSec: roundSec(analyzer.pending.startSec), inDiff: roundSec(analyzer.pending.inDiff), peakDiff: roundSec(analyzer.pending.peakDiff), gapBeforeSec: roundSec(analyzer.pending.gapBeforeSec), uncertain: Boolean(analyzer.pending.uncertain), type: P.profile === 'slides' ? 'slide-change' : 'cut' } : null;
        const result = analyzer.finish({ durationSec: chunk.endSec });
        if (hints) result.checkpoints.push(...hints.points);
        const keepBoundaryFinal = chunk.endSec >= dur - 1e-3;
        let keptEvents = result.events;
        if (pendingBeforeFinish && !keepBoundaryFinal) {
          keptEvents = keptEvents.filter((e) => !((e.type === 'cut' || e.type === 'slide-change') && Math.abs(e.startSec - pendingBeforeFinish.startSec) <= 1e-5 && e.endSec != null));
        }
        chunk.status = 'done'; chunk.result = { events: keptEvents, pendingTail: pendingBeforeFinish && !keepBoundaryFinal ? { ...pendingBeforeFinish, endSec: roundSec(chunk.endSec) } : null, checkpoints: result.checkpoints, framesProcessed: result.framesProcessed, duplicateFrames: result.duplicateFrames, firstFrameSec: result.firstFrameSec, lastFrameSec: result.lastFrameSec, maxAdjacentDiff: result.maxAdjacentDiff, analyzerVersion: result.analyzerVersion, timingIssues: result.timingIssues };
        chunk.finishedAt = nowFn(); chunk.error = null; chunk.code = null; lastErr = null;
        resolveFailures(timeline, (f) => f.source === 'decode' && Number(f.chunkIndex) === Number(chunk.index), chunk.finishedAt);
        break; // 成功必须结束重试循环；否则 retries=1 会把每个已成功块再解码一次并重复累计 attempts。
      } catch (err) {
        if (err?.name === 'AbortError' || err?.code === 'scan_aborted' || signal?.aborted) { chunk.status = 'pending'; chunk.error = null; lastErr = null; stopped = true; break; }
        lastErr = err; chunk.status = 'failed'; chunk.error = errText(err); chunk.code = err?.code || 'decode_failed'; chunk.finishedAt = nowFn();
        if (attempt < attemptsAllowed - 1 && retryDelayMs > 0) await sleepFn(retryDelayMs);
      }
    }
    if (lastErr) {
      failedThisRun += 1;
      recordFailure(timeline, { source: 'decode', chunkIndex: chunk.index, startSec: chunk.startSec, endSec: chunk.endSec, code: chunk.code, error: chunk.error, now: chunk.finishedAt, attempts: chunk.attempts });
    }
    mergeScanResults(timeline); dirty = true;
    await persist(); if (typeof onProgress === 'function') await onProgress(timeline, chunk);
    if (stopped) break;
  }
  mergeScanResults(timeline);
  // 静音检测独立于画面扫描；只在实际执行后记 silent（单列），无音轨不伪造成静音区间。
  if (detectSilence && typeof eng.detectSilence === 'function' && (sc.audio?.status === 'not_run' || refresh)) {
    try {
      const r = await eng.detectSilence({ file, startSec: 0, endSec: dur, noiseDb, minSilenceSec });
      if (r && r.ok === true) {
        recordSilentEvidence(timeline, r.silent || [], { reason: 'silence', noiseDb, minSilenceSec });
        sc.audio = { status: 'ok', noiseDb, minSilenceSec, silenceCount: (r.silent || []).length, at: nowFn() };
        resolveFailures(timeline, (f) => f.source === 'silence', nowFn());
      } else if (r && r.code === 'no_audio') { recordSilentEvidence(timeline, [], { reason: 'silence', noiseDb, minSilenceSec }); sc.audio = { status: 'no_audio', error: r.error || '', at: nowFn() }; }
      else { recordFailure(timeline, { source: 'silence', startSec: 0, endSec: dur, code: r?.code || 'silence_detect_failed', error: r?.error || '静音检测失败', now: nowFn() }); sc.audio = { status: 'failed', error: r?.error || '静音检测失败', at: nowFn() }; }
    } catch (err) { recordFailure(timeline, { source: 'silence', startSec: 0, endSec: dur, code: err?.code || 'silence_detect_failed', error: errText(err), now: nowFn() }); sc.audio = { status: 'failed', error: errText(err), at: nowFn() }; }
    await persist();
  } else if (detectSilence && typeof eng.detectSilence !== 'function' && sc.audio?.status === 'not_run') { sc.audio = { status: 'not_supported' }; }
  const framePlan = JSON.stringify(['windows-v2', keyframes, maxKeyframes, keyframeWidth, keyframeQuality, sc.coverage]);
  if (refresh || sc.framePlan !== framePlan) timeline.localAvailable.keyframes = [];
  sc.framePlan = framePlan;
  let kf = { added: 0, existing: timeline.localAvailable.keyframes.length };
  if (P.adaptiveFrames) {
    const changes = timeline.checkpoints.filter(c => c.reason === 'subtitle-candidate').length;
    maxKeyframes = Math.min(maxKeyframes, 6 + changes);
  }
  if (keyframes) { kf = await materializeKeyframes(timeline, { file, engine: eng, baseDir, maxKeyframes, maxWidth: keyframeWidth, quality: keyframeQuality, nowFn, persist, signal }); await persist(); }
  else await persist();
  const doneCount = sc.chunks.filter((c) => c.status === 'done').length; const remaining = sc.chunks.length - doneCount;
  const cov = totalSeconds(sc.coverage, { durationSec: dur }); const complete = sc.chunks.length > 0 && remaining === 0 && cov >= dur - 0.05;
  return { ok: complete, complete, partial: doneCount > 0 && !complete, stopped, durationSec: dur, coverageSec: cov, chunksTotal: sc.chunks.length, chunksDone: doneCount, remainingChunks: remaining, processedThisRun: processed, failedThisRun, keyframesAdded: kf.added, keyframesTotal: timeline.localAvailable.keyframes.length, timeline: summarizeTimeline(timeline) };
}
