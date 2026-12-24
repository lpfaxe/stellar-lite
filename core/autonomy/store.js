import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteJson } from '../config.js';
import { DEFAULT_SOCIAL_CONFIG, normalizeSocialConfig } from '../life/social-need.js';

export const DEFAULT_AUTONOMY_CONFIG = Object.freeze({
  enabled: false,
  mode: 'free',
  dryRun: true,
  maxPerPersonPerDay: 5,
  maxTotalPerDay: 5,
  idleMinutes: 90,
  quietHours: ['23:30', '08:30'],
  tickMinutes: 15,
  maxIdleTickMinutes: 120,
  minConfidence: 0.6,
  minGapMinutes: 120,
  maxTargets: 8,
  social: DEFAULT_SOCIAL_CONFIG,
});

function boolOr(value, fallback) { return typeof value === 'boolean' ? value : fallback; }
function clampInt(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}
function clampNum(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}
function normalizeQuietHours(raw) {
  if (Array.isArray(raw) && raw.length === 2) return [String(raw[0] || ''), String(raw[1] || '')];
  if (typeof raw === 'string') {
    const parts = raw.split('-');
    if (parts.length === 2) return [parts[0].trim(), parts[1].trim()];
  }
  return [...DEFAULT_AUTONOMY_CONFIG.quietHours];
}

export function normalizeAutonomyConfig(raw = {}) {
  const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  return {
    enabled: boolOr(source.enabled, DEFAULT_AUTONOMY_CONFIG.enabled),
    mode: source.mode === 'contact' ? 'contact' : 'free',
    dryRun: boolOr(source.dryRun, DEFAULT_AUTONOMY_CONFIG.dryRun),
    maxPerPersonPerDay: clampInt(source.maxPerPersonPerDay, DEFAULT_AUTONOMY_CONFIG.maxPerPersonPerDay, 1, 50),
    maxTotalPerDay: clampInt(source.maxTotalPerDay, DEFAULT_AUTONOMY_CONFIG.maxTotalPerDay, 1, 50),
    idleMinutes: clampInt(source.idleMinutes, DEFAULT_AUTONOMY_CONFIG.idleMinutes, 0, 1440),
    quietHours: normalizeQuietHours(source.quietHours),
    tickMinutes: clampInt(source.tickMinutes, DEFAULT_AUTONOMY_CONFIG.tickMinutes, 1, 120),
    maxIdleTickMinutes: clampInt(source.maxIdleTickMinutes, DEFAULT_AUTONOMY_CONFIG.maxIdleTickMinutes, 1, 240),
    minConfidence: clampNum(source.minConfidence, DEFAULT_AUTONOMY_CONFIG.minConfidence, 0, 1),
    minGapMinutes: clampInt(source.minGapMinutes, DEFAULT_AUTONOMY_CONFIG.minGapMinutes, 0, 1440),
    maxTargets: clampInt(source.maxTargets, DEFAULT_AUTONOMY_CONFIG.maxTargets, 1, 20),
    social: normalizeSocialConfig(source.social),
  };
}

export function localDayKey(now = Date.now()) {
  const d = new Date(now);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return y + '-' + m + '-' + day;
}

function parseClock(value) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(value || '').trim());
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h < 0 || h > 23 || min < 0 || min > 59) return null;
  return h * 60 + min;
}

export function inQuietHours(now = Date.now(), quietHours = DEFAULT_AUTONOMY_CONFIG.quietHours) {
  const d = new Date(now);
  const minute = d.getHours() * 60 + d.getMinutes();
  const list = Array.isArray(quietHours) ? quietHours : [];
  const pairs = Array.isArray(list[0]) ? list : [list];
  for (const pair of pairs) {
    if (!Array.isArray(pair) || pair.length < 2) continue;
    const start = parseClock(pair[0]);
    const end = parseClock(pair[1]);
    if (start === null || end === null || start === end) continue;
    if (start < end) {
      if (minute >= start && minute < end) return true;
    } else if (minute >= start || minute < end) {
      return true;
    }
  }
  return false;
}

export class AutonomyStore {
  constructor({ stateDir = '', file = '' } = {}) {
    this.file = file || path.join(stateDir, 'autonomy.json');
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
  }
  load() {
    const today = localDayKey();
    if (!fs.existsSync(this.file)) return { version: 1, day: today, counts: {}, total: 0, lastRunAt: 0, lastAction: null, idleStreak: 0, history: [], nextFreeAt: 0, pendingFree: null };
    try {
      const d = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      return {
        version: 1,
        day: String(d?.day || today),
        counts: d?.counts && typeof d.counts === 'object' ? d.counts : {},
        total: Number(d?.total) || 0,
        lastRunAt: Number(d?.lastRunAt) || 0,
        lastAction: d?.lastAction || null,
        idleStreak: Math.max(0, Math.min(12, Math.round(Number(d?.idleStreak) || 0))),
        history: Array.isArray(d?.history) ? d.history.slice(-200) : [],
        nextFreeAt: Math.max(0, Number(d?.nextFreeAt) || 0),
        pendingFree: d?.pendingFree && typeof d.pendingFree === 'object' && d.pendingFree.turnId ? { turnId: String(d.pendingFree.turnId), at: Number(d.pendingFree.at) || 0, projectId: /^[a-zA-Z0-9_.:-]{1,80}$/.test(String(d.pendingFree.projectId || '')) ? String(d.pendingFree.projectId) : '' } : null,
      };
    } catch {
      return { version: 1, day: today, counts: {}, total: 0, lastRunAt: 0, lastAction: null, idleStreak: 0, history: [], nextFreeAt: 0, pendingFree: null };
    }
  }
  save(data) { atomicWriteJson(this.file, data); }
  roll(now = Date.now()) {
    const data = this.load();
    const day = localDayKey(now);
    if (data.day !== day) {
      data.day = day;
      data.counts = {};
      data.total = 0;
      data.lastAction = null;
    }
    return data;
  }
  idleStreak() {
    return Math.max(0, Math.min(12, Math.round(Number(this.load().idleStreak) || 0)));
  }
  pendingFree() { return this.load().pendingFree || null; }
  nextFreeAt() { return Number(this.load().nextFreeAt) || 0; }
  markFreeDispatched({ turnId = '', now = Date.now(), nextAt = 0, projectId = '' } = {}) {
    const data = this.roll(now);
    data.pendingFree = { turnId: String(turnId || ''), at: Number(now) || Date.now(), projectId: /^[a-zA-Z0-9_.:-]{1,80}$/.test(String(projectId || '')) ? String(projectId) : '' };
    if (Number(nextAt) > 0) data.nextFreeAt = Number(nextAt);
    data.lastDispatchAt = now;
    this.save(data);
    return { turnId: data.pendingFree.turnId, at: data.pendingFree.at, projectId: data.pendingFree.projectId, nextFreeAt: data.nextFreeAt };
  }
  setNextFreeAt(at = 0) {
    const data = this.load(); data.nextFreeAt = Math.max(0, Number(at) || 0); this.save(data); return data.nextFreeAt;
  }
  noteFreeResult({ acted = false, now = Date.now(), turnId = '', clearPending = true } = {}) {
    const data = this.roll(now);
    const pending = data.pendingFree;
    if (turnId && pending && pending.turnId !== String(turnId)) return { idleStreak: data.idleStreak, acted: Boolean(acted), lastFreeAt: Number(data.lastFreeAt) || 0, duplicate: true };
    const prev = Math.max(0, Math.min(12, Math.round(Number(data.idleStreak) || 0)));
    data.idleStreak = acted ? 0 : Math.min(12, prev + 1);
    data.lastFreeAt = now;
    if (clearPending && (!turnId || (pending && pending.turnId === String(turnId)))) data.pendingFree = null;
    this.save(data);
    return { idleStreak: data.idleStreak, acted: Boolean(acted), lastFreeAt: now, nextFreeAt: Number(data.nextFreeAt) || 0 };
  }
  canInitiate(targetKey, { maxPerPersonPerDay = 5, maxTotalPerDay = 5, now = Date.now() } = {}) {
    const data = this.roll(now);
    const key = String(targetKey || '');
    const person = Number(data.counts[key]) || 0;
    if (person >= maxPerPersonPerDay) return { allowed: false, reason: 'person_daily_cap', count: person, total: data.total };
    if (Number(data.total) >= maxTotalPerDay) return { allowed: false, reason: 'total_daily_cap', count: person, total: data.total };
    return { allowed: true, count: person, total: data.total };
  }
  record({ targetKey = '', thought = '', intent = '', seed = '', confidence = 0, urgency = 0, status = 'skipped', reason = '', count = false, source = '', now = Date.now() } = {}) {
    const data = this.roll(now);
    if (count) {
      data.counts[targetKey] = (Number(data.counts[targetKey]) || 0) + 1;
      data.total = (Number(data.total) || 0) + 1;
    }
    const entry = {
      at: new Date(now).toISOString(),
      targetKey,
      thought: String(thought || '').slice(0, 500),
      intent: String(intent || '').slice(0, 40),
      seed: String(seed || '').slice(0, 500),
      confidence: Number(confidence) || 0,
      urgency: Number(urgency) || 0,
      status,
      reason: String(reason || '').slice(0, 300),
    };
    if (source) entry.source = String(source).slice(0, 40);
    data.lastRunAt = now;
    data.lastAction = entry;
    data.history.push(entry);
    if (data.history.length > 200) data.history = data.history.slice(-200);
    this.save(data);
    return entry;
  }
  status(now = Date.now()) {
    const data = this.roll(now);
    return {
      day: data.day,
      counts: { ...data.counts },
      total: Number(data.total) || 0,
      idleStreak: Math.max(0, Math.min(12, Math.round(Number(data.idleStreak) || 0))),
      lastFreeAt: Number(data.lastFreeAt) || 0,
      nextFreeAt: Number(data.nextFreeAt) || 0,
      pendingFree: data.pendingFree ? { ...data.pendingFree } : null,
      lastRunAt: data.lastRunAt,
      lastAction: data.lastAction,
      lastEnqueuedAt: (() => {
        const hit = [...data.history].reverse().find((h) => h && h.status === 'enqueued');
        return hit ? (Number(new Date(hit.at)) || 0) : 0;
      })(),
      history: data.history.slice(-20),
    };
  }
}
