import { checkPermission } from '../../core/security/guards.js';
import { listNotes, searchNotes, getNote, saveNote, updateNote, deleteNote } from './core.js';

export function createNotepadTool({ paths }) {
  const root = paths.dataDir;
  return async function executeNotepad(args = {}, ctx = {}) {
    checkPermission(ctx, 'owner');
    const act = String(args.action || 'list').trim().toLowerCase();
    if (act === 'list') return listNotes({ root, limit: Number(args.limit) || 50 });
    if (act === 'search') return searchNotes({ root, query: String(args.query || ''), limit: Number(args.limit) || 10 });
    if (act === 'read') return getNote({ root, id: String(args.id || ''), maxChars: Number(args.maxChars) || 20000 });
    if (act === 'save') return saveNote({ root, title: args.title, text: args.text, tags: args.tags });
    if (act === 'update') return updateNote({ root, id: String(args.id || ''), title: args.title, text: args.text, tags: args.tags });
    if (act === 'delete') return deleteNote({ root, id: String(args.id || '') });
    throw new Error(`未知 notepad 动作：${act}`);
  };
}
