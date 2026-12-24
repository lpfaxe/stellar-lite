import { handleMemoryLinksRoutes } from './routes/memory-links.js';
import { handleHealthRoutes } from './routes/health.js';
import { handleLifeRoutes } from './routes/life.js';
import { handleStudioRoutes, handlePeer } from './routes/studio.js';
import http from 'node:http';
import { applySecurityHeaders, readJsonBody, sendJson, serveStaticFile } from './http-util.js';
import { ConsoleAuth, clientIp, crossSite, requestScope } from './auth.js';
import { handleOverviewRoutes } from './routes/overview.js';
import { handleBrainRoutes } from './routes/brain.js';
import { handleChannelsRoutes } from './routes/channels.js';
import { handleMemoryRoutes } from './routes/memory.js';
import { handleOpsRoutes } from './routes/ops.js';
import { handleAccessRoutes } from './routes/access.js';
import { handleTownRoutes } from './routes/town.js';
import { handleMediaRoutes } from './routes/media.js';
import { handleAudioWorkbenchRoutes } from './routes/audio-workbench.js';
import { handleArtifactsRoutes } from './routes/artifacts.js';
import { handleInboxRoutes } from './routes/inbox.js';
import { handleNotesRoutes } from './routes/notes.js';
import { handleWorkRoutes } from './routes/work.js';
import { handleInitiativeRoutes } from './routes/initiative.js';
import { handleTiebaRoutes } from './routes/tieba.js';
import { handleReminderRoutes } from './routes/reminders.js';
import { handleInstancesRoutes } from './routes/instances.js';
import { maskUin, resolveInstanceIdentity } from '../core/instances/registry.js';
import { collectQqLoginVerification } from '../core/health/qq-login-evidence.js';

export function startConsoleServer(app, { portOverride = null, hostOverride = null } = {}) {
  const cfg = app.getConfig();
  const host = String(hostOverride || cfg.console?.host || '127.0.0.1');
  const port = portOverride !== null ? Number(portOverride) : (Number(cfg.console?.port) || 3400);
  const auth = new ConsoleAuth({ paths: app.paths, getConfig: app.getConfig, logger: app.logger });

  const server = http.createServer(async (req, res) => {
    try {
      applySecurityHeaders(res);
      const rawHost = String(req.headers.host || '127.0.0.1');
      let url;
      try {
        url = new URL(req.url || '/', `http://${rawHost}`);
      } catch {
        return sendJson(res, 400, { ok: false, message: '请求 URL 或 Host 头不合法' });
      }
      const mutating = req.method !== 'GET' && req.method !== 'HEAD';

      if (url.pathname === '/login.css' || url.pathname === '/login.js' || url.pathname === '/icon.svg') {
        return serveStaticFile(res, app.paths.publicDir, url.pathname);
      }

      if (url.pathname === '/api/login' && req.method === 'POST') {
        const bad = crossSite(req);
        if (bad) return sendJson(res, 403, { ok: false, message: bad });
        return await auth.handleLogin(req, res);
      }

      if (url.pathname === '/api/logout' && req.method === 'POST') {
        const bad = crossSite(req);
        if (bad) return sendJson(res, 403, { ok: false, message: bad });
        return auth.handleLogout(req, res);
      }

      if (url.pathname === '/api/remote-link' && req.method === 'POST') {
        if (requestScope(req) !== 'local') {
          return sendJson(res, 403, { ok: false, message: '远控地址仅限本机取用' });
        }
        const bad = crossSite(req);
        if (bad) return sendJson(res, 403, { ok: false, message: bad });
        if (!auth.isAuthed(req) && !auth.validConsoleToken(req)) {
          return sendJson(res, 401, { ok: false, message: '需要已登录会话或 x-console-token' });
        }
        const body = await readJsonBody(req, 16 * 1024);
        const codeInfo = body.code === true ? auth.issueOneTimeCode() : null;
        return sendJson(res, 200, {
          ok: true,
          localUrl: `http://${host}:${actualPort}`,
          ...(codeInfo ? { code: codeInfo.code, loginUrl: `http://${host}:${actualPort}/?code=${codeInfo.code}` } : {}),
        });
      }

      if (url.pathname === '/api/instance-meta' && req.method === 'GET') {
        if (requestScope(req) !== 'local') {
          return sendJson(res, 403, { ok: false, message: '实例元信息仅限本机回环查询' });
        }
        const liveCfg = app.getConfig();
        const identity = resolveInstanceIdentity(liveCfg, app.paths, actualPort);
        const busStat = app.eventBus?.status ? app.eventBus.status() : {};
        const qqStat = app.qqWs?.status ? app.qqWs.status() : {};
        const memStats = app.memoryService?.stats ? app.memoryService.stats() : {};
        const qqEnabled = liveCfg.qq?.enabled !== false;
        const snowlumaEnabled = Boolean(liveCfg.snowluma?.enabled);
        const qqVerification = await collectQqLoginVerification({
          qqEnabled, snowlumaEnabled, targetUin: liveCfg.snowluma?.targetUin,
          getWsStatus: () => qqStat,
          checkLogin: typeof app.onebot?.checkLoginStatus === 'function' ? () => app.onebot.checkLoginStatus() : null,
        });
        return sendJson(res, 200, {
          ok: true,
          id: identity.id,
          characterId: identity.characterId,
          selfName: identity.selfName,
          accent: identity.accent,
          port: actualPort,
          stopped: Boolean(busStat.stop?.stopped),
          qq: {
            enabled: qqEnabled,
            snowlumaEnabled,
            wsConnected: Boolean(qqStat.connected),
            targetUinMasked: maskUin(liveCfg.snowluma?.targetUin),
            verification: qqVerification,
          },
          memory: {
            topics: Number(memStats.topics || 0),
          },
        });
      }

      if (url.pathname === '/internal/studio') return await handlePeer({app,req,res});
      if (!auth.gate(req, res, url)) return undefined;

      if (mutating && url.pathname.startsWith('/api/')) {
        const bad = crossSite(req);
        if (bad) return sendJson(res, 403, { ok: false, message: bad });
      }

      if (url.pathname.startsWith('/api/')) {
        const ctx = { req, res, url, app, auth, getPort: () => actualPort };
        if (await handleMemoryLinksRoutes(ctx) || res.headersSent) return undefined;
        if (await handleStudioRoutes(ctx) || res.headersSent) return undefined;
        if (await handleHealthRoutes(ctx) || res.headersSent) return undefined;
        if (await handleLifeRoutes(ctx) || res.headersSent) return undefined;
        if (await handleOverviewRoutes(ctx) || res.headersSent) return undefined;
        if (await handleInstancesRoutes(ctx) || res.headersSent) return undefined;
        if (await handleBrainRoutes(ctx) || res.headersSent) return undefined;
        if (await handleChannelsRoutes(ctx) || res.headersSent) return undefined;
        if (await handleMemoryRoutes(ctx) || res.headersSent) return undefined;
        if (await handleOpsRoutes(ctx) || res.headersSent) return undefined;
        if (await handleAccessRoutes(ctx) || res.headersSent) return undefined;
        if (await handleTownRoutes(ctx) || res.headersSent) return undefined;
        if (await handleAudioWorkbenchRoutes(ctx) || res.headersSent) return undefined;
        if (await handleMediaRoutes(ctx) || res.headersSent) return undefined;
        if (await handleArtifactsRoutes(ctx) || res.headersSent) return undefined;
        if (await handleWorkRoutes(ctx) || res.headersSent) return undefined;
        if (await handleInitiativeRoutes(ctx) || res.headersSent) return undefined;
        if (await handleInboxRoutes(ctx) || res.headersSent) return undefined;
        if (await handleNotesRoutes(ctx) || res.headersSent) return undefined;
        if (await handleTiebaRoutes(ctx) || res.headersSent) return undefined;
        if (await handleReminderRoutes(ctx) || res.headersSent) return undefined;
        return sendJson(res, 404, { ok: false, message: `未知接口：${url.pathname}` });
      }

      return serveStaticFile(res, app.paths.publicDir, url.pathname);
    } catch (err) {
      const code = Number(err?.statusCode) || 500;
      app.logger?.error('audit', 'http.error', { path: req.url, ip: clientIp(req), error: err?.message ?? String(err) });
      if (!res.headersSent) {
        return sendJson(res, code, { ok: false, message: err?.message ?? '服务内部错误' });
      }
      return undefined;
    }
  });

  let actualPort = port;
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => {
      server.removeListener('error', reject);
      actualPort = server.address()?.port || port;
      resolve({
        server,
        host,
        port: actualPort,
        url: `http://${host}:${actualPort}`,
        auth,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}
