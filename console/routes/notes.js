import fs from 'node:fs';
import path from 'node:path';
import { sendJson, readJsonBody } from '../http-util.js';
import { NotesStore } from '../../core/notes/store.js';
import { NotesOrganizer, organizeSettingsFromConfig, resolveNotesRole } from '../../core/notes/organize.js';

function organizeErrorStatus(code) {
  if (code === 'NOTES_ORGANIZE_DISABLED' || code === 'NOTES_APPLY_DISABLED' || code === 'NOTES_OWNER_ONLY') return 403;
  if (code === 'PLAN_STALE' || code === 'RESTORE_STALE' || code === 'ARCHIVE_NOT_COMMITTED' || code === 'ARCHIVE_INVALID' || code === 'PLAN_INVALID' || code === 'PLAN_EXPIRED' || code === 'CONFIRM_BINDING_MISMATCH') return 409;
  if (code === 'PLAN_NOT_FOUND' || code === 'ARCHIVE_NOT_FOUND') return 404;
  return 400;
}

export async function handleNotesRoutes({ req, res, url, app, auth }) {
  if (!url.pathname.startsWith('/api/notes')) return false;
  const method = req.method || 'GET';
  const pathname = url.pathname;
  const isOrganize = pathname.startsWith('/api/notes/organize/');
  if (method !== 'GET' && !(method === 'POST' && isOrganize)) return false;
  const store = new NotesStore({ root: path.join(app.paths.dataDir, 'cetus-notes') });

  if (pathname === '/api/notes' || pathname === '/api/notes/stats') {
    if (method !== 'GET') return false;
    if (pathname === '/api/notes/stats') return sendJson(res, 200, { ok: true, ...store.stats() });
    const q = url.searchParams.get('query') || '';
    const limit = url.searchParams.get('limit') || 100;
    const r = q ? store.search({ query: q, limit }) : store.list({ limit });
    return sendJson(res, 200, { ok: true, ...r });
  }
  if (pathname === '/api/notes/detail') {
    if (method !== 'GET') return false;
    const r = store.read({
      id: url.searchParams.get('id') || '',
      offset: url.searchParams.get('offset') || 0,
      maxChars: url.searchParams.get('maxChars') || 200000,
    });
    return sendJson(res, r.ok ? 200 : 404, r);
  }
  if (!isOrganize) return false;

  // Organizer preview/apply/undo are owner-only. A model tool or a bare HTTP request cannot self-confirm.
  let authed = false;
  try { authed = Boolean(auth && typeof auth.isAuthed === 'function' && auth.isAuthed(req)); } catch { authed = false; }
  if (!authed) return sendJson(res, 401, { ok: false, code: 'NOTES_OWNER_ONLY', message: '笔记整理仅限已登录的主人访问。' });
  if (method === 'POST') {
    if (typeof auth.requireLocalOrAllowedWrite !== 'function') return sendJson(res, 403, { ok: false, code: 'NOTES_OWNER_ONLY', message: '写入仅限本地主人或白名单来源。' });
    let allowed = false;
    try { allowed = Boolean(auth.requireLocalOrAllowedWrite(req, res)); } catch { allowed = false; }
    if (res.headersSent) return true;
    if (!allowed) return res.headersSent ? true : sendJson(res, 403, { ok: false, code: 'NOTES_OWNER_ONLY', message: '写入仅限本地主人或白名单来源。' });
  }

  const config = typeof app.getConfig === 'function' ? (app.getConfig() || {}) : {};
  // Existing supervised installations get owner-only preview, never implicit write access.
  const options = organizeSettingsFromConfig(config);
  if (!options.enabled && process.env.STELLAR_LITE_WATCHDOG === '1'
      && process.env.STELLAR_LITE_INSTANCE === resolveNotesRole(config)) {
    // readConfig merges config.example.json. Distinguish its false from an explicit opt-out.
    try {
      const disk = JSON.parse(fs.readFileSync(app.paths.configFile, 'utf8'));
      if (disk && typeof disk === 'object' && !Array.isArray(disk) && !Object.hasOwn(disk, 'notesOrganize')) {
        options.enabled = true;
        options.applyEnabled = false;
      }
    } catch { /* Keep disabled when the original settings cannot be verified. */ }
  }
  const org = new NotesOrganizer({ store, role: resolveNotesRole(config), options, now: () => Date.now() });
  const reply = (result, status = 200) => sendJson(res, result && result.ok === false ? organizeErrorStatus(result.code) : status, result);

  if (method === 'GET') {
    if (pathname === '/api/notes/organize/status' || pathname === '/api/notes/organize/stats') {
      return sendJson(res, 200, { ok: true, ...org.stats() });
    }
    if (pathname === '/api/notes/organize/review') {
      if (!org.options.enabled) return sendJson(res, 403, { ok: false, code: 'NOTES_ORGANIZE_DISABLED', message: '笔记自动整理功能开关未开启。' });
      return reply(org.review(url.searchParams.get('planId') || ''));
    }
    if (pathname === '/api/notes/organize/archive') {
      const archiveId = url.searchParams.get('archiveId') || url.searchParams.get('id') || '';
      return reply(org.archive(archiveId ? { archiveId } : {}));
    }
    if (pathname === '/api/notes/organize/plans' || pathname === '/api/notes/organize/status/details') return sendJson(res, 404, { ok: false, message: '未知笔记整理接口' });
    return sendJson(res, 404, { ok: false, message: '未知笔记整理接口' });
  }

  let body = {};
  try { body = (await readJsonBody(req)) || {}; }
  catch (err) { return sendJson(res, 400, { ok: false, message: '请求正文不是合法 JSON：' + (err && err.message ? err.message : String(err)) }); }
  if (pathname === '/api/notes/organize/plan') return reply(org.plan({ force: body.force === true }));
  if (pathname === '/api/notes/organize/apply') return reply(org.apply({ planId: body.planId, groupIds: body.groupIds, confirm: body.confirm, all: body.all, planVersion: body.planVersion, selectionVersion: body.selectionVersion }));
  if (pathname === '/api/notes/organize/restore') return reply(org.restore({ archiveId: body.archiveId, confirm: body.confirm, restoreVersion: body.restoreVersion }));
  return sendJson(res, 404, { ok: false, message: '未知笔记整理接口' });
}
