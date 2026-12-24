import { sendJson, readJsonBody } from '../http-util.js';

// 工作台账的控制面：仅在控制台登录后可达；验收动作只能由这里的主人意图触发。
const PATCH_KEYS = ['nextStep', 'nextCheckAt', 'priority', 'maxRoundsPerRun', 'timeBudgetMs', 'maxCostPerRunCny', 'autoFollowUp'];
function routeStatus(err) {
  const code = String(err?.code || '');
  if (['work_not_found', 'work_run_not_found', 'work_receipt_not_found'].includes(code)) return 404;
  if (['work_invalid_state', 'work_schema_unsupported', 'work_not_terminal'].includes(code)) return 409;
  if (code === 'work_owner_only' || code === 'work_report_forbidden' || code === 'work_owner_console_required') return 403;
  return 400;
}
function routeError(res, err) { return sendJson(res, routeStatus(err), { ok: false, code: err?.code || 'work_route_error', error: err?.message || String(err) }); }
function idFrom(pathname, action = '') {
  const m = action
    ? new RegExp('^/api/work/([^/]+)/' + action + '$').exec(pathname)
    : /^\/api\/work\/([^/]+)$/.exec(pathname);
  if (!m) return ''; try { return decodeURIComponent(m[1]); } catch { return ''; }
}

export async function handleWorkRoutes({ req, res, url, app, auth }) {
  const p = url.pathname;
  if (p !== '/api/work' && !p.startsWith('/api/work/')) return false;
  const ledger = app.workLedger; const runner = app.workRunner || null;
  if (!ledger) return sendJson(res, 503, { ok: false, code: 'work_store_unavailable', error: '工作台账尚未启用' });
  try {
    if (p === '/api/work' && req.method === 'GET') {
      const status = String(url.searchParams.get('status') || '').trim();
      const items = ledger.list({ status, limit: url.searchParams.get('limit') || 50 });
      return sendJson(res, 200, { ok: true, items, counts: ledger.counts(), enabled: app.getConfig()?.work?.enabled === true, running: Boolean(runner?.busy) });
    }
    if (p === '/api/work/status' && req.method === 'GET') {
      return sendJson(res, 200, { ok: true, counts: ledger.counts(), nextDue: ledger.nextDue(), running: Boolean(runner?.busy), lastTick: runner?.lastTickSummary || null, enabled: app.getConfig()?.work?.enabled === true, limits: { maxRunsPerDay: app.getConfig()?.work?.maxRunsPerDay ?? 6 } });
    }
    if (req.method === 'POST' && (p.startsWith('/api/work/'))) {
      if (!auth.requireLocalOrAllowedWrite(req, res)) return true;
    }
    if (p === '/api/work/tick' && req.method === 'POST') {
      if (!runner) return sendJson(res, 503, { ok: false, code: 'work_runner_unavailable', error: '到期执行器尚未启用' });
      const coordinator = app.initiativeCoordinator || null;
      const summary = coordinator && app.getConfig()?.coordinator?.enabled === true
        ? await coordinator.tick({ trigger: 'owner_console' })
        : await runner.tick({ trigger: 'owner_console' });
      app.logger?.audit?.('work.tick.requested', { ok: summary?.ok === true, ran: summary?.ran === true, reason: summary?.reason || summary?.outcome || '' });
      return sendJson(res, 200, { ok: true, summary });
    }
    if (p === '/api/work' && req.method === 'POST') {
      const body = await readJsonBody(req, 64 * 1024);
      const item = ledger.create({ ...body, sourceChannel: 'owner_console' });
      app.logger?.audit?.('work.item.created', { itemId: item.id, autoFollowUp: item.autoFollowUp === true });
      return sendJson(res, 201, { ok: true, item });
    }
    if (req.method === 'GET') {
      const acceptM = /^\/api\/work\/([^/]+)$/.exec(p);
      if (acceptM) {
        const id = idFrom(p); const item = ledger.get(id);
        return sendJson(res, 200, { ok: true, item, runs: ledger.listRuns(id, 30), audit: ledger.auditTrail(id, 100) });
      }
    }
    const actionM = /^\/api\/work\/([^/]+)\/(pause|resume|cancel|accept|update)$/.exec(p);
    if (actionM && req.method === 'POST') {
      const id = idFrom(p, actionM[2]); const body = await readJsonBody(req, 64 * 1024);
      let item;
      if (actionM[2] === 'update') {
        const patch = {}; for (const k of PATCH_KEYS) if (Object.prototype.hasOwnProperty.call(body, k)) patch[k] = body[k];
        if (patch.autoFollowUp !== undefined) patch.autoFollowUp = body.autoFollowUp === true;
        item = ledger.updateItem(id, patch);
      } else {
        const target = actionM[2] === 'pause' ? 'paused' : actionM[2] === 'resume' ? 'open' : actionM[2] === 'cancel' ? 'cancelled' : 'done';
        // accept 只在这里由已鉴权的控制台主人操作触发，不接受工具/模型参数设置 done。
        item = ledger.setStatusByOwner(id, target, { by: 'owner_console', note: body.note || '' });
        if (['pause', 'resume', 'cancel'].includes(actionM[2])) {
          app.delegationService?.syncWorkItemStatus?.(item.id, item.status, { by: 'owner_console', reason: body.note || '' });
        }
      }
      app.logger?.audit?.('work.item.owner_action', { itemId: item.id, action: actionM[2], status: item.status });
      return sendJson(res, 200, { ok: true, item });
    }
    return sendJson(res, 405, { ok: false, code: 'method_not_allowed', error: '工作接口不支持该请求方法或路径' });
  } catch (err) { return routeError(res, err); }
}
