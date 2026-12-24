#!/usr/bin/env node
/**
 * Standalone local voice worker: Edge TTS and optional RVC conversion.
 * Extracted/adapted from @memef1f1y/dsh-plugin-tts 0.12.1 (MIT) host logic.
 * Not a DSH plugin; does not send QQ and does not listen on a port.
 * Use only over a trusted local channel; requests are not authenticated here.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { parseArgs } from 'node:util';
import { EDGE_WORKER_SRC } from './edge-worker-source.mjs';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const WORKER_VERSION = '0.1.0-extract.1';
export const SOURCE_PLUGIN = '@memef1f1y/dsh-plugin-tts 0.12.1';
const DEFAULT_VOICE = 'zh-CN-XiaoxiaoNeural';
const MAX_TEXT_CHARS = 300;
const DEFAULT_EDGE_TIMEOUT_MS = 45000;

export class VoiceWorkerError extends Error {
  constructor(message, code = 'voice_worker_error', cause = null) {
    super(message);
    this.name = 'VoiceWorkerError';
    this.code = code;
    if (cause) this.cause = cause;
  }
}

function fail(code, message, cause = null) {
  return new VoiceWorkerError(message, code, cause);
}

export function cleanText(text) {
  const t = String(text ?? '').trim();
  if (!t) throw fail('empty_text', '待合成文本不能为空');
  if (Array.from(t).length > MAX_TEXT_CHARS) throw fail('text_too_long', '文本超过 ' + MAX_TEXT_CHARS + ' 字，请由上层切片');
  if (t.includes('\u0000')) throw fail('bad_text', '文本包含 NUL 字符');
  return t.replace(/\r\n?/g, '\n');
}

export function prepareOutDir(input) {
  const dir = path.resolve(String(input || path.join(os.tmpdir(), 'stellar-voice-worker')));
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

function pruneOld(outDir, keep = 40) {
  try {
    const entries = fs.readdirSync(outDir, { withFileTypes: true })
      .filter(function (e) { return e.isFile() && /\.(mp3|wav)$/i.test(e.name); })
      .map(function (e) {
        const f = path.join(outDir, e.name);
        try { return { f: f, t: fs.statSync(f).mtimeMs }; } catch { return null; }
      })
      .filter(Boolean)
      .sort(function (a, b) { return b.t - a.t; });
    for (const e of entries.slice(keep)) { try { fs.unlinkSync(e.f); } catch {} }
  } catch {}
}

export async function synthesizeEdge(text, options = {}) {
  const clean = cleanText(text);
  const outDir = prepareOutDir(options.outDir);
  const voice = String(options.voice || DEFAULT_VOICE).trim() || DEFAULT_VOICE;
  const rate = String(options.rate || 'default');
  const pitch = String(options.pitch || 'default');
  const volume = String(options.volume || 'default');
  const timeoutMs = Math.max(1000, Number(options.timeoutMs) || DEFAULT_EDGE_TIMEOUT_MS);
  const t0 = Date.now();
  return await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', EDGE_WORKER_SRC, '--', voice, rate, pitch, volume], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      env: Object.assign({}, process.env, { DSH_TTS_OUT_DIR: outDir })
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(function () {
      timedOut = true;
      try { child.kill(); } catch {}
    }, timeoutMs);
    child.stdout.on('data', function (d) { if (stdout.length < 1000000) stdout += String(d); });
    child.stderr.on('data', function (d) { if (stderr.length < 1000000) stderr += String(d); });
    child.on('error', function (e) {
      clearTimeout(timer);
      reject(fail('edge_spawn_failed', '无法启动 Edge TTS worker：' + (e.message || e), e));
    });
    child.on('close', function (code) {
      clearTimeout(timer);
      if (timedOut) { reject(fail('edge_timeout', 'Edge TTS 超时（' + timeoutMs + 'ms），未自动再重试')); return; }
      if (code !== 0) { reject(fail('edge_failed', 'Edge TTS worker 退出 ' + code + '：' + (stderr.trim() || stdout.trim() || 'no output'))); return; }
      const m = stdout.match(/^OK (.+)$/m);
      if (!m) { reject(fail('edge_bad_output', 'Edge TTS worker 没有返回 OK 路径：' + (stdout.trim().slice(0, 400) || 'empty'))); return; }
      const file = m[1].trim();
      let st;
      try { st = fs.statSync(file); } catch (e) { reject(fail('edge_no_file', 'Edge TTS 路径不存在：' + file, e)); return; }
      if (!st.isFile() || st.size === 0) { reject(fail('edge_empty_file', 'Edge TTS 音频文件为空：' + file)); return; }
      pruneOld(outDir);
      const retryLines = stdout.match(/^RETRY (.*)$/gm) || [];
      resolve({ ok: true, provider: 'edge-tts', voice: voice, file: file, bytes: st.size, elapsedMs: Date.now() - t0, retries: retryLines.length });
    });
    try { child.stdin.end(clean); } catch (e) { try { child.kill(); } catch {} reject(fail('edge_stdin_failed', '写入 Edge TTS 输入失败：' + (e.message || e), e)); }
  });
}

const RVC_DEFAULTS = {
  baseUrl: 'http://127.0.0.1:4892',
  model: '',
  index: '',
  baseVoice: 'zh-CN-YunyangNeural',
  baseRate: 'default',
  basePitch: 'default',
  baseVolume: 'default',
  spkId: 0,
  f0File: '',
  f0Method: 'rmvpe',
  indexRate: 0.75,
  f0UpKey: 0,
  resampleSr: 40000,
  rmsMixRate: 0.25,
  protect: 0.33,
  filterRadius: 3
};
let rvcLoadedKey = '';

export function normalizeRvcConfig(raw = {}) {
  const c = raw || {};
  return {
    baseUrl: String(c.baseUrl || RVC_DEFAULTS.baseUrl).replace(/\/+$/, ''),
    model: String(c.model || '').trim(),
    index: String(c.index || '').trim(),
    baseVoice: String(c.baseVoice || RVC_DEFAULTS.baseVoice),
    baseRate: String(c.baseRate || RVC_DEFAULTS.baseRate),
    basePitch: String(c.basePitch || RVC_DEFAULTS.basePitch),
    baseVolume: String(c.baseVolume || RVC_DEFAULTS.baseVolume),
    spkId: Number(c.spkId ?? RVC_DEFAULTS.spkId),
    f0File: String(c.f0File || '').trim(),
    f0Method: String(c.f0Method || RVC_DEFAULTS.f0Method),
    indexRate: Number(c.indexRate ?? RVC_DEFAULTS.indexRate),
    f0UpKey: Number(c.f0UpKey ?? RVC_DEFAULTS.f0UpKey),
    resampleSr: Number(c.resampleSr ?? RVC_DEFAULTS.resampleSr),
    rmsMixRate: Number(c.rmsMixRate ?? RVC_DEFAULTS.rmsMixRate),
    protect: Number(c.protect ?? RVC_DEFAULTS.protect),
    filterRadius: Number(c.filterRadius ?? RVC_DEFAULTS.filterRadius)
  };
}

async function rvcJson(baseUrl, route, payload, timeoutMs) {
  let res;
  try {
    res = await fetch(baseUrl + route, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs)
    });
  } catch (e) {
    throw fail('rvc_unreachable', '无法连接本地 RVC 推理服务（' + baseUrl + '）：' + String((e && e.message) || e), e);
  }
  let data = null;
  try { data = await res.json(); } catch {}
  if (!res.ok) throw fail('rvc_http_' + res.status, 'RVC ' + route + ' 失败（HTTP ' + res.status + '）：' + String((data && data.message) || res.statusText));
  return data;
}

async function ensureRvcLoaded(cfg) {
  const key = cfg.model + '|' + cfg.index;
  if (key === rvcLoadedKey) return;
  await rvcJson(cfg.baseUrl, '/load', { model: cfg.model, index: cfg.index }, 180000);
  rvcLoadedKey = key;
}

async function rvcConvertBytes(cfg, audioBytes) {
  const data = await rvcJson(cfg.baseUrl, '/convert', {
    audio_base64: audioBytes.toString('base64'),
    params: {
      spk_id: cfg.spkId,
      f0_file: cfg.f0File || null,
      f0_method: cfg.f0Method,
      index_rate: cfg.indexRate,
      f0_up_key: cfg.f0UpKey,
      resample_sr: cfg.resampleSr,
      rms_mix_rate: cfg.rmsMixRate,
      protect: cfg.protect,
      filter_radius: cfg.filterRadius
    }
  }, 180000);
  if (!data || !data.audio_base64) throw fail('rvc_no_audio', 'RVC /convert 返回异常（没有 audio_base64）');
  return Buffer.from(data.audio_base64, 'base64');
}

export async function synthesizeRvc(text, options = {}) {
  cleanText(text);
  const cfg = normalizeRvcConfig(options.rvc || {});
  if (!cfg.model) throw fail('rvc_model_missing', '未配置 RVC 模型路径');
  const outDir = prepareOutDir(options.outDir);
  const t0 = Date.now();
  const stages = {};
  const base = await synthesizeEdge(text, {
    voice: cfg.baseVoice || options.voice,
    rate: cfg.baseRate,
    pitch: cfg.basePitch,
    volume: cfg.baseVolume,
    outDir: outDir,
    timeoutMs: options.timeoutMs
  });
  stages.baseMs = Date.now() - t0;
  const audioBytes = fs.readFileSync(base.file);
  const tLoad = Date.now();
  await ensureRvcLoaded(cfg);
  stages.loadMs = Date.now() - tLoad;
  const tConv = Date.now();
  let wavBytes;
  try {
    wavBytes = await rvcConvertBytes(cfg, audioBytes);
  } catch (e) {
    rvcLoadedKey = '';
    await ensureRvcLoaded(cfg);
    wavBytes = await rvcConvertBytes(cfg, audioBytes);
  }
  stages.convertMs = Date.now() - tConv;
  const file = path.join(outDir, 'voice-rvc-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8) + '.wav');
  fs.writeFileSync(file, wavBytes, { mode: 0o600 });
  pruneOld(outDir);
  return { ok: true, provider: 'rvc', file: file, bytes: wavBytes.length, baseFile: base.file, elapsedMs: Date.now() - t0, stages: stages, voice: cfg.baseVoice };
}

export async function synthesize(text, options = {}) {
  const provider = String(options.provider || 'edge-tts').toLowerCase();
  if (provider === 'edge-tts' || provider === 'edge') return await synthesizeEdge(text, options);
  if (provider === 'rvc') return await synthesizeRvc(text, options);
  throw fail('unsupported_provider', '只支持 edge-tts 或 rvc，收到：' + provider);
}

export function loadConfig(file) {
  if (!file) return {};
  const p = path.resolve(file);
  let j;
  try { j = JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { throw fail('config_read_failed', '读取配置失败 ' + p + '：' + (e.message || e), e); }
  if (!j || typeof j !== 'object' || Array.isArray(j)) throw fail('config_invalid', '配置必须是 JSON 对象');
  return j;
}

function mergeRequest(base, req) {
  const out = Object.assign({}, base, req);
  if (base.rvc || req.rvc) out.rvc = Object.assign({}, base.rvc || {}, req.rvc || {});
  return out;
}

async function runJsonl(baseOptions) {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  for await (const line of rl) {
    if (!line.trim()) continue;
    let id = '';
    let req = null;
    try {
      req = JSON.parse(line);
      id = req.id ?? '';
      if (!req || typeof req !== 'object' || Array.isArray(req)) throw new Error('request must be a JSON object');
      const res = await synthesize(req.text, mergeRequest(baseOptions, req));
      process.stdout.write(JSON.stringify(Object.assign({ id: id }, res)) + '\n');
    } catch (e) {
      process.stdout.write(JSON.stringify({ id: id, ok: false, code: (e && e.code) || 'voice_error', error: String((e && e.message) || e) }) + '\n');
    }
  }
}

function buildCliOptions(values) {
  const cfg = loadConfig(values.config || process.env.VOICE_WORKER_CONFIG || '');
  if (values.provider) cfg.provider = values.provider;
  if (values.voice) cfg.voice = values.voice;
  if (values['out-dir']) cfg.outDir = values['out-dir'];
  if (values['rvc-base-url'] || values['rvc-model'] || values['rvc-index'] || values['rvc-base-voice']) {
    cfg.rvc = Object.assign({}, cfg.rvc || {});
    if (values['rvc-base-url']) cfg.rvc.baseUrl = values['rvc-base-url'];
    if (values['rvc-model']) cfg.rvc.model = values['rvc-model'];
    if (values['rvc-index']) cfg.rvc.index = values['rvc-index'];
    if (values['rvc-base-voice']) cfg.rvc.baseVoice = values['rvc-base-voice'];
  }
  return cfg;
}

const HELP = [
  'Standalone voice worker (Edge TTS / RVC); extracted from dsh-plugin-tts 0.12.1 (MIT).',
  'Usage:',
  '  node index.mjs --text "你好" [--voice zh-CN-XiaoxiaoNeural] [--out-dir dir]',
  '  node index.mjs --text "你好" --provider rvc --config config.json',
  '  node index.mjs --jsonl --config config.json   (one JSON request per stdin line)',
  '  node index.mjs --help',
  'This tool makes a network call for Edge TTS; it never sends QQ messages or opens a port.'
].join('\n');

async function main() {
  let parsed;
  try {
    parsed = parseArgs({
      allowPositionals: true,
      options: {
        text: { type: 'string' }, provider: { type: 'string' }, voice: { type: 'string' }, 'out-dir': { type: 'string' }, config: { type: 'string' }, jsonl: { type: 'boolean' }, help: { type: 'boolean', short: 'h' },
        'rvc-base-url': { type: 'string' }, 'rvc-model': { type: 'string' }, 'rvc-index': { type: 'string' }, 'rvc-base-voice': { type: 'string' }
      }
    });
  } catch (e) {
    process.stderr.write(JSON.stringify({ ok: false, code: 'bad_args', error: String(e.message || e) }) + '\n');
    process.exitCode = 2;
    return;
  }
  const values = parsed.values;
  if (values.help) { console.log(HELP); return; }
  const cfg = buildCliOptions(values);
  if (values.jsonl) { await runJsonl(cfg); return; }
  const text = values.text ?? (parsed.positionals.length ? parsed.positionals.join(' ') : '');
  if (!text) { console.error(HELP); process.exitCode = 2; return; }
  try {
    const res = await synthesize(text, cfg);
    console.log(JSON.stringify(res));
  } catch (e) {
    console.error(JSON.stringify({ ok: false, code: (e && e.code) || 'voice_error', error: String((e && e.message) || e) }));
    process.exitCode = 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(function (e) { console.error(JSON.stringify({ ok: false, code: (e && e.code) || 'voice_error', error: String((e && e.message) || e) })); process.exitCode = 1; });
}
