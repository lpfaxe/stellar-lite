#!/usr/bin/env node
// Stellar Lite local video model selection — isolated benchmark runner.
// Safety: this runner NEVER downloads models or package data. Offline mode is the
// default and performs preflight only. Real mode talks only to loopback services
// whose weights/dependencies were installed after explicit user approval.
//
// Evidence classes:
//   offline_preflight     -> environment/asset readiness only, never a quality result
//   real_model_inference  -> only this runner's --mode real output may inform model choice
// Test scripts may exercise these helpers with stub servers; those outputs are
// synthetic fixture tests and must not be reported as real model measurements.

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import net from 'node:net';
import { spawn, spawnSync } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { transcribeAudioChunks, planAudioChunks } from '../core/media/chunked-transcribe.js';
import { runLocalOcrFrames } from '../core/media/ocr-local.js';
import { MediaCache } from '../core/media/media-cache.js';

export const SCHEMA = 'stellar.media-model-selection.benchmark.v1';
export const DATASET_SCHEMA = 'stellar.media-model-selection.dataset.v1';
export const CACHE_ALGORITHM_ASR = 'benchmark-audio-chunk-v1';
export const CACHE_ALGORITHM_OCR = 'benchmark-ocr-frame-v1';
export const OCR_SIMILARITY_THRESHOLD = 0.8;
export { planAudioChunks };

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_DIR = path.resolve(SCRIPT_DIR, '..');

export function roundMs(n) { return Math.round(Number(n) * 1000) / 1000; }
function num(v) { const n = Number(v); return Number.isFinite(n) ? n : null; }
function median(values) { const a = values.filter(Number.isFinite).sort((x, y) => x - y); if (!a.length) return null; const m = a.length >> 1; return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2; }
function percentileNearestRank(values, p) { const a = values.filter(Number.isFinite).sort((x, y) => x - y); if (!a.length) return null; const i = Math.max(0, Math.ceil(p * a.length) - 1); return a[Math.min(a.length - 1, i)]; }
export function describeNumbers(values) {
  const a = (values || []).filter(Number.isFinite);
  if (!a.length) return { n: 0, min: null, median: null, p95: null, p95Method: 'nearest-rank', smallSample: true, max: null };
  return { n: a.length, min: Math.min(...a), median: median(a), p95: percentileNearestRank(a, 0.95), p95Method: 'nearest-rank', smallSample: a.length < 20, max: Math.max(...a) };
}

// Fixed scoring policy (documented in the report): NFKC, lowercase, optional
// whitespace/punctuation removal, but keep negation characters and digits intact.
export function normalizeForScoring(value) {
  const chars = Array.from(String(value ?? '').normalize('NFKC').toLowerCase());
  let out = '';
  for (let i = 0; i < chars.length; i += 1) {
    const ch = chars[i];
    if (/\s/u.test(ch)) continue;
    if (/[%+¥￥$€£]/u.test(ch)) { out += ch; continue; }
    if (/[.,]/u.test(ch) && /\d/u.test(chars[i - 1] || '') && /\d/u.test(chars[i + 1] || '')) { out += ch; continue; }
    if (/\p{P}|\p{S}/u.test(ch)) continue;
    out += ch;
  }
  return out;
}

export function editCounts(refText, hypText) {
  const a = Array.from(refText); const b = Array.from(hypText);
  const dp = Array.from({ length: a.length + 1 }, () => new Uint32Array(b.length + 1));
  for (let i = 0; i <= a.length; i += 1) dp[i][0] = i;
  for (let j = 0; j <= b.length; j += 1) dp[0][j] = j;
  for (let i = 1; i <= a.length; i += 1) {
    for (let j = 1; j <= b.length; j += 1) {
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
  }
  let i = a.length; let j = b.length; let S = 0; let D = 0; let I = 0;
  while (i > 0 || j > 0) {
    if (i > 0 && j > 0 && a[i - 1] === b[j - 1] && dp[i][j] === dp[i - 1][j - 1]) { i -= 1; j -= 1; }
    else if (i > 0 && j > 0 && dp[i][j] === dp[i - 1][j - 1] + 1) { S += 1; i -= 1; j -= 1; }
    else if (i > 0 && dp[i][j] === dp[i - 1][j] + 1) { D += 1; i -= 1; }
    else { I += 1; j -= 1; }
  }
  return { S, D, I, edits: S + D + I };
}

export function scoreCer(reference, hypothesis) {
  const ref = normalizeForScoring(reference); const hyp = normalizeForScoring(hypothesis);
  const n = Array.from(ref).length;
  const e = editCounts(ref, hyp);
  if (!n) return { referenceChars: 0, hypothesisChars: Array.from(hyp).length, S: e.S, D: e.D, I: e.I, edits: e.edits, cer: hyp.length ? null : 0 };
  return { referenceChars: n, hypothesisChars: Array.from(hyp).length, ...e, cer: e.edits / n };
}

export function scoreCritical(critical, hypothesis) {
  const items = Array.isArray(critical) ? critical.map((c) => (typeof c === 'string' ? c : c && c.text)).filter((x) => typeof x === 'string' && x.trim()) : [];
  const normHyp = normalizeForScoring(hypothesis);
  let hits = 0;
  for (const item of items) { const needle = normalizeForScoring(item); if (needle && normHyp.includes(needle)) hits += 1; }
  return { total: items.length, hits, recall: items.length ? hits / items.length : null };
}

function pointOrRange(start, end) {
  const s = Number(start); const e = Number.isFinite(Number(end)) ? Number(end) : s;
  return { start: s, end: Math.max(s, e) };
}
function rangesOverlap(aStart, aEnd, bStart, bEnd, eps = 1e-6) {
  if (![aStart, aEnd, bStart, bEnd].every(Number.isFinite)) return false;
  if (aEnd <= aStart + eps) return bStart - eps <= aStart && aStart <= bEnd + eps;
  if (bEnd <= bStart + eps) return aStart - eps <= bStart && bStart <= aEnd + eps;
  return Math.min(aEnd, bEnd) - Math.max(aStart, bStart) > eps;
}

export function evaluateBoundaryProbes(probes, segments) {
  const list = Array.isArray(probes) ? probes : [];
  if (!list.length) return { total: 0, hit: 0, missed: 0, extraOccurrenceTotal: 0, items: [] };
  const segs = Array.isArray(segments) ? segments : [];
  const items = list.map((p) => {
    const needle = normalizeForScoring(p.text || p.expected || '');
    const touched = segs.filter((s) => needle && normalizeForScoring(s.text || '').includes(needle));
    const t0 = num(p.startSec ?? p.atSec ?? p.start ?? p.timeSec);
    const t1 = num(p.endSec ?? p.atSec ?? p.end ?? p.timeSec);
    const inWindow = t0 !== null && t1 !== null ? touched.filter((s) => rangesOverlap(Number(s.startSec), Number(s.endSec), t0, t1)) : touched;
    return { hit: Boolean(needle && inWindow.length), occurrences: touched.length, extraOccurrences: Math.max(0, touched.length - 1), startSec: t0, endSec: t1 };
  });
  return { total: items.length, hit: items.filter((x) => x.hit).length, missed: items.filter((x) => !x.hit).length, extraOccurrenceTotal: items.reduce((n, x) => n + x.extraOccurrences, 0), items };
}

export function rawOverlapDuplicatePairs(chunks) {
  const list = Array.isArray(chunks) ? chunks : [];
  const pairs = [];
  for (let i = 0; i < list.length; i += 1) {
    for (let j = i + 1; j < list.length; j += 1) {
      const a = list[i]; const b = list[j];
      if (!(Number(b.startSec) > Number(a.startSec) && Number(b.startSec) < Number(a.endSec) - 0.05)) continue;
      for (const sa of a.segments || []) for (const sb of b.segments || []) {
        if (Math.min(sa.endSec, sb.endSec) - Math.max(sa.startSec, sb.startSec) <= 0.05) continue;
        const na = normalizeForScoring(sa.text || ''); const nb = normalizeForScoring(sb.text || '');
        if (na && nb && (na === nb || na.includes(nb) || nb.includes(na))) pairs.push({ aChunk: a.index, bChunk: b.index, aStartSec: sa.startSec, aEndSec: sa.endSec, bStartSec: sb.startSec, bEndSec: sb.endSec });
      }
    }
  }
  return { count: pairs.length, pairs: pairs.slice(0, 50) };
}

export function scoreOcrEvents(events, evidence, frames, options = {}) {
  const threshold = Number(options.similarityThreshold || OCR_SIMILARITY_THRESHOLD);
  const ev = (Array.isArray(events) ? events : []).map((e, i) => ({ i, ...pointOrRange(e.startSec ?? e.start, e.endSec ?? e.end) }));
  const pred = (Array.isArray(evidence) ? evidence : []).map((p, i) => {
    const t = num(p.timeSec ?? p.startSec) ?? 0; const s = num(p.startSec ?? t) ?? t; const e = num(p.endSec ?? t) ?? t;
    return { i, startSec: Math.min(s, e), endSec: Math.max(s, e), timeSec: t, norm: normalizeForScoring(p.text || '') };
  }).filter((p) => p.norm.length > 0);
  const pairs = [];
  for (const e of ev) for (const p of pred) {
    if (!rangesOverlap(e.start, e.end, p.startSec, p.endSec)) continue;
    const en = normalizeForScoring(e.i !== undefined ? (events[e.i].text || '') : '');
    if (!en) continue;
    const maxLen = Math.max(Array.from(en).length, Array.from(p.norm).length);
    if (!maxLen) continue;
    const similarity = 1 - editCounts(en, p.norm).edits / maxLen;
    if (similarity >= threshold) pairs.push({ e: e.i, p: p.i, similarity });
  }
  pairs.sort((x, y) => y.similarity - x.similarity || x.e - y.e || x.p - y.p);
  const usedE = new Set(); const usedP = new Set(); const matched = []; const timeErrors = [];
  for (const pair of pairs) { if (usedE.has(pair.e) || usedP.has(pair.p)) continue; usedE.add(pair.e); usedP.add(pair.p); matched.push(pair);
    const e = ev[pair.e]; const p = pred.find((x) => x.i === pair.p); const midE = (e.start + e.end) / 2; const midP = (p.startSec + p.endSec) / 2;
    timeErrors.push(Math.abs(midP - midE) * 1000);
  }
  const shortEv = ev.filter((e) => e.end - e.start <= 1.0 + 1e-6);
  const shortMatched = matched.filter((m) => shortEv.some((e) => e.i === m.e)).length;
  const frameList = (Array.isArray(frames) ? frames : []).filter((f) => Number.isFinite(Number(f.timeSec ?? f.time ?? f.startSec)));
  const coveredIds = new Set();
  for (const e of ev) for (const f of frameList) { const t = Number(f.timeSec ?? f.time ?? f.startSec); if (t >= e.start - 1e-6 && t <= e.end + 1e-6) { coveredIds.add(e.i); break; } }
  const count = ev.length; const predCount = pred.length;
  return {
    events: count, predictions: predCount, matched: matched.length,
    recall: count ? matched.length / count : null,
    precision: predCount ? matched.length / predCount : null,
    shortEvents: shortEv.length, shortMatched, shortRecall: shortEv.length ? shortMatched / shortEv.length : null,
    timeErrorMs: describeNumbers(timeErrors),
    timeErrorMsList: timeErrors,
    frameCoverage: { framesSubmitted: frameList.length, eventsTotal: count, eventsCovered: coveredIds.size, recall: count ? coveredIds.size / count : null, notCaptured: count - coveredIds.size },
    recognition: { capturedButMissed: ev.filter((e) => coveredIds.has(e.i) && !usedE.has(e.i)).length, matched: matched.length, extraPredictions: Math.max(0, predCount - matched.length) },
    similarityThreshold: threshold,
    thresholdNote: 'text similarity = 1 - codepoint edit distance / max normalized length; time overlap required; one-to-one greedy by similarity'
  };
}

export async function sha256File(file) {
  const hash = crypto.createHash('sha256'); const stream = fs.createReadStream(file);
  for await (const chunk of stream) hash.update(chunk);
  return hash.digest('hex');
}

export function isLoopbackUrl(value) {
  try { const u = new URL(String(value)); if (!/^https?:$/.test(u.protocol)) return false; return ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(u.hostname); } catch { return false; }
}

export function assertLoopbackUrl(value) {
  if (!isLoopbackUrl(value)) throw Object.assign(new Error('benchmark_service_loopback_required'), { code: 'benchmark_service_loopback_required' });
  return String(value).replace(/\/+$/, '');
}

export function modelFingerprint(candidate) {
  const assets = (Array.isArray(candidate.assets) ? candidate.assets : []).filter((a) => a && a.inFingerprint !== false && ['weights', 'model', 'tokens', 'tokenizer', 'vocabulary', 'dictionary', 'vad'].includes(String(a.role || ''))).map((a) => ({ role: a.role || '', path: a.path || '', sha256: a.sha256 || null, bytes: a.bytes ?? null })).sort((a, b) => (a.role + ':' + a.path).localeCompare(b.role + ':' + b.path));
  return {
    candidateId: candidate.id || '', kind: candidate.kind || '',
    engine: candidate.runtime?.engine || null, engineVersion: candidate.runtime?.engineVersion || null,
    modelId: candidate.model?.id || null, modelRevision: candidate.model?.revision || null, quantization: candidate.model?.quantization || null,
    assets,
    vad: candidate.runtime?.vad || null,
    preprocessing: candidate.runtime?.preprocessing || candidate.runtime?.preprocess || null
  };
}

export function buildBenchmarkCacheIdentity(candidate, clip, options = {}) {
  const kind = options.kind || candidate.kind;
  const scope = options.scope === 'public' ? 'public' : 'private';
  const identity = {
    contentVersion: options.contentVersion || clip.contentVersion || clip.sha256 || '',
    cid: clip.cid || clip.id || '',
    algorithm: kind === 'ocr' ? CACHE_ALGORITHM_OCR : CACHE_ALGORITHM_ASR,
    scope,
    ...(scope === 'private' ? { roleId: options.roleId || 'benchmark' } : {}),
    params: {
      benchmark: true, identitySchema: 'stellar.media-model-benchmark.identity.v1',
      modelFingerprint: modelFingerprint(candidate),
      language: kind === 'asr' ? (clip.asr?.language || options.language || 'zh') : undefined,
      chunkSec: kind === 'asr' ? (options.chunkSec ?? 24) : undefined,
      overlapSec: kind === 'asr' ? (options.overlapSec ?? 1) : undefined,
      vad: kind === 'asr' ? (candidate.runtime?.vad || null) : undefined,
      preprocessing: kind === 'ocr' ? (candidate.runtime?.preprocessing || candidate.runtime?.preprocess || null) : undefined
    }
  };
  return identity;
}

function resolveManifestPath(manifest, manifestDir, rel) {
  if (!rel) return null;
  if (path.isAbsolute(rel)) return path.normalize(rel);
  const base = manifest.installRoot ? (path.isAbsolute(manifest.installRoot) ? manifest.installRoot : path.resolve(manifestDir, manifest.installRoot)) : manifestDir;
  return path.resolve(base, rel);
}
function assetPath(manifest, manifestDir, asset) { return resolveManifestPath(manifest, manifestDir, asset.path || asset.file || ''); }

export function checkPythonModules(python, modules, timeoutMs = 15000) {
  const list = Array.isArray(modules) ? modules.filter(Boolean) : [];
  if (!list.length) return { ok: true, modules: {}, missing: [] };
  const code = "import importlib.util,json,sys\nreq=json.loads(sys.argv[1])\nprint(json.dumps({m: bool(importlib.util.find_spec(m)) for m in req}))";
  const r = spawnSync(python || 'python', ['-I', '-c', code, JSON.stringify(list)], { encoding: 'utf8', timeout: timeoutMs, windowsHide: true });
  if (r.error || r.status !== 0) return { ok: false, modules: {}, missing: list.slice(), error: String(r.error?.message || r.stderr || r.stdout || 'python_check_failed').slice(0, 300) };
  try { const parsed = JSON.parse(String(r.stdout).trim().split(/\r?\n/).pop()); const missing = list.filter((m) => !parsed[m]); return { ok: missing.length === 0, modules: parsed, missing, error: '' }; }
  catch (e) { return { ok: false, modules: {}, missing: list.slice(), error: 'python_check_output_invalid' }; }
}

async function preflightAsset(manifest, manifestDir, asset, verifyHash) {
  const abs = assetPath(manifest, manifestDir, asset);
  const out = { role: asset.role || '', path: asset.path || asset.file || '', absPath: abs, required: asset.required !== false, exists: false, expectedBytes: asset.bytes ?? null, actualBytes: null, expectedSha256: asset.sha256 || null, actualSha256: null, sizeOk: null, hashOk: null, error: '' };
  try {
    const st = await fsp.stat(abs);
    if (!st.isFile()) throw new Error('not_file');
    out.exists = true; out.actualBytes = st.size;
    out.sizeOk = out.expectedBytes === null ? null : st.size === Number(out.expectedBytes);
    if (verifyHash && asset.sha256) { out.actualSha256 = await sha256File(abs); out.hashOk = out.actualSha256.toLowerCase() === String(asset.sha256).toLowerCase(); }
  } catch (e) { out.error = String(e.code || e.message || 'missing').slice(0, 80); }
  return out;
}

function loadJson(file, label) {
  let text; try { text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''); } catch (e) { throw Object.assign(new Error(label + '_not_found: ' + file), { code: label + '_not_found' }); }
  try { return { json: JSON.parse(text), sha256: crypto.createHash('sha256').update(text, 'utf8').digest('hex') }; } catch (e) { throw Object.assign(new Error(label + '_invalid_json: ' + e.message), { code: label + '_invalid_json' }); }
}

export function normalizeDataset(data) {
  if (!data || typeof data !== 'object' || !Array.isArray(data.clips)) throw Object.assign(new Error('dataset_invalid'), { code: 'dataset_invalid' });
  return data;
}

export async function preflightCandidate({ manifest, manifestDir, candidate, dataset, datasetPath, mode = 'offline', verifyHash = true, pythonOverride = '' }) {
  const assets = []; const blockers = []; const warnings = [];
  for (const asset of candidate.assets || []) {
    const a = await preflightAsset(manifest, manifestDir, asset, verifyHash);
    assets.push(a);
    if (a.required) {
      if (!a.exists) blockers.push({ code: 'model_missing', message: 'required asset missing: ' + a.path, path: a.absPath });
      else if (a.sizeOk === false) blockers.push({ code: 'asset_size_mismatch', message: 'size mismatch: ' + a.path + ' expected=' + a.expectedBytes + ' actual=' + a.actualBytes });
      else if (a.hashOk === false) blockers.push({ code: 'asset_sha256_mismatch', message: 'sha256 mismatch: ' + a.path });
    } else if (!a.exists) warnings.push({ code: 'optional_asset_missing', message: 'optional asset missing: ' + a.path });
  }
  const python = pythonOverride || candidate.runtime?.python || 'python';
  const py = checkPythonModules(python, candidate.runtime?.modules || []);
  const missingModules = py.missing || [];
  for (const m of missingModules) blockers.push({ code: 'python_module_missing', message: 'python module not importable in isolated check: ' + m + (py.error ? ' (' + py.error + ')' : '') });
  if (!dataset) blockers.push({ code: 'dataset_missing', message: 'benchmark dataset manifest not found' + (datasetPath ? ': ' + datasetPath : '') });
  let eligibleClips = 0;
  if (dataset) {
    const clips = dataset.clips || [];
    eligibleClips = clips.filter((c) => candidate.kind === 'asr' ? Boolean(c.audioPath && c.asr && typeof c.asr.reference === 'string') : (Array.isArray(c.ocrFrames) && Array.isArray(c.ocrEvents))).length;
    if (!eligibleClips) blockers.push({ code: 'dataset_no_eligible_clips', message: 'no clips have annotations for kind=' + candidate.kind });
  }
  const service = candidate.service || {};
  return {
    candidateId: candidate.id, kind: candidate.kind, label: candidate.label || candidate.id,
    python, pythonModules: py, assets, eligibleClips,
    blockers, warnings,
    serviceConfigured: Boolean(service.launch || service.url),
    serviceUrlConfigured: Boolean(service.url), launchConfigured: Boolean(service.launch),
    status: blockers.length ? 'SKIPPED' : 'READY_FOR_REAL'
  };
}

function requireDataset(manifest, manifestDir, datasetPath) {
  let dsPath = datasetPath || manifest.datasetPath || manifest.dataset?.path || '';
  if (!dsPath) return null;
  const abs = path.isAbsolute(dsPath) ? dsPath : path.resolve(manifestDir, dsPath);
  if (!fs.existsSync(abs)) return { abs, error: 'dataset_missing' };
  try { const { json, sha256 } = loadJson(abs, 'dataset'); const data = normalizeDataset(json); return { abs, data, sha256, error: '' }; }
  catch (e) { return { abs, error: String(e.message || e), data: null }; }
}

function selectCandidates(manifest, args) {
  const all = Array.isArray(manifest.candidates) ? manifest.candidates : [];
  if (!all.length) throw new Error('manifest has no candidates');
  if (!args.candidates || !args.candidates.length) return all.map((c) => c.id);
  const selected = args.candidates.slice();
  const missing = selected.filter((id) => !all.some((c) => c.id === id));
  if (missing.length) throw new Error('unknown candidate id(s): ' + missing.join(', '));
  return selected;
}

export async function runAsrAgainstService({ candidate, serviceUrl, clip, datasetDir, threads = 2, cache = null, cacheIdentity = null, timeoutMs = 120000, durationSec = null }) {
  assertLoopbackUrl(serviceUrl);
  const audioPath = path.resolve(datasetDir, clip.audioPath);
  const chunkSec = Number(clip.chunkSec ?? 24); const overlapSec = Number(clip.overlapSec ?? 1);
  const language = clip.asr?.language || 'zh';
  const cfg = { audio: { chunked: { serviceUrl: String(serviceUrl).replace(/\/+$/, ''), chunkSec, overlapSec, timeoutMs } } };
  const started = performance.now();
  const res = await transcribeAudioChunks({ filePath: audioPath, cfg, durationSec: durationSec ?? clip.durationSec, language, threads, timeoutMs, cache: cache || null, cacheIdentity: cacheIdentity || null });
  const elapsedMs = roundMs(performance.now() - started);
  return { ...res, elapsedMs, cacheUsed: Boolean(cache), chunkSec, overlapSec };
}

export async function runOcrAgainstService({ candidate, serviceUrl, clip, datasetDir, threads = 2, cache = null, cacheIdentity = null }) {
  assertLoopbackUrl(serviceUrl);
  const frames = (clip.ocrFrames || []).map((f, i) => {
    const rel = f.imagePath || f.path || '';
    const abs = path.resolve(datasetDir, rel);
    const t = Number(f.timeSec ?? f.time ?? f.startSec ?? 0);
    return { frameId: f.frameId || ('f' + i), timeSec: t, startSec: Number(f.startSec ?? t), endSec: Number(f.endSec ?? t), imagePath: abs, ...(f.imageSha256 ? { imageSha256: f.imageSha256 } : {}) };
  });
  const cfg = { media: { ocr: { localServiceUrl: String(serviceUrl).replace(/\/+$/, '') } } };
  const started = performance.now();
  const res = await runLocalOcrFrames(frames, { cfg, threads, cache: cache || null, cacheIdentity: cacheIdentity || null });
  const elapsedMs = roundMs(performance.now() - started);
  return { ...res, elapsedMs, cacheUsed: Boolean(cache), framesSubmitted: frames.length };
}

// Historical real pilots used empty placeholders for missing labels.
// Set annotated=true for a manually confirmed silent/blank negative.
function hasLabels(clip, nonempty) {
  return clip.annotated ?? (nonempty || !['real_unannotated', 'real_pilot'].includes(clip.split));
}

export function summarizeAsrSamples(samples) {
  const list = samples || [];
  const scored = list.filter(s => s.annotated !== false);
  const speech = scored.filter((s) => Number(s.cer?.referenceChars || 0) > 0);
  const silence = scored.filter((s) => !(Number(s.cer?.referenceChars || 0) > 0));
  const refChars = speech.reduce((n, s) => n + (s.cer.referenceChars || 0), 0);
  const edits = speech.reduce((n, s) => n + (s.cer.edits || 0), 0);
  const silenceSummary = { samples: silence.length, nonEmptyHypotheses: silence.filter((s) => Number(s.cer?.hypothesisChars || 0) > 0).length, hypothesisChars: silence.reduce((n, s) => n + Number(s.cer?.hypothesisChars || 0), 0) };
  const criticalTotal = scored.reduce((n, s) => n + (s.critical.total || 0), 0);
  const criticalHits = scored.reduce((n, s) => n + (s.critical.hits || 0), 0);
  const probes = scored.reduce((n, s) => n + (s.boundaryProbes.total || 0), 0);
  const probeHits = scored.reduce((n, s) => n + (s.boundaryProbes.hit || 0), 0);
  const extra = scored.reduce((n, s) => n + (s.boundaryProbes.extraOccurrenceTotal || 0), 0);
  const audioSeconds = list.reduce((n, x) => n + Number(x.durationSec || 0), 0); const totalElapsedMs = list.reduce((n, x) => n + Number(x.elapsedMs || 0), 0);
  return { samples: list.length, unannotatedSamples: list.length - scored.length, speechSamples: speech.length, audioSeconds, rtf: audioSeconds ? (totalElapsedMs / 1000) / audioSeconds : null, cer: refChars ? edits / refChars : null, cerEdits: edits, cerReferenceChars: refChars, silence: silenceSummary,
    importantWordRecall: criticalTotal ? criticalHits / criticalTotal : null, importantWordHits: criticalHits, importantWordTotal: criticalTotal,
    boundaryProbeRecall: probes ? probeHits / probes : null, boundaryProbeHits: probeHits, boundaryProbeTotal: probes, boundaryExtraOccurrences: extra,
    latencyMs: describeNumbers(list.map((s) => s.elapsedMs)) };
}

export function summarizeOcrSamples(samples) {
  const list = samples || [];
  const scored = list.filter(s => s.annotated !== false);
  const sum = (key) => scored.reduce((n, s) => n + Number(s[key] ?? 0), 0);
  const events = sum('events'), matched = sum('matched'), preds = sum('predictions');
  const shortEvents = sum('shortEvents'), shortMatched = sum('shortMatched');
  const covered = scored.reduce((n, s) => n + Number(s.frameCoverage?.eventsCovered || 0), 0);
  const errs = scored.flatMap((s) => s.timeErrorsMs || []);
  const mediaSeconds = list.reduce((n, x) => n + Number(x.durationSec || 0), 0); const totalElapsedMs = list.reduce((n, x) => n + Number(x.elapsedMs || 0), 0);
  return { samples: list.length, unannotatedSamples: list.length - scored.length, mediaSeconds, rtf: mediaSeconds ? (totalElapsedMs / 1000) / mediaSeconds : null, events, matched, recall: events ? matched / events : null, predictions: preds, precision: preds ? matched / preds : null,
    shortEvents, shortMatched, shortRecall: shortEvents ? shortMatched / shortEvents : null,
    timeErrorMs: describeNumbers(errs),
    frameCoverage: { eventsTotal: events, eventsCovered: covered, recall: events ? covered / events : null, notCaptured: events - covered },
    recognition: { capturedButMissed: scored.reduce((n, s) => n + Number(s.capturedButMissed || 0), 0), extraPredictions: Math.max(0, preds - matched), failedFrames: list.reduce((n,s) => n + Number(s.failedFrames || 0), 0) },
    latencyMs: describeNumbers(list.map((s) => s.elapsedMs)) };
}

export function summarizeAsrResult(clip, res) {
  const annotated = hasLabels(clip, Boolean(clip.asr?.reference));
  const cer = scoreCer(clip.asr?.reference || '', res.text || '');
  if (!annotated) Object.assign(cer, { referenceChars: null, edits: null, S: null, D: null, I: null, cer: null });
  const critical = scoreCritical(clip.asr?.critical || [], res.text || '');
  const boundaryProbes = evaluateBoundaryProbes(clip.asr?.boundaryProbes || [], res.segments || []);
  const rawDuplicates = rawOverlapDuplicatePairs(res.chunks || []);
  return { annotated, clip: clip.id, split: clip.split || '', durationSec: Number(clip.durationSec) || 0, elapsedMs: res.elapsedMs, ok: Boolean(res.ok), partial: Boolean(res.partial), code: res.code || '', cer, critical, boundaryProbes,
    rawOverlapDuplicatePairs: rawDuplicates.count, coverage: res.coverage || null, stats: res.stats || null };
}
export function summarizeOcrResult(clip, res) {
  const annotated = hasLabels(clip, Boolean(clip.ocrEvents?.length));
  const ev = Array.isArray(res.evidence) ? res.evidence : [];
  const frames = clip.ocrFrames || [];
  const sv = scoreOcrEvents(clip.ocrEvents || [], ev, frames);
  if (!annotated) {
    Object.assign(sv, { events: null, matched: null, precision: null, shortEvents: null, shortMatched: null });
    sv.recognition.capturedButMissed = null;
  }
  const errors = Array.isArray(sv.timeErrorMsList) ? sv.timeErrorMsList.slice() : [];
  return { annotated, clip: clip.id, split: clip.split || '', durationSec: Number(clip.durationSec) || 0, elapsedMs: res.elapsedMs, ok: Boolean(res.ok), partial: Boolean(res.partial), status: res.status || '', code: res.code || '', events: sv.events, matched: sv.matched, predictions: sv.predictions, recall: sv.recall, precision: sv.precision, shortEvents: sv.shortEvents, shortMatched: sv.shortMatched, shortRecall: sv.shortRecall, frameCoverage: sv.frameCoverage, capturedButMissed: sv.recognition.capturedButMissed, failedFrames: Number(res.stats?.failedFrames || 0), timeErrorsMs: errors, stats: res.stats || null };
}

function csvEscape(v) { const s = v === null || v === undefined ? '' : String(v); return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; }
export function sampleRows(candidate, threads, roundKind, repeat, sample) {
  const base = { candidate: candidate.id, kind: candidate.kind, threads, roundKind, repeat, clip: sample.clip, annotated: sample.annotated, split: sample.split, elapsedMs: sample.elapsedMs, ok: sample.ok, partial: sample.partial };
  if (candidate.kind === 'asr') return { ...base, refChars: sample.cer.referenceChars, edits: sample.cer.edits, S: sample.cer.S, D: sample.cer.D, I: sample.cer.I, cer: sample.cer.cer, wordRecall: sample.critical.recall, boundaryHits: sample.boundaryProbes.hit, boundaryTotal: sample.boundaryProbes.total };
  return { ...base, events: sample.events, matched: sample.matched, recall: sample.recall, precision: sample.precision, shortRecall: sample.shortRecall, framesSubmitted: sample.frameCoverage?.framesSubmitted ?? '', frameCoverage: sample.frameCoverage?.recall ?? '', capturedButMissed: sample.capturedButMissed };
}

async function freePort() {
  return await new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref(); srv.on('error', reject); srv.listen(0, '127.0.0.1', () => { const p = srv.address().port; srv.close(() => resolve(p)); });
  });
}
function expandTemplate(s, vars) { return String(s).replace(/\{(port|threads|workRoot|manifestDir)\}/g, (_, k) => String(vars[k] ?? '')); }
function tailOf(buf, n = 700) { return String(buf || '').slice(-n).replace(/\s+/g, ' ').trim(); }
async function waitHttpReady(url, timeoutMs, child) {
  const deadline = Date.now() + timeoutMs; let lastErr = '';
  while (Date.now() < deadline) {
    if (child && child.exitCode !== null) throw new Error('service_exited_early code=' + child.exitCode + ' ' + tailOf(child.__stderr || ''));
    try {
      const res = await fetch(url + '/health', { signal: AbortSignal.timeout(1500) });
      if (res.ok) { const j = await res.json(); if (j && j.ok === true && typeof j.model === 'string' && j.model.trim()) return { ok: true, health: j }; lastErr = 'health not ok or model missing'; } else lastErr = 'HTTP ' + res.status;
    } catch (e) { lastErr = String(e.message || e).slice(0, 120); }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error('service_ready_timeout ' + lastErr);
}
async function stopChild(child) {
  if (!child || child.exitCode !== null) return;
  if (process.platform === 'win32') { try { spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }); } catch {} }
  else { try { child.kill('SIGTERM'); } catch {} }
  await new Promise((r) => { const t = setTimeout(r, 1200); child.once('exit', () => { clearTimeout(t); r(); }); });
}

async function openCandidateService({ manifest, manifestDir, candidate, threads, runDir }) {
  const svc = candidate.service || {};
  if (svc.launch && typeof svc.launch === 'object') {
    const port = await freePort(); const vars = { port, threads, workRoot: runDir, manifestDir };
    const args = (svc.launch.args || []).map((x) => expandTemplate(x, vars));
    const envExtra = {}; for (const [k, v] of Object.entries(svc.launch.env || {})) envExtra[k] = expandTemplate(v, vars);
    const stderrRef = { text: '' };
    const child = spawn(expandTemplate(svc.launch.command || candidate.runtime?.python || 'python', vars), args, { cwd: svc.launch.cwd ? path.resolve(manifestDir, expandTemplate(svc.launch.cwd, vars)) : manifestDir, env: { ...process.env, HF_HUB_OFFLINE: '1', TRANSFORMERS_OFFLINE: '1', HF_DATASETS_OFFLINE: '1', OMP_NUM_THREADS: String(threads), MKL_NUM_THREADS: String(threads), STELLAR_MEDIA_THREADS: String(threads), ...envExtra }, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout.on('data', () => {}); child.stderr.on('data', (d) => { stderrRef.text = (stderrRef.text + d.toString()).slice(-4000); child.__stderr = stderrRef.text; });
    let baseUrl = svc.url || ('http://127.0.0.1:' + port);
    if (svc.url) { const u = new URL(svc.url); if (!args.some((a) => a.includes(String(port)))) { try { u.port = String(port); baseUrl = u.toString().replace(/\/+$/, ''); } catch {} } }
    const started = performance.now();
    try { const ready = await waitHttpReady(baseUrl.replace(/\/+$/, ''), Number(svc.launch.readyTimeoutMs || 120000), child); const readyMs = roundMs(performance.now() - started); return { baseUrl: baseUrl.replace(/\/+$/, ''), child, readyMs, health: ready.health, launched: true }; }
    catch (e) { await stopChild(child); throw e; }
  }
  if (svc.url) {
    const baseUrl = assertLoopbackUrl(svc.url);
    const ready = await waitHttpReady(baseUrl, Number(svc.readyTimeoutMs || 5000), null);
    return { baseUrl, child: null, readyMs: null, health: ready.health, launched: false };
  }
  throw Object.assign(new Error('service_adapter_missing'), { code: 'service_adapter_missing' });
}

function cacheRootFor(runDir, candidateId, threads, label) {
  return path.join(runDir, 'caches', candidateId.replace(/[^a-zA-Z0-9._-]/g, '_'), 't' + threads, label);
}

async function measurePass({ candidate, dataset, datasetDir, serviceUrl, threads, cacheDir, collectRaw, clipContentKeys }) {
  const cache = new MediaCache({ cacheDir, sharedPublicDir: path.join(cacheDir, '_shared-public'), roleId: 'benchmark' });
  const samples = []; const raw = []; const rows = [];
  for (const clip of dataset.clips || []) {
    let output;
    if (candidate.kind === 'asr') {
      if (!clip.audioPath || !clip.asr || typeof clip.asr.reference !== 'string') continue;
      const cv = clipContentKeys.get(clip.id);
      const identity = buildBenchmarkCacheIdentity(candidate, clip, { kind: 'asr', scope: 'private', roleId: 'benchmark', contentVersion: cv, chunkSec: Number(clip.chunkSec ?? 24), overlapSec: Number(clip.overlapSec ?? 1) });
      const res = await runAsrAgainstService({ candidate, serviceUrl, clip, datasetDir, threads, cache, cacheIdentity: identity });
      samples.push(summarizeAsrResult(clip, res));
      if (collectRaw) raw.push({ clip: clip.id, kind: 'asr', text: res.text || '', segments: res.segments || [], ok: res.ok, partial: res.partial, code: res.code || '' });
    } else {
      if (!Array.isArray(clip.ocrFrames) || !Array.isArray(clip.ocrEvents)) continue;
      const identity = buildBenchmarkCacheIdentity(candidate, clip, { kind: 'ocr', scope: 'private', roleId: 'benchmark', contentVersion: clipContentKeys.get(clip.id) });
      const res = await runOcrAgainstService({ candidate, serviceUrl, clip, datasetDir, threads, cache, cacheIdentity: identity });
      samples.push(summarizeOcrResult(clip, res));
      if (collectRaw) raw.push({ clip: clip.id, kind: 'ocr', evidence: res.evidence || [], ok: res.ok, status: res.status, code: res.code || '' });
    }
  }
  return { samples, raw };
}

const SAMPLER_PS1 = [
"param([int]$RootPid,[int]$IntervalMs=1000)",
"$ErrorActionPreference='SilentlyContinue'",
"$sw = [Diagnostics.Stopwatch]::StartNew()",
"while($true){",
"  $sw.Restart()",
"  $all = Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,WorkingSetSize,UserModeTime,KernelModeTime",
"  $ids = New-Object 'System.Collections.Generic.HashSet[int]'",
"  [void]$ids.Add($RootPid)",
"  $changed = $true",
"  while($changed){ $changed=$false; foreach($p in $all){ $pp=[int]$p.ParentProcessId; $cp=[int]$p.ProcessId; if($ids.Contains($pp) -and -not $ids.Contains($cp) -and $cp -ne $PID){ [void]$ids.Add($cp); $changed=$true } } }",
"  $sel = @($all | Where-Object { $ids.Contains([int]$_.ProcessId) -and [int]$_.ProcessId -ne $PID })",
"  $ws = [int64](($sel | Measure-Object WorkingSetSize -Sum).Sum)",
"  $cpu = 0.0; foreach($p in $sel){ $cpu += ([double]$p.UserModeTime + [double]$p.KernelModeTime)/10000000.0 }",
"  $os = Get-CimInstance Win32_OperatingSystem",
"  $obj = [ordered]@{ t=[DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds(); root=[int]$RootPid; processes=$sel.Count; workingSetBytes=$ws; cpuSeconds=$cpu; freeMemoryBytes=([int64]$os.FreePhysicalMemory*1024) }",
"  [Console]::Out.WriteLine(($obj | ConvertTo-Json -Compress -Depth 3))",
"  [Console]::Out.Flush()",
"  if(-not (Get-Process -Id $RootPid -ErrorAction SilentlyContinue)){ break }",
"  $wait = [int]$IntervalMs - [int]$sw.ElapsedMilliseconds",
"  if($wait -gt 0){ Start-Sleep -Milliseconds $wait }",
"}",
""
].join("\n");

export function summarizeResourceSamples(samples) {
  const list = (samples || []).filter((x) => x && Number.isFinite(Number(x.workingSetBytes)));
  if (!list.length) return { samples: 0, error: 'sampler_no_samples' };
  const ws = list.map((x) => Number(x.workingSetBytes)); const free = list.map((x) => Number(x.freeMemoryBytes)); const cpu = list.map((x) => Number(x.cpuSeconds)); const t = list.map((x) => Number(x.t));
  const dt = (t[t.length - 1] - t[0]) / 1000; const dcpu = Math.max(0, cpu[cpu.length - 1] - cpu[0]);
  const meanWs = ws.reduce((a, b) => a + b, 0) / ws.length;
  return { samples: list.length, wallSec: dt, peakWorkingSetBytes: Math.max(...ws), peakWorkingSetMiB: Math.max(...ws) / 1048576, meanWorkingSetMiB: meanWs / 1048576, minFreeMemoryBytes: Math.min(...free), minFreeMemoryMiB: Math.min(...free) / 1048576, cpuSecondsDelta: dcpu, avgCpuPercentOneCore: dt > 0 ? (dcpu / dt) * 100 : null, peakProcessCount: Math.max(...list.map((x) => Number(x.processes) || 0)), sampleIntervalMs: list.length > 1 ? (t[t.length - 1] - t[0]) / (list.length - 1) : null };
}

export function createResourceSampler({ rootPid = process.pid, intervalMs = 1000, tempDir = os.tmpdir() } = {}) {
  if (process.platform !== 'win32') return { start: async () => {}, stop: async () => ({ samples: 0, error: 'sampler_windows_only' }), pid: null };
  let child = null; let scriptPath = ''; const samples = []; let buf = ''; let startError = '';
  return {
    start: async () => {
      scriptPath = path.join(tempDir, 'stellar-bench-sampler-' + process.pid + '-' + Date.now() + '.ps1');
      if (!fs.existsSync(tempDir)) fs.mkdirSync(tempDir, { recursive: true });
      fs.writeFileSync(scriptPath, SAMPLER_PS1, 'utf8');
      child = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptPath, '-RootPid', String(rootPid), '-IntervalMs', String(intervalMs)], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      child.stdout.on('data', (d) => { buf += d.toString(); let i; while ((i = buf.indexOf('\n')) >= 0) { const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1); if (!line) continue; try { samples.push(JSON.parse(line)); } catch {} } });
      child.stderr.on('data', (d) => { startError = (startError + d.toString()).slice(-300); });
      child.on('error', (e) => { startError = String(e.message || e).slice(0, 300); });
    },
    stop: async () => {
      if (child && child.exitCode === null) { try { spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }); } catch {} }
      await new Promise((r) => setTimeout(r, 150));
      if (scriptPath) { try { fs.rmSync(scriptPath, { force: true }); } catch {} }
      return samples.length ? summarizeResourceSamples(samples) : { samples: 0, error: startError || 'sampler_no_samples' };
    },
    pid: () => child?.pid || null,
    sampleCount: () => samples.length
  };
}

async function runRealCandidate({ manifest, manifestDir, manifestPath, candidate, dataset, datasetInfo, args, runDir, summary }) {
  const py = checkPythonModules(args.python || candidate.runtime?.python || 'python', candidate.runtime?.modules || []);
  if (!py.ok) throw Object.assign(new Error('python_modules_missing: ' + (py.missing || []).join(',')), { code: 'python_modules_missing' });
  if (!(candidate.service && (candidate.service.launch || candidate.service.url))) throw Object.assign(new Error('service_adapter_missing'), { code: 'service_adapter_missing' });
  const clips = (dataset.clips || []).filter((c) => candidate.kind === 'asr' ? Boolean(c.audioPath && c.asr && typeof c.asr.reference === 'string') : (Array.isArray(c.ocrFrames) && Array.isArray(c.ocrEvents)));
  if (!clips.length) throw Object.assign(new Error('dataset_no_eligible_clips'), { code: 'dataset_no_eligible_clips' });
  const clipContentKeys = new Map();
  for (const clip of clips) {
    let cv = clip.contentVersion || clip.sha256 || '';
    if (!cv && clip.audioPath) cv = await sha256File(path.resolve(datasetInfo.dir, clip.audioPath));
    if (!cv) cv = crypto.createHash('sha256').update(JSON.stringify({ id: clip.id, frames: (clip.ocrFrames || []).map((f) => f.imageSha256 || f.path || f.imagePath || '') })).digest('hex');
    clipContentKeys.set(clip.id, cv);
  }
  const threadsList = args.threads;
  const candOut = { candidateId: candidate.id, kind: candidate.kind, label: candidate.label || candidate.id, status: 'MEASURED', threads: {}, errors: [] };
  for (const threads of [...new Set(threadsList)]) {
    const tOut = { threads, coldStarts: [], warmNoCache: [], cacheReuse: [], warnings: [] };
    const canLaunch = Boolean(candidate.service?.launch);
    if (!canLaunch && args.threads.length > 1) { tOut.warnings.push('threads_not_configurable_without_launch_template'); }
    if (canLaunch && args.coldStarts > 0) {
      for (let k = 0; k < args.coldStarts; k += 1) {
        let svc = null; try {
          svc = await openCandidateService({ manifest, manifestDir, candidate, threads, runDir });
          const tinyCacheDir = cacheRootFor(runDir, candidate.id, threads, 'cold-' + k);
          const started = performance.now(); const pass = await measurePass({ candidate, dataset, datasetDir: datasetInfo.dir, serviceUrl: svc.baseUrl, threads, cacheDir: tinyCacheDir, collectRaw: false, clipContentKeys });
          const firstPassMs = roundMs(performance.now() - started);
          tOut.coldStarts.push({ index: k, serviceReadyMs: svc.readyMs, firstPassMs, health: svc.health, sampleCount: pass.samples.length, errors: pass.samples.filter((x) => x.ok === false).length });
        } catch (e) { tOut.coldStarts.push({ index: k, error: String(e.message || e).slice(0, 400) }); }
        finally { if (svc) await stopChild(svc.child); }
      }
    }
    let warmSvc = null; let warmStartedAt = Date.now(); const sampler = createResourceSampler({ rootPid: process.pid, intervalMs: args.sampleIntervalMs || 1000 });
    try {
      await sampler.start();
      warmSvc = await openCandidateService({ manifest, manifestDir, candidate, threads, runDir });
      // untimed warmup: one full pass, no cache result reuse
      await measurePass({ candidate, dataset, datasetDir: datasetInfo.dir, serviceUrl: warmSvc.baseUrl, threads, cacheDir: cacheRootFor(runDir, candidate.id, threads, 'warmup'), collectRaw: false, clipContentKeys });
      for (let r = 0; r < args.repeats; r += 1) {
        const cacheDir = cacheRootFor(runDir, candidate.id, threads, 'warm-' + r);
        const pass = await measurePass({ candidate, dataset, datasetDir: datasetInfo.dir, serviceUrl: warmSvc.baseUrl, threads, cacheDir, collectRaw: true, clipContentKeys });
        summary._raw.push({ candidate: candidate.id, kind: candidate.kind, threads, roundKind: 'warm_no_cache', repeat: r + 1, raw: pass.raw });
        const sum = candidate.kind === 'asr' ? summarizeAsrSamples(pass.samples) : summarizeOcrSamples(pass.samples);
        tOut.warmNoCache.push({ repeat: r + 1, summary: sum, samples: pass.samples });
        summary._rows.push(...pass.samples.map((s) => sampleRows(candidate, threads, 'warm_no_cache', r + 1, s)));
      }
      if (args.cacheReuse > 0 && args.repeats > 0) {
        const lastDir = cacheRootFor(runDir, candidate.id, threads, 'warm-' + (args.repeats - 1));
        for (let r = 0; r < args.cacheReuse; r += 1) {
          const pass = await measurePass({ candidate, dataset, datasetDir: datasetInfo.dir, serviceUrl: warmSvc.baseUrl, threads, cacheDir: lastDir, collectRaw: false, clipContentKeys });
          const sum = candidate.kind === 'asr' ? summarizeAsrSamples(pass.samples) : summarizeOcrSamples(pass.samples);
          const hits = pass.samples.reduce((n, s) => n + Number(s.stats?.cacheHits || 0), 0);
          const calls = pass.samples.reduce((n, s) => n + Number((candidate.kind === 'asr' ? s.stats?.asrCalls : s.stats?.backendCalls) || 0), 0);
          tOut.cacheReuse.push({ repeat: r + 1, summary: sum, cacheHits: hits, backendCalls: calls, samples: pass.samples });
        }
      }
    } catch (e) {
      candOut.errors.push({ threads, message: String(e.message || e).slice(0, 500), code: e.code || '' });
    } finally { if (warmSvc) await stopChild(warmSvc.child); }
    tOut.resources = await sampler.stop();
    if (!tOut.warmNoCache.length && !tOut.coldStarts.length) tOut.error = candOut.errors.slice(-1)[0]?.message || 'no_rounds_completed';
    candOut.threads[String(threads)] = tOut;
  }
  if (!Object.values(candOut.threads).some((t) => t.warmNoCache.length || t.coldStarts.length)) candOut.status = 'FAILED';
  return candOut;
}

function envInfo() {
  let freeDiskBytes = null; try { const st = fs.statfsSync(REPO_DIR); freeDiskBytes = Number(st.bavail) * Number(st.bsize); } catch {}
  return { node: process.version, platform: process.platform, arch: process.arch, cpuModel: os.cpus()?.[0]?.model || '', logicalCpus: os.cpus()?.length || 0, totalMemoryBytes: os.totalmem(), freeMemoryBytes: os.freemem(), freeDiskBytes, pythonOverride: null };
}

async function main() {
  const argv = process.argv.slice(2);
  const args = { mode: 'offline', manifest: path.join(REPO_DIR, 'reports', 'media-model-selection-20261219', 'candidate-manifest.json'), dataset: '', candidates: [], threads: null, repeats: 3, coldStarts: 3, cacheReuse: 1, workRoot: '', out: '', csv: '', verifyHash: true, python: '', help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]; const take = () => argv[++i];
    if (a === '--help' || a === '-h') args.help = true;
    else if (a === '--mode') args.mode = take();
    else if (a === '--manifest') args.manifest = take();
    else if (a === '--dataset') args.dataset = take();
    else if (a === '--candidate' || a === '--candidates') args.candidates.push(...String(take()).split(',').map((x) => x.trim()).filter(Boolean));
    else if (a === '--threads') args.threads = String(take()).split(',').map(Number).filter((n) => Number.isInteger(n) && n >= 1 && n <= 3);
    else if (a === '--repeats') args.repeats = Math.max(1, Number(take()) || 1);
    else if (a === '--cold-starts') args.coldStarts = Math.max(0, Number(take()) || 0);
    else if (a === '--cache-reuse') args.cacheReuse = Math.max(0, Number(take()) || 0);
    else if (a === '--work-root') args.workRoot = take();
    else if (a === '--out') args.out = take();
    else if (a === '--csv') args.csv = take();
    else if (a === '--python') args.python = take();
    else if (a === '--skip-hash') args.verifyHash = false;
    else { process.stderr.write('UNKNOWN_ARG ' + a + '\n'); process.exitCode = 1; return; }
  }
  if (args.help) { process.stdout.write('Usage: node scripts/benchmark-media-models.mjs --mode offline|real --manifest <file> --out <json> [--dataset <file>] [--candidate ids] [--threads 1,2,3] [--repeats 3] [--cold-starts 3] [--cache-reuse 1] [--work-root dir] [--csv file] [--python exe] [--skip-hash]\nOffline preflight is default; real mode requires installed local weights and explicit approval. No downloads occur.\n'); return; }
  if (!['offline', 'real'].includes(args.mode)) { process.stderr.write('invalid --mode\n'); process.exitCode = 1; return; }
  const manifestAbs = path.resolve(args.manifest); const manifestDir = path.dirname(manifestAbs);
  const m = loadJson(manifestAbs, 'manifest'); const manifest = m.json; const selected = selectCandidates(manifest, args);
  const ds = requireDataset(manifest, manifestDir, args.dataset);
  const datasetInfo = ds && ds.data ? { ...ds, dir: path.dirname(ds.abs) } : { abs: ds?.abs || null, data: null, dir: ds?.abs ? path.dirname(ds.abs) : '', error: ds?.error || 'dataset_missing', sha256: '' };
  if (ds && ds.data && ds.data.schema && ds.data.schema !== DATASET_SCHEMA) { process.stderr.write('dataset schema mismatch: ' + ds.data.schema + '\n'); process.exitCode = 1; return; }
  if (ds && ds.data) normalizeDataset(ds.data);
  const runId = new Date().toISOString().replace(/[:.]/g, '-') + '-' + process.pid;
  let runDir = '';
  if (args.mode === 'real') {
    if (!args.workRoot) { process.stderr.write('real mode requires explicit --work-root (isolated test data root)\n'); process.exitCode = 1; return; }
    runDir = path.join(path.resolve(args.workRoot), 'run-' + runId); fs.mkdirSync(runDir, { recursive: true });
  }
  const threadsDefault = args.threads || [2];
  const out = { schema: SCHEMA, generatedAt: new Date().toISOString(), mode: args.mode, evidenceClass: args.mode === 'real' ? 'real_model_inference' : 'offline_preflight', qualifiedForModelDecision: args.mode === 'real', warning: args.mode === 'offline' ? 'Offline preflight checks readiness only; it is NOT a model quality/speed result. Do not enter these values in measured columns.' : 'Real mode output only if status=MEASURED. Never mix stub/synthetic numbers into this JSON.', implementation: envInfo(), manifest: { path: manifestAbs, sha256: m.sha256, name: manifest.name || '', installRoot: manifest.installRoot || null }, dataset: { path: datasetInfo.abs, sha256: datasetInfo.sha256, present: Boolean(ds && ds.data), error: ds?.error || '', clips: ds?.data?.clips?.length || 0, schema: ds?.data?.schema || null, provenance: ds?.data?.provenance || null }, settings: { candidates: selected, threads: threadsDefault, repeats: args.repeats, coldStarts: args.coldStarts, cacheReuse: args.cacheReuse, datasetOverride: args.dataset || '' }, candidates: [], notes: [] };
  const summary = { _raw: [], _rows: [] };
  for (const id of selected) {
    const candidate = manifest.candidates.find((c) => c.id === id);
    const pre = await preflightCandidate({ manifest, manifestDir, candidate, dataset: ds?.data || null, datasetPath: datasetInfo.abs, mode: args.mode, verifyHash: args.verifyHash, pythonOverride: args.python });
    if (args.mode === 'offline') { out.candidates.push({ ...pre }); continue; }
    if (pre.blockers.length) { out.candidates.push({ ...pre, status: 'SKIPPED' }); continue; }
    try {
      const res = await runRealCandidate({ manifest, manifestDir, manifestPath: manifestAbs, candidate, dataset: ds.data, datasetInfo, args: { ...args, threads: threadsDefault }, runDir, summary });
      out.candidates.push({ ...pre, ...res, preflight: pre });
    } catch (e) { out.candidates.push({ ...pre, status: 'FAILED', error: String(e.message || e).slice(0, 500), code: e.code || '' }); }
  }
  const counts = {}; for (const c of out.candidates) counts[c.status] = (counts[c.status] || 0) + 1;
  out.counts = counts;
  out.qualifiedForModelDecision = args.mode === 'real' && out.candidates.some((c) => c.status === 'MEASURED');
  if (args.mode === 'real' && runDir) {
    fs.mkdirSync(path.join(runDir, 'protected'), { recursive: true });
    fs.writeFileSync(path.join(runDir, 'protected', 'raw-predictions.json'), JSON.stringify({ schema: 'stellar.media-model-selection.raw-predictions.v1', note: 'May contain private transcript/OCR text. Keep in protected test root; never commit.', generatedAt: out.generatedAt, runs: summary._raw }, null, 2), 'utf8');
    out.rawPredictionsFile = path.join(runDir, 'protected', 'raw-predictions.json');
    out.runDir = runDir;
  }
  if (args.out) { const op = path.resolve(args.out); fs.mkdirSync(path.dirname(op), { recursive: true }); fs.writeFileSync(op, JSON.stringify(out, null, 2) + '\n', 'utf8'); }
  if (args.csv && summary._rows.length) {
    const rows = summary._rows; const cols = [...new Set(rows.flatMap((r) => Object.keys(r)))]; const cp = path.resolve(args.csv); fs.mkdirSync(path.dirname(cp), { recursive: true });
    fs.writeFileSync(cp, [cols.join(','), ...rows.map((r) => cols.map((c) => csvEscape(r[c])).join(','))].join('\n') + '\n', 'utf8');
  }
  process.stdout.write(JSON.stringify({ schema: SCHEMA, mode: out.mode, evidenceClass: out.evidenceClass, counts: out.counts, candidates: out.candidates.map((c) => ({ id: c.candidateId, kind: c.kind, status: c.status, blockers: (c.blockers || []).map((b) => b.code), warnings: (c.warnings || []).map((b) => b.code) })), out: args.out || null }, null, 2) + '\n');
  if (args.mode === 'real') { const any = out.candidates.some((c) => c.status === 'MEASURED'); const failed = out.candidates.some((c) => c.status === 'FAILED'); process.exitCode = failed ? 1 : (any ? 0 : 2); }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => { process.stderr.write('BENCHMARK_ERROR ' + String(e?.stack || e) + '\n'); process.exitCode = 1; });
}
