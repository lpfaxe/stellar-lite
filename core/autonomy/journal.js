import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteJson } from '../config.js';
import { localDayKey } from './store.js';
import { buildAutonomyMetrics } from './metrics.js';

const DAY = 24 * 3600_000;
const WAIT_DECISIONS = new Set(['wait', 'rest', 'shadow', 'skip']);
const safeWord = (v, fallback = '', max = 80) => { const s = String(v ?? '').trim(); return /^[a-zA-Z0-9_.:-]{1,80}$/.test(s) ? s.slice(0, max) : fallback; };
const safeReason = (v) => { const s = String(v ?? '').replace(/https?:\/\/[^\s]+/gi, '[链接]').replace(/[\r\n\t]+/g, ' ').replace(/[\u0000-\u001f]/g, '').trim(); return s.slice(0, 180); };
const safeCount = (v) => Math.max(0, Math.min(1_000_000, Math.round(Number(v) || 0)));
const safeMs = (v) => Math.max(0, Math.min(30 * DAY, Math.round(Number(v) || 0)));
// nextEligibleAt is an absolute epoch, unlike durationMs. Old persisted 30-day
// clamp sentinels are not an actual 1970 appointment in modern-era records.
const safeEpochMs = (v, at) => {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0 || n > 8.64e15 || (n === 30 * DAY && at >= 1e12)) return 0;
  return Math.round(n);
};
const safeMoney = (v) => Math.max(0, Math.min(100_000, Number(v) || 0));
function normalizeRefs(v) { return Array.isArray(v) ? [...new Set(v.map((x) => safeWord(x, '', 100)).filter(Boolean))].slice(0, 12) : []; }
function normalizeSocialSeedMeta(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const filteredReasons = {};
  if (raw.filteredReasons && typeof raw.filteredReasons === 'object' && !Array.isArray(raw.filteredReasons)) {
    for (const [k, v] of Object.entries(raw.filteredReasons)) {
      const key = safeWord(k, '', 40);
      if (key) filteredReasons[key] = safeCount(v);
    }
  }
  return {
    candidateCount: safeCount(raw.candidateCount),
    acceptedCount: safeCount(raw.acceptedCount),
    filteredReasons,
    selected: raw.selected === true,
  };
}
function normalizeEvent(input = {}, fallbackRole = '', now = Date.now()) {
  const at = Number.isFinite(Number(input.at)) ? Number(input.at) : now;
  const out = {
    at, firstAt: Number.isFinite(Number(input.firstAt)) ? Number(input.firstAt) : at, count: Math.max(1, safeCount(input.count || 1)),
    role: safeWord(input.role, safeWord(fallbackRole, 'unknown', 40), 40),
    turnId: safeWord(input.turnId, '', 100),
    mode: safeWord(input.mode, 'free', 40), trigger: safeWord(input.trigger, '', 40),
    projectId: safeWord(input.projectId, '', 80),
    decision: safeWord(input.decision, 'unknown', 40), reason: safeReason(input.reason),
    outcome: input.outcome === undefined || input.outcome === null ? '' : safeWord(input.outcome, '', 40),
    nextEligibleAt: safeEpochMs(input.nextEligibleAt, at),
    modelCalls: safeCount(input.modelCalls), costCny: Number(safeMoney(input.costCny).toFixed(6)), durationMs: safeMs(input.durationMs),
    evidenceRefs: normalizeRefs(input.evidenceRefs),
  };
  const socialSeedMeta = normalizeSocialSeedMeta(input.socialSeedMeta);
  if (socialSeedMeta) out.socialSeedMeta = socialSeedMeta;
  return out;
}
function waitFingerprint(e) { return [e.mode, e.trigger, e.projectId, e.decision, e.reason, e.nextEligibleAt].join('|'); }

// 只记结构化决策摘要：无正文、URL 参数、凭据或推理；逐实例保存在各自 stateDir。
export class AutonomyJournal {
  constructor({ stateDir = '', file = '', role = '', now = () => Date.now(), maxEntries = 1000, maxAgeMs = 7 * DAY, aggregateWindowMs = 60_000 } = {}) {
    if (!stateDir && !file) throw new Error('AutonomyJournal 需要 stateDir');
    this.file = file || path.join(stateDir, 'autonomy-decisions.json');
    this.role = String(role || ''); this.now = typeof now === 'function' ? now : () => Number(now);
    this.maxEntries = Math.max(1, Number(maxEntries) || 1000); this.maxAgeMs = Math.max(60_000, Number(maxAgeMs) || 7 * DAY);
    this.aggregateWindowMs = Math.max(0, Number(aggregateWindowMs) || 0);
    this.entries = []; this._loaded = false; this._lastPersistedAt = 0;
  }
  _load() {
    if (this._loaded) return; this._loaded = true;
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      if (Array.isArray(raw?.entries)) this.entries = raw.entries.map((e) => normalizeEvent(e, this.role, this.now()));
    } catch { this.entries = []; }
  }
  _save(now) {
    this.entries = this.entries.filter((e) => now - Number(e.at || 0) <= this.maxAgeMs).slice(-this.maxEntries);
    atomicWriteJson(this.file, { version: 1, role: this.role, entries: this.entries });
    this._lastPersistedAt = now;
  }
  append(input = {}) {
    const now = Number.isFinite(Number(input.at)) ? Number(input.at) : this.now(); this._load();
    const role = safeWord(input.role, safeWord(this.role, 'unknown', 40), 40);
    // 结算只更新派发记录；重复回调不重复记账。
    if (input.turnId && input.outcome !== undefined) {
      const hit = [...this.entries].reverse().find((e) => e.decision === 'dispatched' && e.turnId === safeWord(input.turnId, '', 100));
      if (hit) {
        const p = normalizeEvent({ ...hit, ...input, role: hit.role || role }, role, now);
        Object.assign(hit, { outcome: p.outcome, reason: p.reason || hit.reason, modelCalls: p.modelCalls, costCny: p.costCny, durationMs: p.durationMs, evidenceRefs: p.evidenceRefs.length ? p.evidenceRefs : hit.evidenceRefs, at: now });
        this._save(now); return { ...hit, evidenceRefs: [...hit.evidenceRefs], updated: true };
      }
    }
    const ev = normalizeEvent({ ...input, at: now, role }, role, now);
    const last = this.entries[this.entries.length - 1];
    if (last && WAIT_DECISIONS.has(ev.decision) && WAIT_DECISIONS.has(last.decision) && !last.outcome && waitFingerprint(last) === waitFingerprint(ev)) {
      last.count = safeCount((Number(last.count) || 1) + 1); last.at = now; last.firstAt = Number(last.firstAt) || now;
      if (now - this._lastPersistedAt >= this.aggregateWindowMs) this._save(now);
      return { ...last, evidenceRefs: [...last.evidenceRefs] };
    }
    this.entries.push(ev); this._save(now); return { ...ev, evidenceRefs: [...ev.evidenceRefs] };
  }
  get(turnId) { this._load(); const key = safeWord(turnId, '', 100); return this.entries.find((e) => e.turnId === key) || null; }
  list({ limit = 50 } = {}) { this._load(); const now = this.now(); return this.entries.filter((e) => now - e.at <= this.maxAgeMs).slice(-Math.max(1, Math.min(1000, Number(limit) || 50))).reverse().map((e) => ({ ...e, evidenceRefs: [...e.evidenceRefs] })); }
  summary({ now = this.now() } = {}) {
    this._load(); const at = Number(now) || this.now(); const valid = this.entries.filter((e) => at - e.at <= this.maxAgeMs);
    const day = localDayKey(at);
    const today = valid.filter((e) => localDayKey(e.at) === day);
    const dispatched = valid.filter((e) => e.decision === 'dispatched');
    const todayDispatched = today.filter((e) => e.decision === 'dispatched');
    const lastProgress = [...valid].reverse().find((e) => e.outcome === 'progress') || null;
    const lastDispatch = dispatched[dispatched.length - 1] || null;
    const latest = valid[valid.length - 1] || null;
    const copy = (e) => e ? { ...e, evidenceRefs: [...e.evidenceRefs] } : null;
    return {
      ok: true, role: safeWord(this.role, 'unknown', 40), generatedAt: at,
      latest: copy(latest), lastProgress: copy(lastProgress), lastDispatch: copy(lastDispatch),
      pending: dispatched.filter((e) => !e.outcome).length,
      today: { dispatched: todayDispatched.length, modelCalls: todayDispatched.reduce((n, e) => n + e.modelCalls, 0), costCny: Number(todayDispatched.reduce((n, e) => n + e.costCny, 0).toFixed(6)), progress: today.filter((e) => e.outcome === 'progress').length },
      recent: valid.slice(-30).reverse().map(copy),
      metrics: buildAutonomyMetrics(valid, { now: at, windowDays: 7, role: this.role || valid[0]?.role || '' }),
    };
  }
}
