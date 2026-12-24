#!/usr/bin/env node
// Self-test for scripts/benchmark-media-models.mjs. ALL model responses here come
// from in-process stub HTTP servers or handcrafted fixtures. This is NOT a real
// model measurement and its output must never be used as an accuracy/RTF result.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  normalizeForScoring, scoreCer, scoreCritical, evaluateBoundaryProbes, scoreOcrEvents,
  buildBenchmarkCacheIdentity, modelFingerprint, planAudioChunks, runAsrAgainstService,
  runOcrAgainstService, summarizeAsrResult, summarizeOcrResult, summarizeAsrSamples, summarizeOcrSamples, assertLoopbackUrl, createResourceSampler, summarizeResourceSamples
} from './benchmark-media-models.mjs';

const SCRIPT = fileURLToPath(new URL('./benchmark-media-models.mjs', import.meta.url));
let passed = 0; let failed = 0; const failures = [];
async function test(name, fn) { try { await fn(); passed += 1; process.stdout.write('PASS ' + name + '\n'); } catch (e) { failed += 1; failures.push(name + ': ' + (e && e.stack || e)); process.stdout.write('FAIL ' + name + '\n'); } }

function makeWav(seconds = 60, rate = 16000) {
  const dataLen = seconds * rate * 2; const buf = Buffer.alloc(44 + dataLen);
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + dataLen, 4); buf.write('WAVE', 8); buf.write('fmt ', 12); buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22); buf.writeUInt32LE(rate, 24); buf.writeUInt32LE(rate * 2, 28); buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34); buf.write('data', 36); buf.writeUInt32LE(dataLen, 40);
  return buf;
}
const PNG_1X1 = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9ZQmcAAAAASUVORK5CYII=', 'base64');
async function listen(handler) {
  const srv = http.createServer(async (req, res) => {
    try { const chunks = []; for await (const c of req) chunks.push(c); const body = Buffer.concat(chunks).toString('utf8'); const json = body ? JSON.parse(body) : {}; handler(req, res, json); }
    catch (e) { res.statusCode = 400; res.end(JSON.stringify({ ok: false, error: String(e.message || e) })); }
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  return { srv, url: 'http://127.0.0.1:' + srv.address().port };
}
function sendJson(res, obj) { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(obj)); }

await test('unannotated pilots contribute time but never count as silence or OCR negatives', () => {
  const clip = { split: 'real_unannotated', durationSec: 10, asr: { reference: '' }, ocrEvents: [] };
  const result = { text: '有声音', elapsedMs: 1000, evidence: [{ timeSec: 1, text: '字幕' }] };
  const a = summarizeAsrResult(clip, result);
  assert.equal(a.cer.edits, null);
  assert.equal(summarizeAsrSamples([a]).silence.samples, 0);
  assert.equal(summarizeAsrSamples([a]).rtf, 0.1);
  const o = summarizeOcrResult({ ...clip, split: 'real_pilot' }, result);
  assert.equal(o.precision, null);
  assert.equal(summarizeOcrSamples([o]).precision, null);
  const negative = summarizeAsrResult({ ...clip, annotated: true }, result);
  assert.equal(summarizeAsrSamples([a, negative]).silence.nonEmptyHypotheses, 1);
  const blank = summarizeOcrResult({ ...clip, annotated: true }, result);
  assert.equal(summarizeOcrSamples([blank, o]).precision, 0);
});

await test('scoring normalization keeps negation/numbers and computes CER edits', () => {
  assert.equal(normalizeForScoring(' 不是 399 元！今天下雨。 '), '不是399元今天下雨');
  assert.equal(normalizeForScoring('ABC，x y 3.14%'), 'abcxy3.14%');
  assert.equal(scoreCer('不是399元，今天下雨。', '不是 399 元 今天 下雨').cer, 0);
  const s = scoreCer('不是399元', '是399元');
  assert.equal(s.referenceChars, 6); assert.equal(s.edits, 1); assert.equal(s.S + s.D + s.I, 1); assert.equal(s.cer, 1 / 6);
  assert.equal(scoreCritical(['不是', '399'], '是399元').hits, 1);
  assert.equal(scoreCritical(['不是', '399'], '不是 399 元').recall, 1);
});

await test('ASR boundary probes detect absolute timing and extra duplicate occurrences', () => {
  const segs = [{ startSec: 23.4, endSec: 24.9, text: '这 是 边界' }];
  const p = evaluateBoundaryProbes([{ text: '这是边界', startSec: 23.4, endSec: 24.9 }], segs);
  assert.equal(p.hit, 1); assert.equal(p.missed, 0); assert.equal(p.extraOccurrenceTotal, 0);
  const p2 = evaluateBoundaryProbes([{ text: '这是边界', startSec: 23.4, endSec: 24.9 }], [...segs, { startSec: 25, endSec: 26, text: '这是边界' }]);
  assert.equal(p2.hit, 1); assert.equal(p2.extraOccurrenceTotal, 1);
  assert.deepEqual(planAudioChunks(60, { chunkSec: 24, overlapSec: 1 }).map((c) => [c.startSec, c.endSec]), [[0, 24], [23, 47], [46, 60]]);
});

await test('OCR scoring separates no-frame coverage from recognition errors and enforces one-to-one', () => {
  const events = [{ startSec: 0.5, endSec: 2.0, text: '第3章' }, { startSec: 2.0, endSec: 2.8, text: '不是399元' }, { startSec: 3.0, endSec: 4.0, text: '结束' }];
  const ev = [{ timeSec: 1.0, startSec: 1.0, endSec: 1.0, text: '第3章', confidence: 0.96 }, { timeSec: 2.2, startSec: 2.2, endSec: 2.2, text: '不是 399 元', confidence: 0.9 }];
  const frames = [{ timeSec: 1.0 }, { timeSec: 2.2 }];
  const s = scoreOcrEvents(events, ev, frames);
  assert.equal(s.events, 3); assert.equal(s.matched, 2); assert.equal(s.recall, 2 / 3); assert.equal(s.precision, 1);
  assert.equal(s.shortEvents, 2); assert.equal(s.shortMatched, 1); assert.equal(s.shortRecall, 0.5);
  assert.equal(s.frameCoverage.eventsCovered, 2); assert.equal(s.frameCoverage.notCaptured, 1);
  assert.equal(s.recognition.capturedButMissed, 0); assert.equal(s.recognition.extraPredictions, 0);
  const wrong = scoreOcrEvents(events, [ev[0], { ...ev[1], text: '其他文字' }], frames);
  assert.equal(wrong.matched, 1); assert.equal(wrong.recognition.capturedButMissed, 1);
  const dup = scoreOcrEvents(events, [ev[0], { ...ev[0], timeSec: 1.1 }], frames);
  assert.equal(dup.matched, 1); assert.equal(dup.recognition.extraPredictions, 1); assert.equal(dup.precision, 0.5);
  const uncovered = scoreOcrEvents([{ startSec: 4, endSec: 5, text: 'never' }], [], [{ timeSec: 1 }]);
  assert.equal(uncovered.frameCoverage.notCaptured, 1); assert.equal(uncovered.recall, 0);
});

await test('benchmark cache identity changes with model/dictionary/quantization/VAD/chunk settings', () => {
  const base = { id: 'A', kind: 'asr', runtime: { engine: 'sherpa-onnx', engineVersion: '2.0.4', vad: { enabled: true, sha256: 'v1' } }, model: { id: 'sensevoice', revision: 'r1', quantization: 'int8' }, assets: [{ role: 'weights', path: 'a.onnx', sha256: 'aaa' }, { role: 'tokens', path: 'tokens.txt', sha256: 'bbb' }] };
  const clip = { id: 'c1', contentVersion: 'content1', asr: { language: 'zh' } };
  const a = buildBenchmarkCacheIdentity(base, clip, { kind: 'asr', roleId: 'benchmark', chunkSec: 24, overlapSec: 1 });
  const b = JSON.parse(JSON.stringify(base)); b.model.revision = 'r2';
  const bId = buildBenchmarkCacheIdentity(b, clip, { kind: 'asr', roleId: 'benchmark', chunkSec: 24, overlapSec: 1 });
  assert.notEqual(JSON.stringify(a), JSON.stringify(bId));
  const c = JSON.parse(JSON.stringify(base)); c.assets[1].sha256 = 'changed-dict';
  assert.notEqual(JSON.stringify(a), JSON.stringify(buildBenchmarkCacheIdentity(c, clip, { kind: 'asr', roleId: 'benchmark', chunkSec: 24, overlapSec: 1 })));
  assert.notEqual(JSON.stringify(a), JSON.stringify(buildBenchmarkCacheIdentity(base, clip, { kind: 'asr', roleId: 'benchmark', chunkSec: 24, overlapSec: 0 })));
  assert.equal(a.algorithm.startsWith('benchmark-'), true);
  assert.equal(JSON.stringify(modelFingerprint(base)).includes('v1'), true);
  const pub = buildBenchmarkCacheIdentity(base, clip, { kind: 'asr', scope: 'public', chunkSec: 24, overlapSec: 1 });
  assert.equal('roleId' in pub, false);
  assert.throws(() => assertLoopbackUrl('http://192.168.1.5:18861'), /loopback_required/);
});

let tmpRoot = null;
await test('stub ASR round-trip: real FFmpeg chunking maps 23.4-24.9, bypasses cache after model switch', async () => {
  tmpRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'stellar-bench-selftest-'));
  const wavPath = path.join(tmpRoot, 'synthetic-60s.wav'); await fsp.writeFile(wavPath, makeWav(60));
  let currentModel = 'A'; const calls = [];
  const { srv, url } = await listen((req, res, json) => {
    if (req.url !== '/transcribe') { res.statusCode = 404; res.end(); return; }
    calls.push({ chunk: json.chunk, hasWavBase64: typeof json.audioBase64 === 'string' && json.audioBase64.length > 44, format: json.format, language: json.language });
    const idx = json.chunk.index;
    const segs = idx === 0 ? [{ startSec: 0.4, endSec: 1.9, text: '第一块内容' }] : idx === 1 ? [{ startSec: 0.4, endSec: 1.9, text: currentModel === 'A' ? '边界台词甲' : '边界台词乙' }] : [{ startSec: 0.4, endSec: 1.9, text: '末块内容' }];
    sendJson(res, { ok: true, provider: 'stub-local', model: 'stub-' + currentModel, text: '', segments: segs });
  });
  try {
    const base = { id: 'A', kind: 'asr', runtime: { engine: 'stub', engineVersion: '1' }, model: { id: 'stub-A', revision: 'r1', quantization: 'int8' }, assets: [{ role: 'weights', path: 'stub', sha256: 'aaaa' }] };
    const candB = { ...base, id: 'B', model: { id: 'stub-B', revision: 'r1', quantization: 'int8' }, assets: [{ role: 'weights', path: 'stub', sha256: 'bbbb' }] };
    const clip = { id: 'synthetic-boundary-60s', split: 'tuning', durationSec: 60, audioPath: 'synthetic-60s.wav', contentVersion: 'cv-stub-1', asr: { language: 'zh', reference: '第一块内容边界台词甲末块内容', boundaryProbes: [{ text: '边界台词甲', startSec: 23.4, endSec: 24.9 }] } };
    const cacheDir = path.join(tmpRoot, 'cache'); const { MediaCache } = await import('../core/media/media-cache.js');
    const cache = new MediaCache({ cacheDir, sharedPublicDir: path.join(cacheDir, '_shared-public'), roleId: 'benchmark' });
    const idA = buildBenchmarkCacheIdentity(base, clip, { kind: 'asr', roleId: 'benchmark', contentVersion: clip.contentVersion, chunkSec: 24, overlapSec: 1 });
    const r1 = await runAsrAgainstService({ candidate: base, serviceUrl: url, clip, datasetDir: tmpRoot, threads: 2, cache, cacheIdentity: idA });
    assert.equal(r1.ok, true); assert.equal(r1.stats.chunkCount, 3); assert.equal(r1.stats.asrCalls, 3); assert.equal(r1.stats.cacheHits, 0);
    assert.deepEqual(calls.map((c) => [c.chunk.startSec, c.chunk.endSec]), [[0, 24], [23, 47], [46, 60]]);
    assert.equal(calls.every((c) => c.format === 'wav' && c.language === 'zh' && c.hasWavBase64), true);
    assert.ok(Math.abs(r1.segments[1].startSec - 23.4) < 1e-9); assert.ok(Math.abs(r1.segments[1].endSec - 24.9) < 1e-9);
    const probe = evaluateBoundaryProbes(clip.asr.boundaryProbes, r1.segments); assert.equal(probe.hit, 1); assert.equal(probe.extraOccurrenceTotal, 0);
    const sum1 = summarizeAsrSamples([{ elapsedMs: r1.elapsedMs, cer: scoreCer(clip.asr.reference, r1.text), critical: scoreCritical(['边界台词甲'], r1.text), boundaryProbes: probe }]);
    assert.equal(sum1.cer, 0); assert.equal(sum1.importantWordRecall, 1);
    const silenceSample = { elapsedMs: 10, durationSec: 30, cer: scoreCer('', '我'), critical: { total: 0, hits: 0 }, boundaryProbes: { total: 0, hit: 0, extraOccurrenceTotal: 0 } };
    const sumMix = summarizeAsrSamples([{ elapsedMs: r1.elapsedMs, durationSec: clip.durationSec, cer: scoreCer(clip.asr.reference, r1.text), critical: scoreCritical(['边界台词甲'], r1.text), boundaryProbes: probe }, silenceSample]);
    assert.equal(sumMix.cer, 0, 'silence insertion must not inflate speech CER numerator/denominator');
    assert.equal(sumMix.cerEdits, 0); assert.equal(sumMix.cerReferenceChars, sum1.cerReferenceChars); assert.ok(sumMix.cerReferenceChars > 0); assert.equal(sumMix.speechSamples, 1);
    assert.equal(sumMix.silence.samples, 1); assert.equal(sumMix.silence.nonEmptyHypotheses, 1); assert.equal(sumMix.silence.hypothesisChars, 1);
    const silentOnly = summarizeAsrSamples([silenceSample]); assert.equal(silentOnly.cer, null); assert.equal(silentOnly.silence.nonEmptyHypotheses, 1);
    const callCount1 = calls.length;
    const r2 = await runAsrAgainstService({ candidate: base, serviceUrl: url, clip, datasetDir: tmpRoot, threads: 2, cache, cacheIdentity: idA });
    assert.equal(r2.stats.asrCalls, 0); assert.equal(r2.stats.cacheHits, 3); assert.equal(calls.length, callCount1); assert.equal(r2.text, r1.text);
    currentModel = 'B'; const idB = buildBenchmarkCacheIdentity(candB, clip, { kind: 'asr', roleId: 'benchmark', contentVersion: clip.contentVersion, chunkSec: 24, overlapSec: 1 });
    assert.notEqual(idA.algorithm + JSON.stringify(idA.params), idB.algorithm + JSON.stringify(idB.params));
    const r3 = await runAsrAgainstService({ candidate: candB, serviceUrl: url, clip, datasetDir: tmpRoot, threads: 2, cache, cacheIdentity: idB });
    assert.equal(r3.stats.asrCalls, 3); assert.equal(r3.stats.cacheHits, 0); assert.equal(calls.length, callCount1 + 3); assert.match(r3.text, /边界台词乙/);
    assert.equal(evaluateBoundaryProbes(clip.asr.boundaryProbes, r3.segments).hit, 0, 'candidate B output must replace A output, not read A cache');
    const r4 = await runAsrAgainstService({ candidate: candB, serviceUrl: url, clip, datasetDir: tmpRoot, threads: 2, cache: null, cacheIdentity: idB });
    assert.equal(r4.stats.asrCalls, 3); assert.equal(r4.stats.cacheHits, 0);
  } finally { await new Promise((r) => srv.close(r)); }
});

await test('stub OCR round-trip: real frame hooks, evidence scores and per-model cache isolation', async () => {
  const img1 = path.join(tmpRoot, 'f1.png'); const img2 = path.join(tmpRoot, 'f2.png'); await fsp.writeFile(img1, PNG_1X1); await fsp.writeFile(img2, Buffer.concat([PNG_1X1, Buffer.from('second-frame')]));
  let currentModel = 'A'; const calls = [];
  const { srv, url } = await listen((req, res, json) => {
    if (req.url !== '/ocr') { res.statusCode = 404; res.end(); return; }
    calls.push({ frameId: json.frame.frameId, timeSec: json.frame.timeSec, hasBase64: typeof json.imageBase64 === 'string' && json.imageBase64.length > 8, hasSha: typeof json.imageSha256 === 'string' });
    const text = json.frame.frameId === 'f1' ? '第3章' : (currentModel === 'A' ? '不是399元' : '其他文字');
    sendJson(res, { ok: true, provider: 'stub-local', model: 'stub-ocr-' + currentModel, text, confidence: 0.96 });
  });
  try {
    const candA = { id: 'O1', kind: 'ocr', runtime: { engine: 'stub', engineVersion: '1' }, model: { id: 'stub-ocr-A', revision: 'r1', quantization: 'int8' }, assets: [{ role: 'weights', path: 'stub', sha256: 'cccc' }] };
    const candB = { ...candA, model: { ...candA.model, id: 'stub-ocr-B' } };
    const clip = { id: 'synthetic-ocr', split: 'tuning', contentVersion: 'ocr-cv-1', ocrFrames: [{ frameId: 'f1', timeSec: 1.0, imagePath: 'f1.png' }, { frameId: 'f2', timeSec: 2.2, imagePath: 'f2.png' }], ocrEvents: [{ startSec: 0.5, endSec: 2.0, text: '第3章' }, { startSec: 2.0, endSec: 2.8, text: '不是399元' }, { startSec: 3.0, endSec: 4.0, text: '结束' }] };
    const cacheDir = path.join(tmpRoot, 'cache-ocr'); const { MediaCache } = await import('../core/media/media-cache.js'); const cache = new MediaCache({ cacheDir, sharedPublicDir: path.join(cacheDir, '_shared-public'), roleId: 'benchmark' });
    const idA = buildBenchmarkCacheIdentity(candA, clip, { kind: 'ocr', roleId: 'benchmark', contentVersion: clip.contentVersion });
    const r1 = await runOcrAgainstService({ candidate: candA, serviceUrl: url, clip, datasetDir: tmpRoot, threads: 2, cache, cacheIdentity: idA });
    assert.equal(r1.ok, true); assert.equal(r1.stats.backendCalls, 2); assert.equal(r1.stats.cacheHits, 0); assert.equal(calls.length, 2); assert.equal(calls.every((c) => c.hasBase64 && c.hasSha), true);
    const sv = scoreOcrEvents(clip.ocrEvents, r1.evidence, clip.ocrFrames);
    assert.equal(sv.matched, 2); assert.equal(sv.recall, 2 / 3); assert.equal(sv.shortRecall, 0.5); assert.equal(sv.frameCoverage.notCaptured, 1);
    const sum = summarizeOcrSamples([{ elapsedMs: r1.elapsedMs, events: sv.events, matched: sv.matched, predictions: sv.predictions, shortEvents: sv.shortEvents, shortMatched: sv.shortMatched, timeErrorsMs: sv.timeErrorMsList, frameCoverage: sv.frameCoverage, capturedButMissed: sv.recognition.capturedButMissed, failedFrames: 0 }]);
    assert.equal(sum.recall, 2 / 3); assert.equal(sum.precision, 1); assert.equal(sum.shortRecall, 0.5);
    assert.equal(sum.frameCoverage.eventsCovered, sv.frameCoverage.eventsCovered); assert.equal(sum.frameCoverage.recall, sv.frameCoverage.recall); assert.equal(sum.frameCoverage.eventsTotal, sv.events);
    const r2 = await runOcrAgainstService({ candidate: candA, serviceUrl: url, clip, datasetDir: tmpRoot, threads: 2, cache, cacheIdentity: idA });
    assert.equal(r2.stats.backendCalls, 0); assert.equal(r2.stats.cacheHits, 2); assert.equal(calls.length, 2);
    currentModel = 'B'; const idB = buildBenchmarkCacheIdentity(candB, clip, { kind: 'ocr', roleId: 'benchmark', contentVersion: clip.contentVersion });
    const r3 = await runOcrAgainstService({ candidate: candB, serviceUrl: url, clip, datasetDir: tmpRoot, threads: 2, cache, cacheIdentity: idB });
    assert.equal(r3.stats.backendCalls, 2); assert.equal(r3.stats.cacheHits, 0); assert.equal(calls.length, 4);
    assert.equal(r3.evidence.some((e) => String(e.text).includes('不是399元')), false);
    assert.equal(scoreOcrEvents(clip.ocrEvents, r3.evidence, clip.ocrFrames).matched, 1);
  } finally { await new Promise((r) => srv.close(r)); }
});

await test('Windows process-tree sampler returns bounded samples for the current Node process', async () => {
  if (process.platform !== 'win32') return;
  const sampler = createResourceSampler({ rootPid: process.pid, intervalMs: 500 });
  await sampler.start();
  const deadline = Date.now() + 15000;
  while (sampler.sampleCount() < 2 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 250));
  const s = await sampler.stop();
  assert.ok(s.samples >= 1, JSON.stringify(s)); assert.ok(s.peakWorkingSetBytes > 0); assert.ok(s.minFreeMemoryBytes > 0); assert.ok(s.avgCpuPercentOneCore === null || Number.isFinite(s.avgCpuPercentOneCore), 'single sample has no CPU delta');
  const fake = summarizeResourceSamples([{ t: 0, workingSetBytes: 100, cpuSeconds: 1, freeMemoryBytes: 50, processes: 2 }, { t: 1000, workingSetBytes: 300, cpuSeconds: 1.5, freeMemoryBytes: 40, processes: 3 }]);
  assert.equal(fake.peakWorkingSetMiB, 300 / 1048576); assert.equal(fake.minFreeMemoryBytes, 40); assert.equal(fake.avgCpuPercentOneCore, 50);
});

await test('offline runner emits explicit SKIPPED reasons and real mode rejects missing weights', () => {
  const dir = path.join(tmpRoot, 'cli'); fs.mkdirSync(dir, { recursive: true });
  const manifest = { schema: 'stellar.media-model-selection.manifest.v1', name: 'selftest-missing', installRoot: dir, datasetPath: 'missing-dataset.json', candidates: [{ id: 'A-missing', kind: 'asr', runtime: { engine: 'stub', modules: [] }, assets: [{ role: 'weights', path: 'missing.onnx', bytes: 1, sha256: '00'.repeat(32), required: true }], service: {} }] };
  const mp = path.join(dir, 'manifest.json'); fs.writeFileSync(mp, JSON.stringify(manifest)); const out = path.join(dir, 'offline.json');
  const r = spawnSync(process.execPath, [SCRIPT, '--mode', 'offline', '--manifest', mp, '--out', out], { encoding: 'utf8', timeout: 30000 });
  assert.equal(r.status, 0, r.stderr); const j = JSON.parse(fs.readFileSync(out, 'utf8'));
  assert.equal(j.evidenceClass, 'offline_preflight'); assert.equal(j.qualifiedForModelDecision, false); assert.equal(j.counts.SKIPPED, 1);
  const codes = j.candidates[0].blockers.map((b) => b.code); assert.ok(codes.includes('model_missing')); assert.ok(codes.includes('dataset_missing'));
  assert.match(r.stdout, /"mode": "offline"/);
  const outReal = path.join(dir, 'real.json'); const rr = spawnSync(process.execPath, [SCRIPT, '--mode', 'real', '--manifest', mp, '--out', outReal, '--work-root', path.join(dir, 'work')], { encoding: 'utf8', timeout: 30000 });
  assert.equal(rr.status, 2, rr.stderr);
  const jr = JSON.parse(fs.readFileSync(outReal, 'utf8')); assert.equal(jr.candidates[0].status, 'SKIPPED'); assert.equal(jr.counts.MEASURED || 0, 0); assert.equal(jr.qualifiedForModelDecision, false);
});

for (const f of failures) process.stderr.write('\n--- FAILURE ---\n' + f + '\n');
process.stdout.write('SUMMARY media-model-benchmark self-test (stub/synthetic fixtures only, NOT real model measurement): ' + passed + ' passed, ' + failed + ' failed' + '\n');
process.exitCode = failed ? 1 : 0;
