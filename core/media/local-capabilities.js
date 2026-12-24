import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFile } from 'node:child_process';

function defaultExecFile(file, args, options = {}) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { encoding: 'utf8', timeout: options.timeoutMs || 3000, windowsHide: true, maxBuffer: 128 * 1024 }, (err, stdout, stderr) => {
      if (err) { reject(err); return; }
      resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
  });
}

export function isLoopbackUrl(value) {
  try {
    const u = new URL(String(value));
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    const host = u.hostname.toLowerCase();
    if (host === 'localhost' || host === '::1' || host === '[::1]') return true;
    if (/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)) return true;
    return false;
  } catch { return false; }
}

function loopbackOrigin(value) {
  try { const u = new URL(String(value)); return isLoopbackUrl(u.toString()) ? u.origin : ''; } catch { return ''; }
}

async function probeFfmpeg(file, execFileImpl) {
  try {
    const out = await execFileImpl(file, ['-version'], { timeoutMs: 2500, windowsHide: true });
    const text = String(out?.stdout || out?.stderr || '').trim();
    if (!text) return { available: false, path: file, version: '', reason: 'empty_version_output' };
    return { available: true, path: file, version: text.split(/\r?\n/)[0].slice(0, 200) };
  } catch (err) {
    return { available: false, path: file, version: '', reason: String(err?.code || 'unavailable') };
  }
}

async function commandAvailable(cmd, execFileImpl) {
  const value = String(cmd || '').trim();
  if (!value) return false;
  if (path.isAbsolute(value) || /[\\/]/.test(value)) {
    try { return fs.statSync(value).isFile(); } catch { return false; }
  }
  try {
    if (process.platform === 'win32') {
      const out = await execFileImpl('where.exe', [value], { timeoutMs: 1500, windowsHide: true });
      return Boolean(String(out?.stdout || '').trim());
    }
    const out = await execFileImpl('sh', ['-c', 'command -v "$1"', 'sh', value], { timeoutMs: 1500 });
    return Boolean(String(out?.stdout || '').trim());
  } catch (err) {
    if (err?.code === 'ENOENT') return false;
    // A non-zero exit from where/sh means it was not found; a timeout is unknown and treated unsafe.
    return false;
  }
}

function detectAsrCapability(health) {
  if (!health || typeof health !== 'object') return false;
  if (health.asr === true || health.asrCapable === true || health.capabilities?.asr === true) return true;
  const engines = health.engines;
  if (Array.isArray(engines)) return engines.some((e) => /asr|whisper|sensevoice|funasr|paraformer|transcri/i.test(typeof e === 'string' ? e : JSON.stringify(e || '')));
  if (engines && typeof engines === 'object') {
    for (const key of Object.keys(engines)) {
      if (/^asr$/i.test(key) && engines[key]) return true;
      const text = typeof engines[key] === 'string' ? engines[key] : '';
      if (/whisper|sensevoice|funasr|paraformer|transcri/i.test(text) || /^asr([:_-]|$)/i.test(key)) return true;
    }
  }
  return false;
}

/**
 * Read-only local capability probe. It never calls paid ASR/OCR endpoints and
 * never returns credentials, configured remote URLs, or secret-bearing headers.
 */
export async function probeLocalMediaCapabilities(options = {}) {
  const cfg = options.cfg || {};
  const execFileImpl = options.execFileImpl || defaultExecFile;
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const audio = cfg.audio || {};
  const ocr = cfg.ocr || {};
  const media = cfg.media || {};
  const [ffmpeg, ffprobe] = await Promise.all([probeFfmpeg('ffmpeg', execFileImpl), probeFfmpeg('ffprobe', execFileImpl)]);

  const eventsCfg = audio.events || {};
  const workerUrl = String(eventsCfg.workerUrl || '');
  const events = { enabled: eventsCfg.enabled === true, configured: Boolean(workerUrl), ok: false, reachable: false, asrCapable: false, engineNames: [], busy: null, queueLength: null, workerOrigin: loopbackOrigin(workerUrl), status: 'disabled' };
  if (events.enabled && events.configured) {
    if (!isLoopbackUrl(workerUrl)) { events.status = 'non_loopback_rejected'; }
    else {
      try {
        const response = await fetchImpl(workerUrl.replace(/\/+$/, '') + '/health', { method: 'GET', signal: AbortSignal.timeout ? AbortSignal.timeout(1500) : undefined });
        events.reachable = Boolean(response && response.ok);
        if (response && response.ok) {
          let health = null; try { health = await response.json(); } catch {}
          const healthy = Boolean(health && (health.ok === true || health.status === 'ok'));
          events.ok = healthy;
          if (health && typeof health === 'object') {
            events.asrCapable = detectAsrCapability(health);
            if (health.engines && typeof health.engines === 'object' && !Array.isArray(health.engines)) events.engineNames = Object.keys(health.engines).map((k) => String(k).slice(0, 40));
            if (typeof health.busy === 'boolean') events.busy = health.busy;
            if (Number.isFinite(Number(health.queueLength))) events.queueLength = Number(health.queueLength);
            events.status = healthy ? (events.asrCapable ? 'healthy_asr' : 'healthy_no_asr') : 'reported_unhealthy';
          } else events.status = 'invalid_health_payload';
        } else events.status = 'unreachable';
      } catch (err) { events.status = 'unreachable'; events.errorCode = String(err?.code || err?.name || 'fetch_failed'); }
    }
  }

  const localCmd = String(audio.localCmd || audio.chunked?.localCmd || '').trim();
  const localCmdConfigured = Boolean(localCmd);
  const localCmdAvailable = localCmdConfigured ? await commandAvailable(localCmd, execFileImpl) : false;
  const chunkServiceUrl = String(audio.chunked?.serviceUrl || '').trim();
  const chunkServiceLoopback = Boolean(chunkServiceUrl) && isLoopbackUrl(chunkServiceUrl);
  const remoteAsrConfigured = Boolean(audio.asr && audio.asr.baseUrl && audio.asr.apiKey);
  const chunkReady = localCmdAvailable || chunkServiceLoopback;
  const localReady = chunkReady || (events.ok && events.asrCapable);

  const ocrLocalCmd = String(ocr.localCmd || media.ocr?.localCmd || '').trim();
  const ocrLocalUrl = String(ocr.localServiceUrl || media.ocr?.localServiceUrl || '').trim();
  const ocrLocalCmdAvailable = ocrLocalCmd ? await commandAvailable(ocrLocalCmd, execFileImpl) : false;
  const ocrLocalUrlLoopback = Boolean(ocrLocalUrl) && isLoopbackUrl(ocrLocalUrl);
  const ocrRemoteConfigured = Boolean(ocr.apiKey && (ocr.apiUrl || ocr.baseUrl));
  const ocrProvider = String(ocr.provider || media.ocr?.provider || 'auto').slice(0, 40);

  return {
    generatedAt: new Date().toISOString(),
    platform: process.platform,
    arch: process.arch,
    node: process.version,
    cpus: os.cpus().length,
    ffmpeg, ffprobe,
    events,
    audio: {
      enabled: audio.enabled !== false,
      localCmdConfigured, localCmdAvailable,
      localServiceConfigured: Boolean(chunkServiceUrl), localServiceLoopback: chunkServiceLoopback,
      localReady,
      remoteAsrConfigured, remoteAsrProbed: false,
      eventsAsrCapable: events.asrCapable,
      vendorSpeechWorkerHealthy: events.ok,
      note: events.ok && !events.asrCapable ? 'worker healthy for SED/caption only; not an ASR engine' : undefined,
    },
    ocr: {
      provider: ocrProvider,
      localHookConfigured: Boolean(ocrLocalCmd || ocrLocalUrl),
      localAvailable: ocrLocalCmdAvailable || ocrLocalUrlLoopback,
      localCmdAvailable: ocrLocalCmdAvailable,
      localServiceConfigured: Boolean(ocrLocalUrl), localServiceLoopback: ocrLocalUrlLoopback,
      remoteConfigured: ocrRemoteConfigured, remoteProbed: false,
    },
    probes: { remoteCalls: 0, paidCalls: 0, writes: 0 },
  };
}
