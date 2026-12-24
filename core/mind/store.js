import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteJson } from '../config.js';
import { normalizeAffect, AFFECT_DEFAULTS } from './affect.js';
import { normalizeSelf, DEFAULT_SELF } from './self-model.js';
import { normalizeHabit } from './habit.js';

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, Number(value) || 0));
}

function cleanStrList(raw, maxItems, maxChars) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    const s = String(item ?? '').replace(/\s+/g, ' ').trim().slice(0, maxChars);
    if (!s || seen.has(s)) continue;
    seen.add(s);
    out.push(s);
    if (out.length >= maxItems) break;
  }
  return out;
}

function localDayStr(now = Date.now()) {
  const d = new Date(now);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

export function normalizeReflection(raw = {}) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const srcKind = String(source.source || '').trim().slice(0, 20);
  return {
    id: String(source.id || '').trim().slice(0, 60),
    day: String(source.day || '').trim().slice(0, 10),
    at: Number(source.at) || 0,
    source: ['dream', 'manual', 'rollback', 'auto'].includes(srcKind) ? srcKind : 'auto',
    moodTone: String(source.moodTone || '').replace(/\s+/g, ' ').trim().slice(0, 80),
    styleDrift: String(source.styleDrift || '').replace(/\s+/g, ' ').trim().slice(0, 180),
    recentFocus: cleanStrList(source.recentFocus, 4, 80),
    openThreads: cleanStrList(source.openThreads, 3, 120),
    wishes: cleanStrList(source.wishes, 3, 140),
    deltaNote: String(source.deltaNote || '').replace(/\s+/g, ' ').trim().slice(0, 160),
  };
}

export function normalizeSchema(raw = {}) {
  const source = raw && typeof raw === 'object' ? raw : {};
  return {
    label: String(source.label || '').slice(0, 80),
    strength: clamp(source.strength ?? 0.3, 0, 1),
    valence: clamp(source.valence ?? 0, -1, 1),
    confidence: clamp(source.confidence ?? 0.5, 0, 1),
    evidence: Math.max(0, Number(source.evidence) || 0),
    lastAt: Number(source.lastAt) || 0,
  };
}

export function decaySchema(schema, now = Date.now(), { halfLifeDays = 14 } = {}) {
  const x = normalizeSchema(schema);
  const dt = Math.max(0, now - (x.lastAt || now));
  const factor = Math.pow(0.5, dt / Math.max(1, halfLifeDays * 86_400_000));
  return { ...x, strength: clamp(0.1 + (x.strength - 0.1) * factor, 0, 1) };
}

export function normalizeIntention(raw = {}) {
  const source = raw && typeof raw === 'object' ? raw : {};
  return {
    id: String(source.id || ('it-' + Math.random().toString(36).slice(2, 10))),
    goal: String(source.goal || '').slice(0, 300),
    need: String(source.need || '').slice(0, 40),
    targetKey: String(source.targetKey || '').slice(0, 80),
    status: String(source.status || 'open').slice(0, 20),
    priority: clamp(source.priority ?? 0.5, 0, 1),
    evidence: Array.isArray(source.evidence) ? source.evidence.map(String).slice(0, 8) : [],
    createdAt: Number(source.createdAt) || Date.now(),
    expiresAt: Number(source.expiresAt) || 0,
  };
}

export function defaultMindState(now = Date.now(), { selfName = '' } = {}) {
  return {
    version: 1,
    affect: { ...AFFECT_DEFAULTS, updatedAt: now },
    self: { ...normalizeSelf({}, { selfName }), updatedAt: now },
    schemas: [],
    habits: {},
    intentions: [],
    appraisals: [],
    lastRumination: '',
    lastRuminationAt: 0,
    reflection: null,
    reflectionHistory: [],
    updatedAt: now,
  };
}

export class MindStore {
  constructor({ stateDir = '', file = '', getSelfName = null, selfName = '' } = {}) {
    this.file = file || path.join(stateDir, 'mind.json');
    this.getSelfName = typeof getSelfName === 'function' ? getSelfName : null;
    this.fixedSelfName = String(selfName || '').trim();
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
  }

  _selfName() {
    const dyn = this.getSelfName ? String(this.getSelfName() || '').trim() : '';
    return dyn || this.fixedSelfName;
  }

  load() {
    const selfName = this._selfName();
    if (!fs.existsSync(this.file)) return defaultMindState(Date.now(), { selfName });
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      const base = defaultMindState(Date.now(), { selfName });
      const habits = {};
      for (const [k, v] of Object.entries(raw?.habits && typeof raw.habits === 'object' ? raw.habits : {})) {
        habits[k] = normalizeHabit(v);
      }
      return {
        version: 1,
        affect: normalizeAffect(raw?.affect),
        self: normalizeSelf(raw?.self, { selfName }),
        schemas: Array.isArray(raw?.schemas) ? raw.schemas.map(normalizeSchema).filter((x) => x.label) : [],
        habits,
        intentions: Array.isArray(raw?.intentions) ? raw.intentions.map(normalizeIntention).filter((x) => x.goal) : [],
        appraisals: Array.isArray(raw?.appraisals) ? raw.appraisals.slice(-100) : [],
        lastRumination: String(raw?.lastRumination || '').slice(0, 600),
        lastRuminationAt: Number(raw?.lastRuminationAt) || 0,
        reflection: raw?.reflection && typeof raw.reflection === 'object' ? normalizeReflection(raw.reflection) : null,
        reflectionHistory: Array.isArray(raw?.reflectionHistory)
          ? raw.reflectionHistory.map((x) => normalizeReflection(x)).filter((x) => x.id).slice(-30)
          : [],
        updatedAt: Number(raw?.updatedAt) || base.updatedAt,
      };
    } catch {
      return defaultMindState(Date.now(), { selfName });
    }
  }

  save(state) {
    const s = state && typeof state === 'object' ? state : defaultMindState(Date.now(), { selfName: this._selfName() });
    atomicWriteJson(this.file, { ...s, updatedAt: Date.now() });
  }

  update(mutator) {
    const state = this.load();
    const next = mutator(state) || state;
    this.save(next);
    return next;
  }

  snapshot() {
    return this.load();
  }

  upsertSchema(label, { delta = 0.1, valence = 0, evidence = 1, now = Date.now() } = {}) {
    const clean = String(label || '').trim().slice(0, 80);
    if (!clean) return null;
    return this.update((state) => {
      let item = state.schemas.find((x) => x.label === clean);
      if (!item) {
        item = normalizeSchema({ label: clean, strength: 0.3, valence, evidence: 0, lastAt: now });
        state.schemas.push(item);
      }
      item.strength = clamp(item.strength + Number(delta), 0, 1);
      item.valence = clamp(item.valence * 0.7 + Number(valence) * 0.3, -1, 1);
      item.evidence += Math.max(1, Number(evidence) || 1);
      item.confidence = clamp(0.4 + item.evidence * 0.05, 0, 1);
      item.lastAt = now;
      state.schemas = state.schemas.sort((a, b) => b.strength - a.strength).slice(0, 50);
      return state;
    });
  }

  upsertHabit(behavior, patch = {}) {
    const key = String(behavior || '').trim().slice(0, 80);
    if (!key) return null;
    return this.update((state) => {
      state.habits[key] = normalizeHabit({ ...(state.habits[key] || {}), ...patch });
      return state;
    });
  }

  addIntention(intention) {
    return this.update((state) => {
      state.intentions.push(normalizeIntention(intention));
      state.intentions = state.intentions.slice(-100);
      return state;
    });
  }

  pruneIntentions(now = Date.now()) {
    return this.update((state) => {
      state.intentions = state.intentions.filter((it) => it.status === 'open' && (!it.expiresAt || it.expiresAt > now)).slice(-100);
      return state;
    });
  }

  saveReflection(entry = {}, { now = Date.now() } = {}) {
    const at = Number(entry.at) || now;
    const day = String(entry.day || localDayStr(at)).slice(0, 10);
    const id = String(entry.id || `ref-${day}-${Math.random().toString(36).slice(2, 6)}`);
    const next = normalizeReflection({ ...entry, id, day, at });
    this.update((state) => {
      state.reflection = next;
      state.reflectionHistory = [...(state.reflectionHistory || []), next].slice(-30);
      return state;
    });
    return next;
  }

  rollbackReflection(id, { now = Date.now() } = {}) {
    const want = String(id || '').trim();
    if (!want) throw new Error('回滚需要指定快照 id');
    const day = localDayStr(now);
    if (want === '__reset__') {
      const marker = normalizeReflection({
        id: `ref-reset-${day}-${Math.random().toString(36).slice(2, 6)}`,
        day,
        at: now,
        source: 'rollback',
        moodTone: '',
        styleDrift: '',
        recentFocus: [],
        openThreads: [],
        wishes: [],
        deltaNote: '已手动清空动态演化层，回归核心底色',
      });
      this.update((state) => {
        state.reflection = null;
        state.reflectionHistory = [...(state.reflectionHistory || []), marker].slice(-30);
        return state;
      });
      return { ok: true, reset: true, reflection: null, marker };
    }
    const current = this.load();
    const target = (current.reflectionHistory || []).find((x) => x.id === want);
    if (!target) throw new Error('未找到对应的演化快照：' + want);
    const restored = normalizeReflection({
      ...target,
      id: `ref-rb-${day}-${Math.random().toString(36).slice(2, 6)}`,
      at: now,
      source: 'rollback',
      deltaNote: `回滚到 ${target.day || target.id} 的状态`,
    });
    this.update((state) => {
      state.reflection = restored;
      state.reflectionHistory = [...(state.reflectionHistory || []), restored].slice(-30);
      return state;
    });
    return { ok: true, restored: true, reflection: restored };
  }
}
