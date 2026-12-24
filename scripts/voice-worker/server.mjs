#!/usr/bin/env node
/**
 * HTTP wrapper for the extracted Voice Worker. It only synthesizes audio; it
 * never sends QQ messages. Bind to loopback and expose to ECS through an SSH
 * reverse tunnel, never a public port. No authentication; trusted local only.
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { synthesize, WORKER_VERSION, loadConfig } from './index.mjs';
import { createRvcLifecycle } from './rvc-lifecycle.mjs';

const MAX_BODY = 65536;
const CACHE_TTL_MS = 300000;
const MAX_JOBS = 20;
const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost']);

function writeJson(res, status, body) {
  const data = Buffer.from(JSON.stringify(body));
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': data.length, 'Cache-Control': 'no-store' });
  res.end(data);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', function (c) { size += c.length; if (size > MAX_BODY) { reject(Object.assign(new Error('request body too large'), { code: 'body_too_large', status: 413 })); try { req.destroy(); } catch {} return; } chunks.push(c); });
    req.on('end', function () { try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); } catch { reject(Object.assign(new Error('invalid JSON body'), { code: 'bad_json', status: 400 })); } });
    req.on('error', function (e) { reject(e); });
  });
}

export function createVoiceHttpServer({ config, host = '127.0.0.1', port = 8791, log = console.log } = {}) {
  if (!LOOPBACK.has(String(host))) throw new Error('voice worker HTTP must bind to loopback only');
  const jobs = new Map();
  const isRvc = String(config.provider || 'edge-tts').toLowerCase() === 'rvc';
  const lifecycle = isRvc ? createRvcLifecycle({ config, log: function (o) { log(JSON.stringify(o)); } }) : null;
  function pruneJobs() {
    if (jobs.size <= MAX_JOBS) return;
    const entries = [...jobs.entries()].sort(function (a, b) { return (a[1].at || 0) - (b[1].at || 0); });
    while (entries.length > MAX_JOBS) { const item = entries.shift(); jobs.delete(item[0]); }
  }
  async function runOne(id, text) {
    const doSynth = function () { return synthesize(text, config); };
    const res = lifecycle ? await lifecycle.withServer(doSynth) : await doSynth();
    const buf = fs.readFileSync(res.file);
    const ext = path.extname(res.file).toLowerCase();
    const mime = ext === '.wav' ? 'audio/wav' : 'audio/mpeg';
    try { fs.unlinkSync(res.file); } catch {}
    if (res.baseFile) { try { fs.unlinkSync(res.baseFile); } catch {} }
    return { ok: true, provider: res.provider, voice: res.voice, bytes: res.bytes, elapsedMs: res.elapsedMs, retries: res.retries, stages: res.stages, format: ext === '.wav' ? 'wav' : 'mp3', mime: mime, audioBase64: buf.toString('base64') };
  }
  const server = http.createServer(async (req, res) => {
    const t0 = Date.now(); let status = 200;
    try {
      const u = new URL(req.url || '/', 'http://127.0.0.1');
      if (req.method === 'GET' && u.pathname === '/health') {
        writeJson(res, 200, { ok: true, service: 'voice-worker', version: WORKER_VERSION, provider: config.provider || 'edge-tts', rvcConfigured: Boolean(config.rvc && config.rvc.model), cacheSize: jobs.size, rvc: lifecycle ? lifecycle.status() : null });
        return;
      }
      if (req.method !== 'POST' || u.pathname !== '/synthesize') { status = 404; writeJson(res, 404, { ok: false, code: 'not_found', error: 'unknown route' }); return; }
      const body = await readBody(req);
      const id = String(body.jobId || '').trim();
      const text = typeof body.text === 'string' ? body.text : '';
      if (!/^[A-Za-z0-9._:-]{1,120}$/.test(id)) { status = 400; writeJson(res, 400, { ok: false, code: 'bad_job_id', error: 'jobId must be 1-120 safe characters' }); return; }
      const existing = jobs.get(id);
      if (existing && existing.value && Date.now() - existing.at < CACHE_TTL_MS) { writeJson(res, 200, Object.assign({ jobId: id }, existing.value, { cached: true })); return; }
      let entry = existing;
      if (!entry || !entry.promise) {
        const promise = runOne(id, text).then(function (value) {
          jobs.set(id, { at: Date.now(), value: value });
          pruneJobs();
          return value;
        }, function (err) { jobs.delete(id); throw err; });
        entry = { at: Date.now(), promise: promise, value: null };
        jobs.set(id, entry);
        pruneJobs();
      }
      const value = await entry.promise;
      writeJson(res, 200, Object.assign({ jobId: id }, value));
    } catch (err) {
      status = Number(err && err.status) || 500;
      writeJson(res, status, { ok: false, code: String((err && err.code) || 'voice_worker_error'), error: String((err && err.message) || err).slice(0, 500) });
    } finally {
      try { log(JSON.stringify({ evt: 'voice_worker.http', method: req.method, path: (req.url || '').split('?')[0].slice(0, 80), status: status, ms: Date.now() - t0 })); } catch {}
    }
  });
  return { server, lifecycle, listen: function () { return new Promise(function (resolve, reject) { server.once('error', reject); server.listen(port, host, function () { const a = server.address(); resolve({ host: host, port: a && a.port }); }); }); }, close: async function () { await new Promise(function (resolve) { server.close(function () { resolve(); }); }); if (lifecycle) await lifecycle.close(); } };
}

function startCli() {
  let parsed;
  try { parsed = parseArgs({ options: { config: { type: 'string' }, port: { type: 'string' }, host: { type: 'string' }, help: { type: 'boolean', short: 'h' } }, strict: true, allowPositionals: false }); }
  catch (e) { console.error(String(e.message || e)); process.exitCode = 2; return; }
  const v = parsed.values;
  if (v.help) { console.log('node server.mjs --config C:/path/voice-worker.config.json [--port 8791] [--host 127.0.0.1]'); return; }
  const cfgFile = v.config || process.env.VOICE_WORKER_CONFIG || '';
  if (!cfgFile) { console.error('missing --config'); process.exitCode = 2; return; }
  let config;
  try { config = loadConfig(cfgFile); } catch (e) { console.error(e.message); process.exitCode = 2; return; }
  const host = v.host || '127.0.0.1';
  const port = Number(v.port || 8791) || 8791;
  if (!Number.isInteger(port) || port < 1 || port > 65535) { console.error('invalid port'); process.exitCode = 2; return; }
  if (!LOOPBACK.has(host)) { console.error('refusing non-loopback host; use SSH reverse tunnel'); process.exitCode = 2; return; }
  const h = createVoiceHttpServer({ config, host: host, port: port });
  h.listen().then(function (a) { console.log(JSON.stringify({ ok: true, listening: 'http://' + (a.host === '::1' ? '[::1]' : a.host) + ':' + a.port, provider: config.provider || 'edge-tts' })); }).catch(function (e) { console.error(String(e.message || e)); process.exitCode = 1; });
  process.on('SIGINT', function () { h.close().finally(function () { process.exit(0); }); });
  process.on('SIGTERM', function () { h.close().finally(function () { process.exit(0); }); });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) startCli();
