// notepad.js —— 主人的记事本（长内容，按需读，不占唤醒上下文）。
//
// 和 memory.db 的「重要事实」分工（2026-11-30 主人要求）：
//   · 事实：短（生日/忌口/约定），唤醒时按隐私级注入；
//   · 记事本：长（请假模板、流程、设定、整段原文），默认一个字节都不进提示，
//     她只在主人问起「之前让你记的…」时用 stellar_notepad 现查。
//
// 落盘：<dshHome>/stellar/notepad/
//   · index.json       { version: 1, notes: [{id,title,tags,file,chars,createdAt,updatedAt}] }
//   · notes/<id>.md    正文（纯文本，不塞标题；标题只存索引）
// 一 note 一文件：删一条不会牵连别的；索引坏了可以从 notes/*.md 重建。
import fs from 'node:fs';
import path from 'node:path';

export const NOTEPAD_MAX_NOTES = 200;
export const NOTEPAD_MAX_TITLE = 80;
export const NOTEPAD_MAX_TEXT = 200_000;
export const NOTEPAD_MAX_TAGS = 12;
export const NOTEPAD_MAX_TAG = 24;
const INDEX_VERSION = 1;
const ID_RE = /^n-\d{8}-\d{6}-[a-z0-9]{4}$/;

export function notepadDir(root) {
  return path.join(String(root || ''), 'notepad');
}
function notesDir(root) {
  return path.join(notepadDir(root), 'notes');
}
function indexFile(root) {
  return path.join(notepadDir(root), 'index.json');
}

function atomicWrite(file, text) {
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = file + '.tmp-' + process.pid + '-' + Math.random().toString(16).slice(2, 8);
  const fd = fs.openSync(tmp, 'w', 0o600);
  try {
    fs.writeFileSync(fd, text, 'utf8');
    try { fs.fsyncSync(fd); } catch {}
  } finally {
    try { fs.closeSync(fd); } catch {}
  }
  fs.renameSync(tmp, file);
}

function cleanTitle(raw) {
  return String(raw ?? '').replace(/\s+/g, ' ').trim().slice(0, NOTEPAD_MAX_TITLE);
}

/** tags 收数组或逗号串，去重、限长；不合法就丢掉而不是报错。 */
export function normalizeTags(raw) {
  const list = Array.isArray(raw) ? raw : String(raw ?? '').split(/[,，;；\n]+/);
  const out = [];
  for (const item of list) {
    const tag = String(item ?? '').replace(/\s+/g, ' ').trim().slice(0, NOTEPAD_MAX_TAG);
    if (tag && !out.includes(tag)) out.push(tag);
    if (out.length >= NOTEPAD_MAX_TAGS) break;
  }
  return out;
}

function cleanText(raw) {
  const text = String(raw ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  return text.trim() ? text : '';
}

function newId(now = Date.now()) {
  const d = new Date(now);
  const pad = (n, w = 2) => String(n).padStart(w, '0');
  const stamp = d.getFullYear() + pad(d.getMonth() + 1) + pad(d.getDate()) + '-' + pad(d.getHours()) + pad(d.getMinutes()) + pad(d.getSeconds());
  return 'n-' + stamp + '-' + Math.random().toString(36).slice(2, 6).padEnd(4, '0');
}

/** 索引不存在/坏了：从 notes/*.md 重建（标题取第一行，正文保持原样）。 */
function rebuildIndex(root) {
  const dir = notesDir(root);
  let names = [];
  try { names = fs.readdirSync(dir).filter((n) => n.endsWith('.md')); } catch { names = []; }
  const notes = [];
  for (const name of names) {
    if (notes.length >= NOTEPAD_MAX_NOTES) break;
    const id = name.slice(0, -3);
    if (!ID_RE.test(id)) continue;
    let text = '';
    let st = null;
    try {
      text = fs.readFileSync(path.join(dir, name), 'utf8');
      st = fs.statSync(path.join(dir, name));
    } catch { continue; }
    const first = text.split('\n').map((s) => s.trim()).find(Boolean) || id;
    notes.push({
      id,
      title: cleanTitle(first.replace(/^#+\s*/, '')),
      tags: [],
      file: name,
      chars: text.length,
      createdAt: st ? st.birthtimeMs || st.mtimeMs : Date.now(),
      updatedAt: st ? st.mtimeMs : Date.now(),
    });
  }
  notes.sort((a, b) => b.updatedAt - a.updatedAt);
  return { version: INDEX_VERSION, notes };
}

function readIndex(root) {
  try {
    const parsed = JSON.parse(fs.readFileSync(indexFile(root), 'utf8'));
    if (!parsed || !Array.isArray(parsed.notes)) return rebuildIndex(root);
    const notes = parsed.notes
      .filter((n) => n && ID_RE.test(String(n.id || '')))
      .map((n) => ({
        id: String(n.id),
        title: cleanTitle(n.title) || String(n.id),
        tags: normalizeTags(n.tags),
        file: String(n.file || (n.id + '.md')),
        chars: Number.isFinite(Number(n.chars)) ? Math.max(0, Number(n.chars)) : 0,
        createdAt: Number(n.createdAt) || 0,
        updatedAt: Number(n.updatedAt) || 0,
      }));
    return { version: INDEX_VERSION, notes };
  } catch {
    return rebuildIndex(root);
  }
}

function writeIndex(root, index) {
  atomicWrite(indexFile(root), JSON.stringify({ version: INDEX_VERSION, notes: index.notes }, null, 2) + '\n');
}

function findNote(index, id) {
  const want = String(id ?? '').trim();
  if (!ID_RE.test(want)) return null;
  return index.notes.find((n) => n.id === want) || null;
}

function notePath(root, entry) {
  return path.join(notesDir(root), entry.file || (entry.id + '.md'));
}

export function listNotes({ root, limit = 50 } = {}) {
  const index = readIndex(root);
  const n = Math.max(1, Math.min(NOTEPAD_MAX_NOTES, Math.floor(Number(limit) || 50)));
  return { notes: index.notes.slice(0, n), total: index.notes.length, dir: notepadDir(root) };
}

export function getNote({ root, id, maxChars = 20000 } = {}) {
  const index = readIndex(root);
  const entry = findNote(index, id);
  if (!entry) return { ok: false, message: '没有这条记事（id 不对或已经删了）' };
  let body = '';
  try {
    body = fs.readFileSync(notePath(root, entry), 'utf8');
  } catch {
    return { ok: false, message: '索引里有这条，但正文文件不见了：' + entry.file };
  }
  const cap = Math.max(200, Math.min(NOTEPAD_MAX_TEXT, Math.floor(Number(maxChars) || 20000)));
  const truncated = body.length > cap;
  return { ok: true, note: entry, body: truncated ? body.slice(0, cap) : body, truncated, chars: body.length };
}

export function searchNotes({ root, query, limit = 10 } = {}) {
  const q = String(query ?? '').trim().toLowerCase();
  if (!q) return { notes: [], total: 0, message: '要给 query（标题、标签或正文里的词）' };
  const index = readIndex(root);
  const hits = [];
  for (const entry of index.notes) {
    let body = '';
    try { body = fs.readFileSync(notePath(root, entry), 'utf8'); } catch { body = ''; }
    const title = entry.title.toLowerCase();
    const tags = entry.tags.join(' ').toLowerCase();
    const text = body.toLowerCase();
    const inTitle = title.includes(q);
    const inTags = tags.includes(q);
    const at = text.indexOf(q);
    if (!inTitle && !inTags && at < 0) continue;
    let score = (inTitle ? 10 : 0) + (inTags ? 6 : 0) + (at >= 0 ? 3 : 0);
    if (title.startsWith(q)) score += 4;
    const from = at >= 0 ? Math.max(0, at - 40) : 0;
    const snippet = (at >= 0 ? body.slice(from, from + 120) : body.slice(0, 120)).replace(/\s+/g, ' ').trim();
    hits.push({ entry, score, snippet });
  }
  hits.sort((a, b) => b.score - a.score || b.entry.updatedAt - a.entry.updatedAt);
  const n = Math.max(1, Math.min(50, Math.floor(Number(limit) || 10)));
  return {
    notes: hits.slice(0, n).map((h) => ({ ...h.entry, snippet: h.snippet })),
    total: hits.length,
    query: q,
  };
}

export function saveNote({ root, title, text, tags } = {}) {
  const t = cleanTitle(title);
  const body = cleanText(text);
  if (!t) return { ok: false, message: '要给标题（最多 ' + NOTEPAD_MAX_TITLE + ' 字）' };
  if (!body) return { ok: false, message: '正文不能为空' };
  if (body.length > NOTEPAD_MAX_TEXT) return { ok: false, message: '正文太长（上限 ' + NOTEPAD_MAX_TEXT + ' 字符）' };
  const index = readIndex(root);
  if (index.notes.length >= NOTEPAD_MAX_NOTES) {
    return { ok: false, message: '记事本已满（上限 ' + NOTEPAD_MAX_NOTES + ' 条），先删掉不用的再存' };
  }
  const now = Date.now();
  let id = newId(now);
  for (let i = 0; i < 5 && index.notes.some((n) => n.id === id); i += 1) id = newId(now + i + 1);
  const entry = {
    id,
    title: t,
    tags: normalizeTags(tags),
    file: id + '.md',
    chars: body.length,
    createdAt: now,
    updatedAt: now,
  };
  atomicWrite(notePath(root, entry), body);
  index.notes.unshift(entry);
  writeIndex(root, index);
  return { ok: true, note: entry };
}

export function updateNote({ root, id, title, text, tags } = {}) {
  const index = readIndex(root);
  const entry = findNote(index, id);
  if (!entry) return { ok: false, message: '没有这条记事（id 不对或已经删了）' };
  let body = '';
  try { body = fs.readFileSync(notePath(root, entry), 'utf8'); } catch {
    return { ok: false, message: '索引里有这条，但正文文件不见了：' + entry.file };
  }
  if (title !== undefined) {
    const t = cleanTitle(title);
    if (!t) return { ok: false, message: '标题不能为空' };
    entry.title = t;
  }
  if (tags !== undefined) entry.tags = normalizeTags(tags);
  if (text !== undefined) {
    const next = cleanText(text);
    if (!next) return { ok: false, message: '正文不能为空' };
    if (next.length > NOTEPAD_MAX_TEXT) return { ok: false, message: '正文太长（上限 ' + NOTEPAD_MAX_TEXT + ' 字符）' };
    body = next;
    entry.chars = body.length;
    atomicWrite(notePath(root, entry), body);
  }
  entry.updatedAt = Date.now();
  writeIndex(root, index);
  return { ok: true, note: entry };
}

export function deleteNote({ root, id } = {}) {
  const index = readIndex(root);
  const entry = findNote(index, id);
  if (!entry) return { ok: false, message: '没有这条记事（id 不对或已经删了）' };
  try { fs.unlinkSync(notePath(root, entry)); } catch {}
  index.notes = index.notes.filter((n) => n.id !== entry.id);
  writeIndex(root, index);
  return { ok: true, note: entry };
}

/** 工具列表/控制台用的一行；正文永远不在这里出现。 */
export function formatNoteLine(entry) {
  const tags = Array.isArray(entry.tags) && entry.tags.length ? '｜' + entry.tags.join(' ') : '';
  return '#' + entry.id + ' ' + entry.title + tags + '｜' + entry.chars + ' 字';
}
