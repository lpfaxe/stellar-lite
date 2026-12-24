#!/usr/bin/env node
/**
 * HTTP wrapper for the local Audio Events & Scene Worker (CED-Base ONNX + MiDashengLM-0.6B).
 * Runs Python inference as short-lived subprocesses so model RAM is 0 when idle.
 * Binds strictly to loopback (127.0.0.1 / ::1 / localhost) and exposes to ECS via SSH reverse tunnel.
 */
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');

export const AUDIO_WORKER_VERSION = '1.0.0';
const MAX_BODY_BYTES = 12 * 1024 * 1024;
const CACHE_TTL_MS = 300_000;
const MAX_CACHE = 20;
const MAX_QUEUE = 4;
const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost']);

function writeJson(res, status, body) {
  const data = Buffer.from(JSON.stringify(body));
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': data.length,
    'Cache-Control': 'no-store',
  });
  res.end(data);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY_BYTES) {
        reject(Object.assign(new Error('request body too large'), { code: 'body_too_large', status: 413 }));
        try { req.destroy(); } catch {}
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
      } catch {
        reject(Object.assign(new Error('invalid JSON body'), { code: 'bad_json', status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

export function loadAudioWorkerConfig(cfgFile) {
  const abs = path.isAbsolute(cfgFile) ? cfgFile : path.resolve(REPO_ROOT, cfgFile);
  if (!fs.existsSync(abs)) throw new Error(`audio worker config not found: ${abs}`);
  const parsed = JSON.parse(fs.readFileSync(abs, 'utf8').replace(/^\uFEFF/, ''));
  return { ...parsed, _configPath: abs };
}

function safeExt(fmt = '') {
  const s = String(fmt || 'wav').trim().toLowerCase().replace(/[^a-z0-9]/g, '');
  return s ? `.${s}` : '.wav';
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, Math.max(10, ms)));
}

export async function waitForRvcIdle({ rvcCheckUrl = '', timeoutMs = 20000, fetchImpl = fetch } = {}) {
  const url = String(rvcCheckUrl || '').trim();
  if (!url) return { waitedMs: 0, skipped: true };
  const t0 = Date.now();
  const deadline = t0 + Math.max(0, Number(timeoutMs) || 20000);
  while (Date.now() < deadline) {
    try {
      const resp = await fetchImpl(url, { signal: AbortSignal.timeout(1500) });
      if (!resp.ok) break;
      const data = await resp.json().catch(() => null);
      const active = Number(data?.rvc?.activeRequests || 0);
      if (active <= 0) {
        return { waitedMs: Date.now() - t0, activeRequests: 0 };
      }
    } catch {
      break;
    }
    await sleep(1000);
  }
  return { waitedMs: Date.now() - t0, timedOut: Date.now() >= deadline };
}

export function createAudioEventsServer({
  config,
  host = '127.0.0.1',
  port = 8792,
  log = console.log,
  execFileImpl = execFileAsync,
  fetchImpl = fetch,
  analyzeRunner = null,
} = {}) {
  if (!LOOPBACK.has(String(host))) {
    throw new Error('audio worker HTTP must bind to loopback only');
  }

  const jobs = new Map();
  let busy = false;
  let queueCount = 0;
  let tailChain = Promise.resolve();
  let lastRun = null;

  function pruneCache() {
    if (jobs.size <= MAX_CACHE) return;
    const entries = [...jobs.entries()].sort((a, b) => (a[1].at || 0) - (b[1].at || 0));
    while (entries.length > MAX_CACHE) {
      const item = entries.shift();
      jobs.delete(item[0]);
    }
  }

  async function defaultAnalyzeRunner(payload) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'stellar-audio-ev-'));
    const inExt = safeExt(payload.format);
    const inPath = path.join(tmpDir, `input${inExt}`);
    const wavPath = path.join(tmpDir, 'norm.wav');
    const maxSec = Math.max(1, Math.min(60, Number(payload.maxDurationSec) || Number(config.maxDurationSec) || 60));

    try {
      fs.writeFileSync(inPath, payload.buffer);
      const ffmpegBin = String(config.ffmpegBin || 'ffmpeg');
      await execFileImpl(ffmpegBin, [
        '-y', '-hide_banner', '-loglevel', 'error',
        '-i', inPath,
        '-vn', '-ac', '1', '-ar', '16000',
        '-t', String(maxSec),
        '-acodec', 'pcm_s16le',
        wavPath,
      ], { timeout: 30000, maxBuffer: 512 * 1024 });

      const pyExe = path.isAbsolute(String(config.pythonExe || ''))
        ? String(config.pythonExe)
        : path.resolve(REPO_ROOT, String(config.pythonExe || 'data/state/audio-worker/venv/Scripts/python.exe'));
      const analyzePy = path.join(__dirname, 'analyze.py');
      const pyArgs = [
        analyzePy,
        '--wav', wavPath,
        '--config', config._configPath,
        '--sed', payload.includeSed === false ? '0' : '1',
        '--caption', payload.includeCaption === false ? '0' : '1',
        '--max-duration', String(maxSec),
      ];
      if (payload.prompt) {
        pyArgs.push('--prompt', String(payload.prompt).slice(0, 500));
      }

      const { stdout } = await execFileImpl(pyExe, pyArgs, {
        timeout: 120000,
        maxBuffer: 2 * 1024 * 1024,
        windowsHide: true,
      });
      const parsed = JSON.parse(String(stdout || '').trim());
      if (!parsed || parsed.ok !== true) {
        throw Object.assign(new Error(parsed?.error || 'audio analyzer failed'), { code: parsed?.code || 'analyze_failed', status: 500 });
      }
      return parsed;
    } finally {
      try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
    }
  }

  const runAnalyzer = typeof analyzeRunner === 'function' ? analyzeRunner : defaultAnalyzeRunner;

  function enqueueTask(taskFn) {
    if (queueCount >= MAX_QUEUE) {
      return Promise.reject(Object.assign(new Error('audio worker queue is full'), { code: 'worker_busy', status: 429 }));
    }
    queueCount += 1;
    const run = tailChain.then(async () => {
      busy = true;
      try {
        return await taskFn();
      } finally {
        busy = false;
      }
    });
    tailChain = run.catch(() => {}).finally(() => {
      queueCount = Math.max(0, queueCount - 1);
    });
    return run;
  }

  async function runOne(id, body) {
    const b64 = String(body.audioBase64 || '').replace(/^data:[^,]+,/, '').trim();
    if (!b64) {
      throw Object.assign(new Error('audioBase64 is required'), { code: 'bad_audio', status: 400 });
    }
    const buf = Buffer.from(b64, 'base64');
    if (!buf.length) {
      throw Object.assign(new Error('decoded audio is empty'), { code: 'bad_audio', status: 400 });
    }

    return enqueueTask(async () => {
      const t0 = Date.now();
      const rvcWait = await waitForRvcIdle({
        rvcCheckUrl: config.rvcCheckUrl,
        timeoutMs: config.rvcWaitTimeoutMs,
        fetchImpl,
      });
      const res = await runAnalyzer({
        jobId: id,
        buffer: buf,
        format: body.format || 'wav',
        prompt: typeof body.prompt === 'string' ? body.prompt : '',
        maxDurationSec: body.maxDurationSec,
        includeSed: body.includeSed !== false,
        includeCaption: body.includeCaption !== false,
      });
      const totalMs = Date.now() - t0;
      lastRun = {
        at: Date.now(),
        totalMs,
        peakRssMb: res.peakRssMb || 0,
        durationSec: res.durationSec || 0,
        eventCount: Array.isArray(res.events) ? res.events.length : 0,
        rvcWaitedMs: rvcWait.waitedMs || 0,
      };
      return {
        ...res,
        totalMs,
        rvcWaitedMs: rvcWait.waitedMs || 0,
      };
    });
  }

  const server = http.createServer(async (req, res) => {
    const t0 = Date.now();
    let status = 200;
    try {
      const u = new URL(req.url || '/', 'http://127.0.0.1');
      if (req.method === 'GET' && u.pathname === '/health') {
        writeJson(res, 200, {
          ok: true,
          service: 'audio-worker',
          version: AUDIO_WORKER_VERSION,
          busy,
          queueLength: queueCount,
          cacheSize: jobs.size,
          engines: {
            sed: 'mispeech/ced-base (ONNX)',
            caption: `mispeech/midashenglm-0.6b (${config.captionDtype || 'bfloat16'})`,
          },
          rvcCheckUrl: config.rvcCheckUrl || '',
          lastRun,
        });
        return;
      }

      if (req.method !== 'POST' || u.pathname !== '/analyze') {
        status = 404;
        writeJson(res, 404, { ok: false, code: 'not_found', error: 'unknown route' });
        return;
      }

      const body = await readBody(req);
      const id = String(body.jobId || `ae-${Date.now().toString(36)}-${Math.random().toString(16).slice(2, 8)}`).trim();
      if (!/^[A-Za-z0-9._:-]{1,120}$/.test(id)) {
        status = 400;
        writeJson(res, 400, { ok: false, code: 'bad_job_id', error: 'jobId must be 1-120 safe characters' });
        return;
      }

      const existing = jobs.get(id);
      if (existing && existing.value && Date.now() - existing.at < CACHE_TTL_MS) {
        writeJson(res, 200, { jobId: id, ...existing.value, cached: true });
        return;
      }

      let entry = existing;
      if (!entry || !entry.promise) {
        const promise = runOne(id, body).then(
          (value) => {
            jobs.set(id, { at: Date.now(), value });
            pruneCache();
            return value;
          },
          (err) => {
            jobs.delete(id);
            throw err;
          },
        );
        entry = { at: Date.now(), promise, value: null };
        jobs.set(id, entry);
        pruneCache();
      }
      const value = await entry.promise;
      writeJson(res, 200, { jobId: id, ...value });
    } catch (err) {
      status = Number(err?.status) || 500;
      writeJson(res, status, {
        ok: false,
        code: String(err?.code || 'audio_worker_error'),
        error: String(err?.message || err).slice(0, 500),
      });
    } finally {
      try {
        log(JSON.stringify({
          evt: 'audio_worker.http',
          method: req.method,
          path: (req.url || '').split('?')[0].slice(0, 80),
          status,
          ms: Date.now() - t0,
        }));
      } catch {}
    }
  });

  return {
    server,
    listen: () => new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => {
        const a = server.address();
        resolve({ host, port: a && a.port });
      });
    }),
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

function startCli() {
  let parsed;
  try {
    parsed = parseArgs({
      options: {
        config: { type: 'string' },
        port: { type: 'string' },
        host: { type: 'string' },
        help: { type: 'boolean', short: 'h' },
      },
      strict: true,
      allowPositionals: false,
    });
  } catch (e) {
    console.error(String(e.message || e));
    process.exitCode = 2;
    return;
  }

  const v = parsed.values;
  if (v.help) {
    console.log('node server.mjs --config data/state/audio-worker/config.json [--port 8792] [--host 127.0.0.1]');
    return;
  }
  const cfgFile = v.config || process.env.AUDIO_WORKER_CONFIG || '';
  if (!cfgFile) {
    console.error('missing --config');
    process.exitCode = 2;
    return;
  }
  let config;
  try {
    config = loadAudioWorkerConfig(cfgFile);
  } catch (e) {
    console.error(e.message);
    process.exitCode = 2;
    return;
  }

  const host = v.host || '127.0.0.1';
  const port = Number(v.port || 8792) || 8792;
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    console.error('invalid port');
    process.exitCode = 2;
    return;
  }
  if (!LOOPBACK.has(host)) {
    console.error('refusing non-loopback host; use SSH reverse tunnel');
    process.exitCode = 2;
    return;
  }

  const srv = createAudioEventsServer({ config, host, port });
  srv.listen()
    .then((a) => {
      console.log(JSON.stringify({ ok: true, listening: `http://${a.host === '::1' ? '[::1]' : a.host}:${a.port}`, service: 'audio-worker' }));
    })
    .catch((e) => {
      console.error(String(e.message || e));
      process.exitCode = 1;
    });
  process.on('SIGINT', () => srv.close().finally(() => process.exit(0)));
  process.on('SIGTERM', () => srv.close().finally(() => process.exit(0)));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  startCli();
}
