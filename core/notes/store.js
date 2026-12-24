import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { normalizeSourceRefs } from '../life/work-cards.js';

export const NOTES_MAX_BYTES = 256 * 1024 * 1024;
export const NOTES_MAX_REFS = 512;
const INDEX_VERSION = 1;
const ID_RE = /^cn-\d{8}-\d{6}-[a-z0-9]{4}$/;
const ORIGINS = new Set(['self', 'user', 'external', 'unknown']);
const META_STRINGS = { author: 120, kind: 40, person: 120, personKey: 160, scope: 120, claim: 2000, archiveId: 80 };
const META_BOOLEANS = ['pinned', 'explicitCorrection', 'protected'];
const META_TIME = ['validFrom', 'validUntil', 'lastUsedAt'];
const META_ID_ARRAYS = ['supersedes', 'correctedBy', 'mergedFrom'];

function atomicWrite(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp-' + process.pid + '-' + Math.random().toString(16).slice(2, 8);
  const fd = fs.openSync(tmp, 'w', 0o600);
  try { fs.writeFileSync(fd, text, 'utf8'); try { fs.fsyncSync(fd); } catch {} }
  finally { try { fs.closeSync(fd); } catch {} }
  fs.renameSync(tmp, file);
}

function cleanTitle(raw, fallback = '') {
  const t = String(raw ?? '').replace(/\s+/g, ' ').trim().slice(0, 160);
  return t || fallback;
}

function cleanText(raw) {
  return String(raw ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

function fmtStamp(now = Date.now()) {
  const d = new Date(now);
  const p = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
}

function newId(now = Date.now()) {
  const d = new Date(now);
  const p = (n) => String(n).padStart(2, '0');
  const stamp = d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-' + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds());
  return 'cn-' + stamp + '-' + Math.random().toString(36).slice(2, 6).padEnd(4, '0');
}

function sha256(s) { return createHash('sha256').update(String(s)).digest('hex'); }

/** The revision used by notes is always derived from persisted title + body, never trusted from disk. */
export function revisionOfEntry(entry, body) {
  return sha256(String(entry?.title || '') + '\n' + String(body ?? ''));
}

function timeValue(raw) {
  if (raw === null || raw === '' || raw === undefined) return null;
  if (typeof raw === 'number') return Number.isFinite(raw) && raw >= 0 ? raw : undefined;
  if (typeof raw === 'string') {
    const n = Number(raw);
    if (Number.isFinite(n) && raw.trim() !== '') return n >= 0 ? n : undefined;
    const t = Date.parse(raw);
    if (Number.isFinite(t) && t >= 0) return t;
  }
  return undefined;
}

function cleanIdList(raw, max = 64) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw) { const id = String(item || '').trim(); if (ID_RE.test(id) && !out.includes(id)) out.push(id); if (out.length >= max) break; }
  return out;
}

/** Apply caller-provided note metadata to an entry in place. Unknown keys are deliberately ignored. */
function applyMeta(entry, raw) {
  if (!raw || typeof raw !== 'object') return entry;
  if (typeof raw.origin === 'string' && ORIGINS.has(raw.origin)) entry.origin = raw.origin;
  for (const [key, max] of Object.entries(META_STRINGS)) {
    if (raw[key] === undefined) continue;
    if (raw[key] === null || raw[key] === '') { delete entry[key]; continue; }
    let value = String(raw[key]).normalize('NFC').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
    if (key === 'kind') value = value.toLowerCase();
    if (key === 'archiveId' && !/^[a-zA-Z0-9._-]+$/.test(value)) continue;
    if (value) entry[key] = value; else delete entry[key];
  }
  for (const key of META_BOOLEANS) {
    if (raw[key] === undefined) continue;
    if (raw[key] === true) entry[key] = true; else delete entry[key];
  }
  for (const key of META_TIME) {
    if (raw[key] === undefined) continue;
    const value = timeValue(raw[key]);
    if (value === null) delete entry[key]; else if (value !== undefined) entry[key] = value;
  }
  if (raw.useCount !== undefined) {
    const n = Math.floor(Number(raw.useCount));
    if (Number.isFinite(n) && n > 0) entry.useCount = Math.min(1e9, n); else delete entry.useCount;
  }
  for (const key of META_ID_ARRAYS) {
    if (raw[key] === undefined) continue;
    const list = raw[key] === null ? [] : cleanIdList(raw[key], key === 'mergedFrom' ? 256 : 64);
    if (list.length) entry[key] = list; else delete entry[key];
  }
  if (Array.isArray(raw.authors)) {
    const authors = [];
    for (const a of raw.authors) { const v = String(a ?? '').replace(/\s+/g, ' ').trim().slice(0, 120); if (v && !authors.includes(v)) authors.push(v); if (authors.length >= 32) break; }
    if (authors.length > 1) entry.authors = authors; else delete entry.authors;
  }
  return entry;
}

function cleanRedirects(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [oldId, value] of Object.entries(raw)) {
    if (!ID_RE.test(oldId)) continue;
    const to = String(value?.to || '').trim();
    if (!ID_RE.test(to) || to === oldId) continue;
    const item = { to, at: Number(value?.at) || 0 };
    const archiveId = String(value?.archiveId || '').trim();
    if (/^[a-zA-Z0-9._-]{1,80}$/.test(archiveId)) item.archiveId = archiveId;
    out[oldId] = item;
  }
  return out;
}

function noteDir(root) { return path.join(root, 'notes'); }
function indexFile(root) { return path.join(root, 'index.json'); }
function notePath(root, entry) { return path.join(noteDir(root), String(entry.file || (entry.id + '.md'))); }

export class NotesStore {
  constructor({ root, maxBytes = NOTES_MAX_BYTES } = {}) {
    this.root = String(root || '');
    this.maxBytes = Math.max(1, Number(maxBytes) || NOTES_MAX_BYTES);
    fs.mkdirSync(noteDir(this.root), { recursive: true });
  }

  _cleanEntry(raw) {
    const id = String(raw?.id || '').trim();
    if (!ID_RE.test(id)) return null;
    const file = String(raw?.file || (id + '.md')).replace(/[^a-zA-Z0-9._-]/g, '');
    if (!file.endsWith('.md')) return null;
    const entry = {
      id,
      title: cleanTitle(raw?.title, id),
      file,
      bytes: Math.max(0, Number(raw?.bytes) || 0),
      createdAt: Number(raw?.createdAt) || 0,
      updatedAt: Number(raw?.updatedAt) || 0,
      ...(/^[a-f0-9]{64}$/.test(String(raw?.hash || '')) ? { hash: String(raw.hash) } : {}),
    };
    if (Array.isArray(raw?.sourceRefs) && raw.sourceRefs.length) entry.sourceRefs = normalizeSourceRefs(raw.sourceRefs).slice(0, NOTES_MAX_REFS);
    applyMeta(entry, raw);
    return entry;
  }

  _rebuild() {
    const dir = noteDir(this.root);
    const notes = [];
    let names = [];
    try { names = fs.readdirSync(dir).filter((n) => n.endsWith('.md')); } catch {}
    for (const name of names) {
      const id = name.slice(0, -3);
      if (!ID_RE.test(id)) continue;
      try {
        const full = path.join(dir, name);
        const st = fs.statSync(full);
        const body = fs.readFileSync(full, 'utf8');
        const first = body.split('\n').map((x) => x.trim()).find(Boolean) || id;
        notes.push({
          id,
          title: cleanTitle(first.replace(/^#+\s*/, ''), id),
          file: name,
          bytes: Buffer.byteLength(body, 'utf8'),
          createdAt: st.birthtimeMs || st.mtimeMs,
          updatedAt: st.mtimeMs,
          hash: sha256(body),
        });
      } catch {}
    }
    notes.sort((a, b) => b.updatedAt - a.updatedAt);
    let redirects = {};
    try {
      const ledger = JSON.parse(fs.readFileSync(path.join(this.root, 'organizer', 'redirects.json'), 'utf8'));
      redirects = cleanRedirects(ledger?.redirects);
    } catch {}
    const present = new Set(notes.map((n) => n.id));
    const before = notes.length;
    const filtered = notes.filter((n) => !(redirects[n.id] && present.has(redirects[n.id].to)));
    // Only keep redirects whose target survived the rebuild; otherwise no note would be reachable.
    for (const key of Object.keys(redirects)) {
      if (!present.has(redirects[key].to) && !present.has(key)) delete redirects[key];
    }
    if (filtered.length !== before) notes.splice(0, notes.length, ...filtered);
    return { version: INDEX_VERSION, totalBytes: notes.reduce((s, n) => s + n.bytes, 0), notes, redirects };
  }

  _readIndex() {
    try {
      const raw = JSON.parse(fs.readFileSync(indexFile(this.root), 'utf8'));
      const notes = Array.isArray(raw?.notes) ? raw.notes.map((n) => this._cleanEntry(n)).filter(Boolean) : [];
      return { version: INDEX_VERSION, totalBytes: notes.reduce((s, n) => s + n.bytes, 0), notes, redirects: cleanRedirects(raw?.redirects) };
    } catch {
      return this._rebuild();
    }
  }

  _writeIndex(index) {
    const out = { version: INDEX_VERSION, notes: index.notes };
    const redirects = cleanRedirects(index.redirects);
    if (Object.keys(redirects).length) out.redirects = redirects;
    atomicWrite(indexFile(this.root), JSON.stringify(out, null, 2) + '\n');
  }

  _find(index, id) {
    const want = String(id || '').trim();
    return ID_RE.test(want) ? index.notes.find((n) => n.id === want) || null : null;
  }

  _resolve(index, id) {
    let current = String(id || '').trim();
    if (!ID_RE.test(current)) return null;
    let redirect = null; const start = current; const seen = new Set();
    for (let i = 0; i < 24; i += 1) {
      const entry = index.notes.find((n) => n.id === current);
      if (entry) return { entry, from: start === current ? '' : start, redirect };
      if (seen.has(current)) break;
      seen.add(current);
      const next = index.redirects?.[current];
      if (!next) break;
      if (start === current) redirect = next;
      current = next.to;
    }
    return null;
  }

  list({ query = '', limit = 100, includeCorrected = false } = {}) {
    const index = this._readIndex();
    const q = String(query || '').trim().toLowerCase();
    let notes = includeCorrected ? index.notes : index.notes.filter((n) => !(Array.isArray(n.correctedBy) && n.correctedBy.length));
    const now = Date.now();
    notes = notes.filter((n) => !(n.validUntil !== undefined && n.validUntil !== null && Number(n.validUntil) <= now));
    if (q) notes = notes.filter((n) => n.title.toLowerCase().includes(q));
    const n = Math.max(1, Math.min(500, Math.floor(Number(limit) || 100)));
    return { ok: true, notes: notes.slice(0, n), total: notes.length, totalBytes: index.totalBytes, maxBytes: this.maxBytes };
  }

  stats() {
    const index = this._readIndex();
    return { ok: true, count: index.notes.length, totalBytes: index.totalBytes, maxBytes: this.maxBytes };
  }

  read({ id, offset = 0, maxChars = 200000 } = {}) {
    const index = this._readIndex();
    const resolved = this._resolve(index, id);
    if (!resolved) return { ok: false, message: '没有这条笔记（id 不对或已经删了）' };
    const entry = resolved.entry;
    let body = '';
    try { body = fs.readFileSync(notePath(this.root, entry), 'utf8'); }
    catch { return { ok: false, message: '索引里有这条，但正文文件不见了：' + entry.file }; }
    const off = Math.max(0, Math.floor(Number(offset) || 0));
    const cap = Math.max(200, Math.min(2_000_000, Math.floor(Number(maxChars) || 200000)));
    const slice = body.slice(off, off + cap);
    const out = { ok: true, note: entry, body: slice, offset: off, chars: body.length, truncated: off + slice.length < body.length };
    if (resolved.from) { out.redirectedFrom = resolved.from; out.redirect = resolved.redirect; }
    return out;
  }

  save(args = {}) {
    const { title, text, body: bodyAlias, sourceRefs } = args || {};
    const index = this._readIndex();
    const body = cleanText(text !== undefined ? text : bodyAlias);
    const bytes = Buffer.byteLength(body, 'utf8');
    const hash = sha256(body);
    const cleanTitleText = cleanTitle(title, '笔记 ' + fmtStamp(Date.now()));
    const refs = normalizeSourceRefs(sourceRefs || []).slice(0, NOTES_MAX_REFS);
    // 同内容保存是幂等的：不新增条目、不更新时间，也不产生“进展”证据。
    for (const prior of index.notes) {
      let priorHash = prior.hash; let priorBody = null;
      if (!priorHash) try { priorBody = fs.readFileSync(notePath(this.root, prior), 'utf8'); priorHash = sha256(priorBody); } catch {}
      if (priorHash === hash) {
        return { ok: true, note: prior, deduped: true, created: false, changed: false, hash, revision: revisionOfEntry(prior, priorBody ?? body), content: priorBody ?? body, sourceRefs: prior.sourceRefs || [] };
      }
    }
    if (index.totalBytes + bytes > this.maxBytes) {
      return { ok: false, message: '私人笔记总量上限 ' + Math.round(this.maxBytes / 1024 / 1024) + 'MB，已存 ' + (index.totalBytes / 1024 / 1024).toFixed(2) + 'MB，这条会超限。' };
    }
    const now = Date.now();
    let id = newId(now);
    for (let i = 0; i < 5 && index.notes.some((n) => n.id === id); i += 1) id = newId(now + i + 1);
    const entry = {
      id,
      title: cleanTitleText,
      file: id + '.md',
      bytes,
      hash,
      createdAt: now,
      updatedAt: now,
    };
    if (refs.length) entry.sourceRefs = refs;
    applyMeta(entry, args);
    atomicWrite(notePath(this.root, entry), body);
    index.notes.unshift(entry);
    this._writeIndex(index);
    return { ok: true, note: entry, created: true, changed: true, hash, revision: revisionOfEntry(entry, body), content: body, sourceRefs: [...refs] };
  }

  update(args = {}) {
    const { id, title, text, body: bodyAlias, sourceRefs, touch = true } = args || {};
    const index = this._readIndex();
    const entry = this._find(index, id);
    if (!entry) return { ok: false, message: '没有这条笔记（id 不对或已经删了）' };
    let body = '';
    try { body = fs.readFileSync(notePath(this.root, entry), 'utf8'); }
    catch { return { ok: false, message: '索引里有这条，但正文文件不见了：' + entry.file }; }
    const oldTitle = entry.title, oldBody = body;
    const oldRefs = Array.isArray(entry.sourceRefs) ? [...entry.sourceRefs] : [];
    const oldMeta = JSON.stringify(this._cleanEntry({ ...entry, sourceRefs: entry.sourceRefs || [] }));
    const oldRevision = revisionOfEntry(entry, body);
    const next = this._cleanEntry(entry);
    next.title = title !== undefined ? cleanTitle(title, entry.title) : entry.title;
    const nextText = text !== undefined ? text : bodyAlias;
    const nextBody = nextText !== undefined ? cleanText(nextText) : body;
    const refsProvided = sourceRefs !== undefined;
    const nextRefs = refsProvided ? normalizeSourceRefs(sourceRefs || []).slice(0, NOTES_MAX_REFS) : (Array.isArray(entry.sourceRefs) ? [...entry.sourceRefs] : []);
    if (refsProvided) { if (nextRefs.length) next.sourceRefs = nextRefs; else delete next.sourceRefs; }
    applyMeta(next, args);
    const nextMeta = JSON.stringify(this._cleanEntry({ ...next, sourceRefs: next.sourceRefs || [] }));
    const textChanged = nextBody !== oldBody || next.title !== oldTitle;
    const sourcesChanged = refsProvided && JSON.stringify(nextRefs) !== JSON.stringify(oldRefs);
    const metaChanged = nextMeta !== oldMeta;
    const changed = next.title !== oldTitle || nextBody !== oldBody || sourcesChanged || metaChanged;
    const revision = revisionOfEntry(next, nextBody);
    if (!changed) return { ok: true, note: entry, changed: false, hash: sha256(oldBody), revision, content: oldBody, sourceRefs: nextRefs };
    if (nextText !== undefined && nextBody !== oldBody) {
      const nextBytes = Buffer.byteLength(nextBody, 'utf8');
      const projected = index.totalBytes - entry.bytes + nextBytes;
      if (projected > this.maxBytes) {
        return { ok: false, message: '私人笔记总量上限 ' + Math.round(this.maxBytes / 1024 / 1024) + 'MB，修改后会超限。' };
      }
    }
    next.bytes = Buffer.byteLength(nextBody, 'utf8');
    next.hash = sha256(nextBody);
    next.updatedAt = touch === false ? entry.updatedAt : Date.now();
    if (nextBody !== oldBody || next.title !== oldTitle) atomicWrite(notePath(this.root, next), nextBody);
    index.notes = index.notes.map((n) => n.id === entry.id ? next : n);
    this._writeIndex(index);
    return { ok: true, note: next, changed: true, hash: next.hash, revision, content: nextBody, previousRevision: oldRevision, previousContent: { title: oldTitle, text: oldBody }, previousSourceRefs: oldRefs };
  }

  delete({ id } = {}) {
    const index = this._readIndex();
    const entry = this._find(index, id);
    if (!entry) return { ok: false, message: '没有这条笔记（id 不对或已经删了）' };
    try { fs.unlinkSync(notePath(this.root, entry)); } catch {}
    const removed = entry.id;
    index.notes = index.notes.filter((n) => n.id !== removed);
    if (index.redirects) for (const key of Object.keys(index.redirects)) if (index.redirects[key].to === removed || key === removed) delete index.redirects[key];
    this._writeIndex(index);
    return { ok: true, note: entry };
  }

  search({ query = '', limit = 20, includeCorrected = false } = {}) {
    const q = String(query || '').trim().toLowerCase();
    if (!q) return { ok: true, notes: [], total: 0, message: '要给 query' };
    const index = this._readIndex();
    const hits = [];
    const now = Date.now();
    for (const entry of index.notes) {
      if (!includeCorrected && Array.isArray(entry.correctedBy) && entry.correctedBy.length) continue;
      if (entry.validUntil !== undefined && entry.validUntil !== null && Number(entry.validUntil) <= now) continue;
      let body = '';
      try {
        const st = fs.statSync(notePath(this.root, entry));
        if (st.size <= 2 * 1024 * 1024) body = fs.readFileSync(notePath(this.root, entry), 'utf8');
      } catch {}
      const inTitle = entry.title.toLowerCase().includes(q);
      const at = body.toLowerCase().indexOf(q);
      if (!inTitle && at < 0) continue;
      hits.push({ entry, snippet: at >= 0 ? body.slice(Math.max(0, at - 40), at + 120).replace(/\s+/g, ' ').trim() : entry.title });
    }
    hits.sort((a, b) => b.entry.updatedAt - a.entry.updatedAt);
    const n = Math.max(1, Math.min(100, Math.floor(Number(limit) || 20)));
    return { ok: true, notes: hits.slice(0, n).map((h) => ({ ...h.entry, snippet: h.snippet })), total: hits.length, totalBytes: index.totalBytes, maxBytes: this.maxBytes };
  }
}

export function formatNoteLine(entry) {
  return '#' + entry.id + ' ' + entry.title + ' | ' + (entry.bytes / 1024).toFixed(1) + 'KB';
}
