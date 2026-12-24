import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { buildMediaCacheKey } from './media-cache.js';
import { isLoopbackUrl } from './local-capabilities.js';

const execFileAsync = promisify(execFile);
export const AUDIO_CHUNK_MIN_SEC = 20;
export const AUDIO_CHUNK_MAX_SEC = 30;
export const AUDIO_CHUNK_DEFAULT_SEC = 24;
export const AUDIO_CHUNK_DEFAULT_OVERLAP_SEC = 1;

function clampNumber(value, min, max, fallback) {
  const n = Number(value);
  if (value === '' || value === null || value === undefined || !Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

export function planAudioChunks(durationSec, options = {}) {
  const total = Number(durationSec);
  if (!Number.isFinite(total) || total <= 0) return [];
  const chunkSec = clampNumber(options.chunkSec, AUDIO_CHUNK_MIN_SEC, AUDIO_CHUNK_MAX_SEC, AUDIO_CHUNK_DEFAULT_SEC);
  let overlapSec = clampNumber(options.overlapSec, 0, 5, AUDIO_CHUNK_DEFAULT_OVERLAP_SEC);
  overlapSec = Math.min(overlapSec, Math.max(0, chunkSec - 1));
  const chunks = [];
  let startSec = 0; let guard = 0;
  while (startSec < total - 1e-9 && guard++ < 10000) {
    const endSec = Math.min(total, startSec + chunkSec);
    chunks.push({ index: chunks.length, startSec: Math.round(startSec * 1000) / 1000, endSec: Math.round(endSec * 1000) / 1000, durationSec: Math.round((endSec - startSec) * 1000) / 1000 });
    if (endSec >= total - 1e-9) break;
    const next = endSec - overlapSec;
    startSec = next > startSec + 0.05 ? next : endSec;
  }
  return chunks;
}

function normalizeSpeechText(text) {
  return String(text ?? '').replace(/\s+/g, '').replace(/[，。、,.!?！？；;：:]/g, '').toLowerCase();
}

function mergeSegments(segments, planned) {
  const sorted = segments.filter((s) => s && Number.isFinite(s.startSec) && Number.isFinite(s.endSec) && String(s.text || '').trim())
    .sort((a, b) => a.chunkIndex - b.chunkIndex || a.startSec - b.startSec || a.endSec - b.endSec);
  const merged = [];
  for (const seg of sorted) {
    const norm = normalizeSpeechText(seg.text);
    const prev = merged.at(-1);
    // Within a single chunk even consecutive identical words can be intentional.
    if (prev && seg.chunkIndex === prev.chunkIndex + 1 && Math.min(prev.endSec, seg.endSec) - Math.max(prev.startSec, seg.startSec) > 0.039) {
      let joined = norm && norm === normalizeSpeechText(prev.text) ? prev.text : '';
      // Only suppress a clipped fragment confined to the shared audio (+ one timing tick).
      const left = normalizeSpeechText(prev.text);
      const fragment = t => /^[\p{Script=Han}]{4,}$/u.test(t);
      if (!joined && fragment(left) && norm.startsWith(left)
          && prev.startSec >= planned[seg.chunkIndex].startSec - 0.2) joined = seg.text;
      if (!joined && fragment(norm) && left.endsWith(norm)
          && seg.endSec <= planned[prev.chunkIndex].endSec + 0.2) joined = prev.text;
      // Require a substantial exact CJK suffix/prefix. Never collapse mere containment.
      const max = Math.min(left.length - 1, norm.length - 1, Math.ceil((prev.endSec - seg.startSec) * 10));
      for (let n = max; !joined && n >= 4; n--) {
        const prefix = seg.text.slice(0, n);
        if (/^[\p{Script=Han}]+$/u.test(prefix) && prev.text.endsWith(prefix)) joined = prev.text + seg.text.slice(n);
      }
      if (joined) {
        prev.startSec = Math.min(prev.startSec, seg.startSec);
        prev.text = joined;
        prev.endSec = Math.max(prev.endSec, seg.endSec);
        prev.chunkIndex = seg.chunkIndex;
        continue;
      }
    }
    merged.push({ ...seg });
  }
  return merged.sort((a, b) => a.startSec - b.startSec || a.endSec - b.endSec);
}

function roundTime(n) { return Math.round(Number(n) * 1000) / 1000; }

function normalizeReturnedChunk(out, chunk, provider) {
  if (!out || typeof out !== 'object') return { ok: false, error: 'empty_asr_result' };
  if (out.ok === false) return { ok: false, error: String(out.error || out.message || 'asr_failed'), code: out.code || 'audio.chunk_failed' };
  const rawSegments = Array.isArray(out.segments) ? out.segments : Array.isArray(out.evidence) ? out.evidence : [];
  let text = typeof out.text === 'string' ? out.text.trim() : '';
  const segments = [];
  for (const raw of rawSegments) {
    if (!raw || typeof raw !== 'object') continue;
    const s = Number(raw.startSec ?? raw.start ?? raw.startTime ?? 0);
    let e = Number(raw.endSec ?? raw.end ?? raw.endTime ?? (Number.isFinite(s) ? s + 1 : NaN));
    const t = String(raw.text || '').trim();
    if (!t || !Number.isFinite(s) || !Number.isFinite(e)) continue;
    if (e < s) e = s;
    segments.push({ startSec: roundTime(chunk.startSec + Math.max(0, s)), endSec: roundTime(chunk.startSec + Math.max(e, s)), text: t, chunkIndex: chunk.index, provider: raw.provider || provider, ...((raw.model || out.model) ? { model: raw.model || out.model } : {}), source: 'asr' });
  }
  if (!segments.length && text) {
    segments.push({ startSec: chunk.startSec, endSec: chunk.endSec, text, chunkIndex: chunk.index, provider, ...(out.model ? { model: out.model } : {}), source: 'asr' });
  }
  if (!text && segments.length) text = segments.map((s) => s.text).join(' ');
  if (!Array.isArray(out.segments) && Array.isArray(out.evidence) && segments.length) text = text || segments.map((s) => s.text).join(' ');
  return { ok: true, text, segments, provider: out.provider || provider, ...(out.model ? { model: out.model } : {}) };
}

async function defaultExtractChunk({ filePath, startSec, durationSec, outPath, timeoutMs, threads }) {
  const args = ['-hide_banner', '-loglevel', 'error', '-nostdin', '-y', '-ss', String(startSec), '-t', String(durationSec), '-i', filePath, '-vn', '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', '-threads', String(threads), outPath];
  await execFileAsync('ffmpeg', args, { timeout: timeoutMs, windowsHide: true, maxBuffer: 8 * 1024 * 1024 });
  return outPath;
}

export async function probeAudioDuration(filePath, options = {}) {
  try {
    const { stdout } = await execFileAsync(options.ffprobePath || 'ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', filePath], { timeout: options.timeoutMs || 15000, windowsHide: true, encoding: 'utf8' });
    const n = Number(String(stdout || '').trim());
    return Number.isFinite(n) && n > 0 ? n : null;
  } catch { return null; }
}

function isPathLike(cmd) { return path.isAbsolute(cmd) || /[\\/]/.test(cmd); }

function resolveBackend(opts, cfg) {
  const chunked = cfg.audio?.chunked || {};
  if (typeof opts.runCommand === 'function') return { kind: 'hook', provider: 'asr:local_hook', available: true };
  const serviceUrl = String(opts.serviceUrl || chunked.serviceUrl || '').trim();
  if (serviceUrl) {
    if (!isLoopbackUrl(serviceUrl)) return { kind: 'service', available: false, code: 'audio.local_service_loopback_required' };
    return { kind: 'service', provider: 'asr:local_service', available: true, serviceUrl };
  }
  const localCmd = String(opts.localCmd || cfg.audio?.localCmd || chunked.localCmd || '').trim();
  if (localCmd) {
    if (isPathLike(localCmd)) {
      try { if (!fs.statSync(localCmd).isFile()) return { kind: 'cmd', provider: 'asr:local_cmd', available: false, code: 'audio.local_cmd_missing', localCmd }; }
      catch { return { kind: 'cmd', provider: 'asr:local_cmd', available: false, code: 'audio.local_cmd_missing', localCmd }; }
    }
    return { kind: 'cmd', provider: 'asr:local_cmd', available: true, localCmd };
  }
  return { kind: 'none', available: false, code: 'audio.local_unavailable' };
}

function parseCommandOutput(stdout, provider, chunk) {
  const raw = String(stdout || '').trim();
  if (!raw) return { ok: false, error: 'empty local ASR output' };
  if (raw.startsWith('{') || raw.startsWith('[')) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) return { ok: true, text: parsed.map((s) => s.text || '').join(' '), segments: parsed };
      if (parsed && typeof parsed === 'object') return parsed;
    } catch {}
  }
  return { ok: true, text: raw };
}

function makeDefaultRunner(backend, opts, cfg, threads, timeoutMs) {
  if (backend.kind === 'hook') return (chunkPath, language, ctx) => opts.runCommand(chunkPath, language, ctx);
  if (backend.kind === 'service') {
    const fetchImpl = opts.fetchImpl || globalThis.fetch;
    const url = backend.serviceUrl.replace(/\/+$/, '') + '/transcribe';
    return async (chunkPath, language, ctx) => {
      const audio = await fs.promises.readFile(chunkPath);
      const body = { format: 'wav', language: language || 'zh', chunk: { index: ctx.chunk.index, startSec: ctx.chunk.startSec, endSec: ctx.chunk.endSec, durationSec: ctx.chunk.durationSec, overlapSec: ctx.overlapSec }, audioBase64: audio.toString('base64') };
      const res = await fetchImpl(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout ? AbortSignal.timeout(timeoutMs) : undefined });
      if (!res || !res.ok) throw new Error('local ASR service HTTP ' + (res?.status || 'unavailable'));
      const json = await res.json();
      if (!json || typeof json !== 'object') throw new Error('invalid local ASR service response');
      return json;
    };
  }
  if (backend.kind === 'cmd') {
    return async (chunkPath, language) => {
      const { stdout, stderr } = await execFileAsync(backend.localCmd, [chunkPath, language || 'zh'], { timeout: timeoutMs, windowsHide: true, maxBuffer: 8 * 1024 * 1024, env: { ...process.env, OMP_NUM_THREADS: String(threads), MKL_NUM_THREADS: String(threads), STELLAR_MEDIA_THREADS: String(threads) } });
      const parsed = parseCommandOutput(stdout, backend.provider, ctxDummy());
      if (!parsed || parsed.ok === false || (!parsed.text && !parsed.segments && !parsed.evidence)) {
        return { ok: false, error: parsed?.error || String(stderr || 'local ASR returned no text').trim().slice(0, 300) };
      }
      return parsed;
    };
  }
  return null;
}
function ctxDummy() { return { startSec: 0, endSec: 0, index: 0 }; }

function audioChunkCacheKey(identity, { language, plan, chunk, backendKind }) {
  const scope = identity.scope === 'public' ? 'public' : 'private';
  const input = {
    contentVersion: identity.contentVersion,
    cid: identity.cid,
    algorithm: identity.algorithm || 'audio-chunk-v1',
    scope,
    roleId: scope === 'private' ? (identity.roleId || '') : undefined,
    params: { ...(identity.params && typeof identity.params === 'object' ? identity.params : {}), language: language || '', chunkSec: plan.chunkSec, overlapSec: plan.overlapSec, chunk: { index: chunk.index, startSec: chunk.startSec, endSec: chunk.endSec }, backendKind },
  };
  return { ...input, ...buildMediaCacheKey(input) };
}

function coverageUnion(chunks, total, successful) {
  const ranges = chunks.filter((c) => successful.includes(c.index)).map((c) => [Math.max(0, c.startSec), Math.min(total, c.endSec)]).sort((a, b) => a[0] - b[0]);
  const merged = [];
  for (const [s, e] of ranges) {
    if (!(e > s)) continue;
    const last = merged[merged.length - 1];
    if (last && s <= last[1] + 1e-6) last[1] = Math.max(last[1], e); else merged.push([s, e]);
  }
  const cover = merged.reduce((sum, [s, e]) => sum + (e - s), 0);
  const missing = [];
  let cursor = 0;
  for (const [s, e] of merged) { if (s > cursor + 1e-6) missing.push({ startSec: roundTime(cursor), endSec: roundTime(s) }); cursor = Math.max(cursor, e); }
  if (cursor < total - 1e-6) missing.push({ startSec: roundTime(cursor), endSec: roundTime(total) });
  return { cover: roundTime(cover), missing };
}

/**
 * Chunked local audio transcription. Each 20–30 s chunk goes through one of:
 * an injected runCommand hook, a loopback-only local HTTP service, or an
 * explicitly configured local executable. No remote/paid ASR is invoked here.
 */
export async function transcribeAudioChunks(options = {}) {
  const cfg = options.cfg || {};
  const filePath = String(options.filePath || '');
  const unavailable = (code, extra = {}) => ({ ok: false, available: false, code, provider: '', text: '', segments: [], evidence: [], chunks: [], coverage: { totalSec: 0, processedSec: 0, transcribedSec: 0, missing: [] }, stats: { chunkCount: 0, cacheHits: 0, asrCalls: 0 } , checkpoint: null, ...extra });
  if (!filePath) return unavailable('audio.source_missing');
  try { if (!fs.statSync(filePath).isFile()) return unavailable('audio.source_missing'); } catch { return unavailable('audio.source_missing'); }
  const backend = resolveBackend(options, cfg);
  if (!backend.available) return unavailable(backend.code || 'audio.local_unavailable');
  let durationSec = Number(options.durationSec);
  if (!Number.isFinite(durationSec) || durationSec <= 0) {
    durationSec = await probeAudioDuration(filePath, { timeoutMs: Number(cfg.audio?.chunked?.probeTimeoutMs) || 15000 });
  }
  if (!Number.isFinite(durationSec) || durationSec <= 0) return unavailable('audio.duration_unavailable', { available: true });
  const chunked = cfg.audio?.chunked || {};
  const chunkSec = clampNumber(options.chunkSec ?? chunked.chunkSec, AUDIO_CHUNK_MIN_SEC, AUDIO_CHUNK_MAX_SEC, AUDIO_CHUNK_DEFAULT_SEC);
  const overlapSec = clampNumber(options.overlapSec ?? chunked.overlapSec, 0, 5, AUDIO_CHUNK_DEFAULT_OVERLAP_SEC);
  const plan = { chunkSec, overlapSec };
  const planned = planAudioChunks(durationSec, plan);
  const threads = Math.max(1, Math.min(3, Math.trunc(Number(options.threads ?? cfg.media?.resources?.cpuThreads ?? process.env.STELLAR_MEDIA_THREADS) || 2)));
  const timeoutMs = Math.max(100, Number(options.timeoutMs ?? chunked.timeoutMs ?? 45000) || 45000);
  const extractTimeoutMs = Math.max(100, Number(options.extractTimeoutMs ?? chunked.extractTimeoutMs ?? 30000) || 30000);
  const language = String(options.language || cfg.audio?.asr?.language || 'zh');
  const provider = backend.provider;
  const runner = makeDefaultRunner(backend, options, cfg, threads, timeoutMs);
  const cache = options.cache || null;
  const identity = options.cacheIdentity || null;
  const useCache = Boolean(cache && identity && identity.contentVersion && identity.cid);
  const extractChunk = typeof options.extractChunk === 'function' ? options.extractChunk : defaultExtractChunk;
  let tempDir = '';
  try { tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stellar-media-chunks-')); } catch { tempDir = ''; }
  const chunks = [];
  let cacheHits = 0; let asrCalls = 0; let cacheWrites = 0; let cacheErrors = 0;
  const checkpoint = { totalChunks: planned.length, completedChunkIndexes: [], failedChunkIndexes: [], cacheHits: 0, asrCalls: 0 };
  let lastRawProvider = provider;
  try {
    for (const chunk of planned) {
      if (options.signal?.aborted) break;
      const ck = { ...chunk, overlapSec };
      const entry = { index: ck.index, startSec: ck.startSec, endSec: ck.endSec, durationSec: ck.durationSec, status: 'failed', text: '', provider, fromCache: false };
      let ckey = null;
      if (useCache) {
        try {
          const scope = identity.scope === 'public' ? 'public' : 'private';
          ckey = audioChunkCacheKey({ ...identity, roleId: scope === 'private' ? (identity.roleId || cache.roleId) : undefined }, { language, plan, chunk: ck, backendKind: backend.kind });
          const hit = await cache.get({ ...ckey, roleId: identity.roleId || (scope === 'private' ? cache.roleId : undefined) });
          if (hit?.hit && hit.value && (Array.isArray(hit.value.segments) || typeof hit.value.text === 'string')) {
            const cached = hit.value;
            cacheHits += 1;
            entry.status = 'ok'; entry.fromCache = true; entry.text = String(cached.text || '');
            entry.provider = cached.provider || provider;
            entry.segments = (Array.isArray(cached.segments) ? cached.segments : []).map((s) => ({ ...s, startSec: roundTime(Math.max(ck.startSec, Math.min(ck.endSec, Number(s.startSec) || ck.startSec))), endSec: roundTime(Math.max(ck.startSec, Math.min(ck.endSec, Number(s.endSec) || ck.endSec))), source: 'asr' }));
            if (!entry.segments.length && entry.text) entry.segments = [{ startSec: ck.startSec, endSec: ck.endSec, text: entry.text, chunkIndex: ck.index, provider: entry.provider, source: 'asr' }];
            chunks.push(entry); checkpoint.completedChunkIndexes.push(ck.index); continue;
          }
        } catch { cacheErrors += 1; }
      }
      const outPath = path.join(tempDir || os.tmpdir(), `chunk-${String(ck.index).padStart(3, '0')}.wav`);
      try {
        try { fs.mkdirSync(tempDir, { recursive: true }); } catch {}
        const extracted = await extractChunk({ chunk: ck, filePath, outPath, startSec: ck.startSec, durationSec: ck.durationSec, timeoutMs: extractTimeoutMs, threads, signal: options.signal });
        const chunkPath = typeof extracted === 'string' && extracted ? extracted : outPath;
        if (typeof options.extractChunk === 'function' && extracted == null) { /* hook may supply its own path */ }
        const raw = await runner(chunkPath, language, { chunk: ck, overlapSec, threads, chunkIndex: ck.index, timeoutMs, signal: options.signal });
        asrCalls += 1;
        const normalized = normalizeReturnedChunk(raw, ck, provider);
        if (!normalized.ok) { entry.error = normalized.error || 'asr_failed'; entry.code = normalized.code || 'audio.chunk_failed'; }
        else {
          lastRawProvider = raw?.provider || provider;
          entry.status = 'ok'; entry.text = normalized.text; entry.provider = raw?.provider || provider; entry.segments = normalized.segments;
          if (normalized.model) entry.model = normalized.model;
          if (useCache && ckey) {
            try {
              const put = await cache.put({ ...ckey, roleId: identity.roleId || (identity.scope === 'public' ? undefined : cache.roleId), value: { text: entry.text, segments: normalized.segments, provider: entry.provider, ...(entry.model ? { model: entry.model } : {}) } });
              if (put?.ok) cacheWrites += 1; else cacheErrors += 1;
            } catch { cacheErrors += 1; }
          }
        }
      } catch (err) {
        if (!entry.error) entry.error = String(err?.message || err || 'chunk_failed').slice(0, 500);
        if (err?.code) entry.code = String(err.code);
      }
      if (entry.status === 'ok') checkpoint.completedChunkIndexes.push(ck.index); else checkpoint.failedChunkIndexes.push(ck.index);
      checkpoint.cacheHits = cacheHits; checkpoint.asrCalls = asrCalls;
      if (typeof options.onCheckpoint === 'function') { try { options.onCheckpoint({ ...checkpoint }); } catch {} }
      chunks.push(entry);
      if (tempDir) { try { fs.rmSync(outPath, { force: true }); } catch {} }
    }
  } finally {
    if (tempDir) { try { fs.rmSync(tempDir, { recursive: true, force: true }); } catch {} }
  }
  checkpoint.cacheHits = cacheHits; checkpoint.asrCalls = asrCalls;
  const okChunks = chunks.filter((c) => c.status === 'ok');
  const failedChunks = chunks.filter((c) => c.status !== 'ok');
  const union = coverageUnion(planned, durationSec, okChunks.map((c) => c.index));
  const allSegments = okChunks.flatMap((c) => c.segments || []);
  const merged = mergeSegments(allSegments, planned).map((s) => ({ startSec: roundTime(s.startSec), endSec: roundTime(s.endSec), text: s.text, source: 'asr', provider: s.provider || provider, ...(s.model ? { model: s.model } : {}) }));
  const ok = okChunks.length === planned.length && failedChunks.length === 0;
  const partial = !ok && okChunks.length > 0;
  const cacheHitRatio = planned.length ? cacheHits / planned.length : 0;
  let resultProvider = lastRawProvider || provider;
  const chunkProviders = [...new Set(okChunks.map((c) => c.provider).filter(Boolean))];
  if (chunkProviders.length === 1) resultProvider = chunkProviders[0];
  const stats = { chunkCount: planned.length, okChunks: okChunks.length, failedChunks: failedChunks.length, cacheHits, cacheWrites, cacheErrors, asrCalls, cacheHitRatio: Math.round(cacheHitRatio * 1000) / 1000, chunkSec, overlapSec, threads };
  const out = {
    ok, partial, available: true, code: ok ? '' : (partial ? 'audio.partial_chunks' : 'audio.all_chunks_failed'),
    provider: resultProvider, text: merged.map((s) => s.text).join('\n'), segments: merged, evidence: merged,
    chunks, coverage: { totalSec: roundTime(durationSec), processedSec: union.cover, transcribedSec: union.cover, missing: union.missing, coverageRatio: durationSec ? Math.round((union.cover / durationSec) * 1000) / 1000 : 0 },
    stats, checkpoint,
  };
  if (options.fullText === true) out.text = okChunks.map((c) => c.text).filter(Boolean).join('\n');
  return out;
}
