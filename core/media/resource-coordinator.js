import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';

export const DEFAULT_HEAVY_THREADS = 2;
export const MAX_HEAVY_THREADS = 3;
export const DEFAULT_LARGE_FILE_BYTES = 16 * 1024 * 1024;
export const DEFAULT_MIN_FREE_DISK_BYTES = 10 * 1024 * 1024 * 1024;
export const DEFAULT_BATTERY_RECHECK_MS = 30_000;
const ACTIVE_STATUSES = new Set(['queued', 'running', 'paused', 'deferred']);

export function defaultHeavyLockPath() {
  const env = String(process.env.STELLAR_MEDIA_HEAVY_LOCK || '').trim();
  if (env) return path.resolve(env);
  return path.join(os.tmpdir(), 'stellar-lite-media-heavy.lock');
}

export function resolveCpuThreads(cfg = {}, env = process.env) {
  const raw = cfg?.media?.resources?.cpuThreads ?? cfg?.audio?.chunked?.threads ?? env?.STELLAR_MEDIA_THREADS;
  const n = Number(raw);
  if (raw === '' || raw === null || raw === undefined || !Number.isFinite(n)) return DEFAULT_HEAVY_THREADS;
  return Math.max(1, Math.min(MAX_HEAVY_THREADS, Math.trunc(n)));
}

function abortError(code, message) {
  const err = new Error(message || code);
  err.code = code;
  return err;
}

function pidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try { process.kill(n, 0); return true; }
  catch (err) { return err?.code === 'EPERM'; }
}

function execFileText(file, args, { timeoutMs = 3500 } = {}) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { timeout: timeoutMs, windowsHide: true, encoding: 'utf8', maxBuffer: 64 * 1024 }, (err, stdout, stderr) => {
      if (err) { err.stderr = stderr; reject(err); return; }
      resolve({ stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
  });
}

/**
 * Read-only OS power status. It never changes a power plan or any system setting.
 * Returns { onBattery: true|false|null, source }. null means unknown (desktop / unsupported).
 */
export async function readOsPowerStatus({ platform = process.platform, timeoutMs = 3500 } = {}) {
  if (platform === 'win32') {
    const cmd = "$b=Get-CimInstance -Namespace root/WMI -ClassName BatteryStatus -ErrorAction SilentlyContinue | Select-Object -First 1; if($null -eq $b){'unavailable'} elseif($b.PowerOnline){'ac'} else {'battery'}";
    try {
      const out = await execFileText('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', cmd], { timeoutMs });
      const state = String(out.stdout || '').trim().toLowerCase();
      if (state === 'battery') return { onBattery: true, source: 'wmi:BatteryStatus.PowerOnline' };
      if (state === 'ac') return { onBattery: false, source: 'wmi:BatteryStatus.PowerOnline' };
      return { onBattery: null, source: 'unavailable' };
    } catch (err) {
      return { onBattery: null, source: 'unavailable', errorCode: err?.code || 'probe_failed' };
    }
  }
  if (platform === 'linux') {
    try {
      const base = '/sys/class/power_supply';
      const states = [];
      for (const name of fs.readdirSync(base)) {
        try { states.push(fs.readFileSync(path.join(base, name, 'status'), 'utf8').trim().toLowerCase()); } catch {}
      }
      if (states.includes('discharging')) return { onBattery: true, source: 'sysfs:power_supply' };
      if (states.includes('charging') || states.includes('full')) return { onBattery: false, source: 'sysfs:power_supply' };
    } catch {}
  }
  return { onBattery: null, source: 'unavailable' };
}

/**
 * Per-role heavy task queue with a shared, cross-process file lock.
 * The global heavy concurrency is one across every role sharing lockPath.
 * Chat/voice/reminder work should use auto:false and a low numeric priority.
 */
export class HeavyTaskQueue {
  constructor(options = {}) {
    this.lockPath = path.resolve(options.lockPath || defaultHeavyLockPath());
    this.roleId = String(options.roleId || 'default');
    this.stateFile = options.stateFile ? path.resolve(options.stateFile) : '';
    this.now = typeof options.now === 'function' ? options.now : Date.now;
    this.threads = Math.max(1, Math.min(MAX_HEAVY_THREADS, Math.trunc(Number(options.threads) || resolveCpuThreads({}))));
    this.getPowerStatus = typeof options.getPowerStatus === 'function' ? options.getPowerStatus : (() => readOsPowerStatus());
    this.getFreeBytes = typeof options.getFreeBytes === 'function' ? options.getFreeBytes : (() => null);
    this.largeFileBytes = Number.isFinite(Number(options.largeFileBytes)) ? Math.max(1, Number(options.largeFileBytes)) : DEFAULT_LARGE_FILE_BYTES;
    this.minFreeDiskBytes = Number.isFinite(Number(options.minFreeDiskBytes)) ? Math.max(0, Number(options.minFreeDiskBytes)) : DEFAULT_MIN_FREE_DISK_BYTES;
    this.deferRetryMs = Math.max(1, Number(options.deferRetryMs ?? options.batteryRecheckMs) || DEFAULT_BATTERY_RECHECK_MS);
    this.lockRetryMs = Math.max(1, Number(options.lockRetryMs) || 25);
    this.heartbeatMs = Math.max(50, Number(options.heartbeatMs) || 5000);
    this.staleLockMs = Math.max(50, Number(options.staleLockMs) || 30_000);
    this.powerStatusCacheMs = Math.max(0, Number(options.powerStatusCacheMs ?? 30_000) || 0);
    this.entries = new Map();
    this.byDedupe = new Map();
    this.executors = new Map();
    this.seq = 0;
    this.active = null;
    this.lockToken = '';
    this.lockHeartbeat = null;
    this.retryTimer = null;
    this.retryAt = 0;
    this.scheduling = false;
    this.scheduleAgain = false;
    this.disposed = false;
    this.lastError = '';
    this.lastPersistError = '';
    this.powerCache = null;
    this.powerCacheAt = 0;
    this.powerInflight = null;
  }

  registerExecutor(kind, fn) {
    if (!kind || typeof fn !== 'function') throw new TypeError('registerExecutor requires kind and function');
    this.executors.set(String(kind), fn);
    return this;
  }

  submit(spec = {}) {
    if (this.disposed) throw new Error('HeavyTaskQueue is disposed');
    if (typeof spec.run !== 'function') throw new TypeError('task.run must be a function');
    if (spec.dedupeKey) {
      const existingId = this.byDedupe.get(String(spec.dedupeKey));
      const existing = existingId ? this.entries.get(existingId) : null;
      if (existing && !existing.settled && ACTIVE_STATUSES.has(existing.status)) {
        return { id: existing.id, deduped: true, promise: existing.promise };
      }
    }
    const id = String(spec.id || `${this.roleId}-${process.pid}-${++this.seq}-${crypto.randomBytes(3).toString('hex')}`);
    if (this.entries.has(id)) throw new Error('duplicate task id: ' + id);
    let resolvePromise;
    const promise = new Promise((resolve) => { resolvePromise = resolve; });
    let auto = spec.auto === true;
    let priority = Number.isFinite(Number(spec.priority)) ? Number(spec.priority) : (auto ? 50 : 10);
    const entry = {
      id, kind: String(spec.kind || 'generic'), dedupeKey: spec.dedupeKey ? String(spec.dedupeKey) : '',
      priority, auto, timeoutMs: Number(spec.timeoutMs) > 0 ? Number(spec.timeoutMs) : 0,
      estimatedBytes: Number(spec.estimatedBytes) > 0 ? Number(spec.estimatedBytes) : 0,
      payload: spec.payload ?? null, metadata: spec.metadata ?? null, run: spec.run,
      status: 'queued', reason: '', checkpoint: null, result: undefined, error: null,
      createdAt: this.now(), updatedAt: this.now(), startedAt: 0, finishedAt: 0, attempts: 0,
      controller: null, timer: null, pauseRequested: false, cancelRequested: false, timedOut: false, settled: false,
      promise, resolve: resolvePromise,
    };
    this.entries.set(id, entry);
    if (entry.dedupeKey) this.byDedupe.set(entry.dedupeKey, id);
    this._persist();
    this._schedule();
    return { id, deduped: false, promise };
  }

  run(spec = {}) { return this.submit(spec).promise; }

  _settle(entry, outcome) {
    if (entry.settled) return;
    entry.settled = true;
    if (entry.dedupeKey && this.byDedupe.get(entry.dedupeKey) === entry.id) this.byDedupe.delete(entry.dedupeKey);
    entry.finishedAt = this.now();
    entry.resolve(outcome);
  }

  _persist() {
    if (!this.stateFile) return;
    try {
      fs.mkdirSync(path.dirname(this.stateFile), { recursive: true });
      const entries = [];
      for (const e of this.entries.values()) {
        if (e.settled || !ACTIVE_STATUSES.has(e.status)) continue;
        entries.push({
          id: e.id, kind: e.kind, dedupeKey: e.dedupeKey, priority: e.priority, auto: e.auto,
          timeoutMs: e.timeoutMs, estimatedBytes: e.estimatedBytes, payload: e.payload, metadata: e.metadata,
          status: e.status, reason: e.reason, checkpoint: e.checkpoint, createdAt: e.createdAt, updatedAt: this.now(),
          attempts: e.attempts,
        });
      }
      const body = JSON.stringify({ version: 1, owner: 'stellar-media-heavy-queue', roleId: this.roleId, threads: this.threads, updatedAt: this.now(), entries }, null, 2) + '\n';
      const tmp = `${this.stateFile}.tmp-${process.pid}-${crypto.randomBytes(3).toString('hex')}`;
      fs.writeFileSync(tmp, body, { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmp, this.stateFile);
      this.lastPersistError = '';
    } catch (err) {
      this.lastPersistError = err?.message || String(err);
    }
  }

  _armRetry(ms) {
    if (this.disposed) return;
    const delay = Math.max(1, Number(ms) || this.deferRetryMs);
    const due = Date.now() + delay;
    if (this.retryTimer && this.retryAt <= due) return;
    if (this.retryTimer) { clearTimeout(this.retryTimer); this.retryTimer = null; }
    this.retryAt = due;
    this.retryTimer = setTimeout(() => { this.retryTimer = null; this.retryAt = 0; if (!this.disposed) this._schedule(); }, delay);
  }

  async _powerStatus() {
    const now = Date.now();
    if (this.powerCache && now - this.powerCacheAt < this.powerStatusCacheMs) return this.powerCache;
    if (this.powerInflight) return this.powerInflight;
    this.powerInflight = (async () => {
      try {
        const r = await this.getPowerStatus();
        const normalized = typeof r === 'boolean' ? { onBattery: r, source: 'injected' } : (r && typeof r === 'object' ? r : { onBattery: null, source: 'unknown' });
        this.powerCache = normalized; this.powerCacheAt = Date.now();
        return normalized;
      } catch (err) {
        this.powerCache = { onBattery: null, source: 'error' };
        this.powerCacheAt = Date.now();
        return this.powerCache;
      } finally { this.powerInflight = null; }
    })();
    return this.powerInflight;
  }

  _schedule() {
    if (this.disposed || this.scheduling) { if (this.scheduling) this.scheduleAgain = true; return; }
    this.scheduling = true;
    this._runScheduler().catch((err) => { this.lastError = err?.message || String(err); }).finally(() => {
      this.scheduling = false;
      if (this.scheduleAgain && !this.disposed) { this.scheduleAgain = false; this._schedule(); }
      else this.scheduleAgain = false;
    });
  }

  async _runScheduler() {
    if (this.active || this.disposed) return;
    const candidates = [...this.entries.values()]
      .filter((e) => !e.settled && (e.status === 'queued' || e.status === 'deferred'))
      .sort((a, b) => a.priority - b.priority || a.createdAt - b.createdAt);
    if (!candidates.length) return;
    for (const entry of candidates) {
      if (this.active || this.disposed) return;
      if (entry.status !== 'queued' && entry.status !== 'deferred') continue;
      let deferReason = '';
      if (entry.auto) {
        const power = await this._powerStatus();
        if (power && power.onBattery === true) deferReason = 'battery';
      }
      if (!deferReason && entry.estimatedBytes >= this.largeFileBytes) {
        let free = null;
        try { free = await Promise.resolve(this.getFreeBytes()); } catch {}
        if (free != null && Number.isFinite(Number(free)) && Number(free) < this.minFreeDiskBytes) deferReason = 'low_disk';
      }
      if (deferReason) {
        entry.status = 'deferred'; entry.reason = deferReason; entry.updatedAt = this.now();
        this._persist();
        this._armRetry(this.deferRetryMs);
        continue;
      }
      if (!this._tryAcquireLock()) {
        entry.status = 'queued'; entry.reason = ''; this._armRetry(this.lockRetryMs);
        return;
      }
      this._start(entry);
      return;
    }
  }

  _tryAcquireLock() {
    try { fs.mkdirSync(path.dirname(this.lockPath), { recursive: true }); }
    catch (err) { this.lastError = err?.message || String(err); return false; }
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const token = `${this.roleId}:${process.pid}:${crypto.randomBytes(8).toString('hex')}`;
      try {
        const fd = fs.openSync(this.lockPath, 'wx', 0o600);
        try { fs.writeFileSync(fd, JSON.stringify({ owner: 'stellar-media-heavy-lock', pid: process.pid, roleId: this.roleId, token, acquiredAt: Date.now(), threads: this.threads })); } catch {}
        try { fs.closeSync(fd); } catch {}
        this.lockToken = token;
        this.lockHeartbeat = setInterval(() => { try { const t = new Date(); fs.utimesSync(this.lockPath, t, t); } catch {} }, this.heartbeatMs);
        if (this.lockHeartbeat.unref) this.lockHeartbeat.unref();
        return true;
      } catch (err) {
        if (err?.code !== 'EEXIST') { this.lastError = err?.message || String(err); return false; }
        let owner = null; let age = Number.POSITIVE_INFINITY;
        try { const st = fs.statSync(this.lockPath); age = Date.now() - st.mtimeMs; try { owner = JSON.parse(fs.readFileSync(this.lockPath, 'utf8')); } catch {} }
        catch { continue; }
        if (owner && owner.pid && pidAlive(owner.pid)) return false;
        if (!owner && age < this.staleLockMs) return false;
        try { fs.unlinkSync(this.lockPath); } catch { return false; }
      }
    }
    return false;
  }

  _releaseLock() {
    if (this.lockHeartbeat) { clearInterval(this.lockHeartbeat); this.lockHeartbeat = null; }
    if (!this.lockToken) return;
    const token = this.lockToken; this.lockToken = '';
    try {
      const cur = JSON.parse(fs.readFileSync(this.lockPath, 'utf8'));
      if (cur && cur.token === token) fs.unlinkSync(this.lockPath);
    } catch {}
  }

  _start(entry) {
    entry.status = 'running'; entry.reason = ''; entry.attempts += 1; entry.startedAt = this.now(); entry.updatedAt = this.now();
    entry.pauseRequested = false; entry.cancelRequested = false; entry.timedOut = false; entry.error = null;
    const controller = new AbortController();
    entry.controller = controller;
    this.active = entry;
    const ctx = {
      id: entry.id, signal: controller.signal, threads: this.threads, metadata: entry.metadata ?? undefined,
      checkpoint: (value) => { entry.checkpoint = value; entry.updatedAt = this.now(); this._persist(); },
      getCheckpoint: () => entry.checkpoint,
    };
    if (entry.timeoutMs > 0) {
      entry.timer = setTimeout(() => {
        if (entry.status !== 'running' || entry.controller !== controller) return;
        entry.timedOut = true; controller.abort(abortError('TASK_TIMEOUT', 'task timed out'));
      }, entry.timeoutMs);
    }
    this._persist();
    Promise.resolve().then(() => entry.run(ctx)).then(
      (result) => this._finish(entry, null, result),
      (err) => this._finish(entry, err || new Error('task failed')),
    );
  }

  _finish(entry, err, result) {
    if (entry.timer) { clearTimeout(entry.timer); entry.timer = null; }
    if (this.active === entry) this.active = null;
    this._releaseLock();
    const paused = entry.pauseRequested; const cancelled = entry.cancelRequested; const timedOut = entry.timedOut;
    entry.controller = null;
    if (paused) {
      entry.status = 'paused'; entry.pauseRequested = false; entry.updatedAt = this.now();
    } else if (cancelled) {
      entry.status = 'cancelled'; entry.updatedAt = this.now();
      this._settle(entry, { status: 'cancelled', id: entry.id });
    } else if (timedOut) {
      entry.status = 'timeout'; entry.error = { message: 'task timed out', code: 'TASK_TIMEOUT' }; entry.updatedAt = this.now();
      this._settle(entry, { status: 'timeout', id: entry.id, error: entry.error });
    } else if (err) {
      entry.status = 'failed'; entry.error = { message: err?.message || String(err), code: err?.code || '' }; entry.updatedAt = this.now();
      this._settle(entry, { status: 'failed', id: entry.id, error: entry.error });
    } else {
      entry.status = 'done'; entry.result = result; entry.updatedAt = this.now();
      this._settle(entry, { status: 'done', id: entry.id, result });
    }
    this._persist();
    this._schedule();
  }

  pause(id) {
    const entry = this.entries.get(String(id));
    if (!entry || entry.settled) return false;
    if (entry.status === 'paused') return true;
    if (entry.status === 'running') {
      entry.pauseRequested = true; entry.updatedAt = this.now();
      try { entry.controller?.abort(abortError('TASK_PAUSED', 'task paused')); } catch {}
      this._persist();
      return true;
    }
    if (entry.status === 'queued' || entry.status === 'deferred') {
      entry.status = 'paused'; entry.reason = ''; entry.updatedAt = this.now(); this._persist();
      return true;
    }
    return false;
  }

  resume(id) {
    const entry = this.entries.get(String(id));
    if (!entry || entry.settled || entry.status !== 'paused') return false;
    if (!entry.run) return false;
    entry.status = 'queued'; entry.reason = ''; entry.pauseRequested = false; entry.cancelRequested = false; entry.timedOut = false;
    entry.updatedAt = this.now(); this._persist(); this._schedule();
    return true;
  }

  cancel(id) {
    const entry = this.entries.get(String(id));
    if (!entry || entry.settled) return false;
    if (entry.status === 'running') {
      entry.cancelRequested = true; entry.updatedAt = this.now();
      try { entry.controller?.abort(abortError('TASK_CANCELLED', 'task cancelled')); } catch {}
      return true;
    }
    if (entry.status === 'queued' || entry.status === 'deferred' || entry.status === 'paused') {
      entry.status = 'cancelled'; entry.reason = ''; entry.updatedAt = this.now(); this._persist();
      this._settle(entry, { status: 'cancelled', id: entry.id });
      this._schedule();
      return true;
    }
    return false;
  }

  pauseAll() {
    let changed = false;
    for (const entry of this.entries.values()) {
      if (entry.status === 'queued' || entry.status === 'deferred') { entry.status = 'paused'; entry.reason = ''; entry.updatedAt = this.now(); changed = true; }
    }
    if (changed) this._persist();
    return changed;
  }

  resumeAll() {
    let changed = false;
    for (const entry of this.entries.values()) {
      if (entry.status === 'paused' && entry.run) { entry.status = 'queued'; entry.reason = ''; entry.updatedAt = this.now(); changed = true; }
    }
    if (changed) { this._persist(); this._schedule(); }
    return changed;
  }

  stats() {
    const entries = [...this.entries.values()].map((e) => ({
      id: e.id, kind: e.kind, status: e.status, reason: e.reason, priority: e.priority, auto: e.auto,
      attempts: e.attempts, checkpoint: e.checkpoint, error: e.error,
    }));
    return {
      active: this.active ? 1 : 0, activeId: this.active?.id || '', threads: this.threads, lockPath: this.lockPath,
      queued: entries.filter((e) => e.status === 'queued').length,
      deferred: entries.filter((e) => e.status === 'deferred').length,
      paused: entries.filter((e) => e.status === 'paused').length,
      entries, lastError: this.lastError, lastPersistError: this.lastPersistError,
    };
  }

  get(id) { return this.entries.get(String(id)) || null; }

  async recover() {
    if (!this.stateFile || !fs.existsSync(this.stateFile)) return [];
    let raw = null;
    try { raw = JSON.parse(fs.readFileSync(this.stateFile, 'utf8')); } catch { return []; }
    if (!raw || !Array.isArray(raw.entries)) return [];
    const restored = [];
    for (const rec of raw.entries) {
      if (!rec || !rec.id || this.entries.has(rec.id)) continue;
      if (!ACTIVE_STATUSES.has(rec.status)) continue;
      const executor = this.executors.get(String(rec.kind || 'generic'));
      let resolvePromise; const promise = new Promise((resolve) => { resolvePromise = resolve; });
      const status = executor ? 'queued' : 'paused';
      const entry = {
        id: String(rec.id), kind: String(rec.kind || 'generic'), dedupeKey: rec.dedupeKey || '', priority: Number.isFinite(Number(rec.priority)) ? Number(rec.priority) : 10,
        auto: rec.auto === true, timeoutMs: Number(rec.timeoutMs) > 0 ? Number(rec.timeoutMs) : 0, estimatedBytes: Number(rec.estimatedBytes) > 0 ? Number(rec.estimatedBytes) : 0,
        payload: rec.payload ?? null, metadata: rec.metadata ?? null,
        run: executor ? (ctx) => executor(rec.payload ?? null, ctx) : null,
        status, reason: rec.reason || '', checkpoint: rec.checkpoint ?? null, result: undefined, error: null,
        createdAt: Number(rec.createdAt) || this.now(), updatedAt: this.now(), startedAt: 0, finishedAt: 0, attempts: Number(rec.attempts) || 0,
        controller: null, timer: null, pauseRequested: false, cancelRequested: false, timedOut: false, settled: false, promise, resolve: resolvePromise,
      };
      this.entries.set(entry.id, entry);
      if (entry.dedupeKey) this.byDedupe.set(entry.dedupeKey, entry.id);
      restored.push({ id: entry.id, promise });
    }
    this._persist();
    this._schedule();
    return restored;
  }

  dispose() {
    this.disposed = true;
    if (this.retryTimer) { clearTimeout(this.retryTimer); this.retryTimer = null; this.retryAt = 0; }
    for (const entry of this.entries.values()) {
      if (entry.settled) continue;
      if (entry.status === 'queued' || entry.status === 'deferred') {
        entry.status = 'cancelled'; entry.updatedAt = this.now();
        this._settle(entry, { status: 'cancelled', id: entry.id, reason: 'disposed' });
      }
    }
    if (this.active) {
      const entry = this.active;
      entry.cancelRequested = true;
      try { entry.controller?.abort(abortError('TASK_DISPOSED', 'queue disposed')); } catch {}
    } else {
      this._releaseLock();
    }
    this._persist();
  }
}
