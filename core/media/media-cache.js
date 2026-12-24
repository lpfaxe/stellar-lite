import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const DEFAULT_CACHE_SOFT_LIMIT_BYTES = 2 * 1024 * 1024 * 1024;
export const DEFAULT_CACHE_MIN_FREE_DISK_BYTES = 10 * 1024 * 1024 * 1024;
export const DEFAULT_CACHE_LARGE_FILE_BYTES = 16 * 1024 * 1024;
const CACHE_OWNER = 'stellar-media-cache';
const CACHE_ACCOUNTING_OVERHEAD_BYTES = 64;

function normalizeJson(value) {
  if (value === null || value === undefined) return value === undefined ? null : value;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value !== 'object') return value;
  if (value instanceof Date) return value.toISOString();
  if (Array.isArray(value)) return value.map((item) => normalizeJson(item));
  const out = {};
  for (const key of Object.keys(value).sort()) {
    if (value[key] === undefined || typeof value[key] === 'function' || typeof value[key] === 'symbol') continue;
    out[key] = normalizeJson(value[key]);
  }
  return out;
}

export function canonicalJson(value) {
  return JSON.stringify(normalizeJson(value));
}

/**
 * Cache identity shared across roles only for explicit public scope.
 * Public material never includes roleId; private keys are role-namespaced.
 */
export function buildMediaCacheKey(input = {}) {
  const scope = input.scope === 'public' ? 'public' : input.scope === 'private' ? 'private' : '';
  if (!scope) throw new Error('cache key requires explicit scope public|private');
  for (const field of ['contentVersion', 'cid', 'algorithm']) {
    if (typeof input[field] !== 'string' || !input[field].trim()) throw new Error('cache key missing ' + field);
  }
  const params = normalizeJson(input.params ?? {});
  const material = { scope, contentVersion: input.contentVersion, cid: input.cid, algorithm: input.algorithm, params };
  if (scope === 'private') {
    if (typeof input.roleId !== 'string' || !input.roleId.trim()) throw new Error('private cache key requires roleId');
    material.roleId = input.roleId;
  }
  const hash = crypto.createHash('sha256').update(canonicalJson(material)).digest('hex');
  return { id: 'mc_' + hash, material };
}

function rootFreeBytes(root) {
  try {
    let dir = path.resolve(root);
    while (!fs.existsSync(dir)) { const parent = path.dirname(dir); if (parent === dir) return null; dir = parent; }
    const st = fs.statfsSync(dir);
    return Number(st.bavail) * Number(st.bsize);
  } catch { return null; }
}

function sleepSync(ms) { try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch {} }

export class MediaCache {
  constructor(options = {}) {
    const cacheDir = path.resolve(options.cacheDir || path.join(process.cwd(), 'data', 'cache', 'media'));
    this.cacheDir = cacheDir;
    this.roleId = String(options.roleId || 'default');
    this.sharedPublicDir = path.resolve(options.sharedPublicDir || process.env.STELLAR_MEDIA_SHARED_CACHE || path.join(path.dirname(cacheDir), 'stellar-media-shared-public'));
    this.softLimitBytes = Number.isFinite(Number(options.softLimitBytes)) ? Math.max(1, Number(options.softLimitBytes)) : DEFAULT_CACHE_SOFT_LIMIT_BYTES;
    this.minFreeDiskBytes = Number.isFinite(Number(options.minFreeDiskBytes)) ? Math.max(0, Number(options.minFreeDiskBytes)) : DEFAULT_CACHE_MIN_FREE_DISK_BYTES;
    this.largeFileBytes = Number.isFinite(Number(options.largeFileBytes)) ? Math.max(1, Number(options.largeFileBytes)) : DEFAULT_CACHE_LARGE_FILE_BYTES;
    this.getFreeBytes = typeof options.getFreeBytes === 'function' ? options.getFreeBytes : (() => rootFreeBytes(cacheDir));
    this.now = typeof options.now === 'function' ? options.now : Date.now;
    this._stamp = 0;
  }

  _stampNow() {
    const n = Number(this.now()) || Date.now();
    this._stamp = n > this._stamp ? n : this._stamp + 1;
    return this._stamp;
  }

  _rootFor(key) { return key.material.scope === 'public' ? this.sharedPublicDir : this.cacheDir; }
  _entryPath(root, id) { return path.join(root, id + '.json'); }

  _accessProblem(key, requestedRole) {
    if (key.material.scope === 'private') {
      if (requestedRole !== this.roleId || key.material.roleId !== this.roleId) return 'scope_mismatch';
    }
    return '';
  }

  _validEnvelope(env, key, id) {
    if (!env || typeof env !== 'object') return 'invalid_entry';
    if (env.owner !== CACHE_OWNER || env.version !== 1 || env.regenerable !== true || env.id !== id) return 'invalid_entry';
    const scope = key.material.scope;
    if (env.scope !== scope) return 'scope_mismatch';
    if (scope === 'public') { if (env.roleId !== undefined) return 'scope_mismatch'; }
    else if (env.roleId !== this.roleId) return 'scope_mismatch';
    let fileMaterial;
    try { fileMaterial = canonicalJson(env.material); } catch { return 'invalid_entry'; }
    if (fileMaterial !== canonicalJson(key.material)) return 'key_mismatch';
    return '';
  }

  async _listOwnEntries(root, scope) {
    let names = [];
    try { names = fs.readdirSync(root); } catch { return []; }
    const out = [];
    for (const name of names) {
      if (!name.endsWith('.json') || name === 'index.json' || name.endsWith('.tmp')) continue;
      const full = path.join(root, name);
      let stat; try { stat = fs.statSync(full); } catch { continue; }
      if (!stat.isFile()) continue;
      let env; try { env = JSON.parse(fs.readFileSync(full, 'utf8')); } catch { continue; }
      const id = name.slice(0, -5);
      if (!env || env.owner !== CACHE_OWNER || env.version !== 1 || env.regenerable !== true || env.id !== id) continue;
      if (scope === 'public') { if (env.scope !== 'public' || env.roleId !== undefined) continue; }
      else { if (env.scope !== 'private' || env.roleId !== this.roleId) continue; }
      out.push({ id, path: full, bytes: stat.size, lastAccessAt: Number(env.lastAccessAt) || Number(env.storedAt) || 0, storedAt: Number(env.storedAt) || 0 });
    }
    return out;
  }

  async put(input = {}) {
    let key;
    try { key = buildMediaCacheKey(input); } catch (err) { return { ok: false, stored: false, code: 'cache.invalid_key', error: err.message }; }
    const requestedRole = input.roleId === undefined ? (key.material.scope === 'public' ? undefined : this.roleId) : input.roleId;
    if (key.material.scope === 'private' && (requestedRole !== this.roleId || key.material.roleId !== this.roleId)) {
      return { ok: false, stored: false, scope: key.material.scope, code: 'cache.scope_denied' };
    }
    if (input.value === undefined) return { ok: false, stored: false, code: 'cache.empty_value' };
    let serialized;
    try { serialized = JSON.stringify(normalizeJson(input.value)); } catch (err) { return { ok: false, stored: false, code: 'cache.unserializable', error: err.message }; }
    if (typeof serialized !== 'string') return { ok: false, stored: false, code: 'cache.unserializable' };
    const root = this._rootFor(key);
    const file = this._entryPath(root, key.id);
    let incomingBytes = Buffer.byteLength(serialized) + 512;
    let free = null;
    try { free = await Promise.resolve(this.getFreeBytes()); } catch {}
    if (incomingBytes >= this.largeFileBytes && free != null && Number.isFinite(Number(free)) && Number(free) < this.minFreeDiskBytes) {
      return { ok: false, stored: false, code: 'cache.low_disk', scope: key.material.scope, requiredFreeBytes: this.minFreeDiskBytes, freeBytes: Number(free), bytes: incomingBytes };
    }
    const stamp = this._stampNow();
    const envelope = { owner: CACHE_OWNER, version: 1, regenerable: true, scope: key.material.scope, ...(key.material.scope === 'private' ? { roleId: this.roleId } : {}), id: key.id, material: key.material, value: normalizeJson(input.value), storedAt: stamp, lastAccessAt: stamp };
    const body = JSON.stringify(envelope);
    incomingBytes = Buffer.byteLength(body) + 1 + CACHE_ACCOUNTING_OVERHEAD_BYTES;
    if (incomingBytes > this.softLimitBytes) return { ok: false, stored: false, code: 'cache.entry_too_large', bytes: incomingBytes, softLimitBytes: this.softLimitBytes };
    const scope = key.material.scope;
    const existing = (await this._listOwnEntries(root, scope)).filter((e) => e.id !== key.id);
    let total = existing.reduce((sum, e) => sum + e.bytes, 0);
    const victims = existing.sort((a, b) => a.lastAccessAt - b.lastAccessAt || a.id.localeCompare(b.id));
    const evicted = [];
    let idx = 0;
    while (total + incomingBytes > this.softLimitBytes && idx < victims.length) {
      const victim = victims[idx++];
      try { fs.unlinkSync(victim.path); total -= victim.bytes; evicted.push(victim.id); } catch {}
    }
    if (total + incomingBytes > this.softLimitBytes) return { ok: false, stored: false, code: 'cache.soft_limit_exceeded', evicted, bytes: incomingBytes };
    try {
      fs.mkdirSync(root, { recursive: true });
      const tmp = file + '.tmp-' + process.pid + '-' + crypto.randomBytes(4).toString('hex');
      fs.writeFileSync(tmp, body, { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmp, file);
    } catch (err) {
      return { ok: false, stored: false, code: 'cache.write_failed', error: err?.message || String(err) };
    }
    return { ok: true, stored: true, id: key.id, scope, bytes: incomingBytes, evicted, cacheDir: root };
  }

  async get(input = {}) {
    let key;
    try { key = buildMediaCacheKey(input); } catch (err) { return { hit: false, reason: 'invalid_key', error: err.message }; }
    const requestedRole = input.roleId === undefined ? (key.material.scope === 'public' ? undefined : this.roleId) : input.roleId;
    const accessProblem = this._accessProblem(key, requestedRole);
    if (accessProblem) return { hit: false, reason: 'scope_mismatch' };
    const root = this._rootFor(key);
    const file = this._entryPath(root, key.id);
    let env;
    try { env = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (err) { if (err?.code === 'ENOENT') return { hit: false, reason: 'miss' }; return { hit: false, reason: 'invalid_entry' }; }
    const problem = this._validEnvelope(env, key, key.id);
    if (problem) return { hit: false, reason: problem };
    let bytes = 0;
    try { bytes = fs.statSync(file).size; } catch {}
    const stamp = this._stampNow();
    const touched = { ...env, lastAccessAt: stamp };
    try {
      const body = JSON.stringify(touched);
      const tmp = file + '.tmp-' + process.pid + '-' + crypto.randomBytes(4).toString('hex');
      fs.writeFileSync(tmp, body, { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmp, file);
    } catch {}
    return { hit: true, id: key.id, value: env.value, bytes, scope: key.material.scope, storedAt: env.storedAt, lastAccessAt: stamp };
  }

  async peekInfo(input = {}) {
    const got = await this.get(input);
    if (!got.hit) return got;
    return { hit: true, id: got.id, bytes: got.bytes, scope: got.scope, storedAt: got.storedAt };
  }

  async delete(input = {}) {
    let key;
    try { key = buildMediaCacheKey(input); } catch (err) { return { ok: false, code: 'cache.invalid_key' }; }
    const requestedRole = input.roleId === undefined ? (key.material.scope === 'public' ? undefined : this.roleId) : input.roleId;
    if (this._accessProblem(key, requestedRole)) return { ok: false, code: 'cache.scope_denied' };
    const root = this._rootFor(key); const file = this._entryPath(root, key.id);
    try {
      const env = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (env.owner !== CACHE_OWNER || env.id !== key.id) return { ok: false, code: 'cache.not_owned' };
      fs.unlinkSync(file); return { ok: true, removed: key.id };
    } catch (err) { if (err?.code === 'ENOENT') return { ok: true, removed: false }; return { ok: false, code: 'cache.delete_failed', error: err?.message || String(err) }; }
  }

  async stats() {
    const priv = await this._listOwnEntries(this.cacheDir, 'private');
    const pub = await this._listOwnEntries(this.sharedPublicDir, 'public');
    return {
      entries: priv.length + pub.length, privateEntries: priv.length, publicEntries: pub.length,
      bytes: priv.reduce((s, e) => s + e.bytes, 0) + pub.reduce((s, e) => s + e.bytes, 0),
      privateBytes: priv.reduce((s, e) => s + e.bytes, 0), publicBytes: pub.reduce((s, e) => s + e.bytes, 0),
      softLimitBytes: this.softLimitBytes, cacheDir: this.cacheDir, sharedPublicDir: this.sharedPublicDir,
    };
  }
}
