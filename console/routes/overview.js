import { sendJson, readJsonBody } from '../http-util.js';
import { clientIp, requestScope } from '../auth.js';
import { localDayKey } from '../../core/brain/usage-ledger.js';
import { normalizeReasoningEffort } from '../../core/brain/llm-client.js';

export async function handleOverviewRoutes({ req, res, url, app, auth }) {
  const { getConfig, updateConfig, usageLedger, eventBus, qqWs, onebot, scheduler, outbox, memoryService, inboxStore, agentLoop, townBridge } = app;

  if (url.pathname === '/api/status' && req.method === 'GET') {
    const cfg = getConfig();
    const canWrite = requestScope(req) === 'local' || auth.isRemoteWriteAllowed(clientIp(req));
    const loginStat = await onebot.checkLoginStatus().catch(() => ({
      loggedIn: false,
      online: false,
      good: false,
      uin: '',
      nickname: '',
      httpUrl: String(cfg.snowluma?.httpUrl || ''),
      error: '',
    }));
    const memStats = memoryService.stats();
    const qqStat = qqWs.status();
    const busStat = eventBus.status();
    const outboxStat = outbox.status ? outbox.status() : { pending: outbox.list().length };
    const schedStat = scheduler.status ? scheduler.status() : {};
    const townStat = townBridge?.status ? townBridge.status() : null;
    const lastFailure = agentLoop?.getLastFailure ? agentLoop.getLastFailure() : null;
    const cost = usageLedger.todaySummary();
    return sendJson(res, 200, {
      ok: true,
      app: 'Stellar Lite',
      version: '0.1.0',
      day: localDayKey(),
      runMode: cfg.runMode || 'normal',
      stop: busStat.stop,
      town: townStat,
      activeSessions: busStat.activeSessions,
      lastActivity: busStat.lastActivity,
      lastFailure,
      health: {
        eventBus: {
          pendingCount: busStat.pendingCount || 0,
          failureCount: busStat.failureCount || 0,
          droppedCount: busStat.droppedCount || 0,
          lastFailure: busStat.lastFailure || null,
        },
        outbox: outboxStat,
        scheduler: schedStat,
      },
      model: {
        model: cfg.model?.model || 'dsv4.1',
        baseUrl: cfg.model?.baseUrl || '',
        apiKeySet: Boolean(cfg.model?.apiKey || process.env.DEEPSEEK_API_KEY || process.env.STELLAR_LITE_API_KEY),
        reasoningEffort: normalizeReasoningEffort(cfg.model?.reasoningEffort),
      },
      qq: {
        enabled: cfg.qq?.enabled !== false,
        snowlumaEnabled: Boolean(cfg.snowluma?.enabled),
        wsConnected: qqStat.connected,
        stale: Boolean(qqStat.stale),
        reconnects: qqStat.reconnects || 0,
        lastCloseReason: qqStat.lastCloseReason || '',
        httpOnline: Boolean(loginStat.online),
        loggedIn: Boolean(loginStat.loggedIn),
        good: Boolean(loginStat.good),
        selfId: loginStat.uin || qqStat.selfId || '',
        nickname: loginStat.nickname || (loginStat.uin ? cfg.selfName || '' : ''),
        targetUin: String(cfg.snowluma?.targetUin || ''),
        httpUrl: String(loginStat.httpUrl || cfg.snowluma?.httpUrl || ''),
        wsUrl: String(qqStat.wsUrl || cfg.snowluma?.wsUrl || ''),
        lastHeartbeatAt: qqStat.lastHeartbeatAt,
        lastError: qqStat.lastError || loginStat.error || '',
      },
      bili: {
        enabled: cfg.bili?.enabled !== false,
      },
      memory: memStats,
      inbox: inboxStore ? inboxStore.stats() : null,
      outboxPending: outbox.list().length,
      costTodayCny: cost.totalCostCny,
      ownerChatCostCny: Number(cost.ownerChatCostCny) || 0,
      limitedCostCny: Number.isFinite(Number(cost.limitedCostCny)) ? Number(cost.limitedCostCny) : cost.totalCostCny,
      dailyLimitCny: cost.dailyLimitCny,
      peak: cost.peak,
      canWrite,
    });
  }

  if (url.pathname === '/api/cost' && req.method === 'GET') {
    return sendJson(res, 200, { ok: true, ...usageLedger.todaySummary() });
  }

  if (url.pathname === '/api/run-mode' && req.method === 'POST') {
    if (!auth.requireLocalOrAllowedWrite(req, res)) return true;
    const body = await readJsonBody(req);
    const mode = ['normal', 'idle', 'minimal'].includes(body.mode) ? body.mode : '';
    if (!mode) return sendJson(res, 400, { ok: false, message: 'mode 必须为 normal / idle / minimal' });
    const next = updateConfig({ runMode: mode });
    return sendJson(res, 200, { ok: true, runMode: next.runMode });
  }

  if (url.pathname === '/api/stop' && req.method === 'POST') {
    if (!auth.requireLocalOrAllowedWrite(req, res)) return true;
    const body = await readJsonBody(req);
    return sendJson(res, 200, { ok: true, stop: eventBus.stop(body.reason || '控制台紧急停止') });
  }

  if (url.pathname === '/api/resume' && req.method === 'POST') {
    if (!auth.requireLocalOrAllowedWrite(req, res)) return true;
    return sendJson(res, 200, { ok: true, stop: eventBus.resume() });
  }

  if (url.pathname === '/api/daily-plan' && req.method === 'GET') {
    return sendJson(res, 200, { ok: true, plan: scheduler.generateDailyPlan() });
  }

  if (url.pathname === '/api/daily-plan/replan' && req.method === 'POST') {
    if (!auth.requireLocalOrAllowedWrite(req, res)) return true;
    return sendJson(res, 200, { ok: true, plan: scheduler.generateDailyPlan({ force: true }) });
  }

  if (url.pathname === '/api/daily-tasks' && req.method === 'GET') {
    const plan = scheduler.generateDailyPlan();
    const cost = usageLedger.todaySummary();
    const limitedCost = Number.isFinite(Number(cost.limitedCostCny)) ? Number(cost.limitedCostCny) : Number(cost.totalCostCny) || 0;
    const ownerChatCost = Number(cost.ownerChatCostCny) || 0;
    const memStats = app.memoryService.stats();
    const doneSlots = (plan.slots || []).filter((s) => s.status !== 'pending').length;
    const taskFirst = (plan.disabled || !(plan.slots || []).length)
      ? { id: 'passive-mode', title: '按需响应模式（无主动定时任务）', progress: '仅主人明确指令时执行外发动作', status: 'done' }
      : { id: 'bili-clock', title: 'B站生物钟巡航', progress: `${doneSlots}/${(plan.slots || []).length}`, status: doneSlots >= (plan.slots || []).length ? 'done' : 'pending' };
    return sendJson(res, 200, {
      ok: true,
      tasks: [
        taskFirst,
        { id: 'memory-maint', title: 'SQLite 记忆库切分维护', progress: `${memStats.topics || 0} 话题 / ${memStats.scenes || 0} 情景 / ${memStats.pages || 0} 记忆页`, status: 'done' },
        { id: 'budget', title: '今日预算守卫', progress: `¥${limitedCost.toFixed(2)} / ¥${cost.dailyLimitCny} · 主人聊天另记 ¥${ownerChatCost.toFixed(2)}`, status: cost.ratio >= 1 ? 'done' : 'partial' },
      ],
    });
  }

  if (url.pathname === '/api/outbox' && req.method === 'GET') {
    return sendJson(res, 200, { ok: true, items: outbox.list() });
  }

  if (url.pathname === '/api/outbox/flush' && req.method === 'POST') {
    if (!auth.requireLocalOrAllowedWrite(req, res)) return true;
    const resFlush = await outbox.flush({ onebot, getConfig, force: true });
    return sendJson(res, 200, { ok: true, ...resFlush });
  }

  return false;
}
