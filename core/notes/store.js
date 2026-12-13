import fs from 'node:fs';
import path from 'node:path';

export const NOTES_MAX_BYTES = 256 * 1024 * 1024;
const INDEX_VERSION = 1;
const ID_RE = /^cn-\d{8}-\d{6}-[a-z0-9]{4}$/;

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
    return {
      id,
      title: cleanTitle(raw?.title, id),
      file,
      bytes: Math.max(0, Number(raw?.bytes) || 0),
      createdAt: Number(raw?.createdAt) || 0,
      updatedAt: Number(raw?.updatedAt) || 0,
    };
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
        });
      } catch {}
    }
    notes.sort((a, b) => b.updatedAt - a.updatedAt);
    return { version: INDEX_VERSION, totalBytes: notes.reduce((s, n) => s + n.bytes, 0), notes };
  }

  _readIndex() {
    try {
      const raw = JSON.parse(fs.readFileSync(indexFile(this.root), 'utf8'));
      const notes = Array.isArray(raw?.notes) ? raw.notes.map((n) => this._cleanEntry(n)).filter(Boolean) : [];
      return { version: INDEX_VERSION, totalBytes: notes.reduce((s, n) => s + n.bytes, 0), notes };
    } catch {
      return this._rebuild();
    }
  }

  _writeIndex(index) {
    atomicWrite(indexFile(this.root), JSON.stringify({ version: INDEX_VERSION, notes: index.notes }, null, 2) + '\n');
  }

  _find(index, id) {
    const want = String(id || '').trim();
    return ID_RE.test(want) ? index.notes.find((n) => n.id === want) || null : null;
  }

  list({ query = '', limit = 100 } = {}) {
    const index = this._readIndex();
    const q = String(query || '').trim().toLowerCase();
    let notes = index.notes;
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
    const entry = this._find(index, id);
    if (!entry) return { ok: false, message: '没有这条笔记（id 不对或已经删了）' };
    let body = '';
    try { body = fs.readFileSync(notePath(this.root, entry), 'utf8'); }
    catch { return { ok: false, message: '索引里有这条，但正文文件不见了：' + entry.file }; }
    const off = Math.max(0, Math.floor(Number(offset) || 0));
    const cap = Math.max(200, Math.min(2_000_000, Math.floor(Number(maxChars) || 200000)));
    const slice = body.slice(off, off + cap);
    return { ok: true, note: entry, body: slice, offset: off, chars: body.length, truncated: off + slice.length < body.length };
  }

  save({ title, text } = {}) {
    const index = this._readIndex();
    const body = cleanText(text);
    const bytes = Buffer.byteLength(body, 'utf8');
    if (index.totalBytes + bytes > this.maxBytes) {
      return { ok: false, message: 'Cetus 笔记总量上限 ' + Math.round(this.maxBytes / 1024 / 1024) + 'MB，已存 ' + (index.totalBytes / 1024 / 1024).toFixed(2) + 'MB，这条会超限。' };
    }
    const now = Date.now();
    let id = newId(now);
    for (let i = 0; i < 5 && index.notes.some((n) => n.id === id); i += 1) id = newId(now + i + 1);
    const entry = {
      id,
      title: cleanTitle(title, '笔记 ' + fmtStamp(now)),
      file: id + '.md',
      bytes,
      createdAt: now,
      updatedAt: now,
    };
    atomicWrite(notePath(this.root, entry), body);
    index.notes.unshift(entry);
    this._writeIndex(index);
    return { ok: true, note: entry };
  }

  update({ id, title, text } = {}) {
    const index = this._readIndex();
    const entry = this._find(index, id);
    if (!entry) return { ok: false, message: '没有这条笔记（id 不对或已经删了）' };
    let body = '';
    try { body = fs.readFileSync(notePath(this.root, entry), 'utf8'); }
    catch { return { ok: false, message: '索引里有这条，但正文文件不见了：' + entry.file }; }
    if (title !== undefined) entry.title = cleanTitle(title, entry.title);
    if (text !== undefined) {
      const next = cleanText(text);
      const nextBytes = Buffer.byteLength(next, 'utf8');
      const projected = index.totalBytes - entry.bytes + nextBytes;
      if (projected > this.maxBytes) {
        return { ok: false, message: 'Cetus 笔记总量上限 ' + Math.round(this.maxBytes / 1024 / 1024) + 'MB，修改后会超限。' };
      }
      body = next;
      entry.bytes = nextBytes;
      atomicWrite(notePath(this.root, entry), body);
    }
    entry.updatedAt = Date.now();
    this._writeIndex(index);
    return { ok: true, note: entry };
  }

  delete({ id } = {}) {
    const index = this._readIndex();
    const entry = this._find(index, id);
    if (!entry) return { ok: false, message: '没有这条笔记（id 不对或已经删了）' };
    try { fs.unlinkSync(notePath(this.root, entry)); } catch {}
    index.notes = index.notes.filter((n) => n.id !== entry.id);
    this._writeIndex(index);
    return { ok: true, note: entry };
  }

  search({ query = '', limit = 20 } = {}) {
    const q = String(query || '').trim().toLowerCase();
    if (!q) return { ok: true, notes: [], total: 0, message: '要给 query' };
    const index = this._readIndex();
    const hits = [];
    for (const entry of index.notes) {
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
