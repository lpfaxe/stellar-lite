import { spawn } from 'node:child_process';

function round(v, digits = 1) { const m = 10 ** digits; return Math.round(Number(v) * m) / m; }
function dbFromPower(power) { return power > 0 ? 10 * Math.log10(power) : -120; }

export function estimatePitchPcm16(buf, byteLength, sampleRate = 16000, opts = {}) {
  const factor = Math.max(1, Math.round(sampleRate / (Number(opts.pitchSampleRate) || 8000)));
  const n0 = Math.floor(byteLength / 2);
  const n = Math.floor(n0 / factor);
  if (n < 48) return null;
  const rate = sampleRate / factor;
  const x = new Float32Array(n);
  let mean = 0;
  for (let i = 0; i < n; i++) {
    let sum = 0;
    for (let j = 0; j < factor; j++) sum += buf.readInt16LE((i * factor + j) * 2) / 32768;
    x[i] = sum / factor;
    mean += x[i];
  }
  mean /= n;
  let energy = 0;
  for (let i = 0; i < n; i++) { x[i] -= mean; energy += x[i] * x[i]; }
  if (energy <= 1e-10) return null;
  const minHz = Number(opts.pitchMinHz) || 60;
  const maxHz = Number(opts.pitchMaxHz) || 1000;
  const minLag = Math.max(2, Math.floor(rate / maxHz));
  const maxLag = Math.min(n - 3, Math.ceil(rate / minHz));
  const scores = new Float32Array(maxLag + 2);
  let bestLag = -1; let best = -1;
  for (let lag = minLag; lag <= maxLag; lag++) {
    let corr = 0; let e1 = 0; let e2 = 0;
    for (let i = 0; i < n - lag; i++) {
      const a = x[i]; const b = x[i + lag];
      corr += a * b; e1 += a * a; e2 += b * b;
    }
    const denom = Math.sqrt(e1 * e2);
    const s = denom > 1e-10 ? corr / denom : 0;
    scores[lag] = s;
    if (s > best) { best = s; bestLag = lag; }
  }
  if (bestLag < 0 || best < (Number(opts.pitchThreshold) || 0.5)) return null;
  // Prefer the earliest strong local maximum to avoid reporting a sub-octave (2x period).
  let chosen = bestLag;
  for (let lag = minLag + 1; lag < maxLag; lag++) {
    if (scores[lag] >= scores[lag - 1] && scores[lag] >= scores[lag + 1] && scores[lag] >= Math.max(Number(opts.pitchThreshold) || 0.5, best * 0.88)) { chosen = lag; break; }
  }
  let delta = 0;
  if (chosen > minLag && chosen < maxLag) {
    const a = scores[chosen - 1]; const b = scores[chosen]; const c = scores[chosen + 1];
    const denom = a - 2 * b + c;
    if (Math.abs(denom) > 1e-9) { delta = 0.5 * (a - c) / denom; if (Math.abs(delta) > 1) delta = 0; }
  }
  const hz = rate / (chosen + delta);
  if (!Number.isFinite(hz) || hz < minHz * 0.8 || hz > maxHz * 1.2) return null;
  return { pitchHz: Math.round(hz), pitchConfidence: round(Math.max(0, Math.min(1, best)), 2) };
}

export function createPcmAnalyzer(opts = {}) {
  const sampleRate = Number(opts.sampleRate) || 16000;
  const frameMs = Math.max(20, Number(opts.frameMs) || 100);
  const frameSamples = Math.max(1, Math.round(sampleRate * frameMs / 1000));
  const frameBytes = frameSamples * 2;
  const silenceThresholdDb = Number.isFinite(Number(opts.silenceThresholdDb)) ? Number(opts.silenceThresholdDb) : -38;
  const minSilenceSec = Math.max(0.05, Number(opts.minSilenceSec) || 0.35);
  const pitchEveryFrames = Math.max(1, Math.trunc(Number(opts.pitchEveryFrames) || 5));
  const frameBuf = Buffer.alloc(frameBytes);
  let filled = 0;
  let frameIndex = 0;
  let totalSamples = 0;
  let totalSumSq = 0;
  let peakAll = 0;
  const frames = [];
  let finished = null;

  function processFrame() {
    const n = Math.max(1, Math.floor(filled / 2));
    let sumSq = 0; let peak = 0;
    for (let i = 0; i < n; i++) {
      const v = i * 2 + 1 < filled ? frameBuf.readInt16LE(i * 2) : 0;
      sumSq += v * v;
      const av = Math.abs(v); if (av > peak) peak = av;
    }
    const meanPower = sumSq / n / (32768 * 32768);
    const rmsDb = Math.max(-120, dbFromPower(meanPower));
    const peakDb = Math.max(-120, peak > 0 ? 20 * Math.log10(peak / 32768) : -120);
    let pitch = null;
    if (frameIndex % pitchEveryFrames === 0 && rmsDb > -48) pitch = estimatePitchPcm16(frameBuf, n * 2, sampleRate, opts);
    const frame = { tSec: round(frameIndex * frameMs / 1000, 3), rmsDb: round(rmsDb, 1), peakDb: round(peakDb, 1), pitchHz: pitch ? pitch.pitchHz : null };
    if (pitch) frame.pitchConfidence = pitch.pitchConfidence;
    frames.push(frame);
    totalSamples += n; totalSumSq += sumSq; if (peak > peakAll) peakAll = peak;
    frameIndex++;
  }

  function push(chunk) {
    if (finished) throw new Error('analyzer already finished');
    const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    let off = 0;
    while (off < b.length) {
      const take = Math.min(frameBytes - filled, b.length - off);
      b.copy(frameBuf, filled, off, off + take);
      filled += take; off += take;
      if (filled === frameBytes) { processFrame(); filled = 0; }
    }
  }

  function finish() {
    if (finished) return finished;
    if (filled > 0) processFrame();
    const durationSec = totalSamples / sampleRate;
    const silences = [];
    let runStart = -1; let runEnd = -1;
    for (let i = 0; i < frames.length; i++) {
      const quiet = frames[i].rmsDb <= silenceThresholdDb;
      if (quiet) { if (runStart < 0) runStart = i; runEnd = i; }
      if ((!quiet || i === frames.length - 1) && runStart >= 0) {
        const startSec = round(Math.max(0, frames[runStart].tSec), 3);
        const endSec = round(Math.min(durationSec, frames[runEnd].tSec + frameMs / 1000), 3);
        if (endSec - startSec + 1e-6 >= minSilenceSec) silences.push({ startSec, endSec, durationSec: round(endSec - startSec, 3) });
        runStart = -1; runEnd = -1;
      }
    }
    const pitches = frames.filter((f) => Number.isFinite(f.pitchHz)).map((f) => f.pitchHz).sort((a, b) => a - b);
    const sortedDbs = frames.map((f) => f.rmsDb).slice().sort((a, b) => a - b);
    const median = (arr) => arr.length ? arr[Math.floor(arr.length / 2)] : null;
    const meanRmsDb = totalSamples ? round(Math.max(-120, dbFromPower(totalSumSq / totalSamples / (32768 * 32768))), 1) : -120;
    const peakDb = round(Math.max(-120, peakAll > 0 ? 20 * Math.log10(peakAll / 32768) : -120), 1);
    finished = {
      version: 'stellar.audio-acoustics.v1', sampleRate, frameMs, durationSec: round(durationSec, 3),
      thresholds: { silenceThresholdDb, minSilenceSec, pitchSampleRate: sampleRate / Math.max(1, Math.round(sampleRate / (Number(opts.pitchSampleRate) || 8000))), pitchEveryFrames },
      summary: {
        meanRmsDb, peakDb, medianFrameRmsDb: median(sortedDbs) ?? -120, silenceCount: silences.length,
        silenceSec: round(silences.reduce((a, s) => a + s.durationSec, 0), 2), pitchFrames: pitches.length,
        pitchMinHz: pitches.length ? pitches[0] : null, pitchMedianHz: median(pitches), pitchMaxHz: pitches.length ? pitches[pitches.length - 1] : null,
      },
      frames, silences,
    };
    return finished;
  }

  return { push, finish };
}

export function analyzePcm16(pcm, opts = {}) {
  const a = createPcmAnalyzer(opts);
  a.push(pcm);
  return a.finish();
}

export function analyzeWavPcm({ wavPath, ffmpeg = 'ffmpeg', sampleRate = 16000, ...opts } = {}) {
  if (!wavPath) return Promise.reject(Object.assign(new Error('缺少 WAV 文件路径'), { code: 'audio_missing' }));
  return new Promise((resolve, reject) => {
    const args = ['-v', 'error', '-i', String(wavPath), '-vn', '-ac', '1', '-ar', String(sampleRate), '-f', 's16le', '-acodec', 'pcm_s16le', 'pipe:1'];
    const proc = spawn(ffmpeg, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const analyzer = createPcmAnalyzer({ ...opts, sampleRate });
    let stderr = ''; let settled = false; let aborted = false;
    const onAbort = () => { aborted = true; try { proc.kill(); } catch {} };
    if (opts.signal) {
      if (opts.signal.aborted) onAbort();
      else opts.signal.addEventListener('abort', onAbort, { once: true });
    }
    proc.stderr.on('data', (d) => { if (stderr.length < 60000) stderr += String(d); });
    proc.on('error', (err) => { if (!settled) { settled = true; opts.signal?.removeEventListener?.('abort', onAbort); reject(err); } });
    proc.on('close', (code) => {
      if (settled) return; settled = true; opts.signal?.removeEventListener?.('abort', onAbort);
      if (aborted) return reject(Object.assign(new Error('音频分析已取消'), { name: 'AbortError', code: 'audio.aborted' }));
      if (code !== 0) return reject(Object.assign(new Error('ffmpeg 声学分析失败：' + stderr.trim().slice(-500)), { code: 'audio.acoustics_ffmpeg_failed' }));
      resolve(analyzer.finish());
    });
    proc.stdout.on('data', (chunk) => { try { analyzer.push(chunk); } catch (err) { try { proc.kill(); } catch {} reject(err); } });
  });
}
