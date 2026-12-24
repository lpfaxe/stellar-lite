// Isolated real Node worker fixture for video-watch-wiring tests. Synthetic clips only; no network.
import fs from 'node:fs';
import path from 'node:path';
import { createFfmpegEngine } from '../../core/video/ffmpeg-engine.js';
import { watchVideo } from '../../tools/video/watch.js';
const cfgPath = process.argv[2];
if (!cfgPath) { console.error('worker needs config path'); process.exit(2); }
const config = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
const log = (event, extra = {}) => { try { fs.appendFileSync(config.logPath, JSON.stringify({ pid: process.pid, event, t: Date.now(), ...extra }) + '\n'); } catch {} };
const started = Date.now();
log('worker-start', { role: config.roleId });
try {
  const real = createFfmpegEngine({ ffmpegBin: 'ffmpeg', width: config.width || 32, height: config.height || 18 });
  const engine = {
    name: 'instrumented-ffmpeg-test',
    version: 'instrumented-test-v1',
    async *scanRange(args) {
      log('scan-start', { startSec: args.startSec, endSec: args.endSec });
      let frames = 0;
      try {
        for await (const f of real.scanRange(args)) {
          if (config.delayMs > 0) await new Promise((r) => setTimeout(r, config.delayMs));
          frames += 1; yield f;
        }
        log('scan-end', { startSec: args.startSec, endSec: args.endSec, frames });
      } catch (err) { log('scan-error', { startSec: args.startSec, endSec: args.endSec, message: String(err && err.message || err).slice(0, 400) }); throw err; }
    },
    extractKeyframe: (o) => real.extractKeyframe(o),
    detectSilence: (o) => real.detectSilence(o),
  };
  const timelineOptions = {
    roleId: config.roleId, scope: config.scope || 'private', contentId: config.contentId, cid: config.cid || config.contentId,
    partId: config.partId || 'main', title: config.title || 'synthetic worker clip', rootDir: config.rootDir, lockPath: config.lockPath,
    stateFile: config.stateFile, detailLevel: config.detailLevel || 'fast', refresh: config.refresh === true,
    chunkSec: config.chunkSec || 75, overlapSec: config.overlapSec === undefined ? 1 : config.overlapSec,
    sampleFps: config.sampleFps || 5, width: config.width || 32, height: config.height || 18,
    keyframes: config.keyframes !== false, maxKeyframes: config.maxKeyframes || 2, detectSilence: config.detectSilence !== false,
    noiseDb: -35, minSilenceSec: 0.2, engine,
    onProgress: async (timeline, chunk) => {
      if (!chunk || chunk.status !== 'done') return;
      log('chunk-progress', { chunkIndex: chunk.index, startSec: chunk.startSec, endSec: chunk.endSec, status: chunk.status, attempts: chunk.attempts });
    },
    onEvent: (event, data = {}) => log('flow-event', { name: event, ...data }),
  };
  const workDir = path.join(path.dirname(config.resultPath), 'video-work-' + process.pid);
  fs.mkdirSync(workDir, { recursive: true });
  const result = await watchVideo({ videoPath: config.file, cfg: {}, videoDurationSec: config.duration, withFrames: true, withAudio: false, withAsr: false, maxFrames: 1, workDir, timelineOptions });
  const payload = {
    ok: result.ok, detailLevel: result.detailLevel || result.timeline && result.timeline.detailLevel, mode: result.mode || result.timeline && result.timeline.mode,
    timeline: result.timeline, timelineFile: result.timelineFile, timelineCache: result.timelineCache, metrics: result.metrics, resource: result.resource,
    framesCount: result.framesCount, legacyAudioEvents: result.audioEvents, elapsedMs: Date.now() - started,
    memory: { rss: process.memoryUsage().rss, heapUsed: process.memoryUsage().heapUsed, external: process.memoryUsage().external }, maxRSSKb: process.resourceUsage().maxRSS,
  };
  log('tool-resolved', { ok: result.ok, hasTimeline: Boolean(result.timeline), cached: Boolean(result.timeline && result.timeline.cached) });
  fs.writeFileSync(config.resultPath, JSON.stringify(payload, null, 2));
} catch (err) {
  log('worker-error', { message: String(err && err.stack || err).slice(0, 1200) });
  try { fs.writeFileSync(config.resultPath, JSON.stringify({ ok: false, error: String(err && err.stack || err), elapsedMs: Date.now() - started })); } catch {}
  process.exitCode = 1;
}
