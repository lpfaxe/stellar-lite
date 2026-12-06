import { sendJson, readJsonBody } from '../http-util.js';
import { localDayKey } from '../../core/brain/usage-ledger.js';

export async function handleInboxRoutes({ req, res, url, app, auth }) {
  const { inboxStore, approvalsStore, executeApprovedAction, answerAskOwner, registry, getConfig, updateConfig, memoryService, scheduler, askDream, logger } = app;

  if (url.pathname === '/api/inbox' && req.method === 'GET') {
    if (!inboxStore) return sendJson(res, 503, { ok: false, message: '收件箱模块未装配' });
    const cfg = getConfig();
    const day = String(url.searchParams.get('day') || localDayKey()).trim();
    const source = String(url.searchParams.get('source') || '').trim().toLowerCase();
    const status = String(url.searchParams.get('status') || '').trim().toLowerCase();
    const notifyOwner = String(url.searchParams.get('notifyOwner') || '').trim().toLowerCase();
    const limit = Math.max(1, Math.min(200, Number(url.searchParams.get('limit')) || 80));

    const windowMs = Math.max(1, Number(cfg.inbox?.snapshotMinutes) || 10) * 60_000;
    const snapLimit = Math.max(1, Number(cfg.inbox?.snapshotMaxItems) || 12);

    const days = inboxStore.listDays();
    if (!days.includes(day)) days.unshift(day);

    return sendJson(res, 200, {
      ok: true,
      day,
      days: [...new Set(days)].slice(0, 30),
      stats: inboxStore.stats(day),
      snapshotOwner: inboxStore.getSnapshot({ windowMs, limit: snapLimit, audience: 'owner' }),
      snapshotGroup: inboxStore.getSnapshot({ windowMs, limit: snapLimit, audience: 'group' }),
      items: inboxStore.list({ day, source, status, notifyOwner, audience: 'owner', limit }),
      config: cfg.inbox || {},
    });
  }

  if (url.pathname === '/api/inbox/update' && req.method === 'POST') {
    if (!auth.requireLocalOrAllowedWrite(req, res)) return true;
    if (!inboxStore) return sendJson(res, 503, { ok: false, message: '收件箱模块未装配' });
    const body = await readJsonBody(req);
    const id = String(body.id || '').trim();
    if (!id) return sendJson(res, 400, { ok: false, message: '缺少条目 id' });

    const patch = {};
    if (body.status !== undefined) patch.status = String(body.status).trim().toLowerCase();
    if (body.notifyOwner !== undefined) patch.notifyOwner = String(body.notifyOwner).trim().toLowerCase();
    if (body.priority !== undefined) patch.priority = String(body.priority).trim().toLowerCase();
    if (body.handledNote !== undefined) patch.handledNote = String(body.handledNote || '');

    try {
      const updated = inboxStore.update(id, patch, { day: String(body.day || '').trim() });
      logger?.audit('inbox.update', { id, status: updated.item?.status, notifyOwner: updated.item?.notifyOwner });
      return sendJson(res, 200, updated);
    } catch (err) {
      const msg = err?.message ?? String(err);
      const code = msg.includes('未找到') ? 404 : 400;
      return sendJson(res, code, { ok: false, message: msg });
    }
  }

  if (url.pathname === '/api/inbox/triage' && req.method === 'POST') {
    if (!auth.requireLocalOrAllowedWrite(req, res)) return true;
    if (!scheduler?.runInboxTriage) return sendJson(res, 503, { ok: false, message: '调度器未装配' });
    const out = await scheduler.runInboxTriage({ force: true });
    logger?.audit('inbox.triage', { claimed: out.claimed || 0, ok: Boolean(out.ok) });
    return sendJson(res, 200, out);
  }

  if (url.pathname === '/api/inbox/poll-qzone' && req.method === 'POST') {
    if (!auth.requireLocalOrAllowedWrite(req, res)) return true;
    if (!scheduler?.pollQzoneWatch) return sendJson(res, 503, { ok: false, message: '调度器未装配' });
    try {
      const out = await scheduler.pollQzoneWatch();
      logger?.audit('inbox.poll_qzone', out);
      return sendJson(res, 200, { ok: true, ...out });
    } catch (err) {
      return sendJson(res, 500, { ok: false, message: err?.message ?? String(err) });
    }
  }

  if (url.pathname === '/api/inbox/archive' && req.method === 'POST') {
    if (!auth.requireLocalOrAllowedWrite(req, res)) return true;
    if (!inboxStore) return sendJson(res, 503, { ok: false, message: '收件箱模块未装配' });
    const body = await readJsonBody(req);
    const day = String(body.day || localDayKey()).trim();
    const out = await inboxStore.archiveDayToMemory({
      day,
      memoryService,
      ask: askDream,
      force: Boolean(body.force),
    });
    logger?.audit('inbox.archive', { day, importedCount: out.importedCount || 0, skipped: out.skipped || '' });
    return sendJson(res, out.ok ? 200 : 400, out);
  }

  if (url.pathname === '/api/inbox/config' && req.method === 'POST') {
    if (!auth.requireLocalOrAllowedWrite(req, res)) return true;
    const body = await readJsonBody(req);
    const raw = body.inbox && typeof body.inbox === 'object' ? body.inbox : body;
    const patch = {
      inbox: {
        enabled: raw.enabled !== false,
        snapshotMinutes: Math.max(1, Math.min(120, Number(raw.snapshotMinutes) || 10)),
        snapshotMaxItems: Math.max(3, Math.min(30, Number(raw.snapshotMaxItems) || 12)),
        autoTriage: Boolean(raw.autoTriage),
        triageIntervalMs: Math.max(60_000, Number(raw.triageIntervalMs) || 180_000),
        batchSize: Math.max(1, Math.min(10, Number(raw.batchSize) || 5)),
        qzonePollEnabled: Boolean(raw.qzonePollEnabled),
        qzonePollIntervalMs: Math.max(120_000, Number(raw.qzonePollIntervalMs) || 300_000),
        archiveHour: Math.max(0, Math.min(23, Number.isFinite(Number(raw.archiveHour)) ? Number(raw.archiveHour) : 23)),
        archiveMinute: Math.max(0, Math.min(59, Number.isFinite(Number(raw.archiveMinute)) ? Number(raw.archiveMinute) : 30)),
        retentionDays: Math.max(3, Math.min(365, Number(raw.retentionDays) || 30)),
      },
    };
    const next = updateConfig(patch);
    logger?.audit('inbox.config.save', patch.inbox);
    return sendJson(res, 200, { ok: true, inbox: next.inbox });
  }

  if (url.pathname === '/api/approvals' && req.method === 'GET') {
    if (!approvalsStore) return sendJson(res, 503, { ok: false, message: '审批模块未装配' });
    const status = String(url.searchParams.get('status') || '').trim();
    return sendJson(res, 200, {
      ok: true,
      enabled: approvalsStore.isEnabled(),
      items: approvalsStore.list({ status, limit: Number(url.searchParams.get('limit')) || 40 }),
    });
  }

  if (url.pathname === '/api/approvals/decide' && req.method === 'POST') {
    if (!auth.requireLocalOrAllowedWrite(req, res)) return true;
    if (!approvalsStore || !executeApprovedAction) return sendJson(res, 503, { ok: false, message: '审批模块未装配' });
    const body = await readJsonBody(req);
    const id = String(body.id || '').trim();
    const decision = String(body.decision || 'approve').trim().toLowerCase();
    if (!id) return sendJson(res, 400, { ok: false, message: '缺少审批单 id' });
    const out = await executeApprovedAction(id, { decision, by: 'console', reason: String(body.reason || '') });
    return sendJson(res, out.ok ? 200 : 400, out);
  }

  if (url.pathname === '/api/ask-owner' && req.method === 'GET') {
    const status = String(url.searchParams.get('status') || '').trim();
    try {
      const r = await registry.execute('qq', { action: 'ask_owner', actionMode: 'list', status }, { isOwner: true, trusted: true });
      return sendJson(res, 200, { ok: true, items: r.items || [] });
    } catch (err) {
      return sendJson(res, 500, { ok: false, message: err?.message ?? String(err) });
    }
  }

  if (url.pathname === '/api/ask-owner/reply' && req.method === 'POST') {
    if (!auth.requireLocalOrAllowedWrite(req, res)) return true;
    if (!answerAskOwner) return sendJson(res, 503, { ok: false, message: '请示回复模块未装配' });
    const body = await readJsonBody(req);
    const id = String(body.id || body.questionId || '').trim();
    const answer = String(body.answer || '').trim();
    if (!id || !answer) return sendJson(res, 400, { ok: false, message: '请提供请示编号 id 与答复内容' });
    try {
      const out = await answerAskOwner(id, answer);
      return sendJson(res, 200, out);
    } catch (err) {
      return sendJson(res, 400, { ok: false, message: err?.message ?? String(err) });
    }
  }

  return false;
}
