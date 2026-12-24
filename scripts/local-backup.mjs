#!/usr/bin/env node
// Stellar Lite local per-role backup, verification, and isolated restore-drill CLI.
// Offline only: imports no app service, opens no network socket, never touches cloud backup code.
// Default backup root is outside every formal role home. See --help for commands.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { DatabaseSync, backup as sqliteBackup } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const SCRIPT_DIR = path.dirname(__filename);
export const LITE_ROOT = path.resolve(SCRIPT_DIR, '..');
export const ROLES = ['cetus', 'vela'];
export const DEFAULT_BACKUP_ROOT = path.join(os.homedir(), 'StellarLiteBackups');
export const DEFAULT_RESERVE_BYTES = 64 * 1024 * 1024;
export const DEFAULT_WARN_FREE_BYTES = 1024 * 1024 * 1024;
export const DEFAULT_RETENTION_KEEP = 14;
export const MANIFEST_VERSION = 1;
const MAX_MANIFEST_BYTES = 32 * 1024 * 1024;
const MAX_COMPLETE_BYTES = 1024 * 1024;
const CREDENTIAL_CLASS = 'credential';

export class BackupError extends Error {
  constructor(code, message, details) {
    super(message || code);
    this.name = 'BackupError';
    this.code = code;
    if (details !== undefined) this.details = details;
  }
}

export function fail(code, message, details) {
  throw new BackupError(code, message || code, details);
}

function sleepSync(ms) {
  const n = Math.max(0, Number(ms) || 0);
  if (!n) return;
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, n);
}

function validateRole(role) {
  if (!ROLES.includes(role)) fail('INVALID_ROLE', 'role must be cetus or vela');
}

function normCompare(p) {
  let s = path.resolve(String(p));
  s = s.replace(/[\\/]+$/, '');
  if (process.platform === 'win32') s = s.toLowerCase();
  return s || path.sep;
}

function isSameOrInside(child, parent) {
  const c = normCompare(child);
  const p = normCompare(parent);
  return c === p || c.startsWith(p + path.sep);
}

function isWithin(child, parent) {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel === '' || (!rel.startsWith('..' + path.sep) && rel !== '..' && !path.isAbsolute(rel));
}

function finiteNonNegative(v, fallback) {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

export function loadRegistryHomes() {
  const file = path.resolve(process.env.STELLAR_LITE_REGISTRY || path.join(LITE_ROOT, 'local-instances.json'));
  let j;
  try {
    j = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    fail('ROLE_REGISTRY_UNAVAILABLE', 'role registry could not be read; configure local-instances.json from the public example or set STELLAR_LITE_REGISTRY');
  }
  const map = {};
  const rows = Array.isArray(j) ? j : j?.instances;
  if (!Array.isArray(rows)) fail('ROLE_REGISTRY_UNAVAILABLE', 'role registry has no instances array');
  for (const item of rows) {
    if (item && ROLES.includes(item.id) && typeof item.home === 'string' && item.home.trim()) {
      if (!path.isAbsolute(item.home) || map[item.id]) fail('ROLE_REGISTRY_UNAVAILABLE', 'role registry must contain unique absolute role homes');
      const home = path.resolve(item.home);
      if (Object.values(map).some(other => isSameOrInside(home, other) || isSameOrInside(other, home))) fail('ROLE_REGISTRY_UNAVAILABLE', 'role registry homes must not overlap');
      map[item.id] = home;
    }
  }
  if (!Object.keys(map).length) fail('ROLE_REGISTRY_UNAVAILABLE', 'role registry contains no recognized role homes');
  return map;
}

export function resolveRoleHome(role, override) {
  validateRole(role);
  if (override) return path.resolve(String(override));
  const homes = loadRegistryHomes();
  if (!homes[role]) fail('ROLE_HOME_UNKNOWN', 'role home is missing from the local registry');
  return homes[role];
}

export function resolveBackupRoot(override) {
  if (override) return path.resolve(String(override));
  if (process.env.STELLAR_LITE_LOCAL_BACKUP_ROOT) return path.resolve(process.env.STELLAR_LITE_LOCAL_BACKUP_ROOT);
  return DEFAULT_BACKUP_ROOT;
}

// Canonicalize a path while refusing a symlink / junction / other reparse point
// in the existing part. Non-existing trailing components are appended as-is.
export function canonicalizeNoReparse(input) {
  let abs = path.resolve(String(input));
  const tail = [];
  let cur = abs;
  while (true) {
    const st = fs.lstatSync(cur, { throwIfNoEntry: false });
    if (st) {
      if (st.isSymbolicLink()) fail('PATH_REPARSE_POINT', 'path contains or is a symlink/junction');
      let real;
      try { real = fs.realpathSync.native(cur); } catch { fail('PATH_REPARSE_POINT', 'path could not be resolved safely'); }
      if (normCompare(real) !== normCompare(cur)) fail('PATH_REPARSE_POINT', 'path contains a symlink/junction');
      let out = real;
      for (const part of tail) out = path.join(out, part);
      return path.resolve(out);
    }
    const parent = path.dirname(cur);
    if (parent === cur) return abs;
    tail.unshift(path.basename(cur));
    cur = parent;
  }
}

function assertSourceHome(input) {
  const abs = path.resolve(String(input));
  let st;
  try { st = fs.lstatSync(abs); } catch { fail('SOURCE_MISSING', 'source role home does not exist'); }
  if (st.isSymbolicLink()) fail('SOURCE_REPARSE_POINT', 'source role home is a symlink/junction');
  if (!st.isDirectory()) fail('SOURCE_NOT_DIRECTORY', 'source role home is not a directory');
  const real = canonicalizeNoReparse(abs);
  if (normCompare(real) !== normCompare(abs)) fail('SOURCE_REPARSE_POINT', 'source role home path contains a symlink/junction');
  return real;
}

function assertDestinationBoundary(destInput, sourceReal, formalHomes) {
  const dest = canonicalizeNoReparse(destInput);
  const dst = fs.lstatSync(dest, { throwIfNoEntry: false });
  if (dst && (!dst.isDirectory() || dst.isSymbolicLink())) fail('DEST_NOT_DIRECTORY', 'backup destination exists and is not a directory');
  if (isSameOrInside(dest, sourceReal) || isSameOrInside(sourceReal, dest)) {
    fail('DEST_BOUNDARY_VIOLATION', 'backup destination overlaps the source role home');
  }
  for (const formal of formalHomes) {
    if (isSameOrInside(dest, formal) || isSameOrInside(formal, dest)) {
      fail('DEST_BOUNDARY_VIOLATION', 'backup destination overlaps a registered formal role home');
    }
  }
  return dest;
}

// ---------- Windows ACL gate (fail closed) ----------
const ALLOWED_TRUSTEES = new Set(['S-1-5-18', 'SY', 'S-1-5-32-544', 'BA', 'S-1-3-0', 'CO', 'S-1-3-4', 'OW']);
const ALLOWED_OWNERS = new Set(['S-1-5-18', 'SY', 'S-1-5-32-544', 'BA']);

function parseAclAces(daclTail) {
  const first = daclTail.indexOf('(');
  if (first < 0) return [];
  const aces = [];
  let i = first;
  while (i < daclTail.length) {
    if (daclTail[i] !== '(') { i += 1; continue; }
    let depth = 0;
    let j = i;
    for (; j < daclTail.length; j += 1) {
      if (daclTail[j] === '(') depth += 1;
      else if (daclTail[j] === ')') { depth -= 1; if (depth === 0) { j += 1; break; } }
    }
    if (depth !== 0) return null;
    aces.push(daclTail.slice(i + 1, j - 1));
    i = j;
  }
  return aces;
}

export function isHardenedSddl(sddl, currentSid) {
  const s = String(sddl || '').trim();
  if (!s || !currentSid) return { ok: false, reason: 'acl_unreadable' };
  const om = s.match(/O:(S-\d+(?:-\d+)+|[A-Z]{2})/);
  if (!om) return { ok: false, reason: 'owner_unknown' };
  const owner = om[1];
  const allowedOwners = new Set([...ALLOWED_OWNERS, currentSid]);
  if (!allowedOwners.has(owner)) return { ok: false, reason: 'owner_not_trusted' };
  const di = s.indexOf('D:');
  if (di < 0) return { ok: false, reason: 'dacl_missing' };
  let end = s.length;
  const si = s.indexOf('S:', di + 2);
  if (si >= 0) end = si;
  const tail = s.slice(di + 2, end);
  if (/^NO_ACCESS_CONTROL/i.test(tail)) return { ok: false, reason: 'dacl_missing' };
  const aces = parseAclAces(tail);
  if (aces === null) return { ok: false, reason: 'dacl_unparseable' };
  const allowed = new Set([...ALLOWED_TRUSTEES, currentSid]);
  let allowedAllowCount = 0;
  for (const ace of aces) {
    const parts = ace.split(';');
    if (parts.length < 6) return { ok: false, reason: 'dacl_unparseable' };
    const type = parts[0].toUpperCase();
    const trustee = parts[parts.length - 1].trim();
    if (type === 'A' || type === 'OA' || type === 'XA') {
      if (!trustee) return { ok: false, reason: 'trustee_unknown' };
      if (!allowed.has(trustee)) return { ok: false, reason: 'broad_allow_ace' };
      allowedAllowCount += 1;
    } else if (type === 'D' || type === 'OD' || type === 'XD' || type === 'AU' || type === 'AL' || type === 'ML' || type === 'RA') {
      // deny / audit / mandatory label / resource attribute entries do not grant access
    } else {
      return { ok: false, reason: 'ace_type_unrecognized' };
    }
  }
  if (allowedAllowCount === 0) return { ok: false, reason: 'no_managed_allow_ace' };
  return { ok: true };
}

let cachedUserSid = null;
export function currentUserSid() {
  if (cachedUserSid) return cachedUserSid;
  const r = spawnSync('whoami.exe', ['/user', '/fo', 'csv', '/nh'], { encoding: 'utf8', windowsHide: true, timeout: 10000 });
  const m = String(r.stdout || '').match(/S-1-5-\d+(?:-\d+)+/);
  if (r.status !== 0 || !m) fail('ACL_SID_UNAVAILABLE', 'current user SID could not be determined');
  cachedUserSid = m[0];
  return cachedUserSid;
}

export function trustedPowerShellEnv(baseEnv = process.env) {
  const systemRoot = baseEnv.SystemRoot || baseEnv.SYSTEMROOT || 'C:\\Windows';
  const psHome = path.resolve(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0');
  const env = Object.assign({}, baseEnv);
  for (const key of Object.keys(env)) if (key.toLowerCase() === 'psmodulepath') delete env[key];
  // Process-scoped only: never touch the user registry, execution policy, or persistent environment.
  env.PSModulePath = path.join(psHome, 'Modules');
  env.SL_PSHOME = psHome;
  return { exe: path.join(psHome, 'powershell.exe'), env, psHome };
}

const ACL_QUERY_COMMAND = "$ErrorActionPreference='Stop'; Import-Module -Name (Join-Path $env:SL_PSHOME 'Modules\\Microsoft.PowerShell.Security\\Microsoft.PowerShell.Security.psd1') -Force -ErrorAction Stop; Import-Module -Name (Join-Path $env:SL_PSHOME 'Modules\\Microsoft.PowerShell.Utility\\Microsoft.PowerShell.Utility.psd1') -Force -ErrorAction Stop; (Get-Acl -LiteralPath $env:SL_ACL_PATH).Sddl";

export function inspectDirectoryAcl(dir, opts = {}) {
  if (process.platform !== 'win32') return { ok: false, reason: 'acl_check_unsupported_platform' };
  const sid = opts.currentSid || currentUserSid();
  const trusted = trustedPowerShellEnv(opts.env || process.env);
  const runSpawn = opts.spawn || spawnSync;
  let r;
  try {
    r = runSpawn(trusted.exe, ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', ACL_QUERY_COMMAND], {
      env: Object.assign({}, trusted.env, { SL_ACL_PATH: dir }), encoding: 'utf8', timeout: opts.timeoutMs !== undefined ? opts.timeoutMs : 20000, windowsHide: true,
    });
  } catch { return { ok: false, reason: 'acl_query_failed' }; }
  if (!r) return { ok: false, reason: 'acl_query_failed' };
  if (r.error) {
    const ec = String(r.error.code || '');
    return { ok: false, reason: ec === 'ETIMEDOUT' ? 'acl_query_timeout' : (ec === 'ENOENT' || ec === 'EACCES' || ec === 'EPERM' ? 'acl_query_unavailable' : 'acl_query_failed') };
  }
  if (r.status !== 0) {
    const errText = String(r.stderr || '').toLowerCase();
    if (/import-module|could not be loaded|not recognized|is not recognized|module.*(?:load|could not)/.test(errText)) return { ok: false, reason: 'acl_query_module_failed' };
    if (/cannot find path|could not find|access is denied|unauthorizedaccess|cannot access/.test(errText)) return { ok: false, reason: 'acl_path_unreadable' };
    return { ok: false, reason: 'acl_query_failed' };
  }
  const out = String(r.stdout || '').trim();
  if (!/^O:[SDG][^\r\n]*D:/.test(out)) return { ok: false, reason: 'acl_query_failed' };
  return isHardenedSddl(out, sid);
}

function assertAclHardened(dir, opts, code, label) {
  if (opts.allowUnhardened) return 'synthetic-unhardened';
  const res = (typeof opts.inspectAcl === 'function' ? opts.inspectAcl : inspectDirectoryAcl)(dir, opts);
  if (!res.ok) fail(code, label + ' ACL is not restricted to owner/SYSTEM/Administrators (' + res.reason + ')');
  return 'restricted';
}

// ---------- Archive relative paths (strict, Windows-aware) ----------
export function validateArchiveRelPath(rel, role) {
  if (typeof rel !== 'string' || !rel) fail('UNSAFE_ARCHIVE_PATH', 'archive path must be a non-empty relative string');
  if (rel.length > 1800) fail('UNSAFE_ARCHIVE_PATH', 'archive path is too long');
  if (rel.includes('\\') || rel.includes('\0') || rel.startsWith('/') || rel.endsWith('/') || rel.includes('//')) {
    fail('UNSAFE_ARCHIVE_PATH', 'archive path uses an absolute, empty, or backslash form');
  }
  if (/^[A-Za-z]:/.test(rel)) fail('UNSAFE_ARCHIVE_PATH', 'archive path contains a drive prefix');
  const parts = rel.split('/');
  for (const seg of parts) {
    if (!seg || seg === '.' || seg === '..') fail('UNSAFE_ARCHIVE_PATH', 'archive path contains traversal or empty segment');
    if (/[<>:"|?*\x00-\x1f]/.test(seg)) fail('UNSAFE_ARCHIVE_PATH', 'archive path contains a disallowed Windows character');
    if (/[. ]$/.test(seg)) fail('UNSAFE_ARCHIVE_PATH', 'archive path segment ends with dot or space');
    if (/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i.test(seg)) fail('UNSAFE_ARCHIVE_PATH', 'archive path uses a reserved device name');
    if (Buffer.byteLength(seg, 'utf16le') / 2 > 255) fail('UNSAFE_ARCHIVE_PATH', 'archive path segment exceeds NTFS length limit');
  }
  if (role !== undefined && role !== null) {
    validateRole(role);
    if (parts[0] === 'characters' && parts.length >= 2) {
      const allowed = role === 'cetus' ? ['cetus', 'deepseek'] : ['vela'];
      if (!allowed.includes(parts[1])) fail('CROSS_ROLE_PATH', 'archive path belongs to another role or character home');
    }
  }
  return rel;
}

function safeJoin(base, rel, role) {
  const r = validateArchiveRelPath(rel, role);
  const baseAbs = path.resolve(base);
  const out = path.resolve(baseAbs, ...r.split('/'));
  if (out === baseAbs || !isWithin(out, baseAbs)) fail('UNSAFE_ARCHIVE_PATH', 'archive path escapes its base directory');
  return out;
}

function validateBatchId(id) {
  if (typeof id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{2,90}$/.test(id)) fail('MANIFEST_INVALID', 'invalid batch id');
  return id;
}

function validateBatchRel(rel) {
  if (typeof rel !== 'string') fail('LATEST_POINTER_INVALID', 'latest pointer has no batch path');
  const parts = rel.split('/');
  if (parts.length !== 3 || parts[0] !== 'batches' || !/^\d{4}-\d{2}-\d{2}$/.test(parts[1])) fail('LATEST_POINTER_INVALID', 'latest pointer batch path is invalid');
  validateBatchId(parts[2]);
  return parts.join('/');
}

// ---------- Classification and source scan ----------
function isCredentialFile(rel) {
  if (/^(?:config\.json|\.env(?:\..*)?)$/i.test(rel)) return true;
  if (/^(?:bili\/credentials\.json|state\/console-token|state\/panel-token(?:\.txt)?|state\/studio-pair\.key)$/i.test(rel)) return true;
  const base = rel.split('/').pop();
  if (/^(?:credentials?|secrets?)\.(?:json|txt|key|pem)$/i.test(base)) return true;
  if (/\.(?:key|pem|pfx|p12)$/i.test(base)) return true;
  if (/^(?:id_rsa|id_ed25519|known_hosts)$/i.test(base)) return true;
  return false;
}

function cacheHint(rel) {
  return /^bili\/(?:clips|subs|video-index|watch-pool)\//i.test(rel)
    || /^qzone\/seen-pool\//i.test(rel)
    || /^state\/(?:spill|web-docs)\//i.test(rel);
}

function classifyPath(rel, isDir, opts) {
  if (rel === 'video-watch-cache' || rel.startsWith('video-watch-cache/')) {
    return { include: false, category: 'cache', reason: 'regenerable private video analysis cache' };
  }
  if (rel === 'backups' || rel.startsWith('backups/')) {
    return { include: false, category: 'backup', reason: 'in-home backup/history directory and backup-self data are not copied' };
  }
  if (rel === 'logs' || rel.startsWith('logs/')) {
    return { include: false, category: 'cache', reason: 'regenerable operational log output' };
  }
  if (/^characters\/[^/]+\/memory\/memory-trash(?:\/|$)/i.test(rel)) {
    return { include: false, category: 'cache', reason: 'memory trash (deleted drafts), regenerable/not part of live data' };
  }
  const base = rel.split('/').pop();
  if (/(?:\.lock|\.lck|\.pid)$/i.test(base)
    || /^watchdog\.pid$/i.test(base)
    || /^panel-(?:sessions|login-codes|auth-guard)\.json$/i.test(base)
    || /(?:\.db|\.sqlite)-(?:wal|shm|journal)$/i.test(base)
    || /\.(?:tmp|temp|part|partial|swp|flag)$/i.test(base)) {
    return { include: false, category: 'transient', reason: 'runtime lock/PID, short-lived console session, WAL sidecar, or temporary state' };
  }
  if (/^state\/tieba\/browser-home(?:\/|$)/i.test(rel)) {
    if (opts.excludeCredentials) return { include: false, category: 'credential', reason: 'browser login profile excluded by credential policy' };
    return { include: true, fileClass: CREDENTIAL_CLASS };
  }
  if (!isDir && isCredentialFile(rel)) {
    if (opts.excludeCredentials) return { include: false, category: 'credential', reason: 'account credential excluded by credential policy' };
    return { include: true, fileClass: CREDENTIAL_CLASS };
  }
  if (isDir) return { include: true };
  if (opts.excludeCache && cacheHint(rel)) return { include: false, category: 'cache', reason: 'regenerable cache excluded by --exclude-cache' };
  return { include: true, fileClass: cacheHint(rel) ? 'cache' : 'nonrenewable' };
}

function wrapSourceIo(err, rel, what) {
  if (err instanceof BackupError) return err;
  const c = err && err.code;
  let code = 'SOURCE_READ_FAILED';
  if (c === 'EACCES' || c === 'EPERM') code = 'ACCESS_DENIED';
  if (c === 'ENOENT') code = 'SOURCE_MISSING';
  return new BackupError(code, what + ' failed (' + (rel || '.') + '): ' + (c || 'io_error'));
}

export function scanSource(home, role, opts = {}) {
  const files = [];
  const exclusions = [];
  function walk(absDir, relDir) {
    let entries;
    try { entries = fs.readdirSync(absDir, { withFileTypes: true }); }
    catch (err) { throw wrapSourceIo(err, relDir || '.', 'read source directory'); }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const ent of entries) {
      const rel = relDir ? relDir + '/' + ent.name : ent.name;
      const abs = path.join(absDir, ent.name);
      let st;
      try { st = fs.lstatSync(abs); }
      catch (err) { if (err && err.code === 'ENOENT') fail('SOURCE_CHANGED', 'source entry vanished during scan: ' + rel); throw wrapSourceIo(err, rel, 'stat source entry'); }
      if (st.isSymbolicLink()) {
        exclusions.push({ path: rel, kind: 'link', category: 'link', reason: 'symlink/junction/reparse point is not followed' });
        continue;
      }
      const isDir = st.isDirectory();
      const isFile = st.isFile();
      if (!isDir && !isFile) {
        exclusions.push({ path: rel, kind: 'other', category: 'transient', reason: 'not a regular file or directory' });
        continue;
      }
      const cls = classifyPath(rel, isDir, opts);
      if (!cls.include) {
        exclusions.push({ path: rel, kind: isDir ? 'directory' : 'file', category: cls.category, reason: cls.reason });
        continue;
      }
      if (isDir) { walk(abs, rel); continue; }
      validateArchiveRelPath(rel, role);
      files.push({ rel, abs, size: Number(st.size), mtimeMs: Number(st.mtimeMs), fileClass: cls.fileClass || 'nonrenewable' });
    }
  }
  walk(home, '');
  files.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  exclusions.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return { files, exclusions };
}

function estimatePayloadBytes(files) {
  let total = 0;
  for (const f of files) {
    total += f.size;
    if (/\.db$/i.test(f.rel)) {
      for (const suffix of ['-wal', '-shm']) {
        try {
          const st = fs.lstatSync(f.abs + suffix, { throwIfNoEntry: false });
          if (st && st.isFile() && !st.isSymbolicLink()) total += st.size;
        } catch { /* sidecar may vanish: estimate only */ }
      }
    }
  }
  return total;
}

// ---------- Low-level file helpers ----------
function closeQuiet(fd) { if (fd !== null && fd !== undefined) { try { fs.closeSync(fd); } catch {} } }
function unlinkQuiet(file) { try { fs.unlinkSync(file); } catch {} }

export function safeRemoveTree(target) {
  if (!target) return true;
  let st;
  try { st = fs.lstatSync(target, { throwIfNoEntry: false }); } catch { st = null; }
  if (!st) return true;
  if (st.isSymbolicLink() || !st.isDirectory()) {
    try { fs.unlinkSync(target); } catch { try { fs.rmdirSync(target); } catch {} }
  } else {
    for (const name of fs.readdirSync(target)) safeRemoveTree(path.join(target, name));
    try { fs.rmdirSync(target); } catch {}
  }
  return !fs.existsSync(target);
}

function writeAll(fd, buf) {
  let off = 0;
  while (off < buf.length) {
    const n = fs.writeSync(fd, buf, off, buf.length - off, null);
    if (!n) throw new Error('short write');
    off += n;
  }
}

function writeDurable(filePath, data, flag = 'wx') {
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8');
  const fd = fs.openSync(filePath, flag, 0o600);
  try { writeAll(fd, buf); fs.fsyncSync(fd); } finally { closeSyncFd(fd); }
}
function closeSyncFd(fd) { closeQuiet(fd); }

function writeJsonDurable(filePath, obj, flag = 'wx') {
  return writeDurable(filePath, Buffer.from(JSON.stringify(obj, null, 2) + '\n', 'utf8'), flag);
}

function hashFileSync(file) {
  const hash = crypto.createHash('sha256');
  let size = 0;
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.allocUnsafe(512 * 1024);
    let n;
    while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
      hash.update(buf.subarray(0, n));
      size += n;
    }
  } finally { closeQuiet(fd); }
  return { sha256: hash.digest('hex'), size };
}

function sha256Buf(buf) { return crypto.createHash('sha256').update(buf).digest('hex'); }

// Read a regular source file once into a new destination file, hash both sides,
// compare pre/post stat, retry on change, fail visibly if it never stabilizes.
export function copyStableFile(src, dest, opts = {}) {
  const retries = Math.max(1, Math.floor(finiteNonNegative(opts.retries, 3)) || 3);
  const delay = finiteNonNegative(opts.retryDelayMs, 200);
  const rel = opts.rel || '';
  let lastCode = 'SOURCE_CHANGED';
  for (let attempt = 1; attempt <= retries; attempt += 1) {
    if (opts.hooks && typeof opts.hooks.beforeFileCopy === 'function') opts.hooks.beforeFileCopy(rel, attempt);
    let before;
    try { before = fs.lstatSync(src, { bigint: true }); }
    catch (err) { if (err && err.code === 'ENOENT') fail('SOURCE_MISSING', 'source file missing: ' + rel); throw wrapSourceIo(err, rel, 'stat source file'); }
    if (before.isSymbolicLink() || !before.isFile()) fail('SOURCE_NOT_REGULAR', 'source entry is not a regular file: ' + rel);
    unlinkQuiet(dest);
    let fdIn = null, fdOut = null, size = 0;
    let hash;
    try {
      fdIn = fs.openSync(src, 'r');
      const opened = fs.fstatSync(fdIn, { bigint: true });
      if (!opened.isFile() || opened.ino !== before.ino || opened.dev !== before.dev) { lastCode = 'SOURCE_CHANGED'; continue; }
      const buf = Buffer.allocUnsafe(512 * 1024);
      try { fdOut = fs.openSync(dest, 'wx', 0o600); } catch (err) {
        if (err && err.code === 'ENOSPC') fail('INSUFFICIENT_SPACE_DURING_BACKUP', 'disk became full while writing backup');
        if (err && (err.code === 'EACCES' || err.code === 'EPERM')) fail('ACCESS_DENIED', 'cannot create backup payload file');
        throw err;
      }
      hash = crypto.createHash('sha256');
      let n;
      while ((n = fs.readSync(fdIn, buf, 0, buf.length, null)) > 0) {
        hash.update(buf.subarray(0, n));
        size += n;
        try { writeAll(fdOut, buf.subarray(0, n)); } catch (err) {
          if (err && (err.code === 'ENOSPC' || err.code === 'EDQUOT')) fail('INSUFFICIENT_SPACE_DURING_BACKUP', 'disk became full while writing backup');
          if (err && (err.code === 'EACCES' || err.code === 'EPERM')) fail('ACCESS_DENIED', 'cannot write backup payload file');
          throw err;
        }
      }
      try { fs.fsyncSync(fdOut); } catch {}
      closeQuiet(fdOut); fdOut = null;
      closeQuiet(fdIn); fdIn = null;
      if (opts.hooks && typeof opts.hooks.afterReadBeforeStat === 'function') opts.hooks.afterReadBeforeStat(rel, attempt);
      const after = fs.lstatSync(src, { bigint: true });
      const changed = after.size !== before.size || after.mtimeNs !== before.mtimeNs || after.ctimeNs !== before.ctimeNs || after.ino !== before.ino || size !== Number(before.size);
      if (changed) { lastCode = 'SOURCE_CHANGED'; unlinkQuiet(dest); if (attempt < retries) { sleepSync(delay); continue; } break; }
      const digest = hash.digest('hex');
      const check = hashFileSync(dest);
      if (check.size !== size || check.sha256 !== digest) { lastCode = 'COPY_HASH_MISMATCH'; unlinkQuiet(dest); if (attempt < retries) { sleepSync(delay); continue; } break; }
      return { size, sha256: digest, attempts: attempt };
    } catch (err) {
      closeQuiet(fdOut); closeQuiet(fdIn);
      if (err instanceof BackupError) { unlinkQuiet(dest); throw err; }
      if (err && (err.code === 'ENOSPC' || err.code === 'EDQUOT')) { unlinkQuiet(dest); fail('INSUFFICIENT_SPACE_DURING_BACKUP', 'disk became full while writing backup'); }
      if (err && (err.code === 'EACCES' || err.code === 'EPERM')) { unlinkQuiet(dest); fail('ACCESS_DENIED', 'cannot read source or write backup payload'); }
      if (err && err.code === 'ENOENT') { unlinkQuiet(dest); lastCode = 'SOURCE_MISSING'; if (attempt < retries) { sleepSync(delay); continue; } break; }
      unlinkQuiet(dest); throw err;
    } finally { closeQuiet(fdOut); closeQuiet(fdIn); }
  }
  if (lastCode === 'SOURCE_MISSING') fail('SOURCE_MISSING', 'source file disappeared during backup: ' + rel);
  fail(lastCode === 'COPY_HASH_MISMATCH' ? 'COPY_HASH_MISMATCH' : 'SOURCE_CHANGED', 'source file kept changing or could not be copied consistently: ' + rel);
}

// ---------- SQLite online snapshot (node:sqlite backup API) ----------
function sqliteStandaloneHeaderOk(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const header = Buffer.alloc(100);
    const n = fs.readSync(fd, header, 0, 100, 0);
    if (n < 100) return 'invalid';
    if (header.subarray(0, 16).toString('latin1') !== 'SQLite format 3\u0000') return 'invalid';
    if (header[18] !== 1 || header[19] !== 1) return 'not-standalone';
    return 'ok';
  } catch { return 'invalid'; }
  finally { closeQuiet(fd); }
}

export function inspectSqliteFile(file) {
  const h = sqliteStandaloneHeaderOk(file);
  if (h === 'not-standalone') fail('SQLITE_NOT_STANDALONE', 'SQLite snapshot is not a standalone rollback-journal database');
  if (h !== 'ok') fail('SQLITE_INTEGRITY_FAILED', 'not a valid standalone SQLite database');
  let db = null;
  try {
    db = new DatabaseSync(file, { readOnly: true });
    const rows = db.prepare('PRAGMA integrity_check').all();
    const vals = rows.map((r) => String(Object.values(r)[0]));
    if (vals.length !== 1 || vals[0] !== 'ok') fail('SQLITE_INTEGRITY_FAILED', 'SQLite integrity_check did not return ok');
    const names = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map((r) => String(r.name));
    const tables = {};
    for (const name of names) {
      const row = db.prepare('SELECT COUNT(*) AS n FROM "' + name.replace(/"/g, '""') + '"').get();
      tables[name] = Number(row.n);
    }
    return { integrity: 'ok', tables, journalMode: 'delete' };
  } catch (err) {
    if (err instanceof BackupError) throw err;
    fail('SQLITE_INTEGRITY_FAILED', 'SQLite snapshot validation failed');
  } finally { if (db) { try { db.close(); } catch {} } }
}

function tablesEqual(expected, actual) {
  if (!expected || typeof expected !== 'object' || Array.isArray(expected)) return false;
  const ek = Object.keys(expected).sort();
  const ak = Object.keys(actual).sort();
  if (ek.length !== ak.length) return false;
  for (let i = 0; i < ek.length; i += 1) {
    if (ek[i] !== ak[i]) return false;
    if (!Number.isSafeInteger(expected[ek[i]]) || expected[ek[i]] < 0) return false;
    if (expected[ek[i]] !== actual[ek[i]]) return false;
  }
  return true;
}

function removeSqliteSidecars(file) { for (const s of ['-wal', '-shm', '-journal']) unlinkQuiet(file + s); }

export async function backupSqliteFile(srcAbs, destAbs, opts = {}) {
  const attempts = Math.max(1, Math.floor(finiteNonNegative(opts.sqliteRetries, 3)) || 3);
  const delay = finiteNonNegative(opts.sqliteRetryDelayMs, 150);
  let done = false;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    if (opts.hooks && typeof opts.hooks.beforeSqliteBackup === 'function') opts.hooks.beforeSqliteBackup(srcAbs, attempt);
    unlinkQuiet(destAbs); removeSqliteSidecars(destAbs);
    let db = null;
    try {
      db = new DatabaseSync(srcAbs, { readOnly: true });
      await sqliteBackup(db, destAbs);
      done = true;
    } catch (err) {
      if (err instanceof BackupError) throw err;
    } finally { if (db) { try { db.close(); } catch {} } }
    if (done) break;
    unlinkQuiet(destAbs); removeSqliteSidecars(destAbs);
    if (attempt < attempts) sleepSync(delay);
  }
  if (!done) fail('SQLITE_BACKUP_FAILED', 'SQLite online backup did not complete; source is busy/locked or invalid');
  // Backup output inherits WAL header flags. Convert it to a standalone single-file snapshot
  // (rollback journal, no -wal/-shm dependency) inside our staging directory.
  let w = null;
  try {
    w = new DatabaseSync(destAbs, { readOnly: false });
    const row = w.prepare('PRAGMA journal_mode=DELETE').get();
    const mode = String(row && row.journal_mode || '').toLowerCase();
    if (mode !== 'delete') fail('SQLITE_NORMALIZE_FAILED', 'SQLite snapshot could not be made standalone');
  } catch (err) {
    if (err instanceof BackupError) throw err;
    fail('SQLITE_NORMALIZE_FAILED', 'SQLite snapshot normalization failed');
  } finally { if (w) { try { w.close(); } catch {} } }
  removeSqliteSidecars(destAbs);
  const info = inspectSqliteFile(destAbs);
  const h = hashFileSync(destAbs);
  return { size: h.size, sha256: h.sha256, sqlite: { integrity: 'ok', tables: info.tables, journalMode: 'delete' } };
}

// ---------- Role lock ----------
function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (err) { return !!(err && err.code === 'EPERM'); }
}

function acquireRoleLock(roleDir, role, opts = {}) {
  const lockPath = path.join(roleDir, '.lock');
  const token = opts.token || crypto.randomBytes(12).toString('hex');
  const nowMs = opts.nowMs || Date.now();
  const alive = typeof opts.isPidAlive === 'function' ? opts.isPidAlive : pidAlive;
  for (let tries = 0; tries < 3; tries += 1) {
    let fd = null;
    try {
      fd = fs.openSync(lockPath, 'wx', 0o600);
      writeAll(fd, Buffer.from(JSON.stringify({ version: 1, role, pid: process.pid, startedAt: new Date(nowMs).toISOString(), token }) + '\n', 'utf8'));
      try { fs.fsyncSync(fd); } catch {}
      closeQuiet(fd); fd = null;
      return { path: lockPath, token, role };
    } catch (err) {
      closeQuiet(fd);
      if (!err || err.code !== 'EEXIST') {
        if (err && (err.code === 'EACCES' || err.code === 'EPERM')) fail('ACCESS_DENIED', 'cannot create backup role lock');
        if (err && err.code === 'ENOSPC') fail('INSUFFICIENT_SPACE_DURING_BACKUP', 'cannot create backup role lock: disk full');
        throw err;
      }
      let info = null;
      try { info = JSON.parse(fs.readFileSync(lockPath, 'utf8')); } catch {}
      let stale = false;
      if (info && Number.isInteger(info.pid) && info.pid > 0) {
        if (info.pid === process.pid || alive(info.pid)) fail('BACKUP_BUSY', 'another backup for this role is already running');
        stale = true;
      } else {
        const st = fs.lstatSync(lockPath, { throwIfNoEntry: false });
        const age = st ? Date.now() - st.mtimeMs : 0;
        if (age < finiteNonNegative(opts.staleGraceMs, 60000)) fail('BACKUP_BUSY', 'role backup lock exists and is not yet stale');
        stale = true;
      }
      if (stale) {
        const staleName = lockPath + '.stale-' + token + '-' + tries;
        try { fs.renameSync(lockPath, staleName); unlinkQuiet(staleName); }
        catch { fail('BACKUP_BUSY', 'role backup lock could not be recovered safely'); }
        continue;
      }
      fail('BACKUP_BUSY', 'another backup for this role is already running');
    }
  }
  fail('BACKUP_BUSY', 'role backup lock is contended');
}

function releaseRoleLock(lock) {
  if (!lock) return;
  try {
    const info = JSON.parse(fs.readFileSync(lock.path, 'utf8'));
    if (info && info.token === lock.token) unlinkQuiet(lock.path);
  } catch {}
}

function utcDateDir(d) {
  const p = (n, w) => String(n).padStart(w || 2, '0');
  return d.getUTCFullYear() + '-' + p(d.getUTCMonth() + 1) + '-' + p(d.getUTCDate());
}
function utcStamp(d) {
  const p = (n, w) => String(n).padStart(w || 2, '0');
  return '' + d.getUTCFullYear() + p(d.getUTCMonth() + 1) + p(d.getUTCDate()) + 'T' + p(d.getUTCHours()) + p(d.getUTCMinutes()) + p(d.getUTCSeconds()) + p(d.getUTCMilliseconds(), 3) + 'Z';
}

function wrapBackupError(err, fallbackCode, context) {
  if (err instanceof BackupError) return err;
  const c = err && err.code;
  const map = {
    ENOSPC: 'INSUFFICIENT_SPACE_DURING_BACKUP', EDQUOT: 'INSUFFICIENT_SPACE_DURING_BACKUP',
    EACCES: 'ACCESS_DENIED', EPERM: 'ACCESS_DENIED', EROFS: 'ACCESS_DENIED',
    EBUSY: 'RESOURCE_BUSY', EMFILE: 'RESOURCE_LIMIT', ENFILE: 'RESOURCE_LIMIT',
  };
  const code = map[c] || fallbackCode || 'BACKUP_FAILED';
  const detail = c ? (' (' + c + ')') : '';
  return new BackupError(code, (context || 'local backup operation failed') + detail);
}

function pointerPath(dest, role) { return path.join(path.resolve(dest), role, 'latest.json'); }

function validatePointerBatchId(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{2,90}$/.test(value)) fail('LATEST_POINTER_INVALID', 'latest pointer batchId is missing or invalid');
  return value;
}

export function resolveLatestBackupDir(dest, role) {
  validateRole(role);
  if (typeof dest !== 'string' || !dest.trim()) fail('LATEST_POINTER_INVALID', 'latest pointer destination is missing');
  const roleDir = path.join(path.resolve(dest), role);
  const p = pointerPath(dest, role);
  let lst;
  try { lst = fs.lstatSync(p); } catch { fail('LATEST_MISSING', 'latest backup pointer does not exist for this role'); }
  if (lst.isSymbolicLink() || !lst.isFile()) fail('LATEST_POINTER_INVALID', 'latest pointer is not a regular file');
  if (lst.size > 1024 * 1024) fail('LATEST_POINTER_INVALID', 'latest pointer is too large');
  // Read one opened file descriptor, not several path reads: a concurrent atomic rename can yield old or new pointer, never a mixed document.
  let raw; let fd = null;
  try {
    fd = fs.openSync(p, 'r');
    const st = fs.fstatSync(fd);
    if (!st.isFile()) fail('LATEST_POINTER_INVALID', 'latest pointer is not a regular file');
    if (st.size > 1024 * 1024) fail('LATEST_POINTER_INVALID', 'latest pointer is too large');
    raw = fs.readFileSync(fd, 'utf8');
  } catch (err) { if (err && err.name === 'BackupError') throw err; fail('LATEST_POINTER_INVALID', 'latest pointer could not be read as text'); }
  finally { if (fd !== null) { try { fs.closeSync(fd); } catch {} } }
  let ptr;
  try { ptr = JSON.parse(raw); } catch { fail('LATEST_POINTER_INVALID', 'latest pointer is not valid JSON'); }
  if (!ptr || typeof ptr !== 'object' || Array.isArray(ptr) || ptr.format !== 'stellar-local-backup-latest' || ptr.version !== 1) fail('LATEST_POINTER_INVALID', 'latest pointer header is invalid');
  if (ptr.role !== role) fail('LATEST_POINTER_ROLE_MISMATCH', 'latest pointer belongs to another role');
  const batchRel = validateBatchRel(ptr.batch);
  const batchId = validatePointerBatchId(ptr.batchId);
  if (typeof ptr.completedAt !== 'string' || !Number.isFinite(Date.parse(ptr.completedAt))) fail('LATEST_POINTER_INVALID', 'latest pointer completedAt is missing or invalid');
  if (typeof ptr.manifestSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(ptr.manifestSha256)) fail('LATEST_POINTER_INVALID', 'latest pointer manifestSha256 is missing or invalid');
  const parts = batchRel.split('/');
  if (parts[2] !== batchId) fail('LATEST_BINDING_MISMATCH', 'latest pointer batch directory name does not match batchId');
  const expectedDateDir = batchId.slice(0, 4) + '-' + batchId.slice(4, 6) + '-' + batchId.slice(6, 8);
  if (parts[1] !== expectedDateDir) fail('LATEST_BINDING_MISMATCH', 'latest pointer time directory does not match batchId timestamp');
  const dir = path.join(roleDir, ...parts);
  if (!isWithin(dir, roleDir)) fail('LATEST_POINTER_INVALID', 'latest pointer escapes the role backup directory');
  return { dir, pointer: { role: ptr.role, batch: batchRel, batchId, completedAt: ptr.completedAt, manifestSha256: ptr.manifestSha256 } };
}

/** Open --latest exactly once: validate pointer identity/path first, then bind its identity/timestamps/hash to the completed archive. */
export function openLatestCompletedBatch(dest, role) {
  const resolved = resolveLatestBackupDir(dest, role);
  const arch = inspectArchive(role, resolved.dir);
  const c = arch.complete; const p = resolved.pointer;
  const reasons = [];
  if (c.role !== p.role || arch.manifest.role !== p.role) reasons.push('role');
  if (c.batchId !== p.batchId || path.basename(arch.root) !== p.batchId) reasons.push('batchId');
  if (c.completedAt !== p.completedAt) reasons.push('completedAt');
  if (c.manifestSha256 !== p.manifestSha256) reasons.push('manifestSha256');
  if (reasons.length) fail('LATEST_BINDING_MISMATCH', 'latest pointer does not match the completed batch fields: ' + reasons.join(','));
  return { dir: arch.root, pointer: p, archive: arch, summary: arch.summary };
}

// ---------- Manifest + archive verification ----------
function isAllowedClass(c) { return c === 'nonrenewable' || c === 'credential' || c === 'cache'; }
function isSha(s) { return typeof s === 'string' && /^[a-f0-9]{64}$/.test(s); }

function validateManifestShape(m, role) {
  if (!m || typeof m !== 'object' || Array.isArray(m)) fail('MANIFEST_INVALID', 'manifest is not an object');
  if (m.format !== 'stellar-local-backup' || m.manifestVersion !== MANIFEST_VERSION) fail('MANIFEST_VERSION_UNSUPPORTED', 'unsupported manifest format/version');
  if (m.role !== role) fail('ARCHIVE_ROLE_MISMATCH', 'manifest role does not match the requested role');
  validateBatchId(m.batchId);
  if (typeof m.createdAt !== 'string' || Number.isNaN(Date.parse(m.createdAt))) fail('MANIFEST_INVALID', 'manifest createdAt is invalid');
  if (!Array.isArray(m.files) || !Array.isArray(m.exclusions)) fail('MANIFEST_INVALID', 'manifest files/exclusions must be arrays');
  const seen = new Set();
  for (const e of m.files) {
    if (!e || typeof e !== 'object') fail('MANIFEST_INVALID', 'manifest file entry is invalid');
    const rel = validateArchiveRelPath(e.path, role);
    if (rel !== e.path) fail('UNSAFE_ARCHIVE_PATH', 'manifest path is not normalized');
    const key = rel.toLowerCase();
    if (seen.has(key)) fail('DUPLICATE_ARCHIVE_PATH', 'manifest contains a duplicate path (case-insensitive)');
    seen.add(key);
    if (!Number.isSafeInteger(e.size) || e.size < 0) fail('MANIFEST_INVALID', 'manifest entry size is invalid');
    if (!isSha(e.sha256)) fail('MANIFEST_INVALID', 'manifest entry SHA-256 is invalid');
    if (e.method !== 'file-stable-read' && e.method !== 'sqlite-backup-api') fail('MANIFEST_INVALID', 'manifest entry snapshot method is invalid');
    if (!isAllowedClass(e.class)) fail('MANIFEST_INVALID', 'manifest entry class is invalid');
    const isDbName = /\.db$/i.test(rel);
    if (isDbName !== (e.method === 'sqlite-backup-api')) fail('MANIFEST_INVALID', 'database entry and snapshot method disagree');
    if (e.method === 'sqlite-backup-api') {
      if (!e.sqlite || typeof e.sqlite !== 'object' || e.sqlite.integrity !== 'ok' || !e.sqlite.tables || typeof e.sqlite.tables !== 'object' || Array.isArray(e.sqlite.tables)) fail('MANIFEST_INVALID', 'manifest SQLite metadata is invalid');
      if (e.sqlite.journalMode !== undefined && e.sqlite.journalMode !== 'delete') fail('MANIFEST_INVALID', 'SQLite snapshot method is not standalone');
      for (const [t, n] of Object.entries(e.sqlite.tables)) {
        if (!t || !Number.isSafeInteger(n) || n < 0) fail('MANIFEST_INVALID', 'manifest SQLite row count is invalid');
      }
    }
  }
  const keys = [...seen].sort();
  for (let i = 1; i < keys.length; i += 1) {
    if (keys[i].startsWith(keys[i - 1] + '/')) fail('ARCHIVE_PATH_CONFLICT', 'manifest has a file path that is also a directory prefix');
  }
  const totals = { files: m.files.length, bytes: 0, byClass: {}, sqliteDatabases: 0 };
  for (const e of m.files) {
    totals.bytes += e.size;
    const c = totals.byClass[e.class] || (totals.byClass[e.class] = { files: 0, bytes: 0 });
    c.files += 1; c.bytes += e.size;
    if (e.method === 'sqlite-backup-api') totals.sqliteDatabases += 1;
  }
  if (!m.totals || m.totals.files !== totals.files || m.totals.bytes !== totals.bytes || m.totals.sqliteDatabases !== totals.sqliteDatabases) fail('MANIFEST_TOTALS_MISMATCH', 'manifest totals do not match its file entries');
  return { totals, exclusions: m.exclusions };
}

function readJsonFileChecked(file, maxBytes, missingCode, invalidCode) {
  const st = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!st) fail(missingCode, 'required archive metadata file is missing');
  if (st.isSymbolicLink() || !st.isFile()) fail(invalidCode, 'archive metadata is not a regular file');
  if (st.size > maxBytes) fail(invalidCode, 'archive metadata is too large');
  const buf = fs.readFileSync(file);
  let obj;
  try { obj = JSON.parse(buf.toString('utf8')); } catch { fail(invalidCode, 'archive metadata is not valid JSON'); }
  return { obj, buf };
}

function walkPayloadNoLinks(payloadRoot, role, expected) {
  const actual = new Map();
  function walk(dir, relDir) {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
    catch { fail('ARCHIVE_MISSING_FILE', 'archive payload directory could not be read'); }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const ent of entries) {
      const rel = relDir ? relDir + '/' + ent.name : ent.name;
      const full = path.join(dir, ent.name);
      let st;
      try { st = fs.lstatSync(full); } catch { fail('ARCHIVE_MISSING_FILE', 'archive entry vanished during verification'); }
      if (st.isSymbolicLink()) fail('ARCHIVE_LINK', 'archive contains a symlink/junction/reparse point: ' + rel);
      if (st.isDirectory()) {
        const prefix = rel + '/';
        let hasExpected = false;
        for (const k of expected.keys()) { if (k.startsWith(prefix)) { hasExpected = true; break; } }
        if (!hasExpected) fail('ARCHIVE_EXTRA_ENTRY', 'archive contains an unexpected directory: ' + rel);
        walk(full, rel);
      } else if (st.isFile()) {
        if (!expected.has(rel)) fail('ARCHIVE_EXTRA_FILE', 'archive contains an unexpected file: ' + rel);
        actual.set(rel, { full, size: Number(st.size) });
      } else {
        fail('ARCHIVE_LINK', 'archive contains a non-regular entry: ' + rel);
      }
    }
  }
  walk(payloadRoot, '');
  return actual;
}

function validatePayloadContents(root, role, manifest) {
  const payloadRoot = path.join(root, 'payload');
  const pst = fs.lstatSync(payloadRoot, { throwIfNoEntry: false });
  if (!pst) fail('ARCHIVE_MISSING_PAYLOAD', 'archive payload directory is missing');
  if (pst.isSymbolicLink() || !pst.isDirectory()) fail('ARCHIVE_LINK', 'archive payload is not a real directory');
  const expected = new Map();
  for (const e of manifest.files) expected.set(e.path, e);
  const actual = walkPayloadNoLinks(payloadRoot, role, expected);
  for (const e of manifest.files) {
    if (!actual.has(e.path)) fail('ARCHIVE_MISSING_FILE', 'archive is missing a manifest file: ' + e.path);
  }
  const sqlite = [];
  for (const e of manifest.files) {
    const a = actual.get(e.path);
    if (a.size !== e.size) fail('ARCHIVE_SIZE_MISMATCH', 'archive file size differs from manifest: ' + e.path);
    let h;
    try { h = hashFileSync(a.full); } catch { fail('ARCHIVE_READ_FAILED', 'archive file could not be read: ' + e.path); }
    if (h.size !== e.size || h.sha256 !== e.sha256) fail('ARCHIVE_HASH_MISMATCH', 'archive file SHA-256 differs from manifest: ' + e.path);
    if (e.method === 'sqlite-backup-api') {
      let info;
      try { info = inspectSqliteFile(a.full); } catch (err) {
        if (err instanceof BackupError) {
          if (err.code === 'SQLITE_NOT_STANDALONE') throw err;
          fail('SQLITE_INTEGRITY_FAILED', 'archived SQLite database failed integrity_check: ' + e.path);
        }
        throw err;
      }
      if (!tablesEqual(e.sqlite.tables, info.tables)) fail('SQLITE_TABLE_MISMATCH', 'archived SQLite table counts differ from manifest: ' + e.path);
      sqlite.push({ path: e.path, integrity: 'ok', tables: info.tables });
    }
  }
  return { sqlite };
}

function inspectArchive(role, backupDir) {
  validateRole(role);
  let root;
  try { root = path.resolve(String(backupDir)); } catch { fail('ARCHIVE_MISSING', 'backup batch path is invalid'); }
  const rst = fs.lstatSync(root, { throwIfNoEntry: false });
  if (!rst) fail('ARCHIVE_MISSING', 'backup batch directory does not exist');
  if (rst.isSymbolicLink() || !rst.isDirectory()) fail('ARCHIVE_INVALID', 'backup batch is not a real directory');
  let entries;
  try { entries = fs.readdirSync(root); } catch { fail('ARCHIVE_READ_FAILED', 'backup batch directory could not be read'); }
  const allowedTop = new Set(['manifest.json', 'COMPLETE.json', 'payload']);
  for (const n of entries) {
    if (!allowedTop.has(n)) fail('ARCHIVE_EXTRA_ENTRY', 'archive contains an unexpected top-level entry: ' + n);
    const ls = fs.lstatSync(path.join(root, n));
    if (ls.isSymbolicLink()) fail('ARCHIVE_LINK', 'archive top-level entry is a symlink/junction: ' + n);
  }
  if (!entries.includes('payload')) fail('ARCHIVE_MISSING_PAYLOAD', 'archive payload directory is missing');
  if (!entries.includes('manifest.json')) fail('ARCHIVE_MISSING_MANIFEST', 'archive manifest.json is missing');
  if (!entries.includes('COMPLETE.json')) fail('INCOMPLETE_BATCH', 'archive has no COMPLETE.json marker and is not a published batch');
  const mres = readJsonFileChecked(path.join(root, 'manifest.json'), MAX_MANIFEST_BYTES, 'ARCHIVE_MISSING_MANIFEST', 'MANIFEST_INVALID');
  const cres = readJsonFileChecked(path.join(root, 'COMPLETE.json'), MAX_COMPLETE_BYTES, 'INCOMPLETE_BATCH', 'COMPLETE_INVALID');
  const c = cres.obj;
  if (!c || c.format !== 'stellar-local-backup-complete' || c.version !== 1) fail('COMPLETE_INVALID', 'completion marker header is invalid');
  if (c.role !== role) fail('ARCHIVE_ROLE_MISMATCH', 'completion marker role does not match the requested role');
  validateBatchId(c.batchId);
  if (c.manifestSha256 !== sha256Buf(mres.buf) || c.manifestBytes !== mres.buf.length) fail('COMPLETE_MISMATCH', 'manifest digest does not match COMPLETE.json');
  const manifest = mres.obj;
  const shape = validateManifestShape(manifest, role);
  if (c.batchId !== manifest.batchId || c.fileCount !== shape.totals.files || c.totalBytes !== shape.totals.bytes || c.sqliteDatabases !== shape.totals.sqliteDatabases) {
    fail('COMPLETE_MISMATCH', 'completion marker summary does not match manifest');
  }
  if (typeof c.completedAt !== 'string' || Number.isNaN(Date.parse(c.completedAt))) fail('COMPLETE_INVALID', 'completion marker time is invalid');
  const checked = validatePayloadContents(root, role, manifest);
  const summary = {
    ok: true, role, batchId: manifest.batchId, createdAt: manifest.createdAt, completedAt: c.completedAt,
    files: shape.totals.files, bytes: shape.totals.bytes, byClass: shape.totals.byClass,
    sqliteDatabases: shape.totals.sqliteDatabases, sqlite: checked.sqlite,
    exclusions: manifest.exclusions.length, credentialClassFiles: (shape.totals.byClass.credential && shape.totals.byClass.credential.files) || 0,
  };
  return { root, manifest, complete: c, summary };
}

export function verifyBatch(role, backupDir) {
  return inspectArchive(role, backupDir).summary;
}

// ---------- Backup ----------
function markStageFailed(roleDir, stageDir, role, batchId, dateDir, err) {
  const safeErr = publicError(err);
  try {
    if (!fs.existsSync(stageDir)) return null;
    writeJsonDurable(path.join(stageDir, 'FAILED.json'), {
      format: 'stellar-local-backup-failed', version: 1, role, batchId,
      failedAt: new Date().toISOString(), error: { code: safeErr.code, message: safeErr.message },
    });
    const parent = path.join(roleDir, 'failed', dateDir);
    fs.mkdirSync(parent, { recursive: true, mode: 0o700 });
    const target = path.join(parent, batchId);
    if (fs.existsSync(target)) return null;
    fs.renameSync(stageDir, target);
    return 'failed/' + dateDir + '/' + batchId;
  } catch {
    return '.staging/' + batchId;
  }
}

export function publicError(err) {
  if (err instanceof BackupError) return { code: err.code, message: err.message };
  const code = err && typeof err.code === 'string' && /^[A-Z][A-Z0-9_]{2,80}$/.test(err.code) ? err.code : 'UNEXPECTED_ERROR';
  return { code, message: code === 'UNEXPECTED_ERROR' ? 'unexpected local backup error' : 'local backup error (' + code + ')' };
}

export async function backupRole(role, options = {}) {
  validateRole(role);
  const nowMs = options.now !== undefined ? new Date(options.now).getTime() : Date.now();
  if (!Number.isFinite(nowMs)) fail('INVALID_TIME', 'now must be a valid time');
  const homeInput = resolveRoleHome(role, options.home);
  const formalHomes = Object.values(loadRegistryHomes());
  if (options.allowUnhardened) {
    const hn = normCompare(homeInput);
    const protectedHomes = formalHomes.concat([LITE_ROOT]);
    if (protectedHomes.some((f) => isSameOrInside(hn, f))) fail('SYNTHETIC_GUARD', '--allow-unhardened is only permitted for synthetic data outside the project and formal role homes');
  }
  const home = assertSourceHome(homeInput);
  const destInput = resolveBackupRoot(options.dest);
  const destLoose = assertDestinationBoundary(destInput, home, formalHomes);
  const scanOpts = { excludeCredentials: !!options.excludeCredentials, excludeCache: !!options.excludeCache };
  const { files, exclusions } = scanSource(home, role, scanOpts);
  if (!files.length) fail('NO_ELIGIBLE_FILES', 'source role home has no eligible files to back up');
  const estimate = estimatePayloadBytes(files);
  const reserveBytes = finiteNonNegative(options.reserveBytes, DEFAULT_RESERVE_BYTES);
  const free = freeBytesForExistingPath(destLoose);
  if (free < estimate + reserveBytes) {
    fail('INSUFFICIENT_SPACE', 'not enough free space for payload plus reserve', { freeBytes: free, requiredBytes: estimate + reserveBytes });
  }
  // Create destination/role dirs only after boundary and space preflight.
  let createdRoot = false;
  if (!fs.existsSync(destLoose)) { createdRoot = true; }
  fs.mkdirSync(destLoose, { recursive: true, mode: 0o700 });
  const destNow = canonicalizeNoReparse(destLoose);
  const rst = fs.lstatSync(destNow);
  if (!rst.isDirectory() || rst.isSymbolicLink()) fail('DEST_NOT_DIRECTORY', 'backup destination is not a directory');
  const aclOpts = { allowUnhardened: !!options.allowUnhardened, currentSid: options.currentSid, env: options.aclEnv, inspectAcl: options.inspectAcl };
  assertAclHardened(destNow, aclOpts, 'DEST_ACL_NOT_HARDENED', 'backup destination');
  const roleDir = path.join(destNow, role);
  fs.mkdirSync(roleDir, { recursive: true, mode: 0o700 });
  const rdst = fs.lstatSync(roleDir);
  if (!rdst.isDirectory() || rdst.isSymbolicLink()) fail('DEST_NOT_DIRECTORY', 'role backup directory is not a real directory');
  const aclPolicy = assertAclHardened(roleDir, aclOpts, 'DEST_ACL_NOT_HARDENED', 'role backup directory');

  const lockToken = crypto.randomBytes(12).toString('hex');
  const lock = acquireRoleLock(roleDir, role, {
    token: lockToken, nowMs, isPidAlive: options.isPidAlive, staleGraceMs: options.staleGraceMs,
  });
  let stageDir = null, published = false, finalDir = null, batchId = null, dateDir = null, batchRel = null;
  try {
    const d = new Date(nowMs);
    dateDir = utcDateDir(d);
    const stem = utcStamp(d) + '-' + crypto.randomBytes(3).toString('hex');
    batchId = stem;
    batchRel = 'batches/' + dateDir + '/' + batchId;
    stageDir = path.join(roleDir, '.staging', batchId);
    fs.mkdirSync(stageDir, { recursive: true, mode: 0o700 });
    const payloadDir = path.join(stageDir, 'payload');
    fs.mkdirSync(payloadDir, { recursive: true, mode: 0o700 });
    const entries = [];
    const hooks = options.hooks || {};
    const createdAt = new Date(nowMs).toISOString();
    for (const f of files) {
      const destPath = safeJoin(payloadDir, f.rel, role);
      fs.mkdirSync(path.dirname(destPath), { recursive: true, mode: 0o700 });
      if (typeof hooks.beforeFile === 'function') hooks.beforeFile(f.rel, destPath);
      if (/\.db$/i.test(f.rel)) {
        const r = await backupSqliteFile(f.abs, destPath, {
          sqliteRetries: options.sqliteRetries, sqliteRetryDelayMs: options.sqliteRetryDelayMs, hooks,
        });
        entries.push({ path: f.rel, size: r.size, sha256: r.sha256, method: 'sqlite-backup-api', class: f.fileClass, sqlite: r.sqlite });
      } else {
        const r = copyStableFile(f.abs, destPath, {
          retries: options.fileRetries, retryDelayMs: options.fileRetryDelayMs, rel: f.rel, hooks,
        });
        entries.push({ path: f.rel, size: r.size, sha256: r.sha256, method: 'file-stable-read', class: f.fileClass });
      }
      if (typeof hooks.afterFile === 'function') hooks.afterFile(f.rel);
    }
    entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    const totals = { files: entries.length, bytes: 0, byClass: {}, sqliteDatabases: 0 };
    for (const e of entries) {
      totals.bytes += e.size;
      const c = totals.byClass[e.class] || (totals.byClass[e.class] = { files: 0, bytes: 0 });
      c.files += 1; c.bytes += e.size;
      if (e.method === 'sqlite-backup-api') totals.sqliteDatabases += 1;
    }
    const manifest = {
      format: 'stellar-local-backup', manifestVersion: MANIFEST_VERSION,
      role, batchId, createdAt,
      consistency: {
        scope: 'per-database-consistent',
        crossDatabasePointInTime: false,
        note: 'Each SQLite DB is a consistent online snapshot via node:sqlite backup API; regular files are stable-read independently; cross-DB same-instant is not promised online.',
      },
      files: entries,
      exclusions,
      totals,
      policy: {
        credentialsIncluded: !options.excludeCredentials,
        cacheIncluded: !options.excludeCache,
        backupSelfExcluded: true,
      },
    };
    const manifestBuf = Buffer.from(JSON.stringify(manifest, null, 2) + '\n', 'utf8');
    writeDurable(path.join(stageDir, 'manifest.json'), manifestBuf);
    // Everything is copied; re-verify hashes/SQLite from the archive payload before marking complete.
    validatePayloadContents(stageDir, role, manifest);
    const complete = {
      format: 'stellar-local-backup-complete', version: 1, role, batchId,
      completedAt: new Date().toISOString(),
      manifestSha256: sha256Buf(manifestBuf), manifestBytes: manifestBuf.length,
      fileCount: totals.files, totalBytes: totals.bytes, sqliteDatabases: totals.sqliteDatabases,
    };
    writeJsonDurable(path.join(stageDir, 'COMPLETE.json'), complete);
    verifyBatch(role, stageDir);
    finalDir = path.join(roleDir, 'batches', dateDir, batchId);
    fs.mkdirSync(path.dirname(finalDir), { recursive: true, mode: 0o700 });
    fs.renameSync(stageDir, finalDir);
    stageDir = null;
    published = true;
    const pointer = {
      format: 'stellar-local-backup-latest', version: 1, role, batch: batchRel, batchId,
      completedAt: complete.completedAt, manifestSha256: complete.manifestSha256,
    };
    const ptrTmp = path.join(roleDir, '.latest.' + lockToken + '.tmp');
    writeJsonDurable(ptrTmp, pointer);
    try { fs.renameSync(ptrTmp, path.join(roleDir, 'latest.json')); }
    catch (err) { unlinkQuiet(ptrTmp); throw new BackupError('LATEST_POINTER_FAILED', 'completed batch could not be published as latest (' + (err && err.code || 'rename') + ')'); }
    return {
      ok: true, stage: 'backup', role, batch: batchRel, batchId, createdAt, completedAt: complete.completedAt,
      files: totals.files, bytes: totals.bytes, byClass: totals.byClass, sqliteDatabases: totals.sqliteDatabases,
      exclusions: exclusions.length, acl: aclPolicy, latestUpdated: true,
      consistency: 'per-database-only (cross-database same-instant not promised online)',
      credentialPolicy: { credentialsIncluded: !options.excludeCredentials, cacheIncluded: !options.excludeCache },
      reloginNotice: reloginNotice(),
    };
  } catch (err) {
    const wrapped = wrapBackupError(err, 'BACKUP_FAILED', 'backup failed');
    if (!published && stageDir) {
      const failedRel = markStageFailed(roleDir, stageDir, role, batchId || 'unknown', dateDir || 'unknown', wrapped);
      if (failedRel) wrapped.failedBatch = failedRel;
      stageDir = null;
    }
    throw wrapped;
  } finally {
    releaseRoleLock(lock);
  }
}

export function reloginNotice() {
  return {
    note: 'Restoring files never starts an account or a service. Some login material may still be unusable after restore (expired/device-bound sessions or external token stores).',
    externalNotIncluded: ['QQ/OneBot login session held by SnowLuma (outside role home)', 'short-lived console panel sessions (explicitly excluded transient state)'],
    mayRequireRelogin: ['Bilibili (bili/credentials.json cookies can expire or be device-bound)', 'Tieba (browser login profile only when credentials are included; may still be invalid)', 'Console panel (short-lived sessions are never copied)'],
  };
}

// ---------- Isolated offline restore drill ----------
export function restoreDrill(role, options = {}) {
  validateRole(role);
  if (!options.backupDir && !options.dest) fail('BACKUP_SOURCE_REQUIRED', 'restore-drill requires --backup or --dest/--latest');
  let srcDir; let arch;
  if (options.backupDir) { srcDir = path.resolve(String(options.backupDir)); arch = inspectArchive(role, srcDir); }
  else { const opened = openLatestCompletedBatch(options.dest, role); srcDir = opened.dir; arch = opened.archive; }
  const manifest = arch.manifest;
  const registry = loadRegistryHomes();
  const forbiddenTargets = Object.values(registry).concat([path.join(LITE_ROOT, 'data'), LITE_ROOT]);
  const keep = options.keep !== undefined ? !!options.keep : (options.target ? true : false);
  let target = null, created = false;
  const cleanIfNeeded = () => {
    if (target && !keep) { try { safeRemoveTree(target); } catch {} }
  };
  try {
    if (options.target) {
      const loose = canonicalizeNoReparse(options.target);
      for (const f of forbiddenTargets) {
        if (isSameOrInside(loose, f) || isSameOrInside(f, loose)) fail('DRILL_TARGET_FORBIDDEN', 'restore-drill target must be fresh and outside all formal/project data directories');
      }
      const st = fs.lstatSync(loose, { throwIfNoEntry: false });
      if (st) {
        if (st.isSymbolicLink() || !st.isDirectory()) fail('DRILL_TARGET_NOT_EMPTY', 'restore-drill target exists and is not an empty directory');
        if (fs.readdirSync(loose).length > 0) fail('DRILL_TARGET_NOT_EMPTY', 'restore-drill target must be empty');
        target = loose;
      } else {
        fs.mkdirSync(loose, { recursive: true, mode: 0o700 });
        target = loose; created = true;
      }
    } else {
      const tmpBase = os.tmpdir();
      if (!tmpBase) fail('DRILL_TEMP_UNAVAILABLE', 'temporary directory is not available');
      const tmp = fs.mkdtempSync(path.join(tmpBase, 'stellar-lite-drill-'));
      target = canonicalizeNoReparse(tmp);
      created = true;
      for (const f of forbiddenTargets) {
        if (isSameOrInside(target, f) || isSameOrInside(f, target)) fail('DRILL_TARGET_FORBIDDEN', 'restore-drill temporary directory overlaps a formal directory');
      }
    }
    const aclOpts = { allowUnhardened: !!options.allowUnhardened, currentSid: options.currentSid, env: options.aclEnv, inspectAcl: options.inspectAcl };
    const acl = assertAclHardened(target, aclOpts, 'DRILL_TARGET_ACL_NOT_HARDENED', 'restore-drill target');
    const payloadRoot = path.join(arch.root, 'payload');
    const restored = [];
    for (const e of manifest.files) {
      const src = safeJoin(payloadRoot, e.path, role);
      const dst = safeJoin(target, e.path, role);
      fs.mkdirSync(path.dirname(dst), { recursive: true, mode: 0o700 });
      let ls;
      try { ls = fs.lstatSync(dst, { throwIfNoEntry: false }); } catch { ls = null; }
      if (ls) fail('DRILL_TARGET_NOT_EMPTY', 'restore-drill would overwrite an existing file');
      try { fs.copyFileSync(src, dst, fs.constants.COPYFILE_EXCL); }
      catch (err) {
        if (err && (err.code === 'ENOSPC' || err.code === 'EDQUOT')) fail('INSUFFICIENT_SPACE_DURING_RESTORE', 'disk became full during restore drill');
        if (err && (err.code === 'EEXIST')) fail('DRILL_TARGET_NOT_EMPTY', 'restore-drill refuses to overwrite existing data');
        throw err;
      }
      const h = hashFileSync(dst);
      if (h.size !== e.size || h.sha256 !== e.sha256) fail('RESTORE_HASH_MISMATCH', 'restored file digest differs from manifest: ' + e.path);
      if (e.method === 'sqlite-backup-api') {
        let info;
        try { info = inspectSqliteFile(dst); } catch (err) { if (err instanceof BackupError) fail(err.code, 'restored SQLite database failed validation: ' + e.path); throw err; }
        if (!tablesEqual(e.sqlite.tables, info.tables)) fail('RESTORE_TABLE_MISMATCH', 'restored SQLite row counts differ from manifest: ' + e.path);
        restored.push({ path: e.path, integrity: 'ok' });
      }
    }
    const summary = arch.summary;
    const nonAscii = manifest.files.filter((e) => /[^\x00-\x7f]/.test(e.path)).length;
    const report = {
      ok: true, stage: 'restore-drill', role, batchId: summary.batchId, isolated: true,
      restored: { files: manifest.files.length, bytes: summary.bytes, byClass: summary.byClass, sqliteDatabases: summary.sqliteDatabases, sqliteIntegrity: 'ok', rowCountsVerified: true },
      checks: { manifestAndComplete: true, hashes: 'sha256-verified-after-copy', rowCounts: true, nonAsciiPaths: nonAscii },
      acl: acl, cleanup: keep ? 'kept' : 'deleted',
      note: 'Offline isolated drill only. No role process, account, or formal home was started or modified.',
    };
    if (keep) report.target = target;
    if (!keep) { cleanIfNeeded(); }
    return report;
  } catch (err) {
    const wrapped = wrapBackupError(err, 'DRILL_RESTORE_FAILED', 'restore drill failed');
    if (created && !keep) { try { safeRemoveTree(target); } catch {} }
    throw wrapped;
  }
}

// ---------- Capacity / retention report (never deletes) ----------
function existingAncestor(p) {
  let cur = path.resolve(p);
  while (true) {
    if (fs.existsSync(cur)) return cur;
    const parent = path.dirname(cur);
    if (parent === cur) return cur;
    cur = parent;
  }
}

function freeBytesForExistingPath(p) {
  const existing = existingAncestor(p);
  let s;
  try { s = fs.statfsSync(existing); } catch { fail('SPACE_CHECK_FAILED', 'free disk space could not be determined'); }
  const bsize = Number(s.bsize || 0);
  const avail = Number(s.bavail !== undefined ? s.bavail : s.bfree);
  const bytes = bsize * avail;
  if (!Number.isFinite(bytes) || bytes < 0) fail('SPACE_CHECK_FAILED', 'free disk space result is invalid');
  return bytes;
}

function listCompleteBatches(roleDir) {
  const base = path.join(roleDir, 'batches');
  const out = [];
  let dates = [];
  try { dates = fs.readdirSync(base, { withFileTypes: true }); } catch { return out; }
  for (const dd of dates) {
    if (!dd.isDirectory() || dd.isSymbolicLink() || !/^\d{4}-\d{2}-\d{2}$/.test(dd.name)) continue;
    const dateAbs = path.join(base, dd.name);
    let batches = [];
    try { batches = fs.readdirSync(dateAbs, { withFileTypes: true }); } catch { continue; }
    for (const bd of batches) {
      if (!bd.isDirectory() || bd.isSymbolicLink()) continue;
      const abs = path.join(dateAbs, bd.name);
      const cs = fs.lstatSync(path.join(abs, 'COMPLETE.json'), { throwIfNoEntry: false });
      if (!cs || !cs.isFile() || cs.isSymbolicLink()) continue;
      let manifest = null;
      try { manifest = JSON.parse(fs.readFileSync(path.join(abs, 'manifest.json'), 'utf8')); } catch {}
      let bytes = manifest && manifest.totals && Number.isSafeInteger(manifest.totals.bytes) ? manifest.totals.bytes : null;
      if (bytes === null) {
        bytes = 0;
        const stack = [abs];
        while (stack.length) {
          const cur = stack.pop();
          for (const n of fs.readdirSync(cur, { withFileTypes: true })) {
            const full = path.join(cur, n.name);
            if (n.isSymbolicLink()) continue;
            if (n.isDirectory()) stack.push(full);
            else if (n.isFile()) bytes += fs.statSync(full).size;
          }
        }
      }
      out.push({
        role: path.basename(roleDir), batch: 'batches/' + dd.name + '/' + bd.name, batchId: bd.name,
        completedAt: manifest && manifest.createdAt ? manifest.createdAt : null,
        bytes, files: manifest && manifest.totals && manifest.totals.files !== undefined ? manifest.totals.files : null,
      });
    }
  }
  out.sort((a, b) => (a.batchId < b.batchId ? 1 : a.batchId > b.batchId ? -1 : 0));
  return out;
}

function countUnpublished(roleDir) {
  let staging = 0, failed = 0, stagingBytes = 0;
  const stagingRoot = path.join(roleDir, '.staging');
  try { for (const d of fs.readdirSync(stagingRoot, { withFileTypes: true })) { if (d.isDirectory() && !d.isSymbolicLink()) { staging += 1; const stack = [path.join(stagingRoot, d.name)]; while (stack.length) { const cur = stack.pop(); for (const n of fs.readdirSync(cur, { withFileTypes: true })) { const full = path.join(cur, n.name); if (n.isSymbolicLink()) continue; if (n.isDirectory()) stack.push(full); else if (n.isFile()) stagingBytes += fs.statSync(full).size; } } } } } catch {}
  const failedRoot = path.join(roleDir, 'failed');
  try { for (const d of fs.readdirSync(failedRoot, { withFileTypes: true })) { if (d.isDirectory() && !d.isSymbolicLink()) { for (const b of fs.readdirSync(path.join(failedRoot, d.name), { withFileTypes: true })) if (b.isDirectory()) failed += 1; } } } catch {}
  return { staging, failed, stagingBytes };
}

export function retentionReport(options = {}) {
  const dest = resolveBackupRoot(options.dest);
  const destLoose = canonicalizeNoReparse(dest);
  const roles = options.roles && options.roles.length ? options.roles : ROLES.slice();
  for (const r of roles) validateRole(r);
  const keep = Math.max(0, Math.floor(finiteNonNegative(options.keep, DEFAULT_RETENTION_KEEP)));
  const warnFreeBytes = finiteNonNegative(options.warnFreeBytes, DEFAULT_WARN_FREE_BYTES);
  let freeBytes;
  try { freeBytes = freeBytesForExistingPath(destLoose); } catch { freeBytes = null; }
  const report = {
    ok: true, stage: 'retention', reportOnly: true, deletePerformed: false,
    policy: 'report-only; no command in this tool deletes historical backups or migration cold backups',
    keep, warnFreeBytes,
    capacity: { freeBytes, warning: freeBytes === null ? 'free space unavailable' : (freeBytes < warnFreeBytes ? 'free space below warning threshold' : null) },
    rotationScope: 'only dedicated <dest>/<role>/batches/<date>/<batchId> complete batches; migration cold backups and in-home files are never scanned for rotation',
    roles: {},
  };
  for (const role of roles) {
    const roleDir = path.join(destLoose, role);
    const all = listCompleteBatches(roleDir);
    const candidates = all.slice(keep).map((b) => Object.assign({ reason: 'older than newest ' + keep + ' complete batches' }, b));
    const totalBytes = all.reduce((n, b) => n + b.bytes, 0);
    report.roles[role] = {
      exists: fs.existsSync(roleDir), completeBatches: all.length, totalBytes,
      newest: all.length ? all[0] : null,
      keepNewest: keep, candidates, candidateBytes: candidates.reduce((n, b) => n + b.bytes, 0),
      unpublished: countUnpublished(roleDir),
    };
  }
  return report;
}

// ---------- CLI ----------
function parseCliArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a.startsWith('--')) {
      let key = a.slice(2);
      let val = null;
      const eq = key.indexOf('=');
      if (eq >= 0) { val = key.slice(eq + 1); key = key.slice(0, eq); }
      else if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) { val = argv[i + 1]; i += 1; }
      out[key] = val === null ? true : val;
    } else out._.push(a);
  }
  return out;
}

function numberOpt(v, name) {
  if (v === undefined || v === null || v === true) return undefined;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) fail('INVALID_ARGUMENT', '--' + name + ' must be a non-negative number');
  return n;
}

const HELP = [
  'Stellar Lite local per-role backup CLI (offline; no service is started)',
  '',
  'Usage:',
  '  node scripts/local-backup.mjs backup --role <cetus|vela> [--home DIR] [--dest DIR] [--reserve-bytes N] [--exclude-credentials] [--exclude-cache]',
  '  node scripts/local-backup.mjs verify --role <cetus|vela> (--dest DIR --latest | --backup BATCH_DIR)',
  '  node scripts/local-backup.mjs restore-drill --role <cetus|vela> (--dest DIR --latest | --backup BATCH_DIR) [--target EMPTY_DIR] [--cleanup]',
  '  node scripts/local-backup.mjs retention [--dest DIR] [--role cetus|vela|all] [--keep N] [--warn-free-bytes N]',
  '',
  'Defaults: --home from local-instances.json (or STELLAR_LITE_REGISTRY); --dest ' + DEFAULT_BACKUP_ROOT + ' (outside formal homes); backup reserve ' + DEFAULT_RESERVE_BYTES + ' bytes.',
  'ACL: destination and role directory must already be restricted to the current user / SYSTEM / Administrators; otherwise backup fails closed.',
  'Restore drill is isolated only: it refuses formal/project data targets, existing non-empty targets, and never starts a recovered role.',
].join('\n');

async function cliMain(argv) {
  if (!argv.length || argv[0] === '--help' || argv[0] === '-h' || argv[0] === 'help') return { text: HELP };
  const cmd = argv[0];
  const o = parseCliArgs(argv.slice(1));
  if (o.help) return { text: HELP };
  if (o.role === 'all' && cmd !== 'retention') fail('INVALID_ARGUMENT', '--role all is supported only for retention');
  if (cmd === 'backup') {
    const role = String(o.role || '');
    const report = await backupRole(role, {
      home: typeof o.home === 'string' ? o.home : undefined,
      dest: typeof o.dest === 'string' ? o.dest : undefined,
      reserveBytes: numberOpt(o['reserve-bytes'], 'reserve-bytes'),
      excludeCredentials: !!o['exclude-credentials'],
      excludeCache: !!o['exclude-cache'],
      allowUnhardened: !!o['allow-unhardened'],
    });
    return { value: report };
  }
  if (cmd === 'verify') {
    const role = String(o.role || '');
    let report;
    if (typeof o.backup === 'string') report = verifyBatch(role, path.resolve(o.backup));
    else if (typeof o.dest === 'string' || o.latest) report = openLatestCompletedBatch(o.dest, role).summary;
    else fail('BACKUP_SOURCE_REQUIRED', 'verify requires --backup DIR or --dest DIR --latest');
    return { value: Object.assign({ stage: 'verify' }, report) };
  }
  if (cmd === 'restore-drill') {
    const role = String(o.role || '');
    if (typeof o.backup !== 'string' && typeof o.dest !== 'string' && !o.latest) fail('BACKUP_SOURCE_REQUIRED', 'restore-drill requires --backup DIR or --dest DIR --latest');
    const keep = o.cleanup ? false : (o.keep ? true : undefined);
    const report = restoreDrill(role, {
      backupDir: typeof o.backup === 'string' ? o.backup : undefined,
      dest: typeof o.dest === 'string' ? o.dest : undefined,
      target: typeof o.target === 'string' ? o.target : undefined,
      keep, allowUnhardened: !!o['allow-unhardened'],
    });
    return { value: report };
  }
  if (cmd === 'retention') {
    const roles = !o.role || o.role === 'all' ? ROLES.slice() : String(o.role).split(',').filter(Boolean);
    const report = retentionReport({
      dest: typeof o.dest === 'string' ? o.dest : undefined,
      roles, keep: numberOpt(o.keep, 'keep'), warnFreeBytes: numberOpt(o['warn-free-bytes'], 'warn-free-bytes'),
    });
    return { value: report };
  }
  if (cmd === 'task') return { text: 'Use scripts/local-backup-task.mjs for Windows scheduled task preview/install/status/uninstall.' };
  fail('UNKNOWN_COMMAND', 'unknown command: ' + cmd);
}

let isMain = false;
try { isMain = !!(process.argv[1] && path.resolve(process.argv[1]).toLowerCase() === __filename.toLowerCase()); } catch { isMain = false; }
if (isMain) {
  try {
    const { value, text } = await cliMain(process.argv.slice(2));
    if (text !== undefined) console.log(text);
    else console.log(JSON.stringify(value, null, 2));
  } catch (err) {
    const safe = publicError(err);
    console.log(JSON.stringify({ ok: false, error: safe }, null, 2));
    process.exitCode = 1;
  }
}
