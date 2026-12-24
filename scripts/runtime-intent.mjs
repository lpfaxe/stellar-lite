import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const INTENT_VERSION = 1;
export const INTENT_FILE = 'runtime-intent.json';
export const LOCK_FILE = 'service-operation.lock';
export const INTENT_STATES = ['running', 'stopped', 'maintenance'];
export const DEFAULT_LOCK_TTL_MS = 120000;

function fail(code, message) { const e = new Error(message); e.code = code; return e; }
function isPidAlive(pid) { if (!Number.isInteger(pid) || pid <= 0) return false; try { process.kill(pid, 0); return true; } catch (e) { return e?.code === 'EPERM'; } }
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

export function intentPathFor(ctx) { return path.join(ctx.paths.stateDir, INTENT_FILE); }
export function lockPathFor(ctx) { return path.join(ctx.paths.stateDir, LOCK_FILE); }

function validOperation(op) {
  if (op === null) return true;
  return Boolean(op && typeof op === 'object' && typeof op.kind === 'string' && op.kind.length <= 32 && Number.isInteger(op.generation) && op.generation >= 0 && typeof op.id === 'string' && Number.isFinite(op.startedAt));
}

/** Validate a persisted intent. Missing is a legacy policy view, never creation of a new default. */
export function readRuntimeIntent(ctx, { autostart = Boolean(ctx.instance.autostart) } = {}) {
  const role = ctx.instance.id;
  const file = intentPathFor(ctx);
  if (!fs.existsSync(file)) return { valid: true, missing: true, source: 'legacy-autostart', path: file, intent: { version: INTENT_VERSION, role, desired: autostart ? 'running' : 'stopped', resumeDesired: null, generation: 0, updatedAt: null, operation: null, lastFailure: null } };
  try {
    const raw = fs.readFileSync(file, 'utf8');
    if (Buffer.byteLength(raw, 'utf8') > 65536) throw fail('INTENT_TOO_LARGE', '状态文件过大');
    const intent = JSON.parse(raw);
    if (!intent || typeof intent !== 'object' || Array.isArray(intent)) throw fail('INTENT_INVALID', '状态不是对象');
    if (intent.version !== INTENT_VERSION) throw fail('INTENT_VERSION', '状态版本不支持');
    if (intent.role !== role) throw fail('INTENT_ROLE_MISMATCH', '状态角色与实例不符');
    if (!INTENT_STATES.includes(intent.desired)) throw fail('INTENT_DESIRED', '期望状态非法');
    if (!Number.isInteger(intent.generation) || intent.generation < 0) throw fail('INTENT_GENERATION', '操作代次非法');
    if (!Number.isFinite(intent.updatedAt) || intent.updatedAt <= 0) throw fail('INTENT_TIME', '更新时间非法');
    if (intent.desired === 'maintenance' && !['running', 'stopped'].includes(intent.resumeDesired)) throw fail('INTENT_RESUME', '维护前状态非法');
    if (intent.desired !== 'maintenance' && intent.resumeDesired != null) throw fail('INTENT_RESUME', '非维护状态不应带恢复状态');
    if (intent.operation !== undefined && intent.operation !== null && !validOperation(intent.operation)) throw fail('INTENT_OPERATION', '未完成操作记录非法');
    if (intent.lastFailure != null && (typeof intent.lastFailure !== 'object' || typeof intent.lastFailure.code !== 'string')) throw fail('INTENT_FAILURE', '失败记录非法');
    return { valid: true, missing: false, source: 'file', path: file, intent };
  } catch (err) {
    return { valid: false, missing: false, source: 'invalid', path: file, error: String(err?.code || 'INTENT_UNREADABLE') + ': ' + String(err?.message || err).slice(0, 180), intent: null };
  }
}

export function writeRuntimeIntent(ctx, intent) {
  const check = readRuntimeIntent(ctx, { autostart: Boolean(ctx.instance.autostart) });
  // Persisted shape validation is shared: a temporary copy may be checked by the pure reader only via file.
  if (!intent || intent.version !== INTENT_VERSION || intent.role !== ctx.instance.id || !INTENT_STATES.includes(intent.desired) || !Number.isInteger(intent.generation) || intent.generation < 0 || !Number.isFinite(intent.updatedAt)) throw fail('INTENT_INVALID', '拒绝写入非法运行意图');
  if (intent.desired === 'maintenance' && !['running', 'stopped'].includes(intent.resumeDesired)) throw fail('INTENT_RESUME', '维护必须记住进入前状态');
  if (intent.desired !== 'maintenance' && intent.resumeDesired != null) throw fail('INTENT_RESUME', '非维护状态不能带恢复状态');
  const file = intentPathFor(ctx);
  fs.mkdirSync(ctx.paths.stateDir, { recursive: true });
  const tmp = file + '.' + process.pid + '.' + crypto.randomBytes(6).toString('hex') + '.tmp';
  try {
    fs.writeFileSync(tmp, JSON.stringify(intent, null, 2) + '\n', { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    // Windows can briefly reject an atomic replace while a watchdog opens the file or AV scans it. Same-directory retry keeps atomicity.
    for (let attempt = 0; ; attempt += 1) {
      try { fs.renameSync(tmp, file); break; } catch (err) {
        if (!['EPERM', 'EBUSY', 'EACCES'].includes(err?.code) || attempt >= 24) throw err;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.min(250, 15 + attempt * 10));
      }
    }
    const checkAfter = readRuntimeIntent(ctx, { autostart: Boolean(ctx.instance.autostart) });
    if (!checkAfter.valid || checkAfter.missing || JSON.stringify(checkAfter.intent) !== JSON.stringify(intent)) throw fail('INTENT_VERIFY_FAILED', '运行意图写入后校验失败');
  } catch (err) { try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch {} throw err; }
  return intent;
}

export function nextIntent(ctx, base, patch) {
  const now = Number.isFinite(patch.now) ? patch.now : Date.now();
  const gen = Math.max(0, Number.isInteger(base?.generation) ? base.generation : 0) + 1;
  const next = { version: INTENT_VERSION, role: ctx.instance.id, desired: patch.desired, resumeDesired: patch.resumeDesired ?? null, generation: gen, updatedAt: now, operation: patch.operation ? { ...patch.operation, generation: gen, startedAt: now } : null, lastFailure: patch.lastFailure ?? base?.lastFailure ?? null };
  return writeRuntimeIntent(ctx, next);
}

export function operationMarker(kind, detail = '') { return { id: process.pid + '-' + Date.now() + '-' + crypto.randomBytes(3).toString('hex'), kind, phase: 'begun', detail: String(detail).slice(0, 160), startedAt: Date.now() }; }
export function markOperationDone(ctx, intent, { now = Date.now(), failure = null } = {}) {
  if (!intent || !intent.operation) return intent;
  const next = { ...intent, updatedAt: now, operation: null, lastFailure: failure ? { at: now, code: String(failure.code || 'OPERATION_FAILED').slice(0, 64), message: String(failure.message || failure).slice(0, 240), operation: intent.operation.kind } : intent.lastFailure || null };
  return writeRuntimeIntent(ctx, next);
}

export function watchdogIntentReason(report, expectedGeneration = 0) {
  if (!report?.valid) return 'INTENT_INVALID';
  const intent = report.intent;
  if (expectedGeneration && intent.generation !== expectedGeneration) return 'INTENT_GENERATION_MISMATCH';
  if (intent.desired !== 'running') return 'INTENT_' + String(intent.desired).toUpperCase();
  return '';
}

function lockOwnerFromRaw(raw) { try { const v = JSON.parse(raw); return v && typeof v === 'object' ? v : null; } catch { return null; } }
function lockIsStale(raw, lockPath, { now = Date.now(), ttlMs = DEFAULT_LOCK_TTL_MS, pidAlive = isPidAlive } = {}) {
  const owner = lockOwnerFromRaw(raw);
  if (!owner || !Number.isFinite(owner.createdAt)) { try { return now - fs.statSync(lockPath).mtimeMs > Math.min(ttlMs, 5000); } catch { return false; } }
  if (!owner.pid || !pidAlive(Number(owner.pid))) return true;
  return now - Number(owner.createdAt) > ttlMs;
}

/** Atomic cross-process role lock. Never held while waiting by the watchdog itself. */
export async function withIntentLock(ctx, fn, { timeoutMs = 60000, ttlMs = Number(process.env.STELLAR_LITE_LOCK_TTL_MS || DEFAULT_LOCK_TTL_MS), now = Date.now, pollMs = 75, pid = process.pid } = {}) {
  const lockPath = lockPathFor(ctx);
  fs.mkdirSync(ctx.paths.stateDir, { recursive: true });
  const token = pid + '-' + crypto.randomBytes(8).toString('hex');
  const started = Date.now();
  let acquired = false; let lastStale = null;
  while (!acquired) {
    const payload = JSON.stringify({ pid, role: ctx.instance.id, token, createdAt: now(), operation: 'lifecycle' });
    try {
      const fd = fs.openSync(lockPath, 'wx', 0o600);
      try { fs.writeFileSync(fd, payload, 'utf8'); } finally { fs.closeSync(fd); }
      const check = fs.readFileSync(lockPath, 'utf8');
      if (check !== payload) throw fail('LOCK_CLAIM_RACE', '角色锁写入期间发生变化');
      acquired = true; break;
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
      let raw = ''; let st = null;
      try { raw = fs.readFileSync(lockPath, 'utf8'); st = fs.statSync(lockPath); } catch (e) { if (e?.code === 'ENOENT') continue; throw e; }
      if (now() - st.mtimeMs > ttlMs || lockIsStale(raw, lockPath, { now: now(), ttlMs, pidAlive: isPidAlive })) {
        lastStale = { recoveredAt: now(), owner: lockOwnerFromRaw(raw), mtimeAgeMs: Math.max(0, now() - st.mtimeMs) };
        try { if (fs.readFileSync(lockPath, 'utf8') === raw) fs.unlinkSync(lockPath); } catch (e) { if (e?.code !== 'ENOENT') throw e; }
        continue;
      }
      if (Date.now() - started >= timeoutMs) throw fail('INTENT_LOCK_BUSY', '角色操作锁被占用：' + String(lockOwnerFromRaw(raw)?.pid || 'unknown') + '；稍后重试，不越权操作');
      await sleep(pollMs);
    }
  }
  try { return await fn({ token, recoveredStaleLock: lastStale }); }
  finally {
    try { if (acquired && fs.readFileSync(lockPath, 'utf8').includes('"token":"' + token + '"')) fs.unlinkSync(lockPath); } catch {}
  }
}

export function describeLock(ctx) {
  const file = lockPathFor(ctx);
  if (!fs.existsSync(file)) return { locked: false, stale: false, ownerPid: null, ageMs: null };
  try { const raw = fs.readFileSync(file, 'utf8'); const owner = lockOwnerFromRaw(raw); const st = fs.statSync(file); return { locked: true, stale: lockIsStale(raw, file, {}), ownerPid: owner?.pid || null, ageMs: Math.max(0, Date.now() - st.mtimeMs) }; } catch { return { locked: false, stale: false, ownerPid: null, ageMs: null }; }
}