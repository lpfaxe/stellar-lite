import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { revisionOfEntry, NOTES_MAX_REFS } from './store.js';
import { normalizeSourceRefs } from '../life/work-cards.js';
import { estimateTokens } from '../brain/context-assembler.js';

import { addRetrieval, normalizeMetrics } from './retrieval-metrics.js';

function metricsFile(root){return path.join(root,'organizer','tool-metrics.json')}
function toolMetrics(root){return normalizeMetrics(readJson(metricsFile(root),{}))}
export function recordNotesMetric(root,action,count,chars){
  // Search must not instantiate the recovery-capable organizer just to count a call.
  try {atomicJson(metricsFile(root),addRetrieval(toolMetrics(root),action,count,chars))}
  catch { /* A broken counter must not disable note search. */ }
}
const DAY = 86400000;
const PROTECTED_KINDS = new Set(['identity', 'relation', 'relations', 'correction', 'todo', 'project', 'unfinished']);
const REWRITABLE_KINDS = new Set(['note', 'general', 'journal', 'idea', 'observation', 'preference', 'fact', 'research', 'draft', 'reference']);
const ORIGIN_NAMES = ['self', 'user', 'external', 'unknown'];
const NOTES_PLAN_TTL_MS = 24 * 60 * 60 * 1000;
const NOTE_ID_RE = /^cn-[0-9]{8}-[0-9]{6}-[a-z0-9]{4}$/;
const ARCHIVE_ID_RE = /^ar-[a-z0-9]+-[a-f0-9]{8}$/;
const HASH_RE = /^[a-f0-9]{64}$/;

function clampInt(value, fallback, min, max) {
  const n = Math.floor(Number(value));
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function normalizeOptions(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  return {
    enabled: r.enabled === true,
    applyEnabled: r.applyEnabled === true,
    maxGroupsPerWeek: clampInt(r.maxGroupsPerWeek, 5, 1, 5),
    staleDays: clampInt(r.staleDays, 90, 1, 3650),
    summaryLimit: clampInt(r.summaryLimit, 3, 1, 3),
    summaryMaxChars: clampInt(r.summaryMaxChars, 800, 120, 800),
  };
}

export function organizeSettingsFromConfig(cfg = {}) {
  return normalizeOptions(cfg && cfg.notesOrganize);
}

export function resolveNotesRole(cfg = {}) {
  const raw = cfg && cfg.console && cfg.console.instanceId ? cfg.console.instanceId : (cfg && cfg.characterId ? cfg.characterId : 'default');
  return String(raw || 'default').trim().slice(0, 120) || 'default';
}

export function isoWeekKey(ms = Date.now()) {
  const src = new Date(Number(ms));
  const d = new Date(Date.UTC(src.getUTCFullYear(), src.getUTCMonth(), src.getUTCDate()));
  const day = d.getUTCDay() || 7;
  d.setUTCDate(d.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(d.getUTCFullYear(), 0, 1));
  const week = Math.ceil((((d.getTime() - yearStart.getTime()) / DAY) + 1) / 7);
  return String(d.getUTCFullYear()) + '-W' + String(week).padStart(2, '0');
}

function sha256(s) { return createHash('sha256').update(String(s)).digest('hex'); }
function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map((v) => canonicalJson(v === undefined ? null : v)).join(',') + ']';
  return '{' + Object.keys(value).filter((k) => value[k] !== undefined).sort().map((k) => JSON.stringify(k) + ':' + canonicalJson(value[k])).join(',') + '}';
}
function originName(entry) { return entry && ORIGIN_NAMES.includes(entry.origin) ? entry.origin : 'unknown'; }
function nowNumber(v) { return Number.isFinite(Number(v)) ? Number(v) : 0; }
function cleanBody(s) { return String(s == null ? '' : s).replace(/\r\n/g, '\n').replace(/\r/g, '\n'); }
function normExact(s) { return cleanBody(s).normalize('NFC').replace(/\s+/g, ' ').trim(); }
function normTitle(s) { return String(s || '').normalize('NFC').replace(/\s+/g, ' ').trim().toLowerCase(); }
function normClaimValue(s) { return String(s || '').normalize('NFC').replace(/\s+/g, ' ').trim().toLowerCase(); }
function displayPerson(entry) { return String(entry.person || entry.personKey || '').trim(); }

function fsyncDir(dir) {
  let fd;
  try { fd = fs.openSync(dir, 'r'); try { fs.fsyncSync(fd); } catch {} }
  catch {}
  finally { if (fd !== undefined) { try { fs.closeSync(fd); } catch {} } }
}

function atomicWrite(file, data) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = file + '.tmp-' + process.pid + '-' + randomBytes(4).toString('hex');
  let fd;
  try {
    fd = fs.openSync(tmp, 'wx', 0o600);
    fs.writeFileSync(fd, data, 'utf8');
    try { fs.fsyncSync(fd); } catch {}
    try { fs.closeSync(fd); } catch {}
    fd = undefined;
    fs.renameSync(tmp, file);
    fsyncDir(dir);
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch {} }
    try { fs.rmSync(tmp, { force: true }); } catch {}
  }
}

function atomicJson(file, obj) { atomicWrite(file, JSON.stringify(obj, null, 2) + '\n'); }
function readJson(file, fallback = null) { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; } }
function removeFile(file) {
  try { fs.unlinkSync(file); }
  catch (err) { if (err && err.code !== 'ENOENT') throw err; }
  fsyncDir(path.dirname(file));
}

function roleFileSafe(role) { return String(role || 'default').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 100) || 'default'; }
function msgFrom(err) { return err && err.message ? err.message : String(err); }
function disabled(code = 'NOTES_ORGANIZE_DISABLED') { return { ok: false, code, message: code === 'NOTES_APPLY_DISABLED' ? '自动整理写入尚未单独开启。' : '笔记自动整理功能开关未开启。' }; }

function titleSimilarity(a, b) {
  const x = normTitle(a), y = normTitle(b);
  if (!x || !y) return x === y ? 1 : 0;
  if (x === y) return 1;
  const m = x.length, n = y.length;
  if (!m || !n) return 0;
  const prev = new Array(n + 1);
  const cur = new Array(n + 1);
  for (let j = 0; j <= n; j += 1) prev[j] = j;
  for (let i = 1; i <= m; i += 1) {
    cur[0] = i;
    for (let j = 1; j <= n; j += 1) {
      const cost = x.charCodeAt(i - 1) === y.charCodeAt(j - 1) ? 0 : 1;
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
    }
    for (let j = 0; j <= n; j += 1) prev[j] = cur[j];
  }
  return 1 - prev[n] / Math.max(m, n);
}

function bigramDice(a, b) {
  const grams = (s) => {
    const out = new Map();
    const x = String(s || '').replace(/\s+/g, '');
    for (let i = 0; i + 1 < x.length; i += 1) { const g = x.slice(i, i + 2); out.set(g, (out.get(g) || 0) + 1); }
    return out;
  };
  const A = grams(a), B = grams(b);
  if (!A.size || !B.size) return 0;
  let inter = 0;
  for (const [g, n] of A) inter += Math.min(n, B.get(g) || 0);
  return (2 * inter) / (A.size + B.size);
}

function similarBody(a, b) {
  const x = normExact(a), y = normExact(b);
  if (!x || !y) return 0;
  if (x === y) return 1;
  if (x.length >= 24 && y.length >= 24 && (x.includes(y) || y.includes(x))) return 0.95;
  return bigramDice(x, y);
}

function linesOf(s) {
  return cleanBody(s).split('\n').map((x) => x.replace(/[ \t]+$/g, '')).filter((x) => x.trim().length > 0);
}

function diffLines(before, after) {
  const a = new Set(linesOf(before).map((x) => x.trim()));
  const b = new Set(linesOf(after).map((x) => x.trim()));
  return {
    addedLines: [...b].filter((x) => !a.has(x)),
    removedLines: [...a].filter((x) => !b.has(x)),
  };
}

function mergeEntries(sources, now, archiveId, newId) {
  const ordered = [...sources].sort((a, b) => (a.entry.createdAt - b.entry.createdAt) || String(a.entry.id).localeCompare(String(b.entry.id)));
  const cleaned = ordered.map((s) => {
    const lines = cleanBody(s.body).split('\n').map((x) => x.replace(/[ \t]+$/g, ''));
    while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
    return { ...s, clean: lines.join('\n') };
  });
  let base = cleaned[0];
  for (const s of cleaned) {
    const a = linesOf(base.clean).length, b = linesOf(s.clean).length;
    if (b > a || (b === a && s.clean.length > base.clean.length)) base = s;
  }
  const mergedLines = linesOf(base.clean);
  const seen = new Set(mergedLines.map((x) => x.trim()));
  for (const s of cleaned) {
    for (const line of linesOf(s.clean)) {
      const key = line.trim();
      if (!key || seen.has(key)) continue;
      seen.add(key);
      mergedLines.push(line);
    }
  }
  const mergedBody = mergedLines.join('\n');
  const titleCounts = new Map();
  for (const s of ordered) {
    const k = normTitle(s.entry.title);
    const item = titleCounts.get(k) || { count: 0, title: s.entry.title };
    item.count += 1; titleCounts.set(k, item);
  }
  let bestTitle = ordered[0].entry.title;
  let bestCount = 0;
  for (const item of titleCounts.values()) if (item.count > bestCount) { bestCount = item.count; bestTitle = item.title; }
  const refs = normalizeSourceRefs(ordered.flatMap((s) => Array.isArray(s.entry.sourceRefs) ? s.entry.sourceRefs : [])).slice(0, NOTES_MAX_REFS);
  const authorCounts = new Map();
  for (const s of ordered) { const a = String(s.entry.author || '').trim(); if (a) authorCounts.set(a, (authorCounts.get(a) || 0) + 1); }
  let author = '';
  let authorCount = 0;
  for (const [a, c] of authorCounts) if (c > authorCount) { author = a; authorCount = c; }
  const createdAt = Math.min(...ordered.map((s) => nowNumber(s.entry.createdAt)));
  const newEntry = {
    id: newId, title: bestTitle, file: newId + '.md', bytes: Buffer.byteLength(mergedBody, 'utf8'), hash: sha256(mergedBody),
    createdAt, updatedAt: now, origin: 'self', mergedFrom: ordered.map((s) => s.entry.id), archiveId,
  };
  if (refs.length) newEntry.sourceRefs = refs;
  if (author) newEntry.author = author;
  const authorsSet = new Set(ordered.map((s) => String(s.entry.author || '').trim()).filter(Boolean));
  if (authorsSet.size > 1) newEntry.authors = [...authorsSet].slice(0, 32);
  const baseline = ordered[0].body;
  const diff = { ...diffLines(baseline, mergedBody), titleChanged: ordered.some((s) => s.entry.title !== bestTitle) };
  return { ordered, newEntry, mergedBody, proposed: { title: bestTitle, text: mergedBody, sourceRefs: refs, author, createdAt }, diff };
}

export class NotesOrganizer {
  constructor({ store, role = 'default', options = {}, now = () => Date.now(), hooks = {} } = {}) {
    if (!store || !store.root) throw new Error('NotesOrganizer requires a NotesStore');
    this.store = store;
    this.role = String(role || 'default');
    this.options = normalizeOptions(options);
    this.now = typeof now === 'function' ? now : () => now;
    this.hooks = hooks && typeof hooks === 'object' ? hooks : {};
    this.orgDir = path.join(store.root, 'organizer');
    this.plansDir = path.join(this.orgDir, 'plans');
    this.archiveDir = path.join(this.orgDir, 'archive');
    this.txDir = path.join(this.orgDir, 'tx');
    this._fatalRecovery = null;
    try { this._pendingProcess(); } catch (err) { this._recoveryErrors = [msgFrom(err)]; }
  }

  _now() { const n = Number(this.now()); return Number.isFinite(n) ? n : Date.now(); }
  _hook(name) { const fn = this.hooks && this.hooks[name]; if (typeof fn === 'function') return fn(); return undefined; }
  _txFile(id) { return path.join(this.txDir, String(id) + '.json'); }
  _archiveFile(id) { return path.join(this.archiveDir, String(id) + '.json'); }
  _planFile(role, weekKey) { return path.join(this.plansDir, roleFileSafe(role) + '__' + String(weekKey) + '.json'); }
  _usageFile() { return path.join(this.orgDir, 'usage.json'); }

  _usage() {
    const raw = readJson(this._usageFile(), {});
    const r = raw && raw.retrieval ? raw.retrieval : {};
    const hits = raw && raw.originHits ? raw.originHits : {};
    return {
      retrieval: { calls: Number(r.calls) || 0, hits: Number(r.hits) || 0, promptChars: Number(r.promptChars) || 0, promptTokensEstimate: Number(r.promptTokensEstimate) || 0, lastAt: r.lastAt === undefined ? null : r.lastAt },
      originHits: { self: Number(hits.self) || 0, user: Number(hits.user) || 0, external: Number(hits.external) || 0, unknown: Number(hits.unknown) || 0 },
    };
  }

  _readBody(entry) {
    try { return fs.readFileSync(path.join(this.store.root, 'notes', String(entry.file || (entry.id + '.md'))), 'utf8'); }
    catch { return null; }
  }

  _protected(entry) {
    const reasons = [];
    const origin = entry.origin || 'unknown';
    if (origin !== 'self') reasons.push('来源为 ' + origin + '，不可自动重写');
    if (entry.pinned === true) reasons.push('已置顶');
    if (entry.protected === true) reasons.push('显式保护');
    if (entry.explicitCorrection === true) reasons.push('显式纠正');
    if (entry.kind && PROTECTED_KINDS.has(String(entry.kind).toLowerCase())) reasons.push('保护类型 ' + entry.kind);
    else if (entry.kind && !REWRITABLE_KINDS.has(String(entry.kind).toLowerCase())) reasons.push('未知或不允许自动整理的类型');
    if (Array.isArray(entry.supersedes) && entry.supersedes.length) reasons.push('替代关系');
    if (Array.isArray(entry.correctedBy) && entry.correctedBy.length) reasons.push('已被显式纠正');
    if ((Array.isArray(entry.mergedFrom) && entry.mergedFrom.length) || entry.archiveId) reasons.push('已整理笔记/归档引用');
    if (entry.person || entry.personKey || entry.scope || entry.claim) reasons.push('人物/范围/断言资料');
    if (Array.isArray(entry.sourceRefs) && entry.sourceRefs.some((r) => /^(?:https?|ftp):\/\//i.test(String(r || '')))) reasons.push('含外部网页来源');
    if (Array.isArray(entry.authors) && entry.authors.some((a) => String(a).trim() && !/^(?:cetus|vela)$/i.test(String(a).trim()))) reasons.push('多来源作者');
    return reasons;
  }

  _isClaim(entry) { return Boolean(entry && entry.personKey && entry.scope && entry.claim); }
  _claimKey(entry) { return this._isClaim(entry) ? normClaimValue(entry.personKey) + '\x00' + normClaimValue(entry.scope) : ''; }
  _validAt(entry, t) {
    const from = entry.validFrom;
    const until = entry.validUntil;
    if (from !== undefined && from !== null && Number(from) > t) return false;
    if (until !== undefined && until !== null && Number(until) <= t) return false;
    return true;
  }
  _authority(entry) { return entry && (entry.origin === 'self' || entry.origin === 'user'); }

  _analyzeClaims(entries, now) {
    const groups = new Map();
    for (const e of entries) {
      const k = this._claimKey(e);
      if (!k) continue;
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(e);
    }
    const marks = new Map();
    const authoritativeKeys = new Set();
    for (const [key, items] of groups) {
      const base = items.filter((e) => this._authority(e));
      if (base.some((e) => this._validAt(e, now) && !e.correctedBy?.length)) authoritativeKeys.add(key);
      const correctors = base.filter((e) => e.explicitCorrection === true && this._validAt(e, now) && !(Array.isArray(e.correctedBy) && e.correctedBy.length));
      correctors.sort((a, b) => {
        // Recency breaks ties within one origin, not across authority levels.
        if (a.origin !== b.origin) return a.origin === 'user' ? -1 : 1;
        const ta = Number.isFinite(Number(a.validFrom)) ? Number(a.validFrom) : (Number(a.createdAt) || 0);
        const tb = Number.isFinite(Number(b.validFrom)) ? Number(b.validFrom) : (Number(b.createdAt) || 0);
        return (tb - ta) || ((Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0)) || String(b.id).localeCompare(String(a.id));
      });
      const latest = correctors[0];
      if (latest) {
        const when = Number.isFinite(Number(latest.validFrom)) ? Number(latest.validFrom) : (Number(latest.createdAt) || now);
        for (const target of base) {
          if (target.id === latest.id) continue;
          // Leave an ordinary user statement in conflict with contrary self-authored notes.
          if (target.origin === 'user' && latest.origin !== 'user') continue;
          if (!this._validAt(target, when)) continue;
          if (Array.isArray(target.correctedBy) && target.correctedBy.includes(latest.id)) continue;
          const arr = marks.get(target.id) || [];
          if (!arr.includes(latest.id)) arr.push(latest.id);
          marks.set(target.id, arr);
        }
      }
    }
    const conflicts = [];
    for (const [key, items] of groups) {
      const active = items.filter((e) => this._authority(e) && this._validAt(e, now) && !(Array.isArray(e.correctedBy) && e.correctedBy.length) && !marks.has(e.id));
      const values = new Map();
      for (const e of active) {
        const v = normClaimValue(e.claim);
        if (!v) continue;
        if (!values.has(v)) values.set(v, []);
        values.get(v).push(e);
      }
      if (values.size >= 2) {
        conflicts.push({ ids: active.map((e) => e.id), person: displayPerson(active[0]), scope: String(active[0].scope || ''), claims: [...values.keys()] });
      }
    }
    return { marks, authoritativeKeys, conflicts };
  }

  reconcile() {
    const now = this._now();
    const index = this.store._readIndex();
    const state = this._analyzeClaims(index.notes, now);
    const marked = [];
    if (state.marks.size) {
      for (const e of index.notes) {
        const add = state.marks.get(e.id);
        if (!add || !add.length) continue;
        const list = Array.isArray(e.correctedBy) ? [...e.correctedBy] : [];
        for (const by of add) if (!list.includes(by)) { list.push(by); marked.push({ id: e.id, by }); }
        e.correctedBy = list;
      }
      if (marked.length) this.store._writeIndex(index);
    }
    return { ok: true, marked, conflicts: state.conflicts };
  }

  _listArchives() {
    let names = [];
    try { names = fs.readdirSync(this.archiveDir).filter((n) => n.endsWith('.json')); } catch { return []; }
    const out = [];
    for (const n of names) { const a = readJson(path.join(this.archiveDir, n)); if (a && a.id) out.push(a); }
    out.sort((a, b) => (Number(b.createdAt) || 0) - (Number(a.createdAt) || 0));
    return out;
  }

  _archivePublic(a) {
    return { id: a.id, status: a.status, role: a.role, planId: a.planId, groupId: a.groupId, newId: a.newId, sourceIds: [...(a.sourceIds || [])], createdAt: a.createdAt, updatedAt: a.updatedAt, ...(a.restoredAt ? { restoredAt: a.restoredAt } : {}) };
  }

  archive(args = {}) {
    const archiveId = args && typeof args === 'object' ? args.archiveId : args;
    if (archiveId !== undefined && archiveId !== null && archiveId !== '') {
      const id = typeof archiveId === 'string' ? archiveId : '';
      if (!ARCHIVE_ID_RE.test(id)) return { ok: false, code: 'ARCHIVE_NOT_FOUND', message: '没有这份撤销归档。' };
      const a = readJson(this._archiveFile(id));
      if (!a || a.id !== id) return { ok: false, code: 'ARCHIVE_NOT_FOUND', message: '没有这份撤销归档。' };
      const integrity = this._validateArchiveIntegrity(a);
      if (!integrity.ok) return integrity;
      return { ok: true, archive: { ...a, sources: (a.sources || []).map((s) => ({ ...s, entry: { ...s.entry, origin: originName(s.entry) } })) } };
    }
    return { ok: true, items: this._listArchives().map((a) => this._archivePublic(a)) };
  }

  _validateArchiveIntegrity(a) {
    const bad = [];
    if (!a || typeof a !== 'object' || Array.isArray(a)) return { ok: false, code: 'ARCHIVE_INVALID', message: '撤销归档不完整，未撤销。', conflicts: ['archive'] };
    if (typeof a.id !== 'string' || !ARCHIVE_ID_RE.test(a.id)) bad.push('id');
    if (a.archiveId !== a.id) bad.push('archiveId');
    if (String(a.role || '') !== this.role) bad.push('role');
    if (a.status !== 'committed' && a.status !== 'restored') bad.push('status');
    if (typeof a.newId !== 'string' || !NOTE_ID_RE.test(a.newId)) bad.push('newId');
    const sources = Array.isArray(a.sources) ? a.sources : [];
    if (sources.length < 2) bad.push('sources');
    const srcIds = Array.isArray(a.sourceIds) ? a.sourceIds : [];
    const uniqueSrc = [...new Set(srcIds)].sort();
    if (srcIds.length !== sources.length || uniqueSrc.length !== sources.length || uniqueSrc.some((id) => typeof id !== 'string' || !NOTE_ID_RE.test(id))) bad.push('sourceIds');
    for (let i = 0; i < sources.length; i += 1) {
      const s = sources[i];
      if (!s || typeof s !== 'object' || !s.entry || typeof s.entry !== 'object' || typeof s.body !== 'string') { bad.push('source-' + i); continue; }
      const e = s.entry;
      if (typeof e.id !== 'string' || !NOTE_ID_RE.test(e.id)) { bad.push('source-id-' + i); continue; }
      if (e.file !== e.id + '.md') bad.push('source-file-' + e.id);
      if (!srcIds.includes(e.id)) bad.push('source-list-' + e.id);
      const bodyHash = sha256(s.body);
      if (s.hash !== bodyHash || e.hash !== bodyHash) bad.push('source-hash-' + e.id);
      if (typeof s.revision !== 'string' || s.revision !== revisionOfEntry(e, s.body)) bad.push('source-revision-' + e.id);
      if (this._protected(e).length) bad.push('protected-' + e.id);
      if (e.mergedFrom && Array.isArray(e.mergedFrom) && e.mergedFrom.length) bad.push('already-merged-' + e.id);
      if (e.archiveId) bad.push('already-archived-' + e.id);
    }
    const me = a.merged && a.merged.entry;
    const mb = a.merged && a.merged.body;
    if (!me || typeof me !== 'object' || typeof mb !== 'string') bad.push('merged');
    else {
      if (me.id !== a.newId || me.file !== a.newId + '.md') bad.push('merged-entry');
      if (me.hash !== sha256(mb) || a.newHash !== me.hash) bad.push('merged-hash');
      if (typeof a.newRevision !== 'string' || revisionOfEntry(me, mb) !== a.newRevision) bad.push('merged-revision');
      if (me.archiveId !== a.id || me.origin !== 'self') bad.push('merged-origin');
      const from = Array.isArray(me.mergedFrom) ? [...new Set(me.mergedFrom)].sort() : [];
      if (from.length !== sources.length || from.some((id, i) => id !== srcIds.slice().sort()[i])) bad.push('mergedFrom');
      if (me.mergedFrom && new Set(me.mergedFrom).size !== sources.length) bad.push('mergedFrom-dup');
    }
    if (bad.length) return { ok: false, code: 'ARCHIVE_INVALID', message: '撤销归档的哈希、角色或保护状态校验失败，未写入。', conflicts: [...new Set(bad)] };
    return { ok: true };
  }

  _restoreVersion(a) {
    return sha256(canonicalJson({
      v: 1, archiveId: a.id, role: a.role, status: a.status, newId: a.newId, newHash: a.newHash, newRevision: a.newRevision,
      sources: (a.sources || []).map((s) => ({ id: s.entry.id, file: s.entry.file, hash: s.hash, revision: s.revision, bodyHash: sha256(s.body) })),
    }));
  }

  _notepadStats() {
    let raw = null;
    try { raw = JSON.parse(fs.readFileSync(path.join(path.dirname(this.store.root), 'notepad', 'index.json'), 'utf8')); } catch {}
    const notes = raw && Array.isArray(raw.notes) ? raw.notes : [];
    return { count: notes.length };
  }

  _statsExactClusters(entries, bodies) {
    return this._exactClusters(entries.filter((e) => !(Array.isArray(e.correctedBy) && e.correctedBy.length)), bodies, { ignoreProtection: false });
  }

  stats() {
    const now = this._now();
    const index = this.store._readIndex();
    const entries = index.notes;
    const bodies = new Map();
    for (const e of entries) { const b = this._readBody(e); if (b !== null) bodies.set(e.id, b); }
    const usage = this._usage();
    const state = this._analyzeClaims(entries, now);
    const byOrigin = {}; for (const o of ORIGIN_NAMES) byOrigin[o] = { count: 0, bytes: 0, hits: Number(usage.originHits[o]) || 0 };
    for (const e of entries) { const o = ORIGIN_NAMES.includes(e.origin) ? e.origin : 'unknown'; byOrigin[o].count += 1; byOrigin[o].bytes += Number(e.bytes) || 0; }
    let physical = 0;
    try { physical = fs.readdirSync(path.join(this.store.root, 'notes')).filter((n) => n.endsWith('.md')).length; } catch {}
    const archives = this._listArchives();
    let archivedSourceDrafts = 0;
    for (const a of archives) archivedSourceDrafts += Array.isArray(a.sources) ? a.sources.length : 0;
    const duplicateClusters = this._statsExactClusters(entries, bodies).length;

    const listed = this.store.list({ limit: 6 }).notes;
    const autoTitles = listed.map((n) => String(n.title || '').trim()).filter(Boolean).slice(0, 5);
    const autoText = autoTitles.length ? ('【你最近的笔记】' + autoTitles.join('｜')) : '';
    const lines = [];
    for (const n of listed.slice(0, 3)) {
      const b = this.store.read({ id: n.id, maxChars: 160 });
      const snippet = String(b.body || '').replace(/\s+/g, ' ').trim().slice(0, 160);
      lines.push('- ' + n.title + (snippet ? '：' + snippet : ''));
    }
    for (const n of listed.slice(3, 6)) lines.push('- ' + n.title);
    const mindText = lines.join('\n');
    const out = {
      role: this.role, enabled: this.options.enabled, applyEnabled: this.options.applyEnabled,
      logicalNotes: entries.length, physicalBodyFiles: physical, archivedSourceDrafts, redirects: Object.keys(index.redirects || {}).length,
      byOrigin,
      retrieval: { calls: usage.retrieval.calls, hits: usage.retrieval.hits, promptChars: usage.retrieval.promptChars, promptTokensEstimate: usage.retrieval.promptTokensEstimate, lastAt: usage.retrieval.lastAt },
      toolMetrics: toolMetrics(this.store.root),
      stores: { notes: this.store.stats(), notepad: this._notepadStats() },
      conflicts: state.conflicts,
      duplicateClusters,
      promptFootprint: {
        autonomy: { noteCount: autoTitles.length, chars: autoText.length, tokensEstimate: estimateTokens(autoText) },
        mind: { noteCount: Math.min(6, listed.length), chars: mindText.length, tokensEstimate: estimateTokens(mindText) },
      },
    };
    return out;
  }

  _readPlan(planId) {
    let names = [];
    try { names = fs.readdirSync(this.plansDir).filter((n) => n.endsWith('.json')); } catch { return null; }
    for (const n of names) { const p = readJson(path.join(this.plansDir, n)); if (p && p.planId === planId) return p; }
    return null;
  }

  _planExpiresAt(p) {
    const raw = p && p.expiresAt;
    if (raw !== undefined && raw !== null && Number.isFinite(Number(raw)) && Number(raw) > 0) return Number(raw);
    const made = p && p.createdAt !== undefined && Number.isFinite(Number(p.createdAt)) ? Number(p.createdAt) : 0;
    return made + NOTES_PLAN_TTL_MS;
  }

  _planExpired(p, now = this._now()) { return now >= this._planExpiresAt(p); }

  _expectedDigest(e) {
    return { id: String(e && e.id || ''), title: String(e && e.title != null ? e.title : ''), file: String(e && e.file || ''), hash: String(e && e.hash || ''), revision: String(e && e.revision || ''), createdAt: Number(e && e.createdAt) || 0, updatedAt: Number(e && e.updatedAt) || 0 };
  }

  _groupDigest(g) {
    return { id: String(g && g.id || ''), kind: String(g && g.kind || ''), sourceIds: Array.isArray(g && g.sourceIds) ? g.sourceIds.map(String) : [], expected: Array.isArray(g && g.expected) ? g.expected.map((e) => this._expectedDigest(e)) : [] };
  }

  _planVersion(p) {
    return sha256(canonicalJson({
      v: 1, planId: String(p && p.planId || ''), role: String(p && p.role || ''), weekKey: String(p && p.weekKey || ''),
      createdAt: Number(p && p.createdAt) || 0, expiresAt: this._planExpiresAt(p), maxGroupsPerWeek: Number(p && p.maxGroupsPerWeek) || 0, staleDays: Number(p && p.staleDays) || 0,
      groups: (Array.isArray(p && p.groups) ? p.groups : []).map((g) => this._groupDigest(g)),
    }));
  }

  _selectionVersion(p, ids) {
    const sorted = [...ids].sort();
    const wanted = new Set(sorted);
    const groups = (Array.isArray(p && p.groups) ? p.groups : []).map((g) => this._groupDigest(g)).filter((g) => wanted.has(g.id)).sort((a, b) => a.id.localeCompare(b.id));
    return sha256(canonicalJson({ v: 1, planId: String(p && p.planId || ''), planVersion: this._planVersion(p), selectedGroupIds: sorted, groups }));
  }

  _validatePlanStructure(p) {
    const invalid = (why) => ({ ok: false, code: 'PLAN_INVALID', message: '预案结构不完整、角色不符或已损坏，请重新生成。', detail: why });
    if (!p || typeof p !== 'object' || Array.isArray(p)) return invalid('object');
    if (p.version !== 1) return invalid('version');
    if (typeof p.planId !== 'string' || !p.planId || p.planId.length > 160) return invalid('planId');
    if (String(p.role || '') !== this.role) return invalid('role');
    if (typeof p.weekKey !== 'string' || !p.weekKey) return invalid('weekKey');
    if (!Number.isFinite(Number(p.createdAt)) || Number(p.createdAt) <= 0) return invalid('createdAt');
    if (p.expiresAt !== undefined && (!Number.isFinite(Number(p.expiresAt)) || Number(p.expiresAt) <= 0)) return invalid('expiresAt');
    if (!Array.isArray(p.groups)) return invalid('groups');
    const ids = new Set();
    for (const g of p.groups) {
      if (!g || typeof g !== 'object' || Array.isArray(g)) return invalid('group');
      if (typeof g.id !== 'string' || !g.id || g.id.length > 100 || ids.has(g.id)) return invalid('group-id');
      ids.add(g.id);
      if (typeof g.kind !== 'string' || !g.kind) return invalid('group-kind');
      if (!Array.isArray(g.sourceIds) || g.sourceIds.length < 2 || new Set(g.sourceIds).size !== g.sourceIds.length) return invalid('sourceIds');
      if (g.sourceIds.some((id) => typeof id !== 'string' || !NOTE_ID_RE.test(id))) return invalid('sourceId');
      if (!Array.isArray(g.expected) || g.expected.length !== g.sourceIds.length) return invalid('expected');
      for (let i = 0; i < g.expected.length; i += 1) {
        const e = g.expected[i];
        if (!e || typeof e !== 'object' || e.id !== g.sourceIds[i] || typeof e.file !== 'string' || e.file !== e.id + '.md') return invalid('expected-entry');
        if (typeof e.title !== 'string' || typeof e.hash !== 'string' || !HASH_RE.test(e.hash) || typeof e.revision !== 'string' || !HASH_RE.test(e.revision)) return invalid('expected-content');
        if (!Number.isFinite(Number(e.createdAt)) || !Number.isFinite(Number(e.updatedAt))) return invalid('expected-time');
      }
    }
    return { ok: true };
  }

  _selectGroups(p, args) {
    const raw = args && typeof args === 'object' && !Array.isArray(args) ? args.groupIds : undefined;
    const bad = (reason, message, extra = {}) => ({ ok: false, code: 'INVALID_SELECTION', reason, message, ...extra });
    if (raw === undefined || raw === null) return bad('missing', '必须显式提供要整理的分组 ID 列表；不会默认选中全部分组。');
    if (!Array.isArray(raw)) return bad('wrong-type', 'groupIds 必须是分组 ID 字符串数组。');
    if (raw.length === 0) return bad('empty', '没有选择任何分组。请明确提供至少一个分组 ID；全部整理也必须提供完整 ID 列表。');
    const ids = []; const seen = new Set();
    for (const id of raw) {
      if (typeof id !== 'string' || !id.trim() || id.trim() !== id) return bad('wrong-type', '分组 ID 必须是非空字符串，未做类型转换。');
      if (seen.has(id)) return bad('duplicate', '分组 ID 不可重复：' + id);
      seen.add(id); ids.push(id);
    }
    const byId = new Map((p.groups || []).map((g) => [g.id, g]));
    const unknown = ids.filter((id) => !byId.has(id));
    if (unknown.length) return bad('unknown', '选中的分组不在当前预案中：' + unknown.join('、'), { unknown });
    return { ok: true, ids, groups: ids.map((id) => byId.get(id)) };
  }

  _planPublic(p, reused = false) {
    const out = {
      ok: true, planId: p.planId, role: p.role, weekKey: p.weekKey, createdAt: p.createdAt,
      expiresAt: this._planExpiresAt(p), planVersion: this._planVersion(p),
      previewOnly: true, applied: false, maxGroupsPerWeek: p.maxGroupsPerWeek,
      groups: (p.groups || []).map((g) => ({ id: g.id, kind: g.kind, sourceIds: [...g.sourceIds], title: g.title, reasons: [...(g.reasons || [])] })),
    };
    if (reused) out.reused = true;
    return out;
  }

  _eligible(entry, now, bodies, state) {
    if (!entry || entry.origin !== 'self') return false;
    if (state.marks.has(entry.id) || (Array.isArray(entry.correctedBy) && entry.correctedBy.length)) return false;
    if (this._protected(entry).length) return false;
    if (!bodies.has(entry.id)) return false;
    return true;
  }

  _exactClusters(entries, bodies, { ignoreProtection = false } = {}) {
    const items = entries.filter((e) => bodies.has(e.id) && !(Array.isArray(e.correctedBy) && e.correctedBy.length) && (ignoreProtection || (e.origin === 'self' && this._protected(e).length === 0)));
    const map = new Map();
    for (const e of items) {
      const key = normExact(bodies.get(e.id));
      if (!key) continue;
      if (!map.has(key)) map.set(key, []);
      map.get(key).push(e);
    }
    const groups = [];
    for (const arr of map.values()) {
      if (arr.length < 2) continue;
      const remaining = [...arr];
      while (remaining.length >= 2) {
        const rep = remaining.shift();
        const cluster = [rep];
        for (let i = 0; i < remaining.length;) {
          if (titleSimilarity(rep.title, remaining[i].title) >= 0.8) cluster.push(remaining.splice(i, 1)[0]);
          else i += 1;
        }
        if (cluster.length >= 2) groups.push(cluster);
      }
    }
    groups.sort((a, b) => (b.length - a.length) || (Math.min(...a.map((e) => Number(e.updatedAt) || 0)) - Math.min(...b.map((e) => Number(e.updatedAt) || 0))));
    return groups;
  }

  _planGroups(entries, bodies, now) {
    const state = this._analyzeClaims(entries, now);
    const eligible = entries.filter((e) => this._eligible(e, now, bodies, state));
    const exact = this._exactClusters(eligible, bodies, { ignoreProtection: false });
    const exactIds = new Set(); for (const g of exact) for (const e of g) exactIds.add(e.id);
    const groups = [];
    const staleMs = this.options.staleDays * DAY;
    const isStale = (e) => now - (Number(e.updatedAt) || 0) >= staleMs;
    for (const cluster of exact) {
      groups.push({ kind: 'exact-duplicate', items: cluster, reasons: ['正文规范化后完全一致', '同属可整理的自有普通笔记'] });
    }
    const stalePool = eligible.filter((e) => !exactIds.has(e.id) && isStale(e));
    const stale = [];
    const remaining = [...stalePool].sort((a, b) => (Number(a.updatedAt) || 0) - (Number(b.updatedAt) || 0) || String(a.id).localeCompare(String(b.id)));
    while (remaining.length >= 2) {
      const a = remaining.shift();
      const cluster = [a]; const bodyA = bodies.get(a.id);
      for (let i = 0; i < remaining.length;) {
        if (titleSimilarity(a.title, remaining[i].title) >= 0.8 && similarBody(bodyA, bodies.get(remaining[i].id)) >= 0.72) cluster.push(remaining.splice(i, 1)[0]);
        else i += 1;
      }
      if (cluster.length >= 2) stale.push(cluster);
    }
    stale.sort((a, b) => (Math.min(...a.map((e) => Number(e.updatedAt) || 0)) - Math.min(...b.map((e) => Number(e.updatedAt) || 0))));
    for (const cluster of stale) groups.push({ kind: 'stale-similar', items: cluster, reasons: ['标题一致且正文高度相近', '均超过 ' + this.options.staleDays + ' 天未更新/使用', '可先核对差异，再决定是否合并'] });
    return { eligible, groups, state };
  }

  plan(args = {}) {
    if (!this.options.enabled) return disabled();
    const now = this._now();
    const weekKey = isoWeekKey(now);
    const file = this._planFile(this.role, weekKey);
    const rawExisting = readJson(file);
    const force = Boolean(args && typeof args === 'object' && args.force === true);
    if (rawExisting && rawExisting.planId && Array.isArray(rawExisting.groups) && !force) {
      const structure = this._validatePlanStructure(rawExisting);
      if (structure.ok && !this._planExpired(rawExisting, now)) {
        const checkIndex = this.store._readIndex();
        const allFresh = rawExisting.groups.every((g) => this._validateGroup(g, checkIndex, now).length === 0);
        if (allFresh) return this._planPublic(rawExisting, true);
      }
    }
    const index = this.store._readIndex();
    const bodies = new Map();
    for (const e of index.notes) { const b = this._readBody(e); if (b !== null) bodies.set(e.id, b); }
    const made = this._planGroups(index.notes, bodies, now).groups.slice(0, this.options.maxGroupsPerWeek);
    const planId = 'np-' + now.toString(36) + '-' + randomBytes(3).toString('hex');
    const groups = made.map((g, idx) => {
      const ordered = [...g.items].sort((a, b) => (Number(a.createdAt) || 0) - (Number(b.createdAt) || 0) || String(a.id).localeCompare(String(b.id)));
      const expected = ordered.map((e) => { const b = bodies.get(e.id); return { id: e.id, title: e.title, file: e.file, hash: sha256(b), revision: revisionOfEntry(e, b), createdAt: e.createdAt, updatedAt: e.updatedAt }; });
      let title = ordered[0].title; let best = 0; const counts = new Map();
      for (const e of ordered) { const k = normTitle(e.title); const c = (counts.get(k) || 0) + 1; counts.set(k, c); if (c > best) { best = c; title = e.title; } }
      return { id: 'g-' + String(idx + 1) + '-' + randomBytes(2).toString('hex'), kind: g.kind, sourceIds: ordered.map((e) => e.id), title, reasons: g.reasons, expected };
    });
    const plan = { version: 1, planId, role: this.role, weekKey, createdAt: now, expiresAt: now + NOTES_PLAN_TTL_MS, maxGroupsPerWeek: this.options.maxGroupsPerWeek, staleDays: this.options.staleDays, previewOnly: true, applied: false, groups };
    atomicJson(file, plan);
    return this._planPublic(plan, false);
  }

  review(planId) {
    if (!this.options.enabled) return disabled();
    const plan = this._readPlan(String(planId || ''));
    if (!plan) return { ok: false, code: 'PLAN_NOT_FOUND', message: '没有这份周预案。' };
    const structure = this._validatePlanStructure(plan);
    if (!structure.ok) return structure;
    const index = this.store._readIndex();
    const groups = [];
    for (const g of plan.groups || []) {
      const sources = [];
      for (const id of g.sourceIds || []) {
        const entry = index.notes.find((e) => e.id === id);
        if (!entry) continue;
        const body = this._readBody(entry);
        if (body === null) continue;
        sources.push({ ...entry, origin: originName(entry), body, hash: sha256(body), revision: revisionOfEntry(entry, body) });
      }
      if (!sources.length) { groups.push({ id: g.id, kind: g.kind, title: g.title, reasons: [...(g.reasons || [])], sourceIds: [...g.sourceIds], sources: [], proposed: null, diff: { addedLines: [], removedLines: [], titleChanged: false }, stale: true }); continue; }
      const merged = mergeEntries(sources.map((s) => ({ entry: s, body: s.body })), this._now(), 'review-preview', 'review-preview');
      groups.push({ id: g.id, kind: g.kind, title: g.title, reasons: [...(g.reasons || [])], sourceIds: [...g.sourceIds], sources: sources.map((s) => ({ ...s })), proposed: merged.proposed, diff: merged.diff });
    }
    return { ok: true, planId: plan.planId, role: plan.role, weekKey: plan.weekKey, expiresAt: this._planExpiresAt(plan), planVersion: this._planVersion(plan), expired: this._planExpired(plan, this._now()), previewOnly: true, applied: false, groups };
  }

  _validateGroup(g, index, now) {
    const conflicts = [];
    const at = now === undefined ? this._now() : now;
    let state = null;
    for (const exp of g.expected || []) {
      const entry = index.notes.find((e) => e.id === exp.id);
      if (!entry) { conflicts.push({ id: exp.id, reason: 'missing' }); continue; }
      const body = this._readBody(entry);
      if (body === null) { conflicts.push({ id: exp.id, reason: 'missing-body' }); continue; }
      if (sha256(body) !== exp.hash || revisionOfEntry(entry, body) !== exp.revision) { conflicts.push({ id: exp.id, reason: 'changed' }); continue; }
      const protectedReasons = this._protected(entry);
      if (protectedReasons.length) { conflicts.push({ id: exp.id, reason: 'protected', details: protectedReasons }); continue; }
      if (state === null) state = this._analyzeClaims(index.notes, at);
      if (state.marks.has(exp.id)) { conflicts.push({ id: exp.id, reason: 'protected', details: ['已被显式纠正'] }); continue; }
      if (entry.origin !== 'self') conflicts.push({ id: exp.id, reason: 'protected', details: ['来源为 ' + originName(entry) + '，不可自动重写'] });
    }
    return conflicts;
  }

  _newNoteId(now, index) {
    const d = new Date(now); const p = (n) => String(n).padStart(2, '0');
    const stamp = d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-' + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds());
    const used = new Set(index.notes.map((n) => n.id));
    for (const a of this._listArchives()) if (a.newId) used.add(a.newId);
    for (let i = 0; i < 50; i += 1) {
      const id = 'cn-' + stamp + '-' + randomBytes(2).toString('hex');
      if (!used.has(id) && !fs.existsSync(path.join(this.store.root, 'notes', id + '.md'))) return id;
    }
    throw new Error('无法生成唯一的笔记 ID');
  }

  _newArchiveId() {
    for (let i = 0; i < 50; i += 1) { const id = 'ar-' + Date.now().toString(36) + '-' + randomBytes(4).toString('hex'); if (!fs.existsSync(this._archiveFile(id))) return id; }
    throw new Error('无法生成唯一的归档 ID');
  }

  _writeLedger(redirects) {
    atomicJson(path.join(this.orgDir, 'redirects.json'), { version: 1, redirects: redirects || {} });
  }

  _removeTx(tx) {
    if (!tx || !tx.txId) return;
    removeFile(this._txFile(tx.txId));
  }

  _applyPreview(plan, ids, { selectionMode = 'explicit' } = {}) {
    const wanted = new Set(ids);
    const groups = (plan.groups || []).filter((g) => wanted.has(g.id));
    const planVersion = this._planVersion(plan);
    const selectionVersion = this._selectionVersion(plan, ids);
    return {
      ok: true, previewOnly: true, applied: [], planId: plan.planId, role: plan.role, expiresAt: this._planExpiresAt(plan),
      planVersion, selectionVersion, selectedGroupIds: ids.map((id) => String(id)), selectionMode,
      groups: groups.map((g) => ({ id: g.id, kind: g.kind, title: g.title, sourceIds: [...g.sourceIds], reasons: [...(g.reasons || [])] })),
      message: selectionMode === 'all-readonly' ? '只读预览：这里仅展示全部分组，尚未写入；确认时必须另行明确给出完整的分组 ID 列表和绑定版本。' : '只读预览：尚未写入。确认时必须带上本次预览的 planVersion、selectionVersion 和同一组分组 ID。',
    };
  }

  apply(args = {}) {
    if (!this.options.enabled) return disabled();
    const raw = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
    const { planId, confirm } = raw;
    if (typeof planId !== 'string' || !planId || planId.length > 160) return { ok: false, code: 'PLAN_NOT_FOUND', message: '没有这份周预案。' };
    const plan = this._readPlan(planId);
    if (!plan) return { ok: false, code: 'PLAN_NOT_FOUND', message: '没有这份周预案。' };
    const structure = this._validatePlanStructure(plan);
    if (!structure.ok) return structure;
    const now = this._now();
    const expiresAt = this._planExpiresAt(plan);
    if (this._planExpired(plan, now)) return { ok: false, code: 'PLAN_EXPIRED', expiresAt, message: '这份周预案已过期，请重新生成。' };
    const planVersion = this._planVersion(plan);
    const stale = (groups, index) => {
      const conflicts = [];
      for (const g of groups) for (const c of this._validateGroup(g, index, now)) conflicts.push({ ...c, groupId: g.id });
      return conflicts;
    };
    if (confirm !== true) {
      let ids;
      let selectionMode = 'explicit';
      if (raw.all === true) { ids = plan.groups.map((g) => g.id); selectionMode = 'all-readonly'; }
      else {
        const sel = this._selectGroups(plan, raw);
        if (!sel.ok) return sel;
        ids = sel.ids;
      }
      const conflicts = stale((plan.groups || []).filter((g) => ids.includes(g.id)), this.store._readIndex());
      if (conflicts.length) return { ok: false, code: 'PLAN_STALE', message: '笔记在预案生成后发生变化，请重新生成预案并核对。', conflicts };
      return this._applyPreview(plan, ids, { selectionMode });
    }
    if (raw.all === true) return { ok: false, code: 'INVALID_SELECTION', reason: 'all-not-allowed', message: '确认提交不接受 all:true；请先只读预览，再显式提供完整的分组 ID 列表。' };
    const sel = this._selectGroups(plan, raw);
    if (!sel.ok) return sel;
    const selectionVersion = this._selectionVersion(plan, sel.ids);
    const boundPlanVersion = raw.planVersion;
    const boundSelectionVersion = raw.selectionVersion;
    if (typeof boundPlanVersion !== 'string' || !boundPlanVersion || typeof boundSelectionVersion !== 'string' || !boundSelectionVersion) {
      return { ok: false, code: 'CONFIRM_BINDING_REQUIRED', message: '确认提交必须带上预览返回的 planVersion 与 selectionVersion；请重新预览。' };
    }
    if (boundPlanVersion !== planVersion || boundSelectionVersion !== selectionVersion) {
      return { ok: false, code: 'CONFIRM_BINDING_MISMATCH', message: '预览绑定与当前预案、所选分组或正文版本不一致，请重新预览并确认。' };
    }
    if (!this.options.applyEnabled) return disabled('NOTES_APPLY_DISABLED');
    const indexBefore = this.store._readIndex();
    const conflicts = stale(sel.groups, indexBefore);
    if (conflicts.length) return { ok: false, code: 'PLAN_STALE', message: '笔记在预案生成后发生变化（正文或保护状态），请重新生成预案并核对。', conflicts, planVersion, selectionVersion };
    const applied = [];
    for (const g of sel.groups) {
      const result = this._applyOne(plan, g);
      if (!result.ok) return { ...result, applied, planId: plan.planId, planVersion, selectionVersion, selectedGroupIds: sel.ids };
      applied.push(result.applied);
    }
    return { ok: true, previewOnly: false, planId: plan.planId, planVersion, selectionVersion, selectedGroupIds: sel.ids, applied };
  }

  _applyOne(plan, group) {
    const now = this._now();
    const index = this.store._readIndex();
    const conflicts = this._validateGroup(group, index);
    if (conflicts.length) return { ok: false, code: 'PLAN_STALE', message: '笔记在写入前发生变化。', conflicts };
    const sources = [];
    for (const exp of group.expected) {
      const entry = index.notes.find((e) => e.id === exp.id);
      const body = this._readBody(entry);
      if (!entry || body === null) return { ok: false, code: 'PLAN_STALE', conflicts: [{ id: exp.id, reason: 'missing' }] };
      sources.push({ entry, body, hash: sha256(body), revision: revisionOfEntry(entry, body) });
    }
    const newId = this._newNoteId(now, index);
    const archiveId = this._newArchiveId();
    const m = mergeEntries(sources, now, archiveId, newId);
    const newEntry = m.newEntry;
    const archive = { id: archiveId, archiveId, status: 'committed', role: this.role, planId: plan.planId, groupId: group.id, createdAt: now, updatedAt: now, newId, sourceIds: sources.map((s) => s.entry.id), newHash: sha256(m.mergedBody), newRevision: revisionOfEntry(newEntry, m.mergedBody), sourceRefs: newEntry.sourceRefs || [], sources: m.ordered.map((s) => ({ entry: s.entry, body: s.body, hash: s.hash, revision: s.revision })), merged: { entry: newEntry, body: m.mergedBody } };
    const txId = 'tx-' + now.toString(36) + '-' + randomBytes(4).toString('hex');
    const tx = { version: 1, txId, kind: 'apply', phase: 'prepared', role: this.role, createdAt: now, planId: plan.planId, groupId: group.id, newId, archiveId, newEntry, mergedBody: m.mergedBody, archive, originalIds: sources.map((s) => s.entry.id) };
    atomicJson(this._txFile(txId), tx);
    this._hook('beforeNewNoteWrite');
    atomicWrite(path.join(this.store.root, 'notes', newEntry.file), m.mergedBody);
    tx.phase = 'new-written'; atomicJson(this._txFile(txId), tx);
    this._hook('afterNewNoteWrite');
    this._hook('beforeIndexSwitch');
    const fresh = this.store._readIndex();
    const lateConflicts = this._validateGroup(group, fresh);
    if (lateConflicts.length) {
      this._rollbackApplyTx(tx);
      return { ok: false, code: 'PLAN_STALE', message: '笔记在写入前一刻发生变化，已取消合并并保留改动。', conflicts: lateConflicts };
    }
    const oldIds = new Set(sources.map((s) => s.entry.id));
    const nextNotes = [];
    let inserted = false;
    for (const e of fresh.notes) {
      if (oldIds.has(e.id)) { if (!inserted) { nextNotes.push(newEntry); inserted = true; } }
      else nextNotes.push(e);
    }
    if (!inserted) nextNotes.unshift(newEntry);
    const nextRedirects = { ...(fresh.redirects || {}) };
    for (const id of oldIds) nextRedirects[id] = { to: newId, at: now, archiveId };
    const nextIndex = { version: fresh.version, notes: nextNotes, redirects: nextRedirects };
    this.store._writeIndex(nextIndex);
    tx.phase = 'switched'; atomicJson(this._txFile(txId), tx);
    this._hook('afterIndexSwitch');
    this._writeLedger(nextRedirects);
    this._commitArchiveForward(tx);
    this._hook('afterArchiveCommit');
    this._cleanupOldDrafts(tx);
    tx.phase = 'cleaned'; atomicJson(this._txFile(txId), tx);
    this._hook('afterCleanupBeforeTxClose');
    this._removeTx(tx);
    return { ok: true, applied: { groupId: group.id, archiveId, newId, title: newEntry.title, hash: newEntry.hash, revision: archive.newRevision } };
  }

  _commitArchiveForward(tx) {
    const file = this._archiveFile(tx.archiveId);
    const existing = readJson(file);
    if (!existing || existing.status !== 'committed' || existing.newRevision !== tx.archive.newRevision) atomicJson(file, tx.archive);
  }

  _cleanupOldDrafts(tx) {
    for (const s of tx.archive.sources || []) {
      const file = path.join(this.store.root, 'notes', String(s.entry.file || (s.entry.id + '.md')));
      if (file === path.join(this.store.root, 'notes', String(tx.newEntry.file))) continue;
      removeFile(file);
    }
  }

  _rollbackApplyTx(tx) {
    if (!tx) return;
    try { removeFile(path.join(this.store.root, 'notes', String(tx.newEntry.file))); } catch {}
    try { removeFile(this._archiveFile(tx.archiveId)); } catch {}
    this._removeTx(tx);
  }

  _rollbackRestoreTx(tx) {
    if (!tx) return;
    for (const s of tx.sources || []) { try { removeFile(path.join(this.store.root, 'notes', String(s.entry.file))); } catch {} }
    try { const a = readJson(this._archiveFile(tx.archiveId)); if (a && a.status !== 'committed') { a.status = 'committed'; a.updatedAt = this._now(); atomicJson(this._archiveFile(tx.archiveId), a); } } catch {}
    this._removeTx(tx);
  }

  _finalizeRestore(tx) {
    const a = readJson(this._archiveFile(tx.archiveId));
    if (a && a.status !== 'restored') { a.status = 'restored'; a.restoredAt = this._now(); a.updatedAt = this._now(); atomicJson(this._archiveFile(tx.archiveId), a); }
    try { removeFile(path.join(this.store.root, 'notes', String(tx.newEntry.file))); } catch {}
    this._removeTx(tx);
  }

  restore(args = {}) {
    if (!this.options.enabled) return disabled();
    const raw = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
    const archiveId = typeof raw.archiveId === 'string' ? raw.archiveId : '';
    if (!ARCHIVE_ID_RE.test(archiveId)) return { ok: false, code: 'ARCHIVE_NOT_FOUND', message: '没有这份撤销归档。' };
    const archive = readJson(this._archiveFile(archiveId));
    if (!archive || archive.id !== archiveId) return { ok: false, code: 'ARCHIVE_NOT_FOUND', message: '没有这份撤销归档。' };
    if (archive.status !== 'committed') return { ok: false, code: 'ARCHIVE_NOT_COMMITTED', message: '这份归档当前不在可撤销状态。' };
    const integrity = this._validateArchiveIntegrity(archive);
    if (!integrity.ok) return integrity;
    const now = this._now();
    const index = this.store._readIndex();
    const activeNew = index.notes.find((e) => e.id === archive.newId);
    const bodyNew = activeNew ? this._readBody(activeNew) : null;
    let unchanged = Boolean(activeNew) && bodyNew !== null;
    if (unchanged) {
      const currentRev = revisionOfEntry(activeNew, bodyNew);
      const expectedNew = revisionOfEntry(archive.merged.entry, archive.merged.body);
      if (currentRev !== expectedNew || currentRev !== archive.newRevision || sha256(bodyNew) !== archive.newHash || activeNew.origin !== 'self') unchanged = false;
    }
    if (!unchanged) return { ok: false, code: 'RESTORE_STALE', message: '合并后的笔记已被修改或状态不一致，不能直接撤销。', conflicts: [{ id: archive.newId, reason: 'changed-or-missing' }] };
    const restoreVersion = this._restoreVersion(archive);
    if (raw.confirm !== true) return { ok: true, previewOnly: true, archiveId: archive.id, status: 'committed', sourceIds: [...archive.sourceIds], newId: archive.newId, restoreVersion, message: '只读预览：撤销会把原稿放回活跃索引；归档仍保留。确认时必须带回 restoreVersion。确认后才写入。' };
    if (typeof raw.restoreVersion !== 'string' || !raw.restoreVersion) return { ok: false, code: 'CONFIRM_BINDING_REQUIRED', message: '撤销确认必须带上预览返回的 restoreVersion；请重新预览。' };
    if (raw.restoreVersion !== restoreVersion) return { ok: false, code: 'CONFIRM_BINDING_MISMATCH', message: '撤销预览绑定与当前归档不一致，请重新预览。' };
    const txId = 'tx-' + now.toString(36) + '-' + randomBytes(4).toString('hex');
    const tx = { version: 1, txId, kind: 'restore', phase: 'prepared', role: this.role, createdAt: now, archiveId: archive.id, newId: archive.newId, newEntry: archive.merged.entry, mergedBody: archive.merged.body, newRevision: archive.newRevision, sources: archive.sources };
    atomicJson(this._txFile(txId), tx);
    for (const s of archive.sources) atomicWrite(path.join(this.store.root, 'notes', String(s.entry.file || (s.entry.id + '.md'))), s.body);
    this._hook('beforeRestoreSwitch');
    const fresh = this.store._readIndex();
    const activeNow = fresh.notes.find((e) => e.id === tx.newId);
    const bodyNow = activeNow ? this._readBody(activeNow) : null;
    if (!activeNow || bodyNow === null || revisionOfEntry(activeNow, bodyNow) !== archive.newRevision) {
      this._rollbackRestoreTx(tx);
      return { ok: false, code: 'RESTORE_STALE', message: '合并后的笔记在切换前发生变化，已取消撤销。', conflicts: [{ id: tx.newId, reason: 'changed' }] };
    }
    const oldIds = new Set(archive.sources.map((s) => s.entry.id));
    const nextNotes = fresh.notes.filter((e) => e.id !== archive.newId);
    for (const s of archive.sources) { const i = nextNotes.findIndex((e) => e.id === s.entry.id); if (i >= 0) nextNotes[i] = s.entry; else nextNotes.push(s.entry); }
    const nextRedirects = {};
    for (const [k, v] of Object.entries(fresh.redirects || {})) { if (oldIds.has(k) || v.to === archive.newId) continue; nextRedirects[k] = v; }
    this.store._writeIndex({ version: fresh.version, notes: nextNotes, redirects: nextRedirects });
    tx.phase = 'restored-switch'; atomicJson(this._txFile(txId), tx);
    this._hook('afterRestoreSwitch');
    this._writeLedger(nextRedirects);
    this._finalizeRestore(tx);
    return { ok: true, previewOnly: false, status: 'restored', archiveId: archive.id, restoredIds: [...archive.sourceIds] };
  }

  _recoverApply(tx) {
    const index = this.store._readIndex();
    const activeNew = index.notes.some((e) => e.id === tx.newId);
    if (activeNew) {
      atomicWrite(path.join(this.store.root, 'notes', String(tx.newEntry.file)), tx.mergedBody);
      const oldIds = new Set(tx.archive.sources.map((s) => s.entry.id));
      let changed = false;
      const nextNotes = [];
      let saw = false;
      for (const e of index.notes) { if (oldIds.has(e.id)) { changed = true; continue; } if (e.id === tx.newId) { saw = true; nextNotes.push(e); } else nextNotes.push(e); }
      if (!saw) { nextNotes.unshift(tx.newEntry); changed = true; }
      const redirects = { ...(index.redirects || {}) };
      for (const id of oldIds) { if (!redirects[id] || redirects[id].to !== tx.newId) { redirects[id] = { to: tx.newId, at: tx.createdAt, archiveId: tx.archiveId }; changed = true; } }
      if (changed) this.store._writeIndex({ version: index.version, notes: nextNotes, redirects });
      this._writeLedger(redirects);
      this._commitArchiveForward(tx);
      this._cleanupOldDrafts(tx);
      this._removeTx(tx);
    } else {
      this._rollbackApplyTx(tx);
    }
  }

  _recoverRestore(tx) {
    const index = this.store._readIndex();
    const activeNew = index.notes.some((e) => e.id === tx.newId);
    if (activeNew) {
      this._rollbackRestoreTx(tx);
    } else {
      this._writeLedger(index.redirects || {});
      this._finalizeRestore(tx);
    }
  }

  _recoverOne(tx) {
    if (!tx || !tx.txId || !tx.kind) throw new Error('损坏的事务记录');
    if (tx.kind === 'apply') this._recoverApply(tx);
    else if (tx.kind === 'restore') this._recoverRestore(tx);
    else throw new Error('未知事务类型 ' + tx.kind);
  }

  _pendingProcess() {
    let names = [];
    try { names = fs.readdirSync(this.txDir).filter((n) => n.endsWith('.json')).sort(); } catch { return { processed: 0, errors: [] }; }
    let processed = 0; const errors = [];
    for (const n of names) {
      const file = path.join(this.txDir, n);
      try { const tx = JSON.parse(fs.readFileSync(file, 'utf8')); this._recoverOne(tx); processed += 1; }
      catch (err) { errors.push({ file: n, error: msgFrom(err) }); }
    }
    return { processed, errors };
  }

  recover() {
    const r = this._pendingProcess();
    const errors = [];
    for (const e of r.errors) errors.push(typeof e === 'string' ? e : e.error);
    if (Array.isArray(this._recoveryErrors)) for (const e of this._recoveryErrors) errors.push(e);
    this._recoveryErrors = [];
    return { ok: errors.length === 0, processed: r.processed, errors };
  }

  summarySearch(args = {}) {
    if (!this.options.enabled) return disabled();
    const query = String(args.query || '').trim();
    const limit = Math.min(this.options.summaryLimit, clampInt(args.limit, this.options.summaryLimit, 1, 3));
    const maxChars = Math.min(this.options.summaryMaxChars, clampInt(args.maxChars, this.options.summaryMaxChars, 100, 800));
    const now = this._now();
    const index = this.store._readIndex();
    const state = this._analyzeClaims(index.notes, now);
    const conflictIds = new Set(); for (const c of state.conflicts) for (const id of c.ids) conflictIds.add(id);
    const q = query.toLowerCase();
    const matched = [];
    if (q) {
      for (let idx = 0; idx < index.notes.length; idx += 1) {
        const e = index.notes[idx];
        if (Array.isArray(e.correctedBy) && e.correctedBy.length) continue;
        if (state.marks.has(e.id) || conflictIds.has(e.id)) continue;
        if (this._isClaim(e) && !this._validAt(e, now)) continue;
        // Even a query unique to the external claim must respect same-person scope.
        if (e.origin === 'external' && state.authoritativeKeys.has(this._claimKey(e))) continue;
        const body = this._readBody(e);
        if (body === null) continue;
        const inTitle = String(e.title || '').toLowerCase().includes(q);
        const inBody = body.toLowerCase().includes(q);
        if (!inTitle && !inBody) continue;
        const occurrences = body.toLowerCase().split(q).length - 1;
        const score = (inTitle ? 40 : 0) + (inBody ? 10 : 0) + Math.min(20, occurrences * 2) + ((e.origin === 'self' || e.origin === 'user') ? 5 : 0);
        matched.push({ entry: e, body, score, order: idx });
      }
    }
    const hasAuthoritative = matched.some((m) => m.entry.origin === 'self' || m.entry.origin === 'user');
    let candidates = matched;
    if (hasAuthoritative) candidates = candidates.filter((m) => m.entry.origin !== 'external');
    candidates.sort((a, b) => (b.score - a.score) || (a.order - b.order));
    const lines = [];
    const selected = [];
    const matchedIds = new Set(matched.map((m) => m.entry.id));
    for (const c of candidates) {
      if (selected.length >= limit) break;
      const e = c.entry;
      const title = String(e.title || e.id).replace(/\s+/g, ' ').trim();
      const prefix = '- #' + e.id + ' ' + title + '：';
      const sep = lines.length ? '\n' : '';
      const remaining = maxChars - lines.join('\n').length - sep.length;
      if (remaining <= prefix.length) continue;
      const snippet = String(c.body || '').replace(/\s+/g, ' ').trim().slice(0, Math.max(0, remaining - prefix.length)).trimEnd();
      const line = prefix + snippet;
      lines.push(line);
      const origin = ORIGIN_NAMES.includes(e.origin) ? e.origin : 'unknown';
      selected.push({ id: e.id, title: e.title, origin, score: Number(c.score.toFixed(2)), updatedAt: e.updatedAt, snippet });
    }
    const text = lines.join('\n');
    const usage = this._usage();
    usage.retrieval.calls += 1;
    usage.retrieval.hits += selected.length;
    usage.retrieval.promptChars += text.length;
    usage.retrieval.promptTokensEstimate += estimateTokens(text);
    usage.retrieval.lastAt = now;
    for (const s of selected) if (Object.prototype.hasOwnProperty.call(usage.originHits, s.origin)) usage.originHits[s.origin] += 1;
    atomicJson(this._usageFile(), usage);
    const relevantConflicts = state.conflicts.filter((c) => c.ids.some((id) => matchedIds.has(id)) || String(c.person || '').toLowerCase().includes(q) || String(c.scope || '').toLowerCase().includes(q));
    return { ok: true, text, notes: selected, totalChars: text.length, limit, maxChars, conflicts: relevantConflicts };
  }
}
