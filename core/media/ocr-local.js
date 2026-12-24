import fs from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { buildMediaCacheKey } from './media-cache.js';
import { isLoopbackUrl } from './local-capabilities.js';

const execFileAsync = promisify(execFile);
export const OCR_FALLBACK_DOC = 'docs/changes/2026-12-18-media-2b-cpu-media.md';

function makeUnavailable(code, extra = {}) {
  return {
    ok: false, status: 'unavailable', available: false, code, evidence: [], byFrame: [], stats: { frames: 0, uniqueFrames: 0, duplicateFrames: 0, backendCalls: 0, cacheHits: 0, cacheWrites: 0 },
    fallback: {
      recipeDoc: OCR_FALLBACK_DOC, installsPerformed: false, modelDownloaded: false,
      summary: '仅当本机已有 OCR 引擎时可用；本次没有安装或下载任何依赖。',
      steps: [
        '在宿主聊天中另行确认后，才可为当前用户安装系统级 OCR 引擎（如 Tesseract）及所需语言包。',
        '将 core/media/ocr-local.js 的 runFrame 钩子接到已有的本地识别函数或 loopback 服务；不要回退到付费远端 OCR。',
        '若服务器配有可用 OCR API，可显式调用既有 tools/media ocr 通道；本模块不自动发起该调用。',
      ],
    },
    ...extra,
  };
}

function frameHashOf(frame) {
  if (frame.imageSha256 || frame.sha256 || frame.hash) return String(frame.imageSha256 || frame.sha256 || frame.hash);
  const p = frame.imagePath || frame.path;
  if (p) {
    try { return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex'); } catch {}
    return 'path:' + crypto.createHash('sha256').update(path.resolve(String(p))).digest('hex');
  }
  return 'frame:' + crypto.createHash('sha256').update(JSON.stringify({ id: frame.frameId, time: frame.timeSec })).digest('hex');
}

function normalizeOcrResult(raw, provider) {
  if (!raw || typeof raw !== 'object') return { ok: false, error: 'empty OCR result' };
  if (raw.ok === false) return { ok: false, error: String(raw.error || raw.message || 'ocr_failed') };
  const text = String(raw.text ?? raw.value ?? '').trim();
  const out = { ok: true, text, provider: raw.provider || provider };
  const conf = Number(raw.confidence ?? raw.score);
  if (Number.isFinite(conf)) out.confidence = conf;
  if (raw.engine) out.engine = String(raw.engine);
  if (raw.model) out.model = String(raw.model);
  return out;
}

function ocrCacheKey(identity, frameHash, roleId) {
  const scope = identity.scope === 'public' ? 'public' : 'private';
  const input = {
    contentVersion: identity.contentVersion, cid: identity.cid,
    algorithm: identity.algorithm || 'ocr-frame-v1', scope,
    roleId: scope === 'private' ? (identity.roleId || roleId || '') : undefined,
    params: { ...(identity.params && typeof identity.params === 'object' ? identity.params : {}), frameHash },
  };
  const key = buildMediaCacheKey(input);
  return { ...input, ...key };
}

function resolveBackend(opts, cfg) {
  if (typeof opts.runFrame === 'function') return { available: true, kind: 'hook', provider: 'ocr:local_hook', runFrame: opts.runFrame };
  const cfgOcr = cfg.ocr || {}; const mediaOcr = cfg.media?.ocr || {};
  const serviceUrl = String(opts.serviceUrl || mediaOcr.localServiceUrl || cfgOcr.localServiceUrl || '').trim();
  if (serviceUrl) {
    if (!isLoopbackUrl(serviceUrl)) return { available: false, code: 'ocr.local_service_loopback_required' };
    const fetchImpl = opts.fetchImpl || globalThis.fetch;
    const url = serviceUrl.replace(/\/+$/, '') + '/ocr';
    return { available: true, kind: 'service', provider: 'ocr:local_service', runFrame: async (frame) => {
      const body = { frame: { frameId: frame.frameId, timeSec: frame.timeSec }, imageSha256: frame.imageSha256 || frame.hash || frame.sha256 || '' };
      if (frame.imagePath) { body.imagePath = frame.imagePath; try { body.imageBase64 = fs.readFileSync(frame.imagePath).toString('base64'); } catch {} }
      const res = await fetchImpl(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body), signal: AbortSignal.timeout ? AbortSignal.timeout(Number(opts.timeoutMs) || 45000) : undefined });
      if (!res || !res.ok) throw new Error('local OCR service HTTP ' + (res?.status || 'unavailable'));
      return res.json();
    } };
  }
  const localCmd = String(opts.localCmd || mediaOcr.localCmd || cfgOcr.localCmd || '').trim();
  if (localCmd) {
    if (path.isAbsolute(localCmd) || /[\\/]/.test(localCmd)) {
      try { if (!fs.statSync(localCmd).isFile()) return { available: false, code: 'ocr.local_cmd_missing' }; }
      catch { return { available: false, code: 'ocr.local_cmd_missing' }; }
    }
    return { available: true, kind: 'cmd', provider: 'ocr:local_cmd', runFrame: async (frame) => {
      if (!frame.imagePath) return { ok: false, error: 'frame imagePath missing for local OCR command' };
      const { stdout } = await execFileAsync(localCmd, [frame.imagePath], { timeout: Number(opts.timeoutMs) || 30000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 });
      const text = String(stdout || '').trim();
      if (text.startsWith('{')) { try { return JSON.parse(text); } catch {} }
      return { ok: true, text };
    } };
  }
  return { available: false, code: 'ocr.local_unavailable' };
}

/**
 * Local OCR frame hook. Never calls remote or paid OCR. Duplicate frames share
 * one backend call, and results can be cached by frame content hash.
 */
export async function runLocalOcrFrames(frames = [], options = {}) {
  const list = Array.isArray(frames) ? frames : [];
  const cfg = options.cfg || {};
  const backend = resolveBackend(options, cfg);
  if (!backend.available) return makeUnavailable(backend.code || 'ocr.local_unavailable');
  const cache = options.cache || null;
  const identity = options.cacheIdentity || null;
  const useCache = Boolean(cache && identity && identity.contentVersion && identity.cid);
  const localResults = new Map();
  const evidence = []; const byFrame = []; const uniqueHashes = new Set();
  let backendCalls = 0; let cacheHits = 0; let cacheWrites = 0; let cacheErrors = 0; let failures = 0;
  for (const frame of list) {
    const hash = frameHashOf(frame);
    uniqueHashes.add(hash);
    const timeSec = Number(frame.timeSec ?? frame.startSec ?? frame.time ?? 0);
    const startSec = Number(frame.startSec ?? timeSec);
    const endSec = Number(frame.endSec ?? timeSec);
    let result = localResults.get(hash); let fromCache = false;
    if (!result && useCache) {
      try {
        const key = ocrCacheKey({ ...identity, roleId: identity.scope === 'public' ? undefined : (identity.roleId || cache.roleId) }, hash, cache.roleId);
        const hit = await cache.get({ ...key, roleId: identity.scope === 'public' ? undefined : (identity.roleId || cache.roleId) });
        if (hit?.hit && hit.value && typeof hit.value === 'object' && typeof hit.value.text === 'string') {
          result = { ok: true, text: hit.value.text, ...(hit.value.model ? { model: hit.value.model } : {}), provider: hit.value.provider || backend.provider, ...(hit.value.confidence !== undefined ? { confidence: hit.value.confidence } : {}), ...(hit.value.engine ? { engine: hit.value.engine } : {}) };
          cacheHits += 1; fromCache = true;
        }
      } catch { cacheErrors += 1; }
    }

    if (!result) {
      try {
        backendCalls += 1;
        result = normalizeOcrResult(await backend.runFrame(frame, { hash, threads: options.threads || 2 }), backend.provider);
      } catch (err) { result = { ok: false, error: String(err?.message || err || 'ocr_failed') }; }
      localResults.set(hash, result);
      if (result.ok && useCache) {
        try {
          const key = ocrCacheKey({ ...identity, roleId: identity.scope === 'public' ? undefined : (identity.roleId || cache.roleId) }, hash, cache.roleId);
          const put = await cache.put({ ...key, roleId: identity.scope === 'public' ? undefined : (identity.roleId || cache.roleId), value: { text: result.text, ...(result.model ? { model: result.model } : {}), ...(result.confidence !== undefined ? { confidence: result.confidence } : {}), ...(result.engine ? { engine: result.engine } : {}), provider: result.provider || backend.provider } });
          if (put?.ok) cacheWrites += 1; else cacheErrors += 1;
        } catch { cacheErrors += 1; }
      }
    }
    const item = { source: 'ocr', timeSec, startSec, endSec, frameId: frame.frameId ?? null, frameHash: hash, text: result.ok ? String(result.text || '') : '' };
    if (result.ok) {
      if (result.confidence !== undefined) item.confidence = result.confidence;
      item.provider = result.provider || backend.provider;
      if (result.engine) item.engine = result.engine;
      if (result.model) item.model = result.model;
      evidence.push(item);
    } else {
      failures += 1;
      item.error = result.error || 'ocr_failed';
    }
    byFrame.push({ frameId: frame.frameId ?? null, frameHash: hash, timeSec, status: result.ok ? 'ok' : 'failed', fromCache, result: item });
  }
  const ok = failures === 0;
  return {
    ok, status: ok ? 'ok' : (evidence.length ? 'partial' : 'failed'), available: true, code: ok ? '' : 'ocr.frames_failed',
    provider: backend.provider, evidence, byFrame,
    stats: { frames: list.length, uniqueFrames: uniqueHashes.size, duplicateFrames: list.length - uniqueHashes.size, backendCalls, cacheHits, cacheWrites, cacheErrors, failedFrames: failures },
    fallback: null,
  };
}
