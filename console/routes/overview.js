import { spendReport } from '../../core/brain/spend.js';
import fs from 'node:fs';
import { sendJson, readJsonBody } from '../http-util.js';
import { clientIp, requestScope } from '../auth.js';
import { localDayKey } from '../../core/brain/usage-ledger.js';
import { normalizeReasoningEffort } from '../../core/brain/llm-client.js';
import { resolveInstanceIdentity } from '../../core/instances/registry.js';
import { buildAutonomySummary } from '../../core/autonomy/summary.js';
import { buildQqLoginVerification } from '../../core/health/qq-login-evidence.js';

const APP_VERSION = (() => {
  try {
    const pkg = JSON.parse(fs.readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
    return String(pkg?.version || '0.4.0');
  } catch {
    return '0.4.0';
  }
})();

export async function handleOverviewRoutes({ req, res, url, app, auth, getPort }) {
  const { paths, getConfig, updateConfig, usageLedger, eventBus, qqWs, onebot, scheduler, outbox, memoryService, inboxStore, agentLoop, townBridge } = app;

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
    const qqVerification = buildQqLoginVerification({
      qqEnabled: cfg.qq?.enabled !== false, snowlumaEnabled: Boolean(cfg.snowluma?.enabled), targetUin: cfg.snowluma?.targetUin,
      wsStatus: qqStat, loginStatus: loginStat,
    });
    const busStat = eventBus.status();
    const outboxStat = outbox.status ? outbox.status() : { pending: outbox.list().length };
    const schedStat = scheduler.status ? scheduler.status() : {};
    const townStat = townBridge?.status ? townBridge.status() : null;
    const lastFailure = agentLoop?.getLastFailure ? agentLoop.getLastFailure() : null;
    const cost = usageLedger.todaySummary();
    const actualPort = typeof getPort === 'function' ? getPort() : (Number(cfg.console?.port) || 3400);
    const instance = resolveInstanceIdentity(cfg, paths, actualPort);
    return sendJson(res, 200, {
      ok: true,
      app: 'Stellar Lite',
      version: APP_VERSION,
      instance,
      day: localDayKey(),
      runMode: cfg.runMode || 'normal',
      stop: busStat.stop,
      town: townStat,
      activeSessions: busStat.activeSessions,
      activeTurns: busStat.activeTurns || [],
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
        // Configured targetUin may prefill qqStat.selfId; never show that as an observed login.
        selfId: loginStat.uin || qqStat.observedSelfId || '',
        nickname: loginStat.nickname || (loginStat.uin ? cfg.selfName || '' : ''),
        targetUin: String(cfg.snowluma?.targetUin || ''),
        httpUrl: String(loginStat.httpUrl || cfg.snowluma?.httpUrl || ''),
        wsUrl: String(qqStat.wsUrl || cfg.snowluma?.wsUrl || ''),
        lastHeartbeatAt: qqStat.lastHeartbeatAt,
        lastError: qqStat.lastError || loginStat.error || '',
        verification: qqVerification,
      },
      bili: {
        enabled: cfg.bili?.enabled !== false,
      },
      memory: memStats,
      inbox: inboxStore ? inboxStore.stats() : null,
      autonomy: buildAutonomySummary(app, { now: Date.now() }),
      outboxPending: outbox.list().length,
      costTodayCny: cost.totalCostCny,
      ownerChatCostCny: Number(cost.ownerChatCostCny) || 0,
      limitedCostCny: Number.isFinite(Number(cost.limitedCostCny)) ? Number(cost.limitedCostCny) : cost.totalCostCny,
      dailyLimitCny: cost.dailyLimitCny,
      peak: cost.peak,
      canWrite,
    });
  }

  if (url.pathname === '/api/spend' && req.method === 'GET') {
    const days = Number(url.searchParams.get('days') ?? 1);
    if (![1, 7, 30].includes(days)) return sendJson(res, 400, {ok:false, error:'仅支持今天、近 7 天或近 30 天'});
    return sendJson(res, 200, {ok:true, ...spendReport(usageLedger, days, app.turnTraceStore?.list(200) || [])});
  }

  if (url.pathname === '/api/cost' && req.method === 'GET') {
    const recent7d = typeof usageLedger.recentCacheSummary === 'function'
      ? usageLedger.recentCacheSummary(7)
      : null;
    return sendJson(res, 200, { ok: true, ...usageLedger.todaySummary(), recent7d });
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

  if (url.pathname === '/api/daily-tasks' && req.method === 'GET') {
    const cost = usageLedger.todaySummary();
    const limitedCost = Number.isFinite(Number(cost.limitedCostCny)) ? Number(cost.limitedCostCny) : Number(cost.totalCostCny) || 0;
    const ownerChatCost = Number(cost.ownerChatCostCny) || 0;
    const memStats = app.memoryService.stats();
    return sendJson(res, 200, {
      ok: true,
      tasks: [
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
