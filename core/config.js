import fs from 'node:fs';
import path from 'node:path';
import { LITE_ROOT, createPaths, ensureDataDirs } from './paths.js';

const EXAMPLE_FILE = path.join(LITE_ROOT, 'config.example.json');
const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export function pruneEditBackups(backupsDir, { keepPerBase = 30 } = {}) {
  if (!backupsDir || !fs.existsSync(backupsDir)) return { pruned: 0, reclaimedBytes: 0 };
  const cap = Math.max(1, Number(keepPerBase) || 30);
  const groups = new Map();
  for (const name of fs.readdirSync(backupsDir)) {
    const m = /^(.+?)\.\d{4}-\d{2}-\d{2}T[\d-]+Z\.bak$/.exec(name);
    if (!m) continue;
    const base = m[1];
    if (!groups.has(base)) groups.set(base, []);
    groups.get(base).push(name);
  }
  let pruned = 0;
  let reclaimedBytes = 0;
  for (const names of groups.values()) {
    if (names.length <= cap) continue;
    names.sort();
    const toRemove = names.slice(0, names.length - cap);
    for (const name of toRemove) {
      const p = path.join(backupsDir, name);
      try {
        const st = fs.statSync(p);
        fs.unlinkSync(p);
        pruned += 1;
        reclaimedBytes += Number(st.size) || 0;
      } catch {}
    }
  }
  return { pruned, reclaimedBytes };
}

export function backupFileBeforeEdit(targetFile, backupsDir, { keepPerBase = 30 } = {}) {
  if (!targetFile || !fs.existsSync(targetFile)) return null;
  fs.mkdirSync(backupsDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const safeBase = path.basename(targetFile).replace(/[^a-zA-Z0-9._-]/g, '_');
  const dst = path.join(backupsDir, `${safeBase}.${stamp}.bak`);
  fs.copyFileSync(targetFile, dst);
  try { pruneEditBackups(backupsDir, { keepPerBase }); } catch {}
  return dst;
}

export function atomicWriteText(targetFile, text, { backupsDir = '' } = {}) {
  fs.mkdirSync(path.dirname(targetFile), { recursive: true });
  if (backupsDir && fs.existsSync(targetFile)) {
    backupFileBeforeEdit(targetFile, backupsDir);
  }
  const tmp = `${targetFile}.tmp-${process.pid}-${Math.random().toString(16).slice(2, 8)}`;
  const fd = fs.openSync(tmp, 'w', 0o600);
  try {
    fs.writeFileSync(fd, text, 'utf8');
    try { fs.fsyncSync(fd); } catch {}
  } finally {
    try { fs.closeSync(fd); } catch {}
  }
  fs.renameSync(tmp, targetFile);
}

export function atomicWriteJson(targetFile, data, opts = {}) {
  atomicWriteText(targetFile, JSON.stringify(data, null, 2) + '\n', opts);
}

export function deepMerge(base, patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return base;
  const out = Array.isArray(base) ? [...base] : { ...(base || {}) };
  for (const [k, v] of Object.entries(patch)) {
    if (DANGEROUS_KEYS.has(k)) continue;
    if (v && typeof v === 'object' && !Array.isArray(v) && out[k] && typeof out[k] === 'object' && !Array.isArray(out[k])) {
      out[k] = deepMerge(out[k], v);
    } else {
      out[k] = v;
    }
  }
  return out;
}

export function loadDefaultConfig() {
  return JSON.parse(fs.readFileSync(EXAMPLE_FILE, 'utf8'));
}

// Drop retired scheduler options from the effective configuration and new patches.
// Existing on-disk snapshots remain untouched; retain manual triple safeguards and
// the actual inbox Qzone switch, which are independent of these removed schedules.
export function stripRetiredChannelSettings(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
  const isRecord = x => x && typeof x === 'object' && !Array.isArray(x);
  const omit = (x, keys) => {
    const copy = { ...x };
    for (const key of keys) delete copy[key];
    return copy;
  };
  const out = { ...value };
  if (isRecord(out.bili)) {
    out.bili = omit(out.bili, ['night', 'commentWatch']);
    if (isRecord(out.bili.triple)) out.bili.triple = omit(out.bili.triple, ['enabled', 'time', 'coin']);
  }
  if (isRecord(out.qzone)) out.qzone = omit(out.qzone, ['watch']);
  if (isRecord(out.rss)) out.rss = omit(out.rss, ['pollIntervalMs', 'autoPoll', 'autoNotify']);
  if (isRecord(out.capabilities)) out.capabilities = omit(out.capabilities, ['listenComment']);
  if (isRecord(out.autonomy) && isRecord(out.autonomy.social)) {
    out.autonomy = { ...out.autonomy, social: omit(out.autonomy.social, ['seedMode', 'minNeed', 'maxSeedsPerDay']) };
  }
  return out;
}

export function readConfig(paths = createPaths()) {
  ensureDataDirs(paths);
  const defaults = loadDefaultConfig();
  let disk = {};
  if (fs.existsSync(paths.configFile)) {
    try {
      disk = JSON.parse(fs.readFileSync(paths.configFile, 'utf8'));
    } catch {
      disk = {};
    }
  } else {
    atomicWriteJson(paths.configFile, defaults);
  }
  const merged = deepMerge(defaults, disk);
  // 允许环境变量覆盖模型密钥，便于零落盘运行
  const envKey = String(process.env.STELLAR_LITE_API_KEY || process.env.DEEPSEEK_API_KEY || '').trim();
  if (envKey && !merged.model.apiKey) {
    merged.model.apiKey = envKey;
  }
  const envAsrBase = String(process.env.STELLAR_ASR_BASE_URL || '').trim();
  const envAsrKey = String(process.env.STELLAR_ASR_API_KEY || '').trim();
  const envAsrModel = String(process.env.STELLAR_ASR_MODEL || '').trim();
  if (envAsrBase && !merged.audio?.asr?.baseUrl) {
    merged.audio = merged.audio || {};
    merged.audio.asr = merged.audio.asr || {};
    merged.audio.asr.baseUrl = envAsrBase;
  }
  if (envAsrKey && !merged.audio?.asr?.apiKey) {
    merged.audio = merged.audio || {};
    merged.audio.asr = merged.audio.asr || {};
    merged.audio.asr.apiKey = envAsrKey;
  }
  if (envAsrModel && !merged.audio?.asr?.model) {
    merged.audio = merged.audio || {};
    merged.audio.asr = merged.audio.asr || {};
    merged.audio.asr.model = envAsrModel;
  }
  const envAudioEventsUrl = String(process.env.STELLAR_AUDIO_EVENTS_URL || '').trim();
  if (envAudioEventsUrl) {
    merged.audio = merged.audio || {};
    merged.audio.events = merged.audio.events || {};
    merged.audio.events.workerUrl = envAudioEventsUrl;
  }
  if (process.env.STELLAR_LITE_PORT) {
    const p = Number(process.env.STELLAR_LITE_PORT);
    if (Number.isInteger(p) && p >= 1 && p <= 65535) merged.console.port = p;
  }
  const envOcrKey = String(process.env.STELLAR_OCR_API_KEY || '').trim();
  const envOcrProv = String(process.env.STELLAR_OCR_PROVIDER || '').trim().toLowerCase();
  if (envOcrKey && !merged.ocr?.apiKey) {
    merged.ocr = merged.ocr || {};
    merged.ocr.apiKey = envOcrKey;
  }
  if (['local', 'auto', 'deepseek'].includes(envOcrProv)) {
    merged.ocr = merged.ocr || {};
    merged.ocr.provider = envOcrProv;
  }
  return stripRetiredChannelSettings(merged);
}

const SECRET_FIELD_PATHS = [
  ['model', 'apiKey'],
  ['console', 'passphrase'],
  ['snowluma', 'httpToken'],
  ['snowluma', 'wsToken'],
  ['town', 'bridge', 'code'],
  ['audio', 'asr', 'apiKey'],
  ['ocr', 'apiKey'],
  ['web', 'searchApiKey'],
  ['web', 'apiKey'],
];

function getNestedParent(obj, pathParts) {
  let cur = obj;
  for (let i = 0; i < pathParts.length - 1; i += 1) {
    const key = pathParts[i];
    if (!cur || typeof cur !== 'object' || Array.isArray(cur)) return null;
    cur = cur[key];
  }
  return cur && typeof cur === 'object' && !Array.isArray(cur) ? cur : null;
}

export function redactConfig(cfg) {
  const copy = stripRetiredChannelSettings(JSON.parse(JSON.stringify(cfg || {})));
  const mask = (v) => {
    const s = String(v || '').trim();
    if (!s) return '';
    if (s.length <= 8) return '********';
    return `${s.slice(0, 3)}***${s.slice(-3)}`;
  };
  for (const pathParts of SECRET_FIELD_PATHS) {
    const parent = getNestedParent(copy, pathParts);
    if (!parent) continue;
    const leaf = pathParts[pathParts.length - 1];
    if (parent[leaf]) {
      parent[`${leaf}Set`] = true;
      parent[leaf] = mask(parent[leaf]);
    } else {
      parent[`${leaf}Set`] = false;
      parent[leaf] = '';
    }
  }
  return copy;
}

export function saveConfigPatch(paths, patch) {
  ensureDataDirs(paths);
  const current = fs.existsSync(paths.configFile)
    ? JSON.parse(fs.readFileSync(paths.configFile, 'utf8'))
    : loadDefaultConfig();
  const cleanPatch = stripRetiredChannelSettings(JSON.parse(JSON.stringify(patch || {})));
  // 防止前端提交脱敏占位符 *** 覆盖真实密钥
  for (const pathParts of SECRET_FIELD_PATHS) {
    const parent = getNestedParent(cleanPatch, pathParts);
    if (!parent) continue;
    const leaf = pathParts[pathParts.length - 1];
    if (typeof parent[leaf] === 'string') {
      const val = parent[leaf];
      if (val === '********' || val.includes('***')) {
        delete parent[leaf];
      }
    }
    delete parent[`${leaf}Set`];
  }
  const next = deepMerge(current, cleanPatch);
  atomicWriteJson(paths.configFile, next, { backupsDir: paths.editBackupsDir });
  return readConfig(paths);
}
