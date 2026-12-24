import path from 'node:path';
import { sendJson, readJsonBody } from '../http-util.js';
import {
  maskUin,
  normalizeInstanceEntry,
  probeInstanceMeta,
  readInstancesRegistry,
  resolveInstanceIdentity,
  resolveInstancesFile,
  saveInstancesRegistry,
  validateInstanceIsolation,
} from '../../core/instances/registry.js';
import { collectQqLoginVerification } from '../../core/health/qq-login-evidence.js';

function isSameOriginUrl(urlA, urlB) {
  try {
    const a = new URL(urlA);
    const b = new URL(urlB);
    return a.protocol === b.protocol && a.host.toLowerCase() === b.host.toLowerCase();
  } catch {
    return false;
  }
}

async function buildSelfLiveSnapshot(app, identity) {
  const cfg = app.getConfig();
  const busStat = app.eventBus?.status ? app.eventBus.status() : {};
  const qqStat = app.qqWs?.status ? app.qqWs.status() : {};
  const memStats = app.memoryService?.stats ? app.memoryService.stats() : {};
  const qqEnabled = cfg.qq?.enabled !== false;
  const snowlumaEnabled = Boolean(cfg.snowluma?.enabled);
  const verification = await collectQqLoginVerification({
    qqEnabled, snowlumaEnabled, targetUin: cfg.snowluma?.targetUin,
    getWsStatus: () => qqStat,
    checkLogin: typeof app.onebot?.checkLoginStatus === 'function' ? () => app.onebot.checkLoginStatus() : null,
  });
  return {
    online: true,
    meta: {
      ok: true,
      id: identity.id,
      characterId: identity.characterId,
      selfName: identity.selfName,
      accent: identity.accent,
      port: identity.port,
      stopped: Boolean(busStat.stop?.stopped),
      qq: {
        enabled: qqEnabled,
        snowlumaEnabled,
        wsConnected: Boolean(qqStat.connected),
        targetUinMasked: maskUin(cfg.snowluma?.targetUin),
        verification,
      },
      memory: {
        topics: Number(memStats.topics || 0),
      },
    },
  };
}

function buildDefaultEntry(identity, reqHost = '') {
  const hostPart = String(reqHost || '').trim() || `127.0.0.1:${identity.port}`;
  return normalizeInstanceEntry({
    id: identity.id,
    name: identity.selfName,
    consoleUrl: `http://${hostPart}`,
    qqUin: identity.qqUin,
    accent: identity.accent,
    dataDir: identity.dataDirName,
    role: '当前实例',
  });
}

export async function handleInstancesRoutes({ req, res, url, app, auth, getPort }) {
  const cfg = app.getConfig();
  const actualPort = typeof getPort === 'function' ? getPort() : (Number(cfg.console?.port) || 3400);
  const identity = resolveInstanceIdentity(cfg, app.paths, actualPort);
  const filePath = resolveInstancesFile(cfg, app.paths);

  if (url.pathname === '/api/instances' && req.method === 'GET') {
    const shouldProbe = url.searchParams.get('probe') !== '0';
    const stored = readInstancesRegistry(filePath);
    const reqHost = String(req.headers.host || `127.0.0.1:${actualPort}`);
    const entries = stored.length ? stored : [buildDefaultEntry(identity, reqHost)];
    const selfLocalUrl = `http://127.0.0.1:${actualPort}`;
    const selfHostUrl = `http://${reqHost}`;

    const probed = await Promise.all(entries.map(async (entry) => {
      const isCurrent = entry.id === identity.id
        || isSameOriginUrl(entry.consoleUrl, selfLocalUrl)
        || isSameOriginUrl(entry.consoleUrl, selfHostUrl)
        || (entry.remoteUrl && isSameOriginUrl(entry.remoteUrl, selfHostUrl))
        || (entry.probeUrl && (isSameOriginUrl(entry.probeUrl, selfLocalUrl) || isSameOriginUrl(entry.probeUrl, selfHostUrl)));
      let status;
      if (isCurrent) {
        status = await buildSelfLiveSnapshot(app, identity);
      } else if (shouldProbe) {
        status = await probeInstanceMeta(entry.probeUrl || entry.consoleUrl);
      } else {
        status = { online: null };
      }
      return {
        ...entry,
        qqUinMasked: maskUin(entry.qqUin),
        isCurrent,
        online: status.online,
        meta: status.meta || null,
        probeError: status.error || '',
      };
    }));

    const isolation = validateInstanceIsolation(entries, cfg);
    return sendJson(res, 200, {
      ok: true,
      current: {
        ...identity,
        qqUinMasked: maskUin(identity.qqUin),
      },
      instancesFile: path.basename(filePath),
      instances: probed,
      isolation,
    });
  }

  if (url.pathname === '/api/instances/upsert' && req.method === 'POST') {
    if (!auth.requireLocalOrAllowedWrite(req, res)) return true;
    const body = await readJsonBody(req);
    let entry;
    try {
      entry = normalizeInstanceEntry(body);
    } catch (err) {
      return sendJson(res, 400, { ok: false, message: err?.message || '实例参数无效' });
    }
    const existing = readInstancesRegistry(filePath);
    const idx = existing.findIndex((x) => x.id === entry.id);
    if (idx >= 0) existing[idx] = entry;
    else existing.push(entry);

    const saved = saveInstancesRegistry(filePath, existing);
    const isolation = validateInstanceIsolation(saved, cfg);
    app.logger?.audit?.('instances.upsert', { id: entry.id, consoleUrl: entry.consoleUrl, dataDir: entry.dataDir });
    return sendJson(res, 200, { ok: true, entry, instances: saved, isolation });
  }

  if (url.pathname === '/api/instances/remove' && req.method === 'POST') {
    if (!auth.requireLocalOrAllowedWrite(req, res)) return true;
    const body = await readJsonBody(req);
    const id = String(body.id || '').trim().toLowerCase();
    if (!id) return sendJson(res, 400, { ok: false, message: '缺少实例 id' });
    const existing = readInstancesRegistry(filePath);
    const next = existing.filter((x) => x.id !== id);
    const removed = existing.length - next.length;
    const saved = saveInstancesRegistry(filePath, next);
    const isolation = validateInstanceIsolation(saved, cfg);
    app.logger?.audit?.('instances.remove', { id, removed });
    return sendJson(res, 200, { ok: true, removed, instances: saved, isolation });
  }

  return false;
}
