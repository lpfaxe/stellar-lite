import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteJson } from '../config.js';

const DAY = 24 * 60 * 60 * 1000;
const ACTIVE = new Set(['reserved', 'settled', 'failed', 'unknown']);
const LOCKS = new Map();
const KIND_LIMIT = { work: 'workRuns', screen: 'screenRuns', free: 'freeTurns', contact: 'contactAttempts', legacy: 'freeTurns' };
const DETERMINISTIC_DENY_REASONS = new Set(['model_run_limit', 'total_daily_cap', 'work_daily_limit', 'screen_daily_limit', 'free_limit', 'free_daily_limit', 'contact_daily_limit', 'no_project_limit', 'work_reserved', 'budget_wait', 'upstream_cooldown']);
const UPSTREAM_ERROR_RE = /(upstream_failed|fetch failed|econnreset|etimedout|enotfound|econnrefused|network|timeout|502|503|504|429|rate_limit|llm_error)/i;

function finite(value, fallback = 0) { const n = Number(value); return Number.isFinite(n) ? n : fallback; }
function clamp(value, min, max, fallback) { const n = Number(value); return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.trunc(n))) : fallback; }
function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

function tzName(cfg) {
  try { return new Intl.DateTimeFormat('en', { timeZone: String(cfg?.reminders?.timeZone || cfg?.timeZone || '').trim() }).resolvedOptions().timeZone || ''; } catch { return ''; }
}
function partsAt(at, timeZone) {
  const date = new Date(at);
  if (!timeZone) return { year: date.getFullYear(), month: date.getMonth() + 1, day: date.getDate(), hour: date.getHours(), minute: date.getMinutes(), second: date.getSeconds() };
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone, hour12: false, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' }).formatToParts(date);
  const out = {}; for (const p of parts) if (p.type !== 'literal') out[p.type] = Number(p.value);
  if (out.hour === 24) out.hour = 0;
  return out;
}
function dayKeyOf(at, timeZone) { const p = partsAt(at, timeZone); return `${String(p.year).padStart(4, '0')}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`; }
function addDaysKey(dayKey, delta) { const [y, m, d] = dayKey.split('-').map(Number); const dt = new Date(Date.UTC(y, m - 1, d + delta)); return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}-${String(dt.getUTCDate()).padStart(2, '0')}`; }
function offsetAt(at, timeZone) {
  if (!timeZone) return -new Date(at).getTimezoneOffset() * 60000;
  const p = partsAt(at, timeZone);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return asUtc - Math.floor(at / 1000) * 1000;
}
function zonedMidnight(dayKey, timeZone) {
  const [y, m, d] = dayKey.split('-').map(Number);
  if (!timeZone) return new Date(y, m - 1, d).getTime();
  const wall = Date.UTC(y, m - 1, d);
  let guess = wall - offsetAt(wall, timeZone);
  for (let i = 0; i < 3; i += 1) { const off = offsetAt(guess, timeZone); const next = wall - off; if (next === guess) break; guess = next; }
  return guess;
}
export function timeZoneOf(cfg = {}) { return tzName(cfg); }
export function backgroundDayKey(at, cfg = {}) { return dayKeyOf(at, tzName(cfg)); }
export function backgroundDayBounds(at, cfg = {}) {
  const tz = tzName(cfg); const key = dayKeyOf(at, tz);
  return { key, timeZone: tz, start: zonedMidnight(key, tz), end: zonedMidnight(addDaysKey(key, 1), tz) };
}

export function quietHoursAt(now, cfg = {}) {
  const src = cfg?.autonomy?.quietHours;
  const ranges = Array.isArray(src) ? src : ['23:30', '08:30'];
  const p = partsAt(now, tzName(cfg)); const minute = p.hour * 60 + p.minute;
  const pairs = [];
  for (const item of ranges) { const m = /^(\d{1,2}):(\d{2})$/.exec(String(item ?? '').trim()); if (!m) continue; const h = Number(m[1]); const mm = Number(m[2]); if (h > 23 || mm > 59) continue; pairs.push(h * 60 + mm); }
  for (let i = 0; i + 1 < pairs.length; i += 2) { const start = pairs[i]; const end = pairs[i + 1]; if (start === end) continue; if (start < end ? (minute >= start && minute < end) : (minute >= start || minute < end)) return true; }
  return false;
}
export function quietHoursEnd(now, cfg = {}) {
  if (!quietHoursAt(now, cfg)) return 0;
  for (let i = 1; i <= 24 * 60; i += 1) { const t = now + i * 60000; if (!quietHoursAt(t, cfg)) return t; }
  return now + DAY;
}
function minuteOf(at, timeZone) { const p = partsAt(at, timeZone); return p.hour * 60 + p.minute; }
function parseWindowTime(value) { const m = /^(\d{1,2}):(\d{2})$/.exec(String(value ?? '').trim()); if (!m) return null; const h = Number(m[1]); const mm = Number(m[2]); if (h > 23 || mm > 59) return null; return h * 60 + mm; }
export function normalizeFreeWindows(value) {
  if (!Array.isArray(value)) return [];
  const out = [];
  for (const item of value) { const start = parseWindowTime(item?.start); const end = parseWindowTime(item?.end); const max = clamp(item?.max, 0, 100, NaN); if (start === null || end === null || !Number.isFinite(max)) return []; out.push({ start, end, max, startLabel: String(item.start), endLabel: String(item.end) }); }
  return out;
}
export function freeBudgetLimits(cfg = {}, now = Date.now()) {
  const co = cfg?.coordinator || {}; const ac = cfg?.autonomy || {}; const work = cfg?.work || {};
  const coordinatorMode = co.enabled === true;
  const total = coordinatorMode ? clamp(co.maxModelRunsPerDay, 1, 100, 6) : clamp(ac.maxTotalPerDay, 1, 100, 6);
  const reserve = clamp(co.workReserveRuns, 0, total, 0);
  const configuredFree = co.freeMaxTurnsPerDay === undefined || co.freeMaxTurnsPerDay === null || co.freeMaxTurnsPerDay === '' ? total : clamp(co.freeMaxTurnsPerDay, 0, total, total);
  // Once the new life/contact lane is explicitly enabled, reserve one existing
  // daily slot so free research cannot consume every opportunity before a requested
  // callback or important alert is ready. No increase in the common total.
  const contactReserve=cfg?.life?.actionLoop?.enabled===true&&cfg.life.actionLoop.mode==='active'&&cfg.life.actionLoop.contactEnabled===true&&total>1?1:0;
  const free = Math.min(configuredFree, Math.max(0, total - reserve), Math.max(0,total-contactReserve));
  const windows = normalizeFreeWindows(co.freeWindows);
  let windowCap = free;
  if (windows.length) {
    const tz = tzName(cfg); const minute = minuteOf(now, tz);
    windowCap = 0; for (const w of windows) { if (minute >= w.start) windowCap += w.max; } windowCap = Math.min(free, windowCap);
  }
  const maxNoProject = clamp(co.maxNoProjectExplorationsPerDay, 0, total, 2);
  return { total, workReserve: reserve, free, freeCapAtNow: windowCap, maxNoProject, windows, workMax: work.maxRunsPerDay === undefined ? total : clamp(work.maxRunsPerDay, 0, 100, total), screenMax: co.maxScreenRunsPerDay === undefined ? total : clamp(co.maxScreenRunsPerDay, 0, 100, total), contactMax: ac.maxTotalPerDay === undefined ? total : clamp(ac.maxTotalPerDay, 0, 100, total) };
}
export function normalizeBudgetConfig(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const verdict = validateBudgetConfig(r);
  if (!verdict.ok) throw Object.assign(new Error('预算配置超出允许范围: ' + verdict.errors.map((e) => e.field).join(', ')), { code: 'invalid_budget_config', errors: verdict.errors });
  return { ...r, coordinator: { ...(r.coordinator || {}) } };
}

// 单一配置校验入口：不把 0 或超界值偷偷 clamp 成别的数。旧 store 的 idle 是主动联系
// 的空闲要求（默认 90 分钟、0 表示关闭联系探索），与日额度无关，沿用 0–1440；
// 旧 person/total 1–100；新独立开关允许显式 0（关闭该分类），其余超界一律拒绝。
export function validateBudgetConfig(cfg = {}) {
  const errors = [];
  const own = (o, k) => o && typeof o === 'object' && Object.prototype.hasOwnProperty.call(o, k);
  const checkInt = (bucket, k, field, min, max) => {
    if (!own(bucket, k)) return;
    const v = bucket[k];
    if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) errors.push({ field, value: v, min, max });
  };
  const ac = cfg?.autonomy && typeof cfg.autonomy === 'object' ? cfg.autonomy : {};
  const co = cfg?.coordinator && typeof cfg.coordinator === 'object' ? cfg.coordinator : {};
  const work = cfg?.work && typeof cfg.work === 'object' ? cfg.work : {};
  checkInt(ac, 'maxTotalPerDay', 'autonomy.maxTotalPerDay', 1, 100);
  checkInt(ac, 'maxPerPersonPerDay', 'autonomy.maxPerPersonPerDay', 1, 100);
  checkInt(ac, 'idleMinutes', 'autonomy.idleMinutes', 0, 1440);
  checkInt(co, 'maxModelRunsPerDay', 'coordinator.maxModelRunsPerDay', 1, 100);
  checkInt(co, 'workReserveRuns', 'coordinator.workReserveRuns', 0, 100);
  checkInt(co, 'maxNoProjectExplorationsPerDay', 'coordinator.maxNoProjectExplorationsPerDay', 0, 100);
  checkInt(co, 'maxScreenRunsPerDay', 'coordinator.maxScreenRunsPerDay', 0, 100);
  checkInt(work, 'maxRunsPerDay', 'work.maxRunsPerDay', 0, 100);
  const maxTotal = Number.isInteger(co.maxModelRunsPerDay) ? co.maxModelRunsPerDay : 100;
  checkInt(co, 'freeMaxTurnsPerDay', 'coordinator.freeMaxTurnsPerDay', 0, maxTotal);
  if (own(co, 'workReserveRuns') && Number.isInteger(co.workReserveRuns) && co.workReserveRuns > maxTotal) errors.push({ field: 'coordinator.workReserveRuns', value: co.workReserveRuns, min: 0, max: maxTotal });
  if (own(co, 'freeWindows')) {
    if (!Array.isArray(co.freeWindows)) errors.push({ field: 'coordinator.freeWindows', value: co.freeWindows, reason: 'not_array' });
    else co.freeWindows.forEach((w, i) => {
      const timeOk = (v) => { const m = /^(\d{1,2}):(\d{2})$/.exec(String(v ?? '').trim()); return Boolean(m && Number(m[1]) <= 23 && Number(m[2]) <= 59); };
      if (!w || typeof w !== 'object' || !timeOk(w.start) || !timeOk(w.end)) errors.push({ field: `coordinator.freeWindows[${i}]`, value: w, reason: 'invalid_time' });
      if (!w || typeof w.max !== 'number' || !Number.isInteger(w.max) || w.max < 0 || w.max > 100) errors.push({ field: `coordinator.freeWindows[${i}].max`, value: w?.max, min: 0, max: 100 });
    });
  }
  if (cfg?.coordinator?.enabled === true && cfg?.autonomy?.enabled === true) errors.push({ field: 'coordinator.enabled', reason: 'dual_main_loop', value: true });
  return { ok: errors.length === 0, errors };
}

function emptyState() { return { version: 1, roles: {} }; }
function ensureRole(state, roleId) {
  if (!state.roles || typeof state.roles !== 'object') state.roles = {};
  const key = String(roleId || 'unknown');
  if (!state.roles[key] || typeof state.roles[key] !== 'object') state.roles[key] = { days: {}, blocks: {}, paused: false, lastError: '' };
  const role = state.roles[key]; if (!role.days || typeof role.days !== 'object') role.days = {}; if (!role.blocks || typeof role.blocks !== 'object') role.blocks = {};
  return role;
}
function ensureDay(role, dayKey) {
  if (!role.days[dayKey] || typeof role.days[dayKey] !== 'object') role.days[dayKey] = { records: {}, contactIds: {}, outboundIds: {}, contactAttempts: 0, outboundConfirmed: 0 };
  const d = role.days[dayKey]; if (!d.records || typeof d.records !== 'object') d.records = {}; if (!d.contactIds || typeof d.contactIds !== 'object') d.contactIds = {}; if (!d.outboundIds || typeof d.outboundIds !== 'object') d.outboundIds = {};
  d.contactAttempts = Math.max(0, Math.floor(finite(d.contactAttempts))); d.outboundConfirmed = Math.max(0, Math.floor(finite(d.outboundConfirmed)));
  return d;
}
function pruneDays(role, nowKey) {
  const keys = Object.keys(role.days).sort(); while (keys.length > 21) { const old = keys.shift(); if (old !== nowKey) delete role.days[old]; }
}
function effectiveStatus(rec, now, leaseMs) {
  if (rec.status === 'reserved' && now - finite(rec.startedAt) > leaseMs) return 'unknown';
  return rec.status;
}
function recoverExpired(role, now, leaseMs) {
  let changed = false;
  for (const day of Object.values(role.days)) { for (const rec of Object.values(day.records || {})) { if (rec.status === 'reserved' && now - finite(rec.startedAt) > leaseMs) { rec.status = 'unknown'; rec.settledAt = now; rec.errorCode = 'lease_expired'; rec.recovered = true; changed = true; } } }
  return changed;
}
function countsOf(role, day, now, leaseMs) {
  const out = { totalRuns: 0, workRuns: 0, screenRuns: 0, freeTurns: 0, contactRuns: 0, inFlight: 0, noProjectTries: 0, noProjectSources: [] };
  for (const rec of Object.values(day.records || {})) {
    const status = effectiveStatus(rec, now, leaseMs); if (!ACTIVE.has(status)) continue;
    out.totalRuns += 1; if (rec.kind === 'work') out.workRuns += 1; else if (rec.kind === 'screen') out.screenRuns += 1; else if (rec.kind === 'free' || rec.kind === 'legacy') out.freeTurns += 1; else if (rec.kind === 'contact') out.contactRuns += 1;
    if (status === 'reserved') out.inFlight += 1;
    if ((rec.kind === 'free' || rec.kind === 'legacy') && rec.noProject === true) { out.noProjectTries += 1; if (rec.sourceKey) out.noProjectSources.push(String(rec.sourceKey)); }
  }
  // contactRuns 是预算席位，contactAttempts 只记真正进入发送前的尝试；两者不可互相覆盖。
  out.contactAttempts = Math.max(0, Math.floor(finite(day.contactAttempts)));
  out.outboundConfirmed = Math.max(0, day.outboundConfirmed || 0);
  return out;
}

async function withFileLock(lockFile, fn, timeoutMs = 5000) {
  const started = Date.now(); let fd = null;
  while (fd === null) {
    try { fd = fs.openSync(lockFile, 'wx', 0o600); try { fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() })); } catch {} }
    catch (err) {
      if (err?.code !== 'EEXIST') throw err;
      try { const age = Date.now() - fs.statSync(lockFile).mtimeMs; if (age > 15000) { fs.unlinkSync(lockFile); continue; } } catch {}
      if (Date.now() - started > timeoutMs) throw Object.assign(new Error('budget_lock_timeout'), { code: 'budget_lock_timeout' });
      await sleep(8 + Math.floor(Math.random() * 7));
    }
  }
  try { return await fn(); } finally { try { fs.closeSync(fd); } catch {} try { fs.unlinkSync(lockFile); } catch {} }
}
function withRoleLock(file, fn) {
  const key = path.resolve(file); const prev = LOCKS.get(key) || Promise.resolve();
  const run = prev.catch(() => {}).then(fn);
  const tail = run.catch(() => {}); LOCKS.set(key, tail);
  return run.finally(() => { if (LOCKS.get(key) === tail) LOCKS.delete(key); });
}

export class BackgroundBudget {
  constructor({ stateDir = '', filePath = '', getConfig = () => ({}), now = () => Date.now(), isForegroundBusy = () => false, isStopped = () => false, leaseTtlMs = 0, logger = null } = {}) {
    this.file = filePath || path.join(stateDir || path.join(process.cwd(), 'data', 'state'), 'background-budget.json');
    this.lockFile = this.file + '.lock'; this.getConfig = typeof getConfig === 'function' ? getConfig : () => ({}); this.now = typeof now === 'function' ? now : () => Date.now();
    this.isForegroundBusy = typeof isForegroundBusy === 'function' ? isForegroundBusy : () => false; this.isStopped = typeof isStopped === 'function' ? isStopped : () => false; this.leaseTtlMs = Math.max(1000, finite(leaseTtlMs) || 30 * 60 * 1000); this.logger = logger; this.lastError = ''; this.fatalError = '';
  }
  _lease(cfg) { const n = Number(cfg?.coordinator?.leaseTtlMs); return Number.isFinite(n) && n >= 1000 ? n : this.leaseTtlMs; }
  _loadRaw() {
    if (this.fatalError) { this.lastError = this.fatalError; throw Object.assign(new Error(errorMessage(this.fatalError)), { code: this.fatalError }); }
    if (!fs.existsSync(this.file)) return emptyState();
    let raw; try { raw = JSON.parse(fs.readFileSync(this.file, 'utf8')); } catch (err) { this.fatalError = 'budget_state_unreadable'; this.lastError = this.fatalError; throw Object.assign(new Error('预算账本无法读取，后台已暂停'), { code: 'budget_state_unreadable', cause: err }); }
    if (!raw || typeof raw !== 'object' || raw.version !== 1 || !raw.roles || typeof raw.roles !== 'object') { this.fatalError = 'budget_state_invalid'; this.lastError = this.fatalError; throw Object.assign(new Error('预算账本格式无效，后台已暂停'), { code: 'budget_state_invalid' }); }
    this.lastError = ''; return raw;
  }
  _write(state) { try { atomicWriteJson(this.file, state); } catch (err) { this.fatalError = 'budget_state_write_failed'; this.lastError = this.fatalError; throw Object.assign(new Error('预算账本无法写入，后台已暂停'), { code: 'budget_state_write_failed', cause: err }); } }
  _configSig(cfg, dayKey, now) {
    const limits = freeBudgetLimits(cfg, now);
    return JSON.stringify({
      d: dayKey,
      c: Boolean(cfg?.coordinator?.enabled),
      t: limits.total,
      r: limits.workReserve,
      f: limits.free,
      fc: limits.freeCapAtNow,
      w: limits.workMax,
      s: limits.screenMax,
      k: limits.contactMax,
      n: limits.maxNoProject,
      q: Array.isArray(cfg?.autonomy?.quietHours) ? cfg.autonomy.quietHours : ['23:30', '08:30'],
    });
  }
  _block(role, { reason, now, until = null, detail = '', dayKey = '', configSig = '' }) {
    const old = role.blocks[reason];
    const sameKey = Boolean(old) && (!dayKey || !old.dayKey || old.dayKey === dayKey) && Number(old.until || 0) === Number(until || 0) && (!configSig || !old.configSig || old.configSig === configSig);
    if (sameKey && DETERMINISTIC_DENY_REASONS.has(reason) && until && Number(until) > now && old.dayKey === dayKey && old.configSig === configSig) {
      return { block: old, coalesced: true };
    }
    const next = {
      reason,
      dayKey: dayKey || old?.dayKey || '',
      configSig: configSig || '',
      since: sameKey ? (old?.since || now) : now,
      until: until || null,
      blockedCount: (sameKey ? (Number(old?.blockedCount) || 0) : 0) + 1,
      detail: String(detail || '').slice(0, 200),
      at: now,
    };
    role.blocks[reason] = next;
    return { block: next, coalesced: false };
  }
  _pruneBlocks(role, now) { for (const [reason, b] of Object.entries(role.blocks || {})) { if (b?.until && Number(b.until) <= now) delete role.blocks[reason]; } }
  _deny(role, reason, now, extra = {}) {
    const cfg = this.getConfig() || {}; const bounds = backgroundDayBounds(now, cfg);
    let until = extra.until ?? null; let detail = String(extra.detail || '');
    if (!until && ['daily_limit', 'model_run_limit', 'total_daily_cap', 'free_limit', 'free_daily_limit', 'work_daily_limit', 'screen_daily_limit', 'contact_daily_limit', 'budget_wait', 'budget_check_failed'].includes(reason)) {
      until = bounds.end; if (reason === 'free_limit') { const w = freeBudgetLimits(cfg, now).windows; const tz = tzName(cfg); const minute = minuteOf(now, tz); const next = w.find((x) => x.start > minute); if (next) { until = zonedMidnight(bounds.key, tz) + next.start * 60000; if (until <= now) until = zonedMidnight(addDaysKey(bounds.key, 1), tz) + next.start * 60000; } }
    }
    if (!until && reason === 'quiet_hours') until = quietHoursEnd(now, cfg);
    const configSig = this._configSig(cfg, bounds.key, now);
    const { block, coalesced } = this._block(role, { reason, now, until, detail, dayKey: bounds.key, configSig });
    return { allowed: false, ok: false, reason, until, since: block.since, blockedCount: block.blockedCount, coalesced, detail, ...extra };
  }
  async reserve({ roleId = '', kind = 'free', runId = '', now = null, meta = {} } = {}) {
    const at = now === null || now === undefined ? this.now() : Number(now); const roleKey = String(roleId || '').trim(); const id = String(runId || '').trim(); const k = kind === 'legacy' ? 'legacy' : String(kind || '');
    if (!roleKey || !id) return { allowed: false, ok: false, reason: 'budget_invalid_request', detail: '缺少角色或运行 ID' };
    if (!['work', 'screen', 'free', 'contact', 'legacy'].includes(k)) return { allowed: false, ok: false, reason: 'budget_invalid_kind' };
    const cfg = this.getConfig() || {};
    try {
      return await withRoleLock(this.file, () => withFileLock(this.lockFile, async () => {
        const state = this._loadRaw(); const role = ensureRole(state, roleKey); const lease = this._lease(cfg);
        const recovered = recoverExpired(role, at, lease); const bounds = backgroundDayBounds(at, cfg); const day = ensureDay(role, bounds.key);
        let existing = null; for (const d of Object.values(role.days)) { if (d.records?.[id]) { existing = d.records[id]; break; } }
        if (existing) { if (recovered) this._write(state); return existing.status === 'released' ? { allowed: false, ok: false, duplicate: true, reason: 'run_already_released' } : { allowed: false, ok: false, duplicate: true, reason: 'run_already_reserved', status: existing.status, dayKey: existing.dayKey }; }
        const counts = countsOf(role, day, at, lease); const limits = freeBudgetLimits(cfg, at); const metaObj = meta && typeof meta === 'object' ? meta : {};
        const deny = (reason, extra = {}) => { const out = this._deny(role, reason, at, extra); if (recovered || !out.coalesced) this._write(state); return out; };
        if (role.paused) return deny('budget_paused', { detail: role.lastError || this.lastError || '预算账本异常，后台暂停' });
        if (this.isStopped()) return deny('governance_stopped', { until: null });
        if (roleKey && metaObj.roleId && String(metaObj.roleId) !== roleKey) return deny('role_mismatch', { until: null });
        if (this.isForegroundBusy()) return deny('foreground_busy', { until: null });
        if (quietHoursAt(at, cfg)) return deny('quiet_hours', { until: quietHoursEnd(at, cfg) });
        this._pruneBlocks(role, at);
        const upBlock = role.blocks?.upstream_cooldown;
        if (upBlock && Number(upBlock.until) > at) return deny('upstream_cooldown', { until: Number(upBlock.until), detail: upBlock.detail || '连续上游故障有限冷却中' });
        // 先判断角色总额，保证工作/筛选/自由/联系在满额时得到同一个原因。
        if (counts.totalRuns >= limits.total) return deny(roleKey && cfg?.coordinator?.enabled ? 'model_run_limit' : 'total_daily_cap', { until: bounds.end, used: counts.totalRuns, max: limits.total });
        if (k === 'contact') { const per = (cfg?.autonomy?.maxPerPersonPerDay); if (per !== undefined && counts.contactAttempts >= clamp(per, 1, 100, 100)) return deny('contact_daily_limit', { until: bounds.end }); }
        if (k === 'work' && counts.workRuns >= limits.workMax) return deny('work_daily_limit', { until: bounds.end, detail: '工作分类日限' });
        if (k === 'screen' && counts.screenRuns >= limits.screenMax) return deny('screen_daily_limit', { until: bounds.end });
        if (k === 'contact' && counts.contactAttempts >= limits.contactMax) return deny('contact_daily_limit', { until: bounds.end });
        if (k === 'free' || k === 'legacy') {
          if (counts.freeTurns >= limits.free) return deny('free_limit', { until: null });
          if (counts.freeTurns >= limits.freeCapAtNow) return deny('free_limit', { until: null });
          const noProject = !metaObj.projectId;
          if (noProject) {
            if (limits.maxNoProject <= 0 || counts.noProjectTries >= limits.maxNoProject) return deny('no_project_limit', { until: bounds.end });
            const sourceKey = String(metaObj.sourceKey || metaObj.seedId || 'unscoped'); if (counts.noProjectSources.includes(sourceKey)) return deny('source_tried', { until: null, sourceKey });
          }
        }
        const reservedByWork = k === 'free' || k === 'legacy';
        const capForKind = k === 'work' ? limits.total : reservedByWork ? limits.total - Math.max(0, limits.workReserve - Math.max(counts.workRuns, 0)) : limits.total;
        if (reservedByWork && counts.totalRuns >= capForKind) return deny('work_reserved', { until: bounds.end, detail: '保留给已到期工作的名额', used: counts.totalRuns, max: limits.total });
        if (counts.inFlight > 0) return deny('background_in_flight', { until: null });
        let moneyBlock = '';
        if (typeof this.moneyAllowed === 'function') { try { const verdict = await this.moneyAllowed({ roleId: roleKey, kind: k, at, cfg }); if (verdict && verdict.allowed === false) moneyBlock = String(verdict.reason || 'budget_wait'); } catch { moneyBlock = 'budget_check_failed'; } }
        if (moneyBlock) return deny(moneyBlock === 'budget_check_failed' ? 'budget_check_failed' : 'budget_wait', { detail: '金额保护未通过' });
        const rec = { runId: id, roleId: roleKey, dayKey: bounds.key, kind: k, status: 'reserved', startedAt: at, leaseTtlMs: lease, requests: 0, costCny: 0, projectId: String(metaObj.projectId || ''), sourceKey: String(metaObj.sourceKey || ''), noProject: (k === 'free' || k === 'legacy') ? !metaObj.projectId : false, trigger: String(metaObj.trigger || '').slice(0, 60) };
        day.records[id] = rec; pruneDays(role, bounds.key);
        this._write(state);
        return { allowed: true, ok: true, reservation: { ...rec }, dayKey: bounds.key, dayEnd: bounds.end, limits, counts };
      }, 8000));
    } catch (err) {
      const code = String(err?.code || 'budget_state_error'); this.lastError = code; if (code === 'budget_state_write_failed') this.fatalError = code; this.logger?.warn?.('background-budget', 'reserve.failed', { code });
      return { allowed: false, ok: false, reason: code, detail: errorMessage(code), until: null };
    }
  }
  _applyUpstreamOutcome(role, { ok = true, errorCode = '', at = Date.now(), cfg = {}, bounds = null, startedAt = 0 } = {}) {
    const b = bounds || backgroundDayBounds(at, cfg);
    this._pruneBlocks(role, at);
    if (ok === true) {
      // 迟到成功不得清掉启动之后由更新失败建立的冷却状态。
      const lastFailAt = Number(role.upstreamLastFailureAt) || 0;
      const cdSince = Number(role.blocks?.upstream_cooldown?.since) || 0;
      if (startedAt > 0 && ((lastFailAt > startedAt) || (cdSince > startedAt))) {
        return { changed: false, ignored: true, reason: 'stale_success', upstreamFailures: Number(role.upstreamFailures) || 0, cooldownUntil: Number(role.blocks?.upstream_cooldown?.until) || 0, cooldownMs: 0 };
      }
      const had = (Number(role.upstreamFailures) || 0) > 0 || Boolean(role.blocks.upstream_cooldown);
      role.upstreamFailures = 0;
      delete role.blocks.upstream_cooldown;
      role.upstreamLastOutcomeAt = at;
      return { changed: had, upstreamFailures: 0, cooldownUntil: 0, cooldownMs: 0 };
    }
    if (!UPSTREAM_ERROR_RE.test(String(errorCode || ''))) {
      return { changed: false, ignored: true, upstreamFailures: Number(role.upstreamFailures) || 0, cooldownUntil: Number(role.blocks?.upstream_cooldown?.until) || 0, cooldownMs: 0 };
    }
    const fails = (Number(role.upstreamFailures) || 0) + 1;
    role.upstreamFailures = fails;
    role.upstreamLastOutcomeAt = at;
    role.upstreamLastFailureAt = Math.max(Number(role.upstreamLastFailureAt) || 0, at);
    let cooldownMs = 0;
    let cooldownUntil = 0;
    if (fails >= 2) {
      cooldownMs = Math.min(60 * 60_000, 15 * 60_000 * Math.pow(2, fails - 2));
      cooldownUntil = at + cooldownMs;
      const old = role.blocks.upstream_cooldown;
      role.blocks.upstream_cooldown = {
        reason: 'upstream_cooldown',
        dayKey: b.key,
        configSig: this._configSig(cfg, b.key, at),
        since: old?.since || at,
        until: cooldownUntil,
        blockedCount: (Number(old?.blockedCount) || 0) + 1,
        detail: `连续上游故障(${fails}次)有限冷却`,
        at,
      };
    }
    return { changed: true, upstreamFailures: fails, cooldownUntil, cooldownMs };
  }
  async settle({ roleId = '', runId = '', status = 'settled', requests = 0, costCny = 0, now = null, errorCode = '', model = '', upstreamOk = null } = {}) {
    const at = now === null || now === undefined ? this.now() : Number(now); const roleKey = String(roleId || '').trim(); const id = String(runId || '').trim();
    if (!roleKey || !id) return { ok: false, error: 'budget_invalid_request' };
    const finalStatus = ['settled', 'failed', 'unknown', 'released'].includes(status) ? status : 'settled';
    const cfg = this.getConfig() || {};
    try { return await withRoleLock(this.file, () => withFileLock(this.lockFile, async () => {
      const state = this._loadRaw(); const role = ensureRole(state, roleKey); let rec = null; for (const day of Object.values(role.days)) { if (day.records?.[id]) { rec = day.records[id]; break; } }
      if (!rec) return { ok: false, error: 'reservation_not_found' };
      if (rec.status !== 'reserved') return { ok: true, duplicate: true, reservation: { ...rec } };
      rec.status = finalStatus; rec.settledAt = at; rec.requests = Math.max(Math.max(0, Math.floor(finite(rec.requests))), Math.max(0, Math.floor(finite(requests)))); rec.costCny = Math.max(Math.max(0, finite(rec.costCny)), Math.max(0, finite(costCny))); rec.errorCode = String(errorCode || '').slice(0, 100); if (model) rec.model = String(model).slice(0, 100);
      let upstream = null;
      if (upstreamOk !== null && finalStatus !== 'released' && rec.upstreamOutcomeRecorded !== true) {
        const bounds = backgroundDayBounds(at, cfg);
        upstream = this._applyUpstreamOutcome(role, { ok: upstreamOk === true, errorCode, at, cfg, bounds, startedAt: Number(rec.startedAt) || 0 });
        if (!upstream.ignored) {
          rec.upstreamOutcomeRecorded = true;
          rec.upstreamOutcome = upstreamOk === true ? 'ok' : 'failed';
        }
      }
      this._write(state); return { ok: true, duplicate: false, reservation: { ...rec }, ...(upstream ? { upstream } : {}) };
    }, 8000)); } catch (err) { const code = String(err?.code || 'budget_state_error'); this.lastError = code; if (code === 'budget_state_write_failed') this.fatalError = code; return { ok: false, error: code }; }
  }
  async recordRequest({ roleId = '', runId = '', requests = 1, costCny = 0, now = null, model = '', at = null } = {}) {
    const roleKey = String(roleId || '').trim(); const id = String(runId || '').trim(); if (!roleKey || !id) return { ok: false, error: 'budget_invalid_request' };
    const stamp = now === null || now === undefined ? this.now() : Number(now);
    try { return await withRoleLock(this.file, () => withFileLock(this.lockFile, async () => {
      const state = this._loadRaw(); const role = ensureRole(state, roleKey); let rec = null; let day = null; for (const d of Object.values(role.days)) { if (d.records?.[id]) { rec = d.records[id]; day = d; break; } }
      if (!rec) return { ok: false, error: 'reservation_not_found' }; if (rec.status === 'released') return { ok: false, error: 'reservation_released' };
      rec.requests = Math.max(0, Math.floor(finite(rec.requests))) + Math.max(0, Math.floor(finite(requests))); rec.costCny = Math.max(0, finite(rec.costCny)) + Math.max(0, finite(costCny)); rec.lastRequestAt = stamp; if (model) rec.model = String(model).slice(0, 100); rec.requestLog = [...(Array.isArray(rec.requestLog) ? rec.requestLog : []), { at: stamp, requests: Math.max(0, Math.floor(finite(requests))), costCny: Math.max(0, finite(costCny)), model: String(model || '').slice(0, 100) }].slice(-50);
      this._write(state); return { ok: true, duplicate: false, reservation: { ...rec } };
    }, 8000)); } catch (err) { const code = String(err?.code || 'budget_state_error'); this.lastError = code; if (code === 'budget_state_write_failed') this.fatalError = code; return { ok: false, error: code }; }
  }
  async cancelBeforeCall({ roleId = '', runId = '', reason = 'cancelled_before_call', now = null } = {}) { return this.settle({ roleId, runId, status: 'released', requests: 0, costCny: 0, errorCode: reason, now }); }
  _findReservation(role, id) { for (const day of Object.values(role.days || {})) { if (day.records?.[id]) return { rec: day.records[id], day }; } return { rec: null, day: null }; }
  async noteContactAttempt({ roleId = '', runId = '', now = null, targetKey = '' } = {}) {
    const at = now === null || now === undefined ? this.now() : Number(now); const roleKey = String(roleId || '').trim(); const id = String(runId || '').trim(); if (!roleKey || !id) return { ok: false, error: 'budget_invalid_request' };
    try { return await withRoleLock(this.file, () => withFileLock(this.lockFile, async () => {
      const state = this._loadRaw(); const role = ensureRole(state, roleKey); const found = this._findReservation(role, id); if (!found.rec) return { ok: false, error: 'reservation_not_found' }; if (found.rec.status === 'released') return { ok: false, error: 'reservation_released' };
      const rec = found.rec; const day = found.day; if (day.contactIds[id]) return { ok: true, duplicate: true, contactAttempts: day.contactAttempts };
      if (quietHoursAt(at, this.getConfig() || {})) { const out = this._deny(role, 'quiet_hours', at, {}); this._write(state); return out; }
      day.contactIds[id] = { at, targetKey: String(targetKey || '').slice(0, 100) }; day.contactAttempts += 1; rec.contactAttempted = true; rec.attemptAt = at; if (targetKey) rec.targetKey = String(targetKey).slice(0, 100);
      this._write(state); return { ok: true, duplicate: false, contactAttempts: day.contactAttempts };
    }, 8000)); } catch (err) { const code = String(err?.code || 'budget_state_error'); this.lastError = code; if (code === 'budget_state_write_failed') this.fatalError = code; return { ok: false, error: code }; }
  }
  async confirmOutbound({ roleId = '', runId = '', now = null, receiptId = '' } = {}) {
    const at = now === null || now === undefined ? this.now() : Number(now); const roleKey = String(roleId || '').trim(); const id = String(runId || '').trim(); if (!roleKey || !id) return { ok: false, error: 'budget_invalid_request' };
    try { return await withRoleLock(this.file, () => withFileLock(this.lockFile, async () => {
      const state = this._loadRaw(); const role = ensureRole(state, roleKey); const found = this._findReservation(role, id); if (!found.rec) return { ok: false, error: 'reservation_not_found' }; if (found.rec.status === 'released') return { ok: false, error: 'reservation_released' };
      const rec = found.rec; const day = found.day; if (day.outboundIds[id]) return { ok: true, duplicate: true, outboundConfirmed: day.outboundConfirmed };
      day.outboundIds[id] = { at, receiptId: String(receiptId || '').slice(0, 120) }; day.outboundConfirmed += 1; rec.outboundConfirmedAt = at; if (receiptId) rec.receiptId = String(receiptId).slice(0, 120);
      this._write(state); return { ok: true, duplicate: false, outboundConfirmed: day.outboundConfirmed };
    }, 8000)); } catch (err) { const code = String(err?.code || 'budget_state_error'); this.lastError = code; if (code === 'budget_state_write_failed') this.fatalError = code; return { ok: false, error: code }; }
  }
  status({ roleId = '', now = null } = {}) {
    const at = now === null || now === undefined ? this.now() : Number(now); const roleKey = String(roleId || '').trim(); const cfg = this.getConfig() || {}; const bounds = backgroundDayBounds(at, cfg); const limits = freeBudgetLimits(cfg, at);
    let state; try { state = this._loadRaw(); } catch (err) { return { ok: false, paused: true, lastError: String(err?.code || 'budget_state_error'), reason: String(err?.code || 'budget_state_error'), counts: null, limits, blocks: [], nextEligibleAt: null }; }
    const role = roleKey ? ensureRole(state, roleKey) : null; if (!role) return { ok: true, paused: false, lastError: '', counts: countsOf({ days: {} }, ensureDay({ days: {} }, bounds.key), at, this._lease(cfg)), limits, blocks: [], nextEligibleAt: null };
    const day = ensureDay(role, bounds.key); const counts = countsOf(role, day, at, this._lease(cfg)); const blocks = Object.values(role.blocks || {}).filter((b) => !b.until || b.until > at).sort((a, b) => (b.at || 0) - (a.at || 0)); const next = blocks.map((b) => b.until).filter(Boolean).sort((a, b) => a - b)[0] || null;
    return { ok: true, paused: role.paused === true || Boolean(this.fatalError), lastError: role.lastError || this.fatalError || this.lastError || '', dayKey: bounds.key, counts: { ...counts, freeTurns: counts.freeTurns, contactAttempts: counts.contactAttempts, outboundConfirmed: counts.outboundConfirmed, noProjectExplorations: counts.noProjectTries }, limits, blocks, nextEligibleAt: next };
  }
  async recordUpstreamOutcome({ roleId = '', ok = true, errorCode = '', now = null, runId = '' } = {}) {
    const at = now === null || now === undefined ? this.now() : Number(now);
    const roleKey = String(roleId || '').trim();
    const id = String(runId || '').trim();
    if (!roleKey) return { ok: false, error: 'budget_invalid_request' };
    const cfg = this.getConfig() || {};
    try {
      return await withRoleLock(this.file, () => withFileLock(this.lockFile, async () => {
        const state = this._loadRaw();
        const role = ensureRole(state, roleKey);
        const bounds = backgroundDayBounds(at, cfg);
        let startedAt = 0;
        let rec = null;
        if (id) {
          const found = this._findReservation(role, id);
          rec = found.rec;
          if (!rec || rec.status === 'released' || rec.upstreamOutcomeRecorded === true) {
            return { ok: true, duplicate: Boolean(rec && rec.upstreamOutcomeRecorded === true), ignored: true, upstreamFailures: Number(role.upstreamFailures) || 0, cooldownUntil: Number(role.blocks?.upstream_cooldown?.until) || 0, cooldownMs: 0 };
          }
          startedAt = Number(rec.startedAt) || 0;
        }
        const res = this._applyUpstreamOutcome(role, { ok: ok === true, errorCode, at, cfg, bounds, startedAt });
        if (rec && !res.ignored) {
          rec.upstreamOutcomeRecorded = true;
          rec.upstreamOutcome = ok === true ? 'ok' : 'failed';
        }
        if (res.changed || (rec && !res.ignored)) this._write(state);
        return { ok: true, duplicate: false, ignored: Boolean(res.ignored), upstreamFailures: res.upstreamFailures, cooldownUntil: res.cooldownUntil, cooldownMs: res.cooldownMs };
      }, 8000));
    } catch (err) {
      const code = String(err?.code || 'budget_state_error');
      this.lastError = code;
      if (code === 'budget_state_write_failed') this.fatalError = code;
      return { ok: false, error: code };
    }
  }
  async recover({ roleId = '', now = null } = {}) {
    const at = now === null || now === undefined ? this.now() : Number(now); const roleKey = String(roleId || '').trim(); const cfg = this.getConfig() || {};
    try { return await withRoleLock(this.file, () => withFileLock(this.lockFile, async () => { const state = this._loadRaw(); const roleKeyUse = roleKey || Object.keys(state.roles)[0]; if (!roleKeyUse) return { ok: true, recovered: 0 }; const role = ensureRole(state, roleKeyUse); const changed = recoverExpired(role, at, this._lease(cfg)); if (changed) this._write(state); return { ok: true, recovered: changed ? 1 : 0 }; }, 8000)); } catch (err) { return { ok: false, error: String(err?.code || 'budget_state_error') }; }
  }
}

function errorMessage(code) {
  if (code === 'budget_state_unreadable') return '预算账本无法读取，后台已暂停';
  if (code === 'budget_state_invalid') return '预算账本格式无效，后台已暂停';
  if (code === 'budget_state_write_failed') return '预算账本无法写入，后台已暂停';
  if (code === 'budget_lock_timeout') return '预算账本锁超时，后台暂不派发';
  return '预算账本异常，后台暂不派发';
}

const INSTANCES = new Map();
export function backgroundBudgetFor({ stateDir = '', filePath = '', ...opts } = {}) {
  const file = filePath || path.join(stateDir || path.join(process.cwd(), 'data', 'state'), 'background-budget.json'); const key = path.resolve(file);
  let inst = INSTANCES.get(key); if (!inst) { inst = new BackgroundBudget({ filePath: file, ...opts }); INSTANCES.set(key, inst); } else { for (const [k, v] of Object.entries(opts)) if (typeof v === 'function' || v !== undefined) inst[k] = v; }
  return inst;
}
export function resetBackgroundBudgetInstances() { INSTANCES.clear(); }
