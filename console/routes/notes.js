import path from 'node:path';
import { sendJson } from '../http-util.js';
import { NotesStore } from '../../core/notes/store.js';

export async function handleNotesRoutes({ req, res, url, app }) {
  if (req.method !== 'GET') return false;
  if (!url.pathname.startsWith('/api/notes')) return false;
  const store = new NotesStore({ root: path.join(app.paths.dataDir, 'cetus-notes') });
  if (url.pathname === '/api/notes' || url.pathname === '/api/notes/stats') {
    if (url.pathname === '/api/notes/stats') return sendJson(res, 200, { ok: true, ...store.stats() });
    const q = url.searchParams.get('query') || '';
    const limit = url.searchParams.get('limit') || 100;
    const r = q ? store.search({ query: q, limit }) : store.list({ limit });
    return sendJson(res, 200, { ok: true, ...r });
  }
  if (url.pathname === '/api/notes/detail') {
    const r = store.read({
      id: url.searchParams.get('id') || '',
      offset: url.searchParams.get('offset') || 0,
      maxChars: url.searchParams.get('maxChars') || 200000,
    });
    return sendJson(res, r.ok ? 200 : 404, r);
  }
  return false;
}
