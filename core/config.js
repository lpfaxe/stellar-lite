import fs from 'node:fs';
import path from 'node:path';
import { LITE_ROOT, createPaths, ensureDataDirs } from './paths.js';

const EXAMPLE_FILE = path.join(LITE_ROOT, 'config.example.json');
const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export function backupFileBeforeEdit(targetFile, backupsDir) {
  if (!targetFile || !fs.existsSync(targetFile)) return null;
  fs.mkdirSync(backupsDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const safeBase = path.basename(targetFile).replace(/[^a-zA-Z0-9._-]/g, '_');
  const dst = path.join(backupsDir, `${safeBase}.${stamp}.bak`);
  fs.copyFileSync(targetFile, dst);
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
  return merged;
}

const SECRET_FIELD_PATHS = [
  ['model', 'apiKey'],
  ['console', 'passphrase'],
  ['snowluma', 'httpToken'],
  ['snowluma', 'wsToken'],
  ['town', 'bridge', 'code'],
  ['audio', 'asr', 'apiKey'],
  ['ocr', 'apiKey'],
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
  const copy = JSON.parse(JSON.stringify(cfg || {}));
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
  const cleanPatch = JSON.parse(JSON.stringify(patch || {}));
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
