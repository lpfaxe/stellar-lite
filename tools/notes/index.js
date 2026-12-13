import path from 'node:path';
import { NotesStore, formatNoteLine } from '../../core/notes/store.js';

export function notesRoot(paths) {
  return path.join(paths.dataDir, 'cetus-notes');
}

export function createNotesTool({ paths }) {
  const store = new NotesStore({ root: notesRoot(paths) });
  return async function executeNotes(args = {}) {
    const act = String(args.action || 'list').trim().toLowerCase();
    if (act === 'list') {
      const r = store.list({ query: args.query, limit: args.limit });
      return { ok: true, ...r, notes: r.notes.map((n) => ({ ...n, line: formatNoteLine(n) })) };
    }
    if (act === 'stats') return store.stats();
    if (act === 'read') {
      const r = store.read({ id: args.id, offset: args.offset, maxChars: args.maxChars });
      return r;
    }
    if (act === 'search') {
      const r = store.search({ query: args.query, limit: args.limit });
      return { ...r, notes: (r.notes || []).map((n) => ({ ...n, line: formatNoteLine(n) })) };
    }
    if (act === 'save') {
      const r = store.save({ title: args.title, text: args.text });
      return r.ok ? { ...r, line: formatNoteLine(r.note) } : r;
    }
    if (act === 'update') {
      const r = store.update({ id: args.id, title: args.title, text: args.text });
      return r.ok ? { ...r, line: formatNoteLine(r.note) } : r;
    }
    if (act === 'delete') return store.delete({ id: args.id });
    throw new Error('未知 notes 动作：' + act + '（可用 list/read/search/save/update/delete/stats）');
  };
}
