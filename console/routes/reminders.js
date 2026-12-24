import { sendJson, readJsonBody } from '../http-util.js';
import { OWNER_CONSOLE_CONTEXT } from '../../core/reminders/service.js';
function errInfo(err) { const code = String(err?.code || 'reminder_error'); const status = Number.isFinite(Number(err?.status)) ? Number(err.status) : 400; return { status: status >= 400 && status <= 599 ? status : 400, body: { ok: false, code, message: String(err?.message || '待办提醒操作失败') } }; }
export async function handleReminderRoutes({ req, res, url, app, auth }) {
  const p = url.pathname; if (p !== '/api/reminders' && !p.startsWith('/api/reminders/')) return false;
  const svc = app.reminderService; if (!svc) return sendJson(res, 503, { ok: false, code: 'reminders_unavailable', message: '待办提醒服务尚未初始化。' });
  try {
    if (p === '/api/reminders' && req.method === 'GET') return sendJson(res, 200, svc.consoleState());
    const m = req.method === 'POST'; if (!m) return sendJson(res, 405, { ok: false, code: 'method_not_allowed', message: '待办提醒接口不支持该请求方法。' });
    if (!auth.requireLocalOrAllowedWrite(req, res)) return true;
    const body = (await readJsonBody(req, 32 * 1024)) || {};
    const op = String(body.action || body.op || (p.startsWith('/api/reminders/') ? p.slice('/api/reminders/'.length) : '')).trim().toLowerCase();
    if (op === 'create') { const item = svc.create({ text: body.text, dueAt: body.dueAt, repeat: body.repeat }, OWNER_CONSOLE_CONTEXT); return sendJson(res, 200, { ok: true, item }); }
    if (op === 'complete') return sendJson(res, 200, { ok: true, item: svc.complete(String(body.id || ''), OWNER_CONSOLE_CONTEXT) });
    if (op === 'snooze') return sendJson(res, 200, { ok: true, item: svc.snooze(String(body.id || ''), body.dueAt, OWNER_CONSOLE_CONTEXT) });
    if (op === 'list') return sendJson(res, 200, svc.list({ includeDone: Boolean(body.includeDone), limit: body.limit }, OWNER_CONSOLE_CONTEXT));
    if (op === 'reschedule') { const item = svc.reschedule(String(body.id || ''), { dueAt: body.dueAt, text: body.text }, OWNER_CONSOLE_CONTEXT); return sendJson(res, 200, { ok: true, item }); }
    if (op === 'cancel') { const item = svc.cancel(String(body.id || ''), OWNER_CONSOLE_CONTEXT); return sendJson(res, 200, { ok: true, item }); }
    if (op === 'retry') { const item = svc.manualRetry(String(body.id || ''), OWNER_CONSOLE_CONTEXT); return sendJson(res, 200, { ok: true, item }); }
    return sendJson(res, 400, { ok: false, code: 'invalid_reminder_op', message: '未知待办提醒动作（create/list/reschedule/cancel/retry/complete/snooze）。' });
  } catch (err) { const e = errInfo(err); return sendJson(res, e.status, e.body); }
}
