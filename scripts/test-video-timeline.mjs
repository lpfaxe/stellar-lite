// 离线验收：core/video 时间轴/帧分析/故事板分页/分块扫描 + tools/bili 可选接入。
// 仅用临时目录与注入引擎/注入回执；不访问真实网络，不启停任何服务，不调用付费 API。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { unionIntervals, totalSeconds, complementIntervals, subtractIntervals, formatTimecode } from '../core/video/intervals.js';
import { analyzeFrames, meanAbsDiff, DEFAULT_FRAME_SCAN_PARAMS } from '../core/video/frame-analyzer.js';
import { createFfmpegEngine } from '../core/video/ffmpeg-engine.js';
import { createTimeline, loadTimeline, saveTimeline, timelineFilePath, timelineAssetDir, setRemoteMetadata, recordRemoteSubtitlesDeclaration, recordSubtitles, recordSpeechEvidence, recordOcrEvidence, recordFailure, resolveFailures, recordSilentEvidence, recordModelInput, recordModelSeen, refreshProcessing, summarizeTimeline, recordClipEvidence } from '../core/video/timeline.js';
import { normalizeStoryboardCatalog, catalogFrames, storyboardSheetInfos, acquireStoryboardSheets } from '../core/video/storyboard.js';
import { selectTimelineVisuals, searchTimelineEvidence } from '../core/video/selection.js';
import { planScanChunks, scanVideoTimeline, mergeScanResults } from '../core/video/scanner.js';
import { buildBiliVideoIndex, queryBiliVideoIndex } from '../tools/bili/video-index.js';
import { extractBiliVideoClip } from '../tools/bili/video-clip.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const W = 16, H = 12;
const TEST_HOME = path.join(ROOT, 'data', '.test-tmp');
fs.mkdirSync(TEST_HOME, { recursive: true });
const tmpRoot = fs.mkdtempSync(path.join(TEST_HOME, 'video-timeline-'));
let passed = 0, failed = 0; const failures = [];
const tests = [];
function test(name, fn) { tests.push([name, fn]); }
async function runAll() { for (const [name, fn] of tests) { try { await fn(); passed += 1; process.stdout.write('PASS ' + name + '\n'); } catch (err) { failed += 1; failures.push({ name, error: err?.stack || String(err) }); process.stdout.write('FAIL ' + name + '\n' + String(err?.stack || err).split('\n').slice(0, 8).join('\n') + '\n'); } } process.stdout.write(`\nVIDEO_TIMELINE_TEST_RESULT passed=${passed} failed=${failed} total=${passed + failed}\n`); if (failed) { process.stdout.write('FAILURES ' + JSON.stringify(failures.map((f) => f.name)) + '\n'); process.exitCode = 1; } }
function near(a, b, eps = 1e-3) { assert.ok(Math.abs(Number(a) - Number(b)) <= eps, `expected ${a} ≈ ${b} (±${eps})`); }
function frame(r, g, b) { const p = new Uint8Array(W * H * 3); for (let i = 0; i < W * H; i += 1) { p[i * 3] = r; p[i * 3 + 1] = g; p[i * 3 + 2] = b; } return p; }
const BLACK = frame(0, 0, 0), WHITE = frame(255, 255, 255), RED = frame(255, 0, 0), BLUE = frame(0, 0, 255), GREEN = frame(0, 160, 0);
function framesFor(durationSec, fps, colorAt) { const out = []; const n = Math.round(durationSec * fps); for (let i = 0; i < n; i += 1) { const t = Math.round((i / fps) * 1e6) / 1e6; out.push({ timeSec: t, pixels: colorAt(t), width: W, height: H }); } return out; }
function tmp(name) { const dir = path.join(tmpRoot, name); fs.mkdirSync(dir, { recursive: true }); return dir; }
function fakePng(tag) { return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from(String(tag))]); }

test('intervals: union/overlap/gaps/dedup + timecode', async () => {
  const input = [{ startSec: 0, endSec: 2 }, { startSec: 1, endSec: 4.5 }, { startSec: 4.5, endSec: 6 }, { startSec: 9, endSec: 9.2 }, { startSec: 8.8, endSec: 10 }];
  const u = unionIntervals(input, { durationSec: 12 }); assert.deepEqual(u, [{ startSec: 0, endSec: 6 }, { startSec: 8.8, endSec: 10 }]);
  near(totalSeconds(input, { durationSec: 12 }), 7.2); assert.deepEqual(complementIntervals(u, 12), [{ startSec: 6, endSec: 8.8 }, { startSec: 10, endSec: 12 }]);
  assert.deepEqual(subtractIntervals([{ startSec: 0, endSec: 10 }], [{ startSec: 2, endSec: 5 }, { startSec: 4, endSec: 7 }]), [{ startSec: 0, endSec: 2 }, { startSec: 7, endSec: 10 }]);
  assert.equal(formatTimecode(0), '00:00.0'); assert.equal(formatTimecode(61.25, { decimals: 2 }), '01:01.25'); assert.equal(formatTimecode(3661.2), '01:01:01.2');
});

test('frame analyzer: 0.3s flash within 0.65s window is a flash, not a cut or gradual change', async () => {
  const seq = framesFor(4, 10, (t) => (t >= 2.0 - 1e-6 && t < 2.3 - 1e-6 ? WHITE : BLACK));
  const r = analyzeFrames(seq, { width: W, height: H, durationSec: 4 });
  const flashes = r.events.filter((e) => e.type === 'flash'); assert.equal(flashes.length, 1, JSON.stringify(r.events)); near(flashes[0].startSec, 2.0, 0.101); near(flashes[0].endSec, 2.3, 0.101); near(flashes[0].durationSec, 0.3, 0.101);
  assert.equal(r.events.filter((e) => e.type === 'cut' || e.type === 'slide-change').length, 0); assert.equal(r.events.filter((e) => e.type === 'gradual-change').length, 0, 'regression: flash peak used as gradual anchor must not create gradual-change');
  assert.ok(r.checkpoints.some((c) => c.reason === 'flash-start')); assert.ok(r.checkpoints.some((c) => c.reason === 'flash-return'));
});

test('frame analyzer: slides profile keeps sustained slide-change anchors', async () => {
  const seq = framesFor(6, 10, (t) => (t < 2 ? RED : (t < 3.2 ? BLUE : GREEN)));
  const r = analyzeFrames(seq, { width: W, height: H, durationSec: 6, profile: 'slides' });
  const slides = r.events.filter((e) => e.type === 'slide-change'); assert.equal(slides.length, 2, JSON.stringify(r.events)); near(slides[0].startSec, 2.0); near(slides[1].startSec, 3.2);
  assert.equal(r.events.filter((e) => e.type === 'flash').length, 0); assert.ok(r.checkpoints.some((c) => c.reason === 'scene-midpoint'));
});

test('frame analyzer: fast cuts (< flash window, distinct successive shots) are kept in order', async () => {
  const seq = framesFor(3, 10, (t) => (t < 1 ? BLACK : (t < 1.4 ? WHITE : (t < 1.8 ? RED : (t < 2.2 ? BLUE : GREEN)))));
  const r = analyzeFrames(seq, { width: W, height: H, durationSec: 3 });
  const cuts = r.events.filter((e) => e.type === 'cut'); assert.equal(cuts.length, 4, JSON.stringify(r.events));
  [1.0, 1.4, 1.8, 2.2].forEach((v, i) => near(cuts[i].startSec, v, 0.101)); assert.equal(r.events.filter((e) => e.type === 'flash').length, 0);
});

test('frame analyzer: long static video gets sparse checkpoints, no fake events', async () => {
  const seq = []; for (let t = 0; t <= 70; t += 5) seq.push({ timeSec: t, pixels: BLACK, width: W, height: H });
  const r = analyzeFrames(seq, { width: W, height: H, durationSec: 70 });
  assert.equal(r.events.length, 0); assert.equal(r.maxAdjacentDiff, 0); const stat = r.checkpoints.filter((c) => c.reason === 'long-static').map((c) => c.timeSec); assert.deepEqual(stat, [30, 60]); assert.ok(r.checkpoints.some((c) => c.reason === 'end'));
});

test('frame analyzer: VFR gap is flagged uncertain; duplicate timestamps are ignored', async () => {
  const seq = [{ timeSec: 0, pixels: BLACK ?? frame(0,0,0), width: W, height: H }, { timeSec: 0.04, pixels: BLACK, width: W, height: H }, { timeSec: 0.04, pixels: BLACK, width: W, height: H }, { timeSec: 0.08, pixels: BLACK, width: W, height: H }, { timeSec: 2.5, pixels: WHITE, width: W, height: H }, { timeSec: 2.52, pixels: WHITE, width: W, height: H }, { timeSec: 2.6, pixels: WHITE, width: W, height: H }, { timeSec: 3.0, pixels: WHITE, width: W, height: H }];
  const r = analyzeFrames(seq, { width: W, height: H, durationSec: 3 }); const cut = r.events.find((e) => e.type === 'cut');
  assert.ok(cut, JSON.stringify(r.events)); near(cut.startSec, 2.5); assert.equal(cut.uncertain, true); near(cut.gapBeforeSec, 2.42); assert.equal(r.duplicateFrames, 1);
});

test('frame analyzer: end easter egg pending cut is finalized to duration (not lost)', async () => {
  const seq = framesFor(4, 10, (t) => (t < 3.2 - 1e-6 ? BLACK : WHITE)); const r = analyzeFrames(seq, { width: W, height: H, durationSec: 4 });
  const cut = r.events.find((e) => e.type === 'cut'); assert.ok(cut, JSON.stringify(r.events)); near(cut.startSec, 3.2, 0.101); near(cut.endSec, 4.0, 0.001); assert.ok(r.checkpoints.some((c) => c.reason === 'end' && nearNum(c.timeSec, 3.9, 0.101)));
});
function nearNum(a, b, eps) { return Math.abs(a - b) <= eps; }


test('timeline evidence: axes separated, interval unions, gaps, failures dedupe, model pending vs seen', async () => {
  const dir = tmp('evidence'); const tl = createTimeline({ contentId: 'BV1TLTEST001', partId: 'cid-2', cid: '2', durationSec: 20, title: '合成证据轴', now: 1000 });
  setRemoteMetadata(tl, { durationSec: 20, title: '合成证据轴', cid: '2', aid: '1', now: 1000 });
  recordRemoteSubtitlesDeclaration(tl, { available: true, count: 3, lan: 'zh', now: 1000 }); recordSubtitles(tl, [{ startSec: 0, endSec: 4, text: 'hello alpha' }, { startSec: 4, endSec: 5, text: 'second line' }, { startSec: 4.5, endSec: 8, text: 'overlap third' }, { startSec: 2, endSec: 3, text: '   ' }], { origin: 'remote', lan: 'zh', now: 1000 });
  const speech = { ok: true, provider: 'fake-asr', model: 'tiny-test', segments: [{ startSec: 2, endSec: 7, text: 'beta spoken' }] }; assert.equal(recordSpeechEvidence(tl, speech, { now: 1100 }), 1); assert.equal(recordSpeechEvidence(tl, speech, { now: 1200 }), 0, 'same ASR evidence deduplicates');
  const ocrObj = { ok: true, status: 'ready', evidence: [{ source: 'ocr-local', provider: 'fake-ocr', timeSec: 9, startSec: 9, endSec: 10, text: 'gamma slide', frameId: 'kf_local_1', imageSha256: 'abc123' }] }; assert.equal(recordOcrEvidence(tl, ocrObj, { now: 1300 }), 1); assert.equal(recordOcrEvidence(tl, ocrObj, { now: 1400 }), 0);
  assert.equal(tl.ocr[0].engine, 'ocr-local'); assert.equal(tl.ocr[0].provider, 'fake-ocr'); assert.equal(tl.ocr[0].frameId, 'kf_local_1'); assert.equal(tl.ocr[0].origin, 'ocr'); assert.equal(tl.speech[0].origin, 'asr'); assert.equal(tl.speech[0].model, 'tiny-test');
  recordSilentEvidence(tl, [{ startSec: 12, endSec: 14 }, { startSec: 13, endSec: 15.5 }, { startSec: 19, endSec: 20 }], { reason: 'silence', noiseDb: -35, minSilenceSec: 0.5 }); assert.equal(tl.silent.length, 2);
  recordFailure(tl, { source: 'decode', chunkIndex: 0, startSec: 0, endSec: 10, code: 'decode_failed', error: 'first', now: 1500 }); const f2 = recordFailure(tl, { source: 'decode', chunkIndex: 0, startSec: 0, endSec: 10, code: 'decode_failed', error: 'second', now: 1600 }); assert.equal(tl.failures.length, 1, 'retry failure must update active record, not duplicate'); assert.equal(f2.attempts, 2); assert.equal(f2.error, 'second');
  const inp = recordModelInput(tl, { detailLevel: 'detailed', query: 'gamma', evidenceIds: [tl.ocr[0].id], sheets: [], keyframes: [], coverage: [{ startSec: 0, endSec: 4 }, { startSec: 3, endSec: 8 }], now: 1700 }); let s = summarizeTimeline(tl);
  assert.equal(s.localAvailable.subtitles, 3); assert.equal(s.localAvailable.speech, 1); assert.equal(s.localAvailable.ocr, 1); assert.equal(s.remoteDeclared.subtitles.count, 3); near(s.coverage.subtitles.seconds, 8); near(s.coverage.speech.seconds, 5); near(s.coverage.ocr.seconds, 1); near(s.coverage.silent.seconds, 4.5); near(s.coverage.decoded.seconds, 0); near(s.coverage.visual.seconds, 0, 1e-9); assert.equal(s.coverage.subtitles.intervals.length, 1); near(s.coverage.subtitles.ratio, 0.4); assert.ok(s.coverage.silent.gaps.some((g) => Math.abs(g.startSec - 15.5) < 1e-3 && Math.abs(g.endSec - 19) < 1e-3)); near(s.coverage.failed.seconds, 10);
  assert.equal(s.modelSeen.acks, 0); assert.equal(s.modelSeen.pendingInputs, 1); assert.equal(s.processing.visual.status, 'input_pending'); assert.equal(s.processing.visual.inputs, 1);
  recordModelSeen(tl, { inputId: inp.id, at: 1800 }); s = summarizeTimeline(tl); assert.equal(s.modelSeen.acks, 1); assert.equal(s.modelSeen.pendingInputs, 0); near(s.coverage.visual.seconds, 8); assert.equal(s.processing.visual.status, 'seen'); assert.ok(tl.modelInputs[0].seenAt); assert.equal(s.localAvailable.visualEvents, 0, 'model seen coverage is not a local visual event claim');
  assert.equal(resolveFailures(tl, (f) => f.source === 'decode', 1900), 1); near(summarizeTimeline(tl).coverage.failed.seconds, 0); assert.equal(recordFailure(tl, { source: 'decode', chunkIndex: 0, startSec: 0, endSec: 10, code: 'decode_failed', error: 'new failure after resolve', now: 2000 }).attempts, 1);
  const saved = saveTimeline(dir, tl); assert.equal(saved, timelineFilePath(dir, 'cid-2')); const re = loadTimeline(dir, 'cid-2'); assert.equal(re.partId, 'cid-2'); assert.equal(re.ocr.length, 1); assert.equal(loadTimeline(dir, 'not-there'), null); fs.writeFileSync(saved, '{broken'); assert.throws(() => loadTimeline(dir, 'cid-2'), (err) => err.code === 'timeline_corrupt');
  const other = createTimeline({ contentId: 'x', partId: 'different-part', durationSec: 5 }); fs.writeFileSync(timelineFilePath(dir, 'cid-2'), JSON.stringify(other)); assert.throws(() => loadTimeline(dir, 'cid-2'), (err) => err.code === 'timeline_part_mismatch');
});

test('timeline clip evidence: frames/speech appended without implying model seen; ASR failure visible', async () => {
  const tl = createTimeline({ contentId: 'BV1TLTEST001', partId: 'main', durationSec: 20, now: 1 });
  const r = recordClipEvidence(tl, { ok: true, frames: [{ approxSec: 1.5, bytes: 3, file: '/tmp/fake1.jpg' }, { approxSec: 4, bytes: 5, file: '/tmp/fake2.jpg' }], asr: { ok: true, text: 'clip word', provider: 'fake-clip', model: 'm' } }, { startSec: 1, endSec: 6, now: 3000 });
  assert.equal(r.points.length, 2); assert.equal(tl.evidencePoints.filter((p) => p.kind === 'clip-frame').length, 2); assert.equal(tl.clips.length, 1); assert.equal(tl.localAvailable.clips.length, 1); near(tl.speech[0].startSec, 1); near(tl.speech[0].endSec, 6); assert.equal(tl.modelSeen.length, 0); assert.equal(tl.modelInputs.length, 0);
  recordClipEvidence(tl, { ok: false, frames: [], asr: { ok: false, code: 'asr.no_key', error: 'focused failure' } }, { startSec: 8, endSec: 9, now: 4000 }); assert.equal(tl.failures.filter((f) => f.source === 'asr').length, 1); assert.equal(tl.failures.find((f) => f.source === 'asr').code, 'asr.no_key'); assert.equal(summarizeTimeline(tl).processing.speech.status, 'partial');
});


test('storyboard: >4 sheets paged sequentially, local bytes validated, reuse/tamper redownload', async () => {
  const dir = tmp('storyboard-ok'); const tl = createTimeline({ contentId: 'BV1TLTEST002', partId: 'p-1', durationSec: 20, now: 1000 });
  const meta = { images: Array.from({ length: 8 }, (_, i) => `https://example.invalid/sheet-${i}.jpg`), imgXLen: 2, imgYLen: 1, imgXSize: 160, imgYSize: 90, index: Array.from({ length: 16 }, (_, i) => i * 1.25) };
  const catalog = normalizeStoryboardCatalog(meta, 20, 1000); assert.equal(catalog.totalSheets, 8); assert.equal(catalog.perSheet, 2); assert.equal(catalog.declaredFrames, 16); assert.equal(catalog.timeSource, 'remote-index'); tl.remoteDeclared.storyboard = catalog;
  const calls = []; const progressCounts = []; let now = 2000;
  const fetchOk = async (url) => { calls.push(url); const i = Number(url.match(/sheet-(\d+)\.jpg/)[1]); return fakePng(`SHEET-${i}-` + 'x'.repeat(20 + i)); };
  const r = await acquireStoryboardSheets(tl, { baseDir: dir, fetchBufferFn: fetchOk, pageSize: 4, retries: 1, retryDelayMs: 0, nowFn: () => now, onProgress: (t) => { progressCounts.push(t.localAvailable.storyboard.length); } });
  assert.equal(r.complete, true); assert.equal(r.ok, true); assert.equal(r.downloaded, 8); assert.equal(r.attempted, 8); assert.equal(r.reused, 0); assert.equal(r.pages, 2, '8 sheets must page beyond legacy cap of 4'); assert.equal(r.failedSheets.length, 0); assert.equal(calls.length, 8); assert.deepEqual(calls, meta.images); assert.deepEqual(progressCounts, [1, 2, 3, 4, 5, 6, 7, 8]);
  assert.equal(tl.localAvailable.storyboard.length, 8); for (let i = 0; i < 8; i += 1) { const rec = tl.localAvailable.storyboard[i]; assert.equal(rec.sheetIndex, i); assert.equal(rec.file, `sheets/sheet-${i}.jpg`); assert.equal(rec.bytes, fs.statSync(path.join(timelineAssetDir(dir, 'p-1'), rec.file)).size); assert.equal(rec.frameCount, 2); assert.equal(rec.catalogHash, catalog.catalogHash); assert.equal(rec.startSec, i * 2.5); }
  let s = summarizeTimeline(tl); assert.equal(s.storyboard.localSheets, 8); assert.equal(s.storyboard.missingSheets.length, 0); assert.equal(s.localAvailable.storyboard.frames, 16); assert.equal(s.modelSeen.acks, 0); assert.equal(s.coverage.visual.seconds, 0); assert.equal(s.processing.storyboard.status, 'ready');
  let reuseCalls = 0; now = 3000; const r2 = await acquireStoryboardSheets(tl, { baseDir: dir, fetchBufferFn: async () => { reuseCalls += 1; throw new Error('must reuse cached sheets'); }, nowFn: () => now }); assert.equal(r2.complete, true); assert.equal(r2.reused, 8); assert.equal(r2.downloaded, 0); assert.equal(r2.attempted, 0); assert.equal(r2.pages, 0); assert.equal(reuseCalls, 0);
  const badFile = path.join(timelineAssetDir(dir, 'p-1'), 'sheets', 'sheet-2.jpg'); fs.writeFileSync(badFile, 'tampered-bytes'); let tamperCalls = 0; now = 4000;
  const r3 = await acquireStoryboardSheets(tl, { baseDir: dir, fetchBufferFn: async (url) => { tamperCalls += 1; assert.match(url, /sheet-2\.jpg$/); return fetchOk(url); }, nowFn: () => now });
  assert.equal(r3.complete, true); assert.equal(r3.downloaded, 1); assert.equal(r3.reused, 7); assert.equal(tamperCalls, 1); assert.equal(fs.readFileSync(badFile).subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47])), true); assert.equal(tl.localAvailable.storyboard.length, 8);
});

test('storyboard: failed page stays failed and visible; retry onProgress/resume only fills the missing sheet', async () => {
  const dir = tmp('storyboard-fail'); const tl = createTimeline({ contentId: 'BV1TLTEST002', partId: 'p-2', durationSec: 10, now: 1000 });
  const meta = { images: Array.from({ length: 5 }, (_, i) => `https://example.invalid/s-${i}.png`), imgXLen: 1, imgYLen: 1, imgXSize: 80, imgYSize: 60, index: [0, 2, 4, 6, 8] }; tl.remoteDeclared.storyboard = normalizeStoryboardCatalog(meta, 10, 1000);
  let now = 2000; let failCount = 0; const seen = []; let saveAt = 0;
  const flakyFetch = async (url) => { seen.push(url); if (url.endsWith('s-1.png')) { failCount += 1; throw new Error('synthetic fetch failed'); } return fakePng('OK-' + url); };
  const r = await acquireStoryboardSheets(tl, { baseDir: dir, fetchBufferFn: flakyFetch, pageSize: 2, retries: 1, retryDelayMs: 0, nowFn: () => now, onProgress: (t) => { saveAt += 1; saveTimeline(dir, t); } });
  assert.equal(r.complete, false); assert.equal(r.ok, false); assert.deepEqual(r.failedSheets, [1]); assert.equal(r.remaining, 1); assert.equal(r.attempted, 5); assert.equal(r.downloaded, 4); assert.equal(r.pages, 3); assert.equal(failCount, 2, 'one initial attempt plus one retry for the failed sheet'); assert.equal(tl.localAvailable.storyboard.length, 4); assert.deepEqual(tl.localAvailable.storyboard.map((x) => x.sheetIndex), [0, 2, 3, 4]); assert.equal(tl.failures.filter((f) => !f.resolvedAt && f.source === 'storyboard').length, 1); assert.equal(tl.failures.find((f) => f.source === 'storyboard').sheetIndex, 1); assert.equal(saveAt, 5);
  let s = summarizeTimeline(tl); assert.equal(s.processing.storyboard.status, 'partial'); assert.equal(s.coverage.failed.seconds > 0, true); assert.equal(s.activeFailures.length, 1); assert.equal(s.activeFailures[0].sheetIndex, 1); const reloaded = loadTimeline(dir, 'p-2'); assert.equal(reloaded.localAvailable.storyboard.length, 4);
  const again = []; now = 3000; const okFetch = async (url) => { again.push(url); return fakePng('RESUMED-' + url); };
  const r2 = await acquireStoryboardSheets(reloaded, { baseDir: dir, fetchBufferFn: okFetch, pageSize: 2, retries: 1, retryDelayMs: 0, nowFn: () => now, onProgress: (t) => saveTimeline(dir, t) });
  assert.equal(r2.complete, true); assert.equal(r2.downloaded, 1); assert.equal(r2.reused, 4); assert.equal(r2.attempted, 1); assert.equal(r2.pages, 1); assert.deepEqual(again, [meta.images[1]]); assert.deepEqual(reloaded.localAvailable.storyboard.map((x) => x.sheetIndex), [0, 1, 2, 3, 4]); assert.equal(reloaded.failures.find((f) => f.source === 'storyboard').resolvedAt, 3000); s = summarizeTimeline(reloaded); assert.equal(s.activeFailures.length, 0); assert.equal(s.processing.storyboard.status, 'ready');
});


// 注入扫描引擎：按 chunk 起止时间产出采样帧；不调用 ffmpeg、不访问网络。
function makeFakeScanEngine({ colorAt, baseFps = 10, onScan = null, onYield = null, silence = { ok: true, silent: [] } }) {
  const calls = []; const extractCalls = []; let detectCalls = 0;
  return {
    name: 'fake-engine', version: '1', calls, extractCalls, get detectCalls() { return detectCalls; },
    async *scanRange({ startSec, endSec, width, height, maxFps }) { const info = { callIndex: calls.length - 1, startSec, endSec }; calls.push({ startSec, endSec }); info.callIndex = calls.length - 1; if (onScan) { const r = await onScan(info); if (r === false) throw new Error('synthetic decode failure'); } const step = 1 / (maxFps || baseFps); const n = Math.ceil((endSec - startSec) / step - 1e-7); for (let i = 0; i < n; i += 1) { const t = Math.round((startSec + i * step) * 1e6) / 1e6; if (t >= endSec - 1e-6) break; const c = colorAt(t); const pixels = new Uint8Array(width * height * 3); for (let j = 0; j < width * height; j += 1) { pixels[j * 3] = c[0]; pixels[j * 3 + 1] = c[1]; pixels[j * 3 + 2] = c[2]; } if (onYield) onYield(t); yield { timeSec: t, pixels }; } },
    async extractKeyframe({ outPath }) { extractCalls.push(outPath); fs.mkdirSync(path.dirname(outPath), { recursive: true }); const buf = fakePng('KEYFRAME-' + extractCalls.length); fs.writeFileSync(outPath, buf); return { ok: true, bytes: buf.length }; },
    async detectSilence() { detectCalls += 1; return typeof silence === 'function' ? await silence() : silence; },
  };
}
function rgbAt(segments) { return (t) => { let c = [0, 0, 0]; for (const [from, to, color] of segments) if (t >= from - 1e-9 && t < to - 1e-9) c = color; return c; }; }

test('chunk scan: boundary flash in overlap is classified once (no false cut); >1 chunk union; keyframe budget; seen not implied', async () => {
  const dir = tmp('scan-boundary'); const tl = createTimeline({ contentId: 'BV1TLTEST002', partId: 'cid-9', durationSec: 12, now: 100 });
  // 0.2s white flash straddles the 4.8..5.0 sampling / chunk boundary [0,5] → [4,9].
  const engine = makeFakeScanEngine({ colorAt: rgbAt([[4.8, 5.0, [255, 255, 255]]]), silence: { ok: true, silent: [{ startSec: 1, endSec: 3 }, { startSec: 2, endSec: 4.5 }, { startSec: 10, endSec: 12 }] } });
  const r = await scanVideoTimeline(tl, { file: import.meta.filename, engine, baseDir: dir, chunkSec: 5, overlapSec: 1, sampleFps: 5, keyframes: true, maxKeyframes: 2, nowFn: () => 5000 });
  assert.equal(r.ok, true); assert.equal(r.complete, true); assert.equal(r.chunksTotal, 3); assert.equal(r.chunksDone, 3); near(r.coverageSec, 12); assert.deepEqual(engine.calls.map((c) => [c.startSec, c.endSec]), [[0, 5], [4, 9], [8, 12]], 'actual calls ' + JSON.stringify(engine.calls));
  const flashes = tl.visualEvents.filter((e) => e.type === 'flash'); assert.equal(flashes.length, 1, JSON.stringify(tl.visualEvents)); near(flashes[0].startSec, 4.8, 0.101); near(flashes[0].endSec, 5.0, 0.101); assert.equal(tl.visualEvents.filter((e) => e.type === 'cut').length, 0, 'pending tail cut from chunk 0 must not survive merge');
  const s = summarizeTimeline(tl); near(s.coverage.decoded.seconds, 12); assert.equal(s.coverage.decoded.intervals.length, 1); near(s.coverage.silent.seconds, 5.5); assert.equal(tl.silent.length, 2); assert.equal(s.processing.scan.status, 'complete'); assert.equal(s.processing.scan.chunksDone, 3); assert.ok(s.limits.temporal.downsampled); assert.equal(s.limits.temporal.sampleFps, 5);
  assert.equal(tl.localAvailable.keyframes.length, 2); assert.equal(engine.extractCalls.length, 2); assert.equal(r.keyframesAdded, 2); for (const k of tl.localAvailable.keyframes) { const full = path.join(timelineAssetDir(dir, 'cid-9'), k.file); assert.equal(fs.statSync(full).size, k.bytes); assert.equal(crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex'), k.sha256); } assert.equal(loadTimeline(dir, 'cid-9').localAvailable.keyframes.length, 2); assert.equal(engine.detectCalls, 1);
  const r2 = await scanVideoTimeline(tl, { file: import.meta.filename, engine, baseDir: dir, chunkSec: 5, overlapSec: 1, sampleFps: 5, keyframes: true, maxKeyframes: 2, nowFn: () => 6000 }); assert.equal(r2.processedThisRun, 0); assert.equal(r2.complete, true); assert.equal(engine.calls.length, 3); assert.equal(engine.detectCalls, 1, 'completed audio check not rerun'); assert.equal(tl.localAvailable.keyframes.length, 2, 'keyframe budget enforced across runs'); assert.equal(engine.extractCalls.length, 2);
  // detailed 优先用关键帧（预算内 2 张），只是 pending input；确认才进入 modelSeen 覆盖。
  const sel = selectTimelineVisuals(tl, { baseDir: dir, detailLevel: 'detailed', maxImages: 4, maxKeyframes: 2 }); assert.equal(sel.images.length, 2); assert.equal(sel.keyframes.length, 2); assert.ok(sel.images.every((x) => x.kind === 'keyframe')); assert.equal(sel.seen, false); assert.equal(sel.inputPending, true); assert.equal(tl.modelInputs.length, 1); assert.equal(tl.modelSeen.length, 0); near(summarizeTimeline(tl).coverage.visual.seconds, 0);
  recordModelSeen(tl, { inputId: sel.inputId, at: 7000 }); const s2 = summarizeTimeline(tl); assert.equal(s2.modelSeen.acks, 1); assert.ok(s2.coverage.visual.seconds > 0); assert.ok(s2.modelSeen.sheets.length === 0); const fast = selectTimelineVisuals(tl, { baseDir: dir, detailLevel: 'fast' }); assert.equal(fast.images.length, 0, 'fast never pulls detailed keyframes and no storyboard exists');
});

test('chunk scan: failed chunk is visible, retry budget used, resume skips done chunks and resolves failure', async () => {
  const dir = tmp('scan-retry'); const tl = createTimeline({ contentId: 'BV1TLTEST002', partId: 'cid-10', durationSec: 12, now: 100 }); let recover = false;
  const engine = makeFakeScanEngine({ colorAt: rgbAt([[2, 3, [0, 180, 0]], [9.5, 12, [255, 0, 0]]]), onScan: (info) => { if (info.startSec === 4 && !recover && info.callIndex <= 3) return false; return true; } });
  const r = await scanVideoTimeline(tl, { file: import.meta.filename, engine, baseDir: dir, chunkSec: 5, overlapSec: 1, sampleFps: 5, maxChunks: 2, retries: 1, keyframes: false, detectSilence: false, nowFn: () => 8000 });
  assert.equal(r.complete, false); assert.equal(r.ok, false); assert.equal(r.partial, true); assert.equal(r.processedThisRun, 2); assert.equal(r.failedThisRun, 1); assert.equal(r.chunksDone, 1); assert.equal(r.remainingChunks, 2); near(r.coverageSec, 5); assert.deepEqual(engine.calls.map((c) => [c.startSec, c.endSec]), [[0, 5], [4, 9], [4, 9]], 'actual retry calls ' + JSON.stringify(engine.calls));
  assert.equal(tl.scan.chunks[0].status, 'done'); assert.equal(tl.scan.chunks[1].status, 'failed'); assert.equal(tl.scan.chunks[1].attempts, 2); assert.equal(tl.scan.chunks[2].status, 'pending'); assert.equal(tl.failures.filter((f) => f.source === 'decode').length, 1, 'same failure retried twice is one active record'); const fail = tl.failures.find((f) => f.source === 'decode'); assert.equal(fail.chunkIndex, 1); assert.equal(fail.attempts, 2); assert.equal(fail.code, 'decode_failed'); near(fail.startSec, 4); near(fail.endSec, 9);
  let s = summarizeTimeline(tl); assert.equal(s.processing.scan.status, 'partial'); near(s.coverage.decoded.seconds, 5); assert.ok(s.coverage.failed.seconds >= 4.9); assert.equal(s.activeFailures.length, 1); const persisted = loadTimeline(dir, 'cid-10'); assert.equal(persisted.scan.chunks[1].status, 'failed'); assert.equal(persisted.failures.filter((f) => f.source === 'decode').length, 1);
  recover = true; const before = engine.calls.length; const r2 = await scanVideoTimeline(persisted, { file: import.meta.filename, engine, baseDir: dir, chunkSec: 5, overlapSec: 1, sampleFps: 5, retries: 0, keyframes: false, detectSilence: false, nowFn: () => 9000 });
  assert.equal(r2.complete, true); assert.equal(r2.ok, true); assert.equal(r2.processedThisRun, 2); assert.equal(r2.failedThisRun, 0); assert.equal(r2.chunksDone, 3); assert.equal(r2.remainingChunks, 0); near(r2.coverageSec, 12); assert.equal(engine.calls.length - before, 2, 'only failed chunk 1 and untouched chunk 2 execute'); assert.deepEqual(engine.calls.slice(before), [{ startSec: 4, endSec: 9 }, { startSec: 8, endSec: 12 }]);
  s = summarizeTimeline(persisted); assert.equal(s.activeFailures.length, 0); assert.equal(s.coverage.decoded.intervals.length, 1); assert.equal(persisted.failures.find((f) => f.source === 'decode').resolvedAt, 9000); assert.equal(s.processing.scan.status, 'complete'); assert.ok(s.localAvailable.visualEvents >= 1, 'real start/late cut evidence still present'); assert.equal(persisted.scan.chunks[1].attempts, 3);
  const r3 = await scanVideoTimeline(persisted, { file: import.meta.filename, engine, baseDir: dir, chunkSec: 5, overlapSec: 1, sampleFps: 5, keyframes: false, detectSilence: false, nowFn: () => 9500 }); assert.equal(r3.processedThisRun, 0); assert.equal(r3.complete, true); assert.equal(engine.calls.length, before + 2);
});

test('chunk scan: interruption during a chunk leaves it pending (no fake coverage), next run resumes to complete', async () => {
  const dir = tmp('scan-abort'); const tl = createTimeline({ contentId: 'BV1TLTEST002', partId: 'cid-11', durationSec: 8, now: 100 }); const ac = new AbortController(); let abortOnce = true; let curStart = -1;
  const eng = makeFakeScanEngine({ colorAt: rgbAt([[5.2, 8, [0, 0, 255]]]), onScan: (info) => { curStart = info.startSec; return true; }, onYield: () => { if (abortOnce && curStart === 2) ac.abort(); } });
  const r = await scanVideoTimeline(tl, { file: import.meta.filename, engine: eng, baseDir: dir, chunkSec: 3, overlapSec: 1, sampleFps: 5, keyframes: false, detectSilence: false, signal: ac.signal, nowFn: () => 10000 });
  assert.equal(r.stopped, true); assert.equal(r.complete, false); assert.equal(r.partial, true); assert.equal(r.chunksTotal, 4); assert.equal(r.chunksDone, 1); assert.equal(r.remainingChunks, 3); near(r.coverageSec, 3); assert.equal(r.processedThisRun, 2); assert.deepEqual(tl.scan.chunks.map((c) => c.status), ['done', 'pending', 'pending', 'pending']); assert.equal(tl.scan.chunks[1].attempts, 1); assert.equal(tl.failures.filter((f) => f.source === 'decode').length, 0, 'cancellation is not a decode failure'); near(summarizeTimeline(tl).coverage.decoded.seconds, 3); assert.equal(eng.calls.length, 2, 'abort calls ' + JSON.stringify(eng.calls) + ' status ' + JSON.stringify(tl.scan.chunks.map(c => [c.status,c.attempts])));
  abortOnce = false; const r2 = await scanVideoTimeline(tl, { file: import.meta.filename, engine: eng, baseDir: dir, chunkSec: 3, overlapSec: 1, sampleFps: 5, keyframes: false, detectSilence: false, nowFn: () => 11000 }); assert.equal(r2.complete, true); assert.equal(r2.processedThisRun, 3); assert.equal(r2.chunksDone, 4); near(r2.coverageSec, 8); assert.deepEqual(eng.calls.map((c) => c.startSec), [0, 2, 2, 4, 6]); assert.ok(tl.visualEvents.some((e) => e.type === 'cut' && e.startSec >= 5.2)); assert.equal(loadTimeline(dir, 'cid-11').scan.chunks.filter((c) => c.status === 'done').length, 4);
});

test('chunk scan: silent/no-audio handling does not fabricate silence; scanner params recognized', async () => {
  const dir = tmp('scan-silent'); const tl = createTimeline({ contentId: 'BV1TLTEST002', partId: 'cid-12', durationSec: 4, now: 100 }); let silenceResult = { ok: false, code: 'no_audio', error: '文件没有音轨' };
  const eng = makeFakeScanEngine({ colorAt: rgbAt([[2, 4, [200, 200, 0]]]), silence: () => silenceResult });
  const r = await scanVideoTimeline(tl, { file: import.meta.filename, engine: eng, baseDir: dir, chunkSec: 4, overlapSec: 0, sampleFps: 5, keyframes: false, nowFn: () => 12000 });
  assert.equal(r.complete, true); assert.equal(tl.scan.audio.status, 'no_audio'); assert.equal(tl.silent.length, 0); near(summarizeTimeline(tl).coverage.silent.seconds, 0); assert.equal(tl.failures.filter((f) => f.source === 'silence').length, 0); assert.ok(tl.visualEvents.length >= 1); assert.equal(eng.detectCalls, 1);
  const tl2 = createTimeline({ contentId: 'BV1TLTEST002', partId: 'cid-13', durationSec: 4, now: 100 }); silenceResult = { ok: false, code: 'ffprobe_missing', error: 'synthetic silence failure' }; const r2 = await scanVideoTimeline(tl2, { file: import.meta.filename, engine: eng, baseDir: dir, chunkSec: 4, overlapSec: 0, sampleFps: 5, keyframes: false, nowFn: () => 13000 }); assert.equal(r2.complete, true, 'visual scan still complete while audio detect failed'); assert.equal(tl2.scan.audio.status, 'failed'); const sf = tl2.failures.find((f) => f.source === 'silence'); assert.ok(sf); assert.equal(sf.code, 'ffprobe_missing'); assert.equal(tl2.silent.length, 0);
});


test('video_index/query/clip timeline switch: full storyboard pages, old fields untouched, pending→seen, clip evidence hooks', async () => {
  const biliDir = tmp('bili'); const bvid = 'BV1TLTEST001'; const view = { aid: 12345, cid: 98765, duration: 20, title: '离线合成索引', owner: { name: '测试' }, pic: 'https://example.invalid/cover.jpg' }; const subRes = { found: true, lan: 'zh', srtPath: '', body: [{ from: 1, to: 2, content: '开场介绍' }, { from: 8, to: 9, content: '第二段讲解' }] };
  const times = Array.from({ length: 24 }, (_, i) => Math.round((i * 20 / 24) * 1000) / 1000); const shot = { data: { image: Array.from({ length: 6 }, (_, i) => `https://example.invalid/sheet-${i}.jpg`), img_x_len: 2, img_y_len: 2, img_x_size: 160, img_y_size: 90, index: times } };
  let viewCalls = 0, subCalls = 0, shotCalls = 0; const bufCalls = []; const fetchViewFn = async () => { viewCalls += 1; return view; }; const fetchSubsFn = async () => { subCalls += 1; return subRes; }; const biliGetFn = async () => { shotCalls += 1; return shot; }; const fetchBufferFn = async (url) => { bufCalls.push(url); const i = Number(url.match(/sheet-(\d+)\.jpg/)[1]); return { buffer: fakePng('FIXTURE-SHEET-' + i) }; };
  const built = await buildBiliVideoIndex({ bvid, biliDir, timeline: true, fetchViewFn, fetchSubsFn, biliGetFn, fetchBufferFn, timelineOptions: { pageSize: 2, retries: 0 }, timelineNowFn: () => 50000 });
  assert.equal(built.ok, true); assert.equal(built.reused, false); assert.equal(built.capabilities.metadata, 'ready'); assert.equal(built.capabilities.subtitles, 'ready'); assert.equal(built.capabilities.storyboard, 'ready'); assert.equal(built.counts.utterances, 2); assert.equal(built.counts.storyboardSheets, 4, 'legacy manifest still keeps first at most four sheets');
  assert.ok(built.timeline, 'timeline summary present only when enabled'); assert.equal(built.timeline.contentId, bvid); assert.equal(built.timeline.partId, 'cid-98765'); assert.equal(built.timeline.storyboard.declaredSheets, 6); assert.equal(built.timeline.storyboard.localSheets, 6); assert.equal(built.timeline.remoteDeclared.storyboard.declaredFrames, 24); assert.equal(built.timeline.localAvailable.storyboard.frames, 24); assert.equal(built.timeline.localAvailable.subtitles, 2); assert.equal(built.timeline.acquisition.downloaded, 2); assert.equal(built.timeline.acquisition.reusedSheets, 4); assert.equal(built.timeline.acquisition.complete, true); assert.equal(built.timeline.modelSeen.acks, 0); near(built.timeline.coverage.visual.seconds, 0);
  assert.equal(viewCalls, 1); assert.equal(subCalls, 1); assert.equal(shotCalls, 1); assert.equal(bufCalls.length, 6); const indexDir = path.join(biliDir, 'video-index', bvid); const tlPath = timelineFilePath(indexDir, 'cid-98765'); assert.ok(fs.existsSync(tlPath)); const tlDisk = loadTimeline(indexDir, 'cid-98765'); assert.equal(tlDisk.localAvailable.storyboard.length, 6); assert.equal(tlDisk.remoteDeclared.storyboard.totalSheets, 6); assert.equal(tlDisk.visualEvents.length, 0); assert.equal(fs.existsSync(path.join(indexDir, 'timeline-cid-98765', 'sheets', 'sheet-5.jpg')), true);
  const noFetch = async () => { throw new Error('cached timeline must not refetch'); }; const reused = await buildBiliVideoIndex({ bvid, biliDir, timeline: true, fetchViewFn: noFetch, fetchSubsFn: noFetch, biliGetFn: noFetch, fetchBufferFn: noFetch, timelineNowFn: () => 51000 }); assert.equal(reused.reused, true); assert.equal(reused.timeline.reused, true); assert.equal(reused.timeline.acquisition.attempted, 0); assert.equal(reused.timeline.storyboard.localSheets, 6); assert.equal(viewCalls, 1); assert.equal(subCalls, 1); assert.equal(shotCalls, 1); assert.equal(bufCalls.length, 6);
  const oldQ = queryBiliVideoIndex({ bvid, biliDir, query: '画面', atSec: 18, mode: 'visual', limit: 3 }); assert.equal(oldQ.ok, true); assert.equal('timeline' in oldQ, false, 'default query shape unchanged'); assert.equal(oldQ.capabilities.storyboard, 'ready'); assert.equal(oldQ.visualFrames[0].sheetIndex, 3, 'legacy lookup unchanged (clamped to its four local sheets)'); assert.equal(oldQ.__visionImages.length, 1);
  const q1 = queryBiliVideoIndex({ bvid, biliDir, query: '画面', atSec: 18, mode: 'visual', limit: 3, timeline: true, detailLevel: 'fast' }); assert.equal(q1.timeline.available, true); assert.equal(q1.timeline.inputId !== null, true); assert.equal(q1.timeline.selection.images, 2); assert.ok(q1.timeline.selection.sheets.some((s) => s.sheetIndex === 5), JSON.stringify(q1.timeline.selection.sheets)); assert.ok(q1.__visionImages.some((im) => im.kind === 'storyboard' && im.sheetIndex === 5)); assert.ok(q1.__visionImages.length <= 2, 'fast mode image budget'); assert.ok(q1.visualFrames.every((v) => v.source === 'timeline-storyboard')); assert.equal(q1.timeline.seen, false); assert.equal(q1.timeline.modelSeen.acks, 0); assert.equal(q1.timeline.modelSeen.pendingInputs, 1); near(q1.timeline.coverage.visual.seconds, 0); assert.equal(q1.timeline.cost.known, false); assert.equal(q1.timeline.selection.keyframes.length, 0);
  const afterQ = loadTimeline(indexDir, 'cid-98765'); assert.equal(afterQ.modelInputs.length, 1); assert.equal(afterQ.modelSeen.length, 0); recordModelSeen(afterQ, { inputId: q1.timeline.inputId, at: 52000 }); saveTimeline(indexDir, afterQ);
  const q2 = queryBiliVideoIndex({ bvid, biliDir, query: '开场介绍', mode: 'text', limit: 3, timeline: true }); assert.equal(q2.ok, true); assert.ok(q2.hits.length >= 1); assert.ok(q2.hits.some((h) => String(h.text).includes('开场介绍'))); assert.equal(q2.timeline.selection, null); assert.ok(q2.timeline.inputId); assert.equal(q2.timeline.seen, false); assert.equal(q2.timeline.modelSeen.acks, 1, 'explicit acknowledge persisted'); assert.equal(q2.timeline.modelSeen.pendingInputs, 1, 'text query pending input is separate from previous seen ack'); assert.ok(q2.timeline.coverage.visual.seconds > 0); assert.ok(q2.timeline.localAvailable.subtitles, 'local evidence remains intact');
  const clip = await extractBiliVideoClip({ bvid, biliDir, startSec: 2, durationSec: 4, withFrames: true, withAudio: true, withAsr: true, maxFrames: 2, cfg: { audio: { asr: { baseUrl: 'https://offline.invalid', apiKey: 'test-placeholder-not-a-key', language: 'zh' } } }, timeline: true, fetchViewFn: async () => view, fetchPlayStreamsFn: async () => ({ videoUrl: 'https://offline.invalid/video.mp4', audioUrl: 'https://offline.invalid/audio.m4s' }), fetchSubsFn: async () => subRes, ffmpegExec: async (_bin, args) => { const pat = args[args.length - 1]; const aidx = args.indexOf('-an'); if (aidx >= 0) { for (let i = 1; i <= 2; i += 1) { const file = pat.replace('%02d', String(i).padStart(2, '0')); fs.writeFileSync(file, fakePng('CLIP-FRAME-' + i)); } } else { fs.writeFileSync(pat, Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(120, 7)])); } return { stdout: '', stderr: '' }; }, analyzeEventsFn: async () => ({ ok: true, events: [{ type: 'clap', timeSec: 1 }], provider: 'fake-audio-events' }), transcribeFn: async () => ({ ok: true, text: '局部口播测试', provider: 'fake-asr', model: 'tiny' }) });
  assert.equal(clip.ok, true); assert.equal(clip.framesCount, 2); assert.deepEqual(clip.frames.map((f) => f.index), [1, 2]); assert.equal(clip.frames[0].approxSec, 3); assert.equal(clip.audioEvents.ok, true); assert.equal(clip.asr.ok, true); assert.equal(clip.subtitles.length, 2); assert.equal(clip.__visionImages.length, 2); assert.equal(clip.timeline.available, true); assert.equal(clip.timeline.clipRecorded.frames, 2); assert.equal(clip.timeline.clipRecorded.asr, true); assert.equal(clip.timeline.clipRecorded.startSec, 2); assert.equal(clip.timeline.clipRecorded.endSec, 6); assert.equal(clip.timeline.localAvailable.speech, 1); assert.equal(clip.timeline.localAvailable.subtitles, 2, 'clip subtitle strings must not overwrite remote subtitle rows'); near(clip.timeline.coverage.speech.seconds, 4); assert.equal(clip.timeline.modelSeen.acks, 1);
  const finalTl = loadTimeline(indexDir, 'cid-98765'); assert.equal(finalTl.clips.length, 1); assert.equal(finalTl.localAvailable.clips.length, 1); assert.equal(finalTl.evidencePoints.filter((p) => p.kind === 'clip-frame').length, 2); assert.equal(finalTl.speech[0].origin, 'asr'); assert.equal(finalTl.speech[0].text, '局部口播测试'); near(finalTl.speech[0].startSec, 2); near(finalTl.speech[0].endSec, 6); assert.equal(finalTl.processing.audioEvents.ok, true); assert.equal(finalTl.subtitles.length, 2); assert.equal(finalTl.modelSeen.length, 1);
});

test('model input audit metadata: image digests only, unknown cost stays unknown, caller ack may attach ledger-backed cost; OCR hook preserves 2B frameHash/provider/model', async () => {
  const dir = tmp('audit-meta'); const tl = createTimeline({ contentId: 'audit-1', partId: 'cid-a1', durationSec: 10, now: 100 });
  const added = recordOcrEvidence(tl, { ok: true, status: 'ready', evidence: [{ source: 'ocr', provider: 'local-ocr', engine: 'fake-engine', model: 'ocr-model-v1', frameId: 'fr1', frameHash: 'hash-from-2b', timeSec: 2, startSec: 2, endSec: 3, text: '屏幕文字' }] }, { now: 110 });
  assert.equal(added, 1); assert.equal(tl.ocr[0].imageSha256, 'hash-from-2b'); assert.equal(tl.ocr[0].model, 'ocr-model-v1'); assert.equal(tl.ocr[0].provider, 'local-ocr'); assert.equal(tl.ocr[0].frameId, 'fr1');
  const inp = recordModelInput(tl, { detailLevel: 'detailed', query: 'q', sheets: [], keyframes: ['kf1'], images: [{ kind: 'keyframe', id: 'kf1', timeSec: 2, mime: 'image/jpeg', bytes: 3, sha256: 'abc', base64: 'MUST_NOT_BE_STORED' }], coverage: [{ startSec: 1.5, endSec: 2.5 }], cache: { localIndexRead: true, paidModelCalls: 0, remoteFetches: 0 }, now: 120 });
  assert.equal(inp.cost.known, false); assert.equal(inp.cost.currency, null); assert.ok(inp.cost.note.length > 5); assert.equal(inp.images.length, 1); assert.equal(inp.images[0].sha256, 'abc'); assert.equal('base64' in inp.images[0], false); assert.equal(inp.cache.paidModelCalls, 0); assert.equal(inp.cache.localIndexRead, true);
  const seen = recordModelSeen(tl, { inputId: inp.id, cost: { known: true, amountCny: 0.012, ledgerRef: 'usage-ledger:test-row' }, at: 130 }); assert.equal(seen.cost.known, true); assert.equal(seen.cost.amountCny, 0.012); assert.equal(seen.cost.ledgerRef, 'usage-ledger:test-row'); assert.equal(seen.images[0].sha256, 'abc'); assert.equal(inp.seenAt, 130); near(summarizeTimeline(tl).coverage.visual.seconds, 1);
  const inp2 = recordModelInput(tl, { detailLevel: 'fast', images: [], coverage: [], now: 140 }); assert.equal(inp2.cost.known, false); assert.equal(inp2.images.length, 0); const seen2 = recordModelSeen(tl, { inputId: inp2.id, at: 150 }); assert.equal(seen2.cost, undefined, 'no fabricated cost on acknowledgement without a priced ledger row'); assert.equal(seen2.images.length, 0);
  const ocrFile = timelineFilePath(dir, 'cid-a1'); saveTimeline(dir, tl); assert.ok(fs.existsSync(ocrFile)); const loaded = loadTimeline(dir, 'cid-a1'); assert.equal(loaded.ocr[0].imageSha256, 'hash-from-2b'); assert.equal(loaded.modelInputs[0].cost.known, false); assert.equal(loaded.modelSeen[0].cost.known, true);
});

await runAll();
try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
