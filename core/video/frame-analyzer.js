// 低分辨率 RGB 帧的顺序分析器。只保留上一帧/少量基准帧，不把整片原始帧留在内存。
// 输入帧：{ timeSec, pixels: Uint8Array|Buffer(RGB24), width?, height? }，按显示时间戳递增。
// 产出是「疑似变化/切镜/短闪/渐变检查点」证据，不代表已经理解画面；阈值可在 options 中调整。
import { unionIntervals } from './intervals.js';

export const FRAME_ANALYZER_VERSION = 'frame-analyzer-1';
export const DEFAULT_FRAME_SCAN_PARAMS = Object.freeze({
  width: 32,
  height: 18,
  diffThreshold: 0.06,
  flashMaxSec: 0.65,
  flashReturnThreshold: 0.035,
  gradualThreshold: 0.12,
  staticCheckpointSec: 30,
  midpointMinSec: 2,
  maxAdjacentGapSec: 1.5,
  profile: 'auto', // auto | slides（slides 时持续硬变化记为 slide-change）
});

function round(n, digits = 4) { const p = 10 ** digits; return Math.round(n * p) / p; }

export function meanAbsDiff(a, b) {
  if (!a || !b || a.length !== b.length || !a.length) throw new Error('meanAbsDiff 需要等长非空像素缓冲区');
  let sum = 0;
  for (let i = 0; i < a.length; i += 1) sum += Math.abs(a[i] - b[i]);
  return sum / (a.length * 255);
}

export function analyzeFrames(frames = [], options = {}) {
  const analyzer = new FrameAnalyzer(options);
  for (const frame of frames) analyzer.push(frame);
  return analyzer.finish({ durationSec: options.durationSec });
}

export class FrameAnalyzer {
  constructor(options = {}) {
    const params = { ...DEFAULT_FRAME_SCAN_PARAMS, ...(options.params || options) };
    for (const k of ['width', 'height', 'diffThreshold', 'flashMaxSec', 'flashReturnThreshold', 'gradualThreshold', 'staticCheckpointSec', 'midpointMinSec', 'maxAdjacentGapSec']) {
      const n = Number(params[k]);
      if (!Number.isFinite(n) || n < 0) throw new Error('FrameAnalyzer 参数无效：' + k);
      params[k] = n;
    }
    params.width = Math.max(1, Math.round(params.width));
    params.height = Math.max(1, Math.round(params.height));
    params.profile = params.profile === 'slides' ? 'slides' : 'auto';
    this.params = params;
    this.prev = null;
    this.prevTimeSec = null;
    this.firstFrameSec = null;
    this.lastFrameSec = null;
    this.frameCount = 0;
    this.duplicateFrames = 0;
    this.timingIssues = [];
    this.pending = null;
    this.events = [];
    this.checkpoints = [];
    this.gradualAnchor = null;
    this.gradualAnchorTimeSec = null;
    this.lastPeriodicSec = null;
    this.lastSustainedSec = null;
    this.maxAdjacentDiff = 0;
    this._finished = null;
  }

  _addCheckpoint(timeSec, reason, extra = {}) {
    const t = round(Math.max(0, timeSec), 4);
    if (this.checkpoints.some((c) => Math.abs(c.timeSec - t) <= 0.04)) return;
    this.checkpoints.push({ timeSec: t, reason, ...extra });
  }

  _makePending(baseline, timeSec, inDiff, fromSec, gapSec) {
    return {
      baseline,
      baselineTimeSec: fromSec,
      startSec: timeSec,
      inDiff,
      peakDiff: inDiff,
      gapBeforeSec: gapSec,
      uncertain: gapSec > this.params.maxAdjacentGapSec,
    };
  }

  _finalizeFlash(pending, endSec, returnDiff, softReturn) {
    const durationSec = Math.max(0, endSec - pending.startSec);
    const ev = {
      type: 'flash',
      startSec: round(pending.startSec),
      endSec: round(endSec),
      durationSec: round(durationSec),
      inDiff: round(pending.inDiff),
      peakDiff: round(pending.peakDiff),
      returnDiff: round(returnDiff),
      softReturn: Boolean(softReturn),
      ...(pending.uncertain ? { uncertain: true } : {}),
    };
    this.events.push(ev);
    this._addCheckpoint(pending.startSec, 'flash-start', { eventType: 'flash' });
    this._addCheckpoint(endSec, 'flash-return', { eventType: 'flash' });
    // flash 返回帧才是新的渐变锚点；由 push 在拿到当前 pixels 后设置，不能沿用 flash 峰值帧。
    this.gradualAnchor = null;
    this.gradualAnchorTimeSec = endSec;
  }

  _finalizeSustained(pending) {
    const type = this.params.profile === 'slides' ? 'slide-change' : 'cut';
    const ev = {
      type,
      startSec: round(pending.startSec),
      endSec: null,
      inDiff: round(pending.inDiff),
      peakDiff: round(pending.peakDiff),
      gapBeforeSec: round(pending.gapBeforeSec),
      ...(pending.uncertain ? { uncertain: true } : {}),
    };
    this.events.push(ev);
    this._addCheckpoint(pending.startSec, type, { eventType: type });
    this.lastSustainedSec = pending.startSec;
    this.gradualAnchor = null;
    this.gradualAnchorTimeSec = pending.startSec;
  }

  // 返回 false 表示该帧被去重/时钟倒退跳过；返回 true 表示已处理。
  push(frame) {
    if (!frame || !Number.isFinite(Number(frame.timeSec))) throw new Error('帧缺少有限 timeSec');
    const pixels = frame.pixels;
    if (!(pixels instanceof Uint8Array)) throw new Error('帧缺少 RGB Uint8Array pixels（ffmpeg 引擎给 Buffer）');
    const w = Math.max(1, Number(frame.width) || this.params.width);
    const h = Math.max(1, Number(frame.height) || this.params.height);
    if (w !== this.params.width || h !== this.params.height || pixels.length !== w * h * 3) throw new Error('帧尺寸与 FrameAnalyzer 参数不符');
    const t = Number(frame.timeSec);
    if (this.lastFrameSec !== null) {
      if (t <= this.lastFrameSec + 1e-5) {
        this.duplicateFrames += 1;
        return false;
      }
      if (t < this.lastFrameSec - 1e-3) {
        this.timingIssues.push({ type: 'clock-regression', atSec: round(t), afterSec: round(this.lastFrameSec) });
        return false;
      }
    }
    if (this.prev === null) {
      this.prev = pixels; this.prevTimeSec = t; this.firstFrameSec = t; this.lastFrameSec = t; this.frameCount = 1;
      this.gradualAnchor = pixels; this.gradualAnchorTimeSec = t; this.lastPeriodicSec = t; this.lastSustainedSec = t;
      this.checkpoints.push({ timeSec: round(t), reason: 'start' });
      return true;
    }
    const dt = t - this.prevTimeSec;
    const d = meanAbsDiff(this.prev, pixels);
    if (!Number.isFinite(d)) throw new Error('帧差异计算失败');
    this.maxAdjacentDiff = Math.max(this.maxAdjacentDiff, d);
    const P = this.params;
    const isHard = d >= P.diffThreshold;
    let handled = false;
    if (this.pending) {
      const pending = this.pending;
      pending.peakDiff = Math.max(pending.peakDiff, d);
      const age = t - pending.startSec;
      if (isHard) {
        const returnDiff = meanAbsDiff(pending.baseline, pixels);
        if (age <= P.flashMaxSec + 1e-6 && returnDiff <= P.flashReturnThreshold) {
          this._finalizeFlash(pending, t, returnDiff, false);
          this.gradualAnchor = pixels; this.gradualAnchorTimeSec = t;
          this.pending = null;
          handled = true;
        } else {
          this._finalizeSustained(pending);
          this.pending = this._makePending(this.prev, t, d, this.prevTimeSec, dt);
          handled = true;
        }
      } else {
        const returnDiff = meanAbsDiff(pending.baseline, pixels);
        if (age <= P.flashMaxSec + 1e-6 && returnDiff <= P.flashReturnThreshold) {
          this._finalizeFlash(pending, t, returnDiff, true);
          this.gradualAnchor = pixels; this.gradualAnchorTimeSec = t;
          this.pending = null;
        } else if (age > P.flashMaxSec + 1e-6) {
          // 新画面持续已超过 flashMax，可确认为持续变化；以当前帧作为新场景的渐变基准。
          this._finalizeSustained(pending);
          this.pending = null;
          this.gradualAnchor = pixels; this.gradualAnchorTimeSec = t;
        }
        handled = true;
      }
    } else if (isHard) {
      this.pending = this._makePending(this.prev, t, d, this.prevTimeSec, dt);
      handled = true;
    }
    if (!handled) {
      // 相邻帧没有硬变化：检查相对上一次锚点的累计渐变（运镜/淡入淡出）；只是候选检查点。
      if (this.gradualAnchor && t - this.gradualAnchorTimeSec >= 0.2) {
        const g = meanAbsDiff(this.gradualAnchor, pixels);
        if (g >= P.gradualThreshold) {
          this.events.push({ type: 'gradual-change', startSec: round(this.gradualAnchorTimeSec), endSec: round(t), peakDiff: round(g), diff: round(g), approximate: true });
          this._addCheckpoint(t, 'gradual-change', { eventType: 'gradual-change' });
          this.gradualAnchor = pixels; this.gradualAnchorTimeSec = t;
        }
      }
      if (t - this.lastPeriodicSec >= P.staticCheckpointSec) {
        const quietFor = t - (this.lastSustainedSec ?? this.firstFrameSec);
        this._addCheckpoint(t, quietFor >= P.staticCheckpointSec ? 'long-static' : 'periodic');
        this.lastPeriodicSec = t;
      }
    }
    this.prev = pixels; this.prevTimeSec = t; this.lastFrameSec = t; this.frameCount += 1;
    return true;
  }

  // 生成最终事件/检查点（幂等）。finish 后不应再 push。
  finish({ durationSec } = {}) {
    if (this._finished) return this._finished;
    if (this.pending) {
      this._finalizeSustained(this.pending);
      this.pending = null;
    }
    const last = this.lastFrameSec ?? 0;
    const dur = Number.isFinite(Number(durationSec)) && Number(durationSec) > 0 ? Number(durationSec) : last;
    const endBoundary = Math.max(last, dur);
    const sustained = this.events.filter((e) => e.type === 'cut' || e.type === 'slide-change').sort((a, b) => a.startSec - b.startSec);
    for (let i = 0; i < sustained.length; i += 1) {
      const next = sustained[i + 1]?.startSec;
      const end = next !== undefined ? next : Math.max(sustained[i].startSec + 1e-4, dur > sustained[i].startSec ? dur : last);
      sustained[i].endSec = round(Math.max(sustained[i].startSec, Math.min(end, Math.max(last, dur))));
    }
    // 每个持续场景的中点；它只是「值得补看的检查点」，不承诺镜头里没有未检出的短变化。
    const boundaries = [this.firstFrameSec ?? 0, ...sustained.map((e) => e.startSec), endBoundary];
    for (let i = 0; i < boundaries.length - 1; i += 1) {
      const a = boundaries[i], b = boundaries[i + 1];
      if (b - a >= this.params.midpointMinSec) {
        const mid = (a + b) / 2;
        this._addCheckpoint(mid, 'scene-midpoint', { sceneStartSec: round(a), sceneEndSec: round(b) });
      }
    }
    if (this.lastFrameSec !== null) this._addCheckpoint(this.lastFrameSec, 'end');
    this.checkpoints.sort((a, b) => a.timeSec - b.timeSec);
    this.events.sort((a, b) => a.startSec - b.startSec || String(a.type).localeCompare(String(b.type)));
    const evidencePoints = [];
    for (const e of this.events) evidencePoints.push({ timeSec: e.startSec, kind: 'event', type: e.type });
    for (const c of this.checkpoints) evidencePoints.push({ timeSec: c.timeSec, kind: 'checkpoint', reason: c.reason });
    evidencePoints.sort((a, b) => a.timeSec - b.timeSec || a.kind.localeCompare(b.kind));
    this._finished = {
      analyzerVersion: FRAME_ANALYZER_VERSION,
      params: { ...this.params },
      framesProcessed: this.frameCount,
      duplicateFrames: this.duplicateFrames,
      firstFrameSec: this.firstFrameSec,
      lastFrameSec: this.lastFrameSec,
      durationSec: endBoundary,
      maxAdjacentDiff: round(this.maxAdjacentDiff),
      events: this.events.map((e) => ({ ...e })),
      checkpoints: this.checkpoints.map((c) => ({ ...c })),
      evidencePoints,
      timingIssues: this.timingIssues.map((x) => ({ ...x })),
    };
    return this._finished;
  }
}

// 供调用方验证已落盘关键帧/缩略帧集合覆盖了哪些候选时间（只是辅助）。
export function coverageOfRanges(ranges = []) { return unionIntervals(ranges); }
