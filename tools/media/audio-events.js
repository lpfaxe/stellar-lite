import fs from 'node:fs';
import path from 'node:path';

export const DEFAULT_AUDIO_EVENTS_MAX_BYTES = 8 * 1024 * 1024;
export const DEFAULT_AUDIO_EVENTS_TIMEOUT_MS = 120_000;

export function getAudioEventsConfig(cfg = {}) {
  const ev = cfg?.audio?.events || {};
  const workerUrl = String(ev.workerUrl || 'http://127.0.0.1:8792').trim().replace(/\/+$/, '');
  const timeoutRaw = Number(ev.timeoutMs);
  const timeoutMs = Number.isFinite(timeoutRaw) ? Math.max(5000, Math.min(240_000, Math.trunc(timeoutRaw))) : DEFAULT_AUDIO_EVENTS_TIMEOUT_MS;
  const maxDurRaw = Number(ev.maxDurationSec);
  const maxDurationSec = Number.isFinite(maxDurRaw) ? Math.max(1, Math.min(60, Math.trunc(maxDurRaw))) : 60;
  const maxBytesRaw = Number(ev.maxBytes);
  const maxBytes = Number.isFinite(maxBytesRaw) ? Math.max(1024, Math.min(20 * 1024 * 1024, Math.trunc(maxBytesRaw))) : DEFAULT_AUDIO_EVENTS_MAX_BYTES;
  return {
    enabled: ev.enabled === true,
    workerUrl,
    timeoutMs,
    maxDurationSec,
    maxBytes,
    includeSed: ev.includeSed !== false,
    includeCaption: ev.includeCaption !== false,
  };
}

function validateWorkerUrl(workerUrl) {
  if (!workerUrl) return '未配置 audio.events.workerUrl';
  try {
    const u = new URL(workerUrl);
    if (!['http:', 'https:'].includes(u.protocol)) {
      return `audio.events.workerUrl 协议不支持：${u.protocol}`;
    }
    return '';
  } catch {
    return `audio.events.workerUrl 格式无效：${workerUrl}`;
  }
}

export async function probeAudioEventsHealth({ cfg = {}, fetchImpl = fetch } = {}) {
  const evCfg = getAudioEventsConfig(cfg);
  const urlErr = validateWorkerUrl(evCfg.workerUrl);
  if (urlErr) {
    return { enabled: evCfg.enabled, workerUrl: evCfg.workerUrl, reachable: false, ok: false, error: urlErr };
  }
  try {
    const res = await fetchImpl(`${evCfg.workerUrl}/health`, {
      signal: AbortSignal.timeout(2500),
    });
    const body = await res.json().catch(() => null);
    if (!res.ok || !body || body.ok !== true) {
      return {
        enabled: evCfg.enabled,
        workerUrl: evCfg.workerUrl,
        reachable: true,
        ok: false,
        status: res.status,
        error: body?.error || `HTTP ${res.status}`,
      };
    }
    return {
      enabled: evCfg.enabled,
      workerUrl: evCfg.workerUrl,
      reachable: true,
      ok: true,
      busy: Boolean(body.busy),
      queueLength: Number(body.queueLength) || 0,
      engines: body.engines || null,
      lastRun: body.lastRun || null,
    };
  } catch (err) {
    return {
      enabled: evCfg.enabled,
      workerUrl: evCfg.workerUrl,
      reachable: false,
      ok: false,
      error: err?.message || String(err),
    };
  }
}

export async function analyzeAudioEvents({
  buffer = null,
  filePath = '',
  fileName = '',
  format = '',
  cfg = {},
  prompt = '',
  includeSed,
  includeCaption,
  maxDurationSec,
  jobId = '',
  fetchImpl = fetch,
} = {}) {
  const evCfg = getAudioEventsConfig(cfg);
  if (!evCfg.enabled) {
    return {
      ok: false,
      code: 'audio_events.disabled',
      error: '音效与声景识别功能未启用（audio.events.enabled=false）',
      hint: '请在 config.json 中将 audio.events.enabled 设为 true，并确认本机 audio-worker(8792) 与反向隧道已开启。',
    };
  }

  const urlErr = validateWorkerUrl(evCfg.workerUrl);
  if (urlErr) {
    return {
      ok: false,
      code: 'audio_events.bad_config',
      error: urlErr,
      hint: '请检查 config.json 中的 audio.events.workerUrl（通常为 http://127.0.0.1:8792）。',
    };
  }

  let workingBuf = Buffer.isBuffer(buffer) ? buffer : null;
  if (!workingBuf && filePath && fs.existsSync(filePath)) {
    workingBuf = fs.readFileSync(filePath);
  }
  if (!workingBuf || !workingBuf.length) {
    return {
      ok: false,
      code: 'audio_events.empty',
      error: '未获取到有效音频字节，无法分析音效',
    };
  }
  if (workingBuf.length > evCfg.maxBytes) {
    return {
      ok: false,
      code: 'audio_events.too_large',
      error: `音频体积过大（${(workingBuf.length / 1048576).toFixed(1)} MB），超出 ${(evCfg.maxBytes / 1048576).toFixed(1)} MB 上限`,
      hint: '请缩短音频片段时长（建议 ≤60 秒）后重试。',
    };
  }

  const ext = path.extname(String(fileName || filePath || '')).replace(/^\./, '').toLowerCase();
  const fmt = String(format || ext || 'wav').trim().toLowerCase() || 'wav';
  const reqMaxDur = Number(maxDurationSec) > 0
    ? Math.max(1, Math.min(60, Math.trunc(Number(maxDurationSec))))
    : evCfg.maxDurationSec;

  const body = {
    ...(jobId ? { jobId: String(jobId).slice(0, 120) } : {}),
    audioBase64: workingBuf.toString('base64'),
    format: fmt,
    maxDurationSec: reqMaxDur,
    includeSed: includeSed !== undefined ? Boolean(includeSed) : evCfg.includeSed,
    includeCaption: includeCaption !== undefined ? Boolean(includeCaption) : evCfg.includeCaption,
    ...(prompt ? { prompt: String(prompt).slice(0, 500) } : {}),
  };

  let res;
  let parsed = null;
  try {
    res = await fetchImpl(`${evCfg.workerUrl}/analyze`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(evCfg.timeoutMs),
    });
    const raw = await res.text();
    try { parsed = JSON.parse(raw); } catch {}
    if (!res.ok || !parsed || parsed.ok !== true) {
      return {
        ok: false,
        code: String(parsed?.code || `audio_events.http_${res.status}`),
        error: String(parsed?.error || `音效 Worker 返回异常 HTTP ${res.status}`).slice(0, 400),
        hint: '请确认本机 audio-worker(127.0.0.1:8792) 与 8792 反向隧道处于连接状态。',
      };
    }
  } catch (err) {
    return {
      ok: false,
      code: 'audio_events.unreachable',
      error: `连接音效识别 Worker 失败：${err?.message || String(err)}`,
      hint: '请确认电脑端 audio-worker(8792) 已启动且 8792 反向隧道在线。',
    };
  }

  return {
    ok: true,
    provider: 'audio-worker:ced+midasheng',
    jobId: parsed.jobId || jobId || '',
    durationSec: Number(parsed.durationSec) || 0,
    clipped: Boolean(parsed.clipped),
    events: Array.isArray(parsed.events) ? parsed.events : [],
    background: Array.isArray(parsed.background) ? parsed.background : [],
    caption: String(parsed.caption || ''),
    summaryText: String(parsed.summaryText || ''),
    stages: parsed.stages || {},
    engines: parsed.engines || {},
    peakRssMb: Number(parsed.peakRssMb) || 0,
    totalMs: Number(parsed.totalMs) || 0,
  };
}
