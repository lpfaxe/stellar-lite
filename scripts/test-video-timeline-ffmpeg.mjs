// Offline real-FFmpeg verification for 2A. Synthetic media is generated in a temp dir under data/.test-tmp and removed on exit.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createFfmpegEngine } from '../core/video/ffmpeg-engine.js';
import { createTimeline, timelineAssetDir } from '../core/video/timeline.js';
import { scanVideoTimeline } from '../core/video/scanner.js';

const ffmpegBin = process.env.STELLAR_FFMPEG_BIN || 'ffmpeg';
const probe = spawnSync(ffmpegBin, ['-version'], { encoding: 'utf8', windowsHide: true });
if (probe.error || probe.status !== 0) { console.log('SKIP real ffmpeg test: binary unavailable'); process.exit(0); }
console.log('FFmpeg:', String(probe.stdout).split(/\r?\n/)[0]);
const tmpRoot = path.join(process.cwd(), 'data', '.test-tmp');
fs.mkdirSync(tmpRoot, { recursive: true });
const dir = fs.mkdtempSync(path.join(tmpRoot, 'video-timeline-ffmpeg-'));
let passed = 0, failed = 0; let tl = null;
function near(a, b, eps = 1e-3, label = '') { assert.ok(Math.abs(a - b) <= eps, `${label} expected ${b}, got ${a} (+/-${eps})`); }
function makeWav(seconds = 4, rate = 16000) {
  const samples = Math.floor(seconds * rate); const b = Buffer.alloc(44 + samples * 2);
  b.write('RIFF', 0); b.writeUInt32LE(36 + samples * 2, 4); b.write('WAVE', 8); b.write('fmt ', 12); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(rate, 24); b.writeUInt32LE(rate * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(samples * 2, 40);
  for (let i = 0; i < samples; i++) { const t = i / rate; const v = t >= 1 && t < 2 ? 0.35 * Math.sin(2 * Math.PI * 440 * t) : 0; b.writeInt16LE(Math.round(v * 32767), 44 + i * 2); }
  return b;
}
function ff(args) {
  const r = spawnSync(ffmpegBin, ['-hide_banner', '-nostdin', '-loglevel', 'error', '-y', ...args], { encoding: 'utf8', windowsHide: true, timeout: 60000 });
  if (r.error) throw r.error; assert.equal(r.status, 0, 'ffmpeg failed: ' + String(r.stderr).slice(-1000));
}
const wav = path.join(dir, 'tone-and-silence.wav'); fs.writeFileSync(wav, makeWav());
const video = path.join(dir, 'flash-cut-silence.mp4');
const vf = "drawbox=x=0:y=0:w=iw:h=ih:color=white:t=fill:enable='between(t,1.4,1.65)',drawbox=x=0:y=0:w=iw:h=ih:color=blue:t=fill:enable='gte(t,2.4)'";
ff(['-f', 'lavfi', '-i', 'color=c=black:s=160x90:r=10:d=4', '-i', wav, '-vf', vf, '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '16', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '64k', '-shortest', video]);
const engine = createFfmpegEngine({ ffmpegBin });

async function test(name, fn) { try { await fn(); passed++; console.log('PASS ' + name); } catch (e) { failed++; console.log('FAIL ' + name + ': ' + (e.stack || e)); } }
await test('real FFmpeg sequential scan emits decodable low-res RGB frames with monotonic pts', async () => {
  const got = []; for await (const f of engine.scanRange({ file: video, startSec: 0.5, endSec: 2.0, width: 32, height: 18 })) got.push(f);
  assert.ok(got.length >= 14 && got.length <= 17, 'expected about 15 decoded frames, got ' + got.length);
  for (const f of got) { assert.equal(f.width, 32); assert.equal(f.height, 18); assert.equal(f.pixels.length, 32 * 18 * 3); assert.ok(f.timeSec >= 0.45 && f.timeSec <= 2.08, 'pts in requested range: ' + f.timeSec); }
  for (let i = 1; i < got.length; i++) assert.ok(got[i].ptsSec > got[i - 1].ptsSec, 'strictly increasing pts');
  const e = createFfmpegEngine({ ffmpegBin }); const bad = path.join(dir, 'not-a-video.mp4'); fs.writeFileSync(bad, 'not media');
  let err = null; try { for await (const f of e.scanRange({ file: bad })) { /* no frames expected */ } } catch (x) { err = x; } assert.ok(err); assert.equal(err.code, 'ffmpeg_failed'); assert.ok(String(err.message).includes('ffmpeg'));
});
await test('real FFmpeg scan classifies 0.3s flash, later hard cut, silent intervals; no fabricated ASR/OCR', async () => {
  tl = createTimeline({ contentId: 'local-synthetic', partId: 'syn-flash', durationSec: 4, now: 1000 });
  const r = await scanVideoTimeline(tl, { file: video, engine, baseDir: dir, chunkSec: 4, overlapSec: 0, sampleFps: 10, width: 32, height: 18, keyframes: true, maxKeyframes: 3, detectSilence: true, minSilenceSec: 0.35, noiseDb: -35, nowFn: () => 2000 });
  assert.equal(r.complete, true, JSON.stringify(r.failures)); assert.equal(r.keyframesAdded >= 1, true); assert.equal(tl.visualEvents.filter((e) => e.type === 'flash').length, 1); assert.deepEqual(tl.visualEvents.map((e) => e.type), ['flash', 'cut']);
  const [flash, cut] = tl.visualEvents; assert.ok(flash.startSec >= 1.25 && flash.startSec <= 1.55, 'flash start ' + flash.startSec); assert.ok(flash.endSec >= 1.55 && flash.endSec <= 1.9, 'flash end ' + flash.endSec); assert.ok(flash.durationSec >= 0.2 && flash.durationSec <= 0.65, 'flash duration ' + flash.durationSec); assert.ok(cut.startSec >= 2.25 && cut.startSec <= 2.55, 'blue cut ' + cut.startSec);
  assert.equal(tl.silent.length >= 1, true); const silentTotal = tl.silent.reduce((n, i) => n + i.endSec - i.startSec, 0); assert.ok(silentTotal > 2.4 && silentTotal < 3.35, 'silence sec ' + silentTotal); assert.ok(tl.silent.some((i) => i.startSec < 0.2 && i.endSec > 0.7)); assert.ok(tl.silent.some((i) => i.startSec < 2.3 && i.endSec > 3.5));
  assert.equal(tl.subtitles.length, 0); assert.equal(tl.speech.length, 0); assert.equal(tl.ocr.length, 0); const sum = (await import('../core/video/timeline.js')).summarizeTimeline(tl); near(sum.coverage.decoded.seconds, 4, 0.02); assert.equal(sum.coverage.speech.seconds, 0); assert.equal(sum.coverage.ocr.seconds, 0); assert.equal(sum.processing.scan.status, 'complete'); assert.equal(tl.localAvailable.keyframes.length >= 1, true);
  for (const k of tl.localAvailable.keyframes) { assert.ok(k.bytes > 0); const sig = fs.readFileSync(path.join(timelineAssetDir(dir, tl.partId), k.file)); assert.equal(sig[0], 0xff); assert.equal(sig[1], 0xd8); }
  const before = engine.scanRange; const noCalls = { ...engine, scanRange: () => { throw new Error('reuse must not decode'); }, extractKeyframe: async () => { throw new Error('reuse must not extract'); }, detectSilence: async () => { throw new Error('reuse must not detect'); } };
  const rr = await scanVideoTimeline(tl, { file: video, engine: noCalls, baseDir: dir, chunkSec: 4, overlapSec: 0, sampleFps: 10, width: 32, height: 18, keyframes: true, maxKeyframes: 3, detectSilence: true, nowFn: () => 2100 }); assert.equal(rr.processedThisRun, 0); assert.equal(rr.keyframesAdded, 0); assert.equal(rr.complete, true); assert.equal(before === engine.scanRange, true);
});
await test('real FFmpeg extractKeyframe writes JPEG at requested late timestamp', async () => {
  const out = path.join(dir, 'key.jpg'); const r = await engine.extractKeyframe({ file: video, timeSec: 2.9, outPath: out, maxWidth: 80, quality: 4 }); assert.equal(r.ok, true); const buf = fs.readFileSync(out); assert.ok(r.bytes > 200); assert.equal(buf[0], 0xff); assert.equal(buf[1], 0xd8);
});
await test('real FFmpeg silencedetect reports no_audio for a silent-picture-only clip', async () => {
  const noAudio = path.join(dir, 'no-audio.mp4'); ff(['-f', 'lavfi', '-i', 'color=c=green:s=64x36:r=5:d=2', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-an', noAudio]); const r = await engine.detectSilence({ file: noAudio, noiseDb: -35, minSilenceSec: 0.3 }); assert.equal(r.ok, false); assert.equal(r.code, 'no_audio');
  const tl2 = createTimeline({ contentId: 'local-synthetic', partId: 'no-audio', durationSec: 2, now: 1 }); const rr = await scanVideoTimeline(tl2, { file: noAudio, engine, baseDir: dir, chunkSec: 2, overlapSec: 0, keyframes: false, detectSilence: true, nowFn: () => 2 }); assert.equal(rr.complete, true); assert.equal(tl2.scan.audio.status, 'no_audio'); assert.equal(tl2.silent.length, 0);
});
try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
console.log(`VIDEO_TIMELINE_FFMPEG_TEST_RESULT passed=${passed} failed=${failed} total=${passed + failed}`);
if (failed) process.exitCode = 1;
