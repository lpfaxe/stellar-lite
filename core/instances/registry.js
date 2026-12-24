import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteJson } from '../config.js';
import { LITE_ROOT } from '../paths.js';

export const ACCENT_PALETTE = Object.freeze([
  '#3694e0',
  '#e85d75',
  '#2eb886',
  '#d99026',
  '#8b6ce8',
  '#16a3b8',
]);

const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;
const QQ_UIN_RE = /^\d{5,15}$/;

export function sanitizeInstanceId(raw) {
  return String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, '_')
    .replace(/^[_-]+|[_-]+$/g, '')
    .slice(0, 32);
}

export function defaultAccentForId(id = '') {
  const key = sanitizeInstanceId(id);
  if (key === 'cetus') return '#3694e0';
  if (key === 'vela') return '#e85d75';
  if (!key) return ACCENT_PALETTE[0];
  let sum = 0;
  for (let i = 0; i < key.length; i += 1) sum = (sum * 31 + key.charCodeAt(i)) >>> 0;
  return ACCENT_PALETTE[sum % ACCENT_PALETTE.length];
}

export function resolveInstanceCookieName(cfg = {}) {
  const explicit = String(cfg?.console?.cookieName || '').trim().replace(/[^a-zA-Z0-9_-]/g, '');
  if (explicit) return explicit;
  const id = sanitizeInstanceId(cfg?.console?.instanceId || cfg?.characterId || '');
  if (id && id !== 'deepseek') return `sl_sess_${id}`;
  return 'sl_sess';
}

export function resolveInstanceIdentity(cfg = {}, paths = {}, port = null) {
  const characterId = String(cfg?.characterId || 'deepseek').trim() || 'deepseek';
  const id = sanitizeInstanceId(cfg?.console?.instanceId || characterId) || 'deepseek';
  const selfName = String(cfg?.selfName || characterId || 'AI').trim();
  const rawAccent = String(cfg?.console?.accent || '').trim();
  const accent = HEX_COLOR_RE.test(rawAccent) ? rawAccent.toLowerCase() : defaultAccentForId(id);
  const qqUin = String(cfg?.snowluma?.targetUin || '').trim();
  const actualPort = Number(port || cfg?.console?.port || 3400) || 3400;
  const dataDirName = path.basename(paths?.dataDir || 'data');
  return {
    id,
    characterId,
    selfName,
    accent,
    qqUin,
    port: actualPort,
    dataDirName,
    cookieName: resolveInstanceCookieName(cfg),
  };
}

export function resolveInstancesFile(cfg = {}, paths = {}) {
  const envFile = String(process.env.STELLAR_LITE_INSTANCES_FILE || '').trim();
  if (envFile) return path.resolve(envFile);
  const cfgFile = String(cfg?.console?.instancesFile || '').trim();
  if (cfgFile) {
    return path.isAbsolute(cfgFile)
      ? path.normalize(cfgFile)
      : path.resolve(paths?.root || LITE_ROOT, cfgFile);
  }
  return path.join(paths?.dataDir || path.join(LITE_ROOT, 'data'), 'instances.json');
}

export function normalizeConsoleUrl(rawUrl) {
  const raw = String(rawUrl || '').trim();
  if (!raw) throw new Error('控制台地址不能为空');
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`控制台地址格式无效：${raw}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`控制台地址仅支持 http/https：${parsed.protocol}`);
  }
  const pathname = parsed.pathname === '/' ? '' : parsed.pathname.replace(/\/+$/, '');
  return `${parsed.protocol}//${parsed.host}${pathname}`;
}

export function normalizeInstanceEntry(raw = {}) {
  const id = sanitizeInstanceId(raw.id || raw.instanceId || raw.characterId);
  if (!id) throw new Error('角色实例 ID 不能为空，且只能包含字母、数字、下划线或连字符');
  const consoleUrl = normalizeConsoleUrl(raw.consoleUrl || raw.url);
  const qqUin = String(raw.qqUin || '').trim();
  if (qqUin && !QQ_UIN_RE.test(qqUin)) {
    throw new Error(`QQ 号格式无效（需 5~15 位数字）：${qqUin}`);
  }
  const rawAccent = String(raw.accent || '').trim();
  const accent = HEX_COLOR_RE.test(rawAccent) ? rawAccent.toLowerCase() : defaultAccentForId(id);
  const rawProbeUrl = String(raw.probeUrl || '').trim();
  const probeUrl = rawProbeUrl ? normalizeConsoleUrl(rawProbeUrl) : '';
  const rawRemoteUrl = String(raw.remoteUrl || '').trim();
  const remoteUrl = rawRemoteUrl ? normalizeConsoleUrl(rawRemoteUrl) : '';
  return {
    id,
    name: String(raw.name || raw.selfName || id).trim().slice(0, 40) || id,
    consoleUrl,
    probeUrl,
    remoteUrl,
    qqUin,
    accent,
    dataDir: String(raw.dataDir || '').trim().slice(0, 120),
    role: String(raw.role || '').trim().slice(0, 40),
    note: String(raw.note || '').trim().slice(0, 160),
    updatedAt: Number(raw.updatedAt) || Date.now(),
  };
}

export function readInstancesRegistry(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    const list = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.instances) ? parsed.instances : []);
    const out = [];
    for (const item of list) {
      try {
        out.push(normalizeInstanceEntry(item));
      } catch {}
    }
    return out;
  } catch {
    return [];
  }
}

export function saveInstancesRegistry(filePath, entries = []) {
  const clean = [];
  const seen = new Set();
  for (const item of entries || []) {
    const norm = normalizeInstanceEntry(item);
    if (seen.has(norm.id)) continue;
    seen.add(norm.id);
    clean.push(norm);
  }
  atomicWriteJson(filePath, { version: 1, updatedAt: Date.now(), instances: clean });
  return clean;
}

export function maskUin(uin) {
  const s = String(uin || '').trim();
  if (!s) return '';
  if (s.length <= 6) return s;
  return `${s.slice(0, 4)}***${s.slice(-3)}`;
}

function normDataDirKey(raw) {
  const s = String(raw || '').trim().replace(/\\/g, '/').replace(/\/+$/, '');
  return s.toLowerCase();
}

export function validateInstanceIsolation(entries = [], currentCfg = null) {
  const errors = [];
  const warnings = [];
  const seenIds = new Map();
  const seenUrls = new Map();
  const seenRemoteUrls = new Map();
  const seenDirs = new Map();
  const seenQqs = new Map();

  for (const item of entries || []) {
    if (!item || !item.id) continue;
    const idKey = String(item.id).toLowerCase();
    if (seenIds.has(idKey)) {
      errors.push({ code: 'duplicate_id', message: `存在重复的实例 ID：${item.id}` });
    } else {
      seenIds.set(idKey, item);
    }

    let urlKey = '';
    try {
      urlKey = normalizeConsoleUrl(item.consoleUrl).toLowerCase();
    } catch {
      urlKey = String(item.consoleUrl || '').trim().toLowerCase();
    }
    if (urlKey) {
      if (seenUrls.has(urlKey)) {
        errors.push({ code: 'duplicate_url', message: `控制台地址冲突：${seenUrls.get(urlKey).id} 与 ${item.id} 共用 ${item.consoleUrl}` });
      } else {
        seenUrls.set(urlKey, item);
      }
    }

    if (item.remoteUrl) {
      let rKey = '';
      try {
        rKey = normalizeConsoleUrl(item.remoteUrl).toLowerCase();
      } catch {
        rKey = String(item.remoteUrl || '').trim().toLowerCase();
      }
      if (rKey) {
        if (seenRemoteUrls.has(rKey)) {
          errors.push({ code: 'duplicate_remote_url', message: `远端控制台地址冲突：${seenRemoteUrls.get(rKey).id} 与 ${item.id} 共用 ${item.remoteUrl}` });
        } else {
          seenRemoteUrls.set(rKey, item);
        }
      }
    }

    const dirKey = normDataDirKey(item.dataDir);
    if (dirKey) {
      if (seenDirs.has(dirKey)) {
        errors.push({ code: 'duplicate_data_dir', message: `数据目录冲突（会直接串台）：${seenDirs.get(dirKey).id} 与 ${item.id} 共用 ${item.dataDir}` });
      } else {
        seenDirs.set(dirKey, item);
      }
    }

    const qqKey = String(item.qqUin || '').trim();
    if (qqKey) {
      if (seenQqs.has(qqKey)) {
        errors.push({ code: 'duplicate_qq_uin', message: `QQ 账号冲突（会互相抢消息）：${seenQqs.get(qqKey).id} 与 ${item.id} 共用 ${qqKey}` });
      } else {
        seenQqs.set(qqKey, item);
      }
    }
  }

  const selfQq = String(currentCfg?.snowluma?.targetUin || '').trim();
  if (QQ_UIN_RE.test(selfQq)) {
    const rawPeers = Array.isArray(currentCfg?.qq?.chatGuard?.botPeers) ? currentCfg.qq.chatGuard.botPeers : [];
    const peers = new Set(rawPeers.map((x) => String(x || '').trim()).filter(Boolean));
    for (const item of entries || []) {
      const otherQq = String(item?.qqUin || '').trim();
      if (!QQ_UIN_RE.test(otherQq) || otherQq === selfQq) continue;
      if (!peers.has(otherQq)) {
        warnings.push({
          code: 'missing_bot_peer',
          targetId: item.id,
          targetQq: otherQq,
          message: `当前实例的 qq.chatGuard.botPeers 未登记 ${item.name}（${otherQq}），群聊/私聊互聊时可能未受 AI 限频保护`,
        });
      }
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
  };
}

export async function probeInstanceMeta(consoleUrl, { timeoutMs = 1500 } = {}) {
  let targetUrl;
  try {
    targetUrl = new URL('/api/instance-meta', normalizeConsoleUrl(consoleUrl));
  } catch (err) {
    return { online: false, error: err?.message || '地址无效' };
  }
  try {
    const res = await fetch(targetUrl, {
      method: 'GET',
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      return { online: false, status: res.status, error: `HTTP ${res.status}` };
    }
    const data = await res.json();
    if (!data || data.ok !== true) {
      return { online: false, error: '元信息格式异常' };
    }
    return { online: true, meta: data };
  } catch (err) {
    return { online: false, error: err?.message || '连接失败' };
  }
}
