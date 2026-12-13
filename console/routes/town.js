import fs from 'node:fs';
import path from 'node:path';
import { sendJson, readJsonBody } from '../http-util.js';
import { assertOutboundSafe } from '../../core/security/guards.js';

const LOG_TAIL = 200;
const LOOK_TTL_MS = 60_000;
const READ_TTL_MS = 25_000;
const CACHE_MAX = 64;
const appCaches = new WeakMap();

function getCache(app) {
  let cache = appCaches.get(app);
  if (!cache) {
    cache = new Map();
    appCaches.set(app, cache);
  }
  return cache;
}

function clearCache(app) {
  getCache(app).clear();
}

function setCache(cache, key, value) {
  if (cache.size >= CACHE_MAX) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(key, { at: Date.now(), value });
}

async function cachedCall(app, key, ttlMs, fresh, fn) {
  const cache = getCache(app);
  if (!fresh) {
    const hit = cache.get(key);
    if (hit && Date.now() - hit.at < ttlMs) return hit.value;
  }
  const value = await fn();
  if (value && value.ok !== false) setCache(cache, key, value);
  return value;
}

function readTownLog(paths, limit = 40) {
  const file = path.join(paths.logsDir, 'town-tool.jsonl');
  if (!fs.existsSync(file)) return [];
  let lines = [];
  try {
    lines = fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).slice(-LOG_TAIL);
  } catch { return []; }
  const out = [];
  for (const line of lines) {
    try {
      const row = JSON.parse(line);
      out.push(row);
    } catch { /* 跳过坏行 */ }
  }
  return out.slice(-limit).reverse();
}

function listRecentTurns(inboxStore, limit = 10) {
  if (!inboxStore || typeof inboxStore.list !== 'function') return [];
  try {
    return inboxStore.list({ source: 'town', audience: 'owner', limit });
  } catch {
    return [];
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function handleTownRoutes({ req, res, url, app, auth }) {
  const { townApi, townBridge, inboxStore } = app;

  if (url.pathname === '/api/town/overview' && req.method === 'GET') {
    const cfg = app.getConfig();
    const enabled = Boolean(cfg.town?.enabled);
    const fresh = ['1', 'true'].includes(String(url.searchParams.get('fresh') || '').toLowerCase());
    let status = null;
    let err = null;
    if (enabled && townApi) {
      try {
        status = await cachedCall(app, 'overview:status', READ_TTL_MS, fresh, () => townApi.call('status', {}));
      } catch (e) {
        err = { code: e?.code || 'town_error', error: e?.message || String(e), hint: e?.hint || '' };
      }
    }
    return sendJson(res, 200, {
      ok: true,
      enabled,
      bridgeEnabled: Boolean(cfg.town?.bridge?.enabled),
      bridge: townBridge?.status ? townBridge.status() : null,
      status,
      error: err,
      actions: townApi ? {
        read: townApi.readActions(),
        write: townApi.writeActions(),
        blocked: townApi.blockedActions(),
      } : null,
      recentTurns: listRecentTurns(inboxStore, 10),
      log: readTownLog(app.paths, 30),
    });
  }

  if (url.pathname === '/api/town/section' && req.method === 'GET') {
    if (!townApi) return sendJson(res, 503, { ok: false, code: 'town_api_missing', error: '小镇接口未装配' });
    const cfg = app.getConfig();
    if (!cfg.town?.enabled) {
      return sendJson(res, 200, { ok: false, code: 'town_disabled', error: '鱼缸小镇未启用' });
    }
    const name = String(url.searchParams.get('name') || '').trim().toLowerCase();
    const fresh = ['1', 'true'].includes(String(url.searchParams.get('fresh') || '').toLowerCase());
    const page = Math.max(1, Math.min(50, Number(url.searchParams.get('page')) || 1));
    const near = String(url.searchParams.get('near') || '').trim().slice(0, 40);
    const rawR = Number(url.searchParams.get('r'));
    const radius = Number.isFinite(rawR) && rawR > 0 ? Math.max(60, Math.min(400, Math.round(rawR))) : 0;
    const visitId = String(url.searchParams.get('visitId') || '').trim().slice(0, 60);

    const safeRead = async (action, args, cacheKey, ttlMs) => {
      try {
        return await cachedCall(app, cacheKey, ttlMs, fresh, () => townApi.call(action, args));
      } catch (e) {
        return { ok: false, code: e?.code || 'town_error', error: e?.message || String(e) };
      }
    };

    const cache = getCache(app);
    const hasFreshHit = (key, ttlMs) => {
      if (fresh) return false;
      const hit = cache.get(key);
      return Boolean(hit && Date.now() - hit.at < ttlMs);
    };

    if (name === 'overview_detail') {
      const [lookMe, social] = await Promise.all([
        safeRead('look', { topic: '我的' }, 'look:me', LOOK_TTL_MS),
        safeRead('social', {}, 'social', READ_TTL_MS),
      ]);
      return sendJson(res, 200, { ok: true, name, lookMe, social });
    }

    if (name === 'activity') {
      const pastKey = 'look:past';
      const flowKey = `look:flow:${page}`;
      const needDelay = !hasFreshHit(pastKey, LOOK_TTL_MS) && !hasFreshHit(flowKey, LOOK_TTL_MS);
      const [visits, receipts, lookPast] = await Promise.all([
        safeRead('visits', { limit: 15 }, 'visits:15', READ_TTL_MS),
        safeRead('receipts', { limit: 20 }, 'receipts:20', READ_TTL_MS),
        safeRead('look', { topic: '我的', panel: '经过' }, pastKey, LOOK_TTL_MS),
      ]);
      // look 连续请求间隔一下，避免撞上游瞬时限流
      if (needDelay) await sleep(150);
      const lookFlow = await safeRead('look', { topic: '我的', panel: '流水', page }, flowKey, LOOK_TTL_MS);
      return sendJson(res, 200, {
        ok: true,
        name,
        page,
        visits,
        receipts,
        lookPast,
        lookFlow,
        recentTurns: listRecentTurns(inboxStore, 20),
      });
    }

    if (name === 'visit_lines') {
      if (!visitId) return sendJson(res, 400, { ok: false, code: 'bad_visit_id', error: '缺少 visitId' });
      const lines = await safeRead('visit_lines', { id: visitId }, `visit_lines:${visitId}`, LOOK_TTL_MS);
      return sendJson(res, 200, { ok: true, name, visitId, data: lines });
    }

    if (name === 'social') {
      const [bonds, jingyu] = await Promise.all([
        safeRead('bonds', {}, 'bonds', READ_TTL_MS),
        safeRead('jingyu', { section: 'all' }, 'jingyu:all', READ_TTL_MS),
      ]);
      return sendJson(res, 200, { ok: true, name, bonds, jingyu });
    }

    if (name === 'map') {
      const mapArgs = { topic: '地图' };
      if (near) mapArgs.near = near;
      if (radius) mapArgs.r = radius;
      const mapKey = `look:map:${near}:${radius}`;
      const [map, lobby] = await Promise.all([
        safeRead('look', mapArgs, mapKey, LOOK_TTL_MS),
        safeRead('lobby', {}, 'lobby', READ_TTL_MS),
      ]);
      return sendJson(res, 200, { ok: true, name, map, lobby });
    }

    if (name === 'places') {
      const places = await safeRead('look', { topic: '玩的', page }, `look:places:${page}`, LOOK_TTL_MS);
      return sendJson(res, 200, { ok: true, name, page, places });
    }

    if (name === 'collection') {
      const [album, room, week, record, events] = await Promise.all([
        safeRead('album', { limit: 30 }, 'album:30', READ_TTL_MS),
        safeRead('room', {}, 'room', READ_TTL_MS),
        safeRead('week', { days: 7 }, 'week:7', READ_TTL_MS),
        safeRead('record', {}, 'record', READ_TTL_MS),
        safeRead('events', { limit: 30 }, 'events:30', READ_TTL_MS),
      ]);
      return sendJson(res, 200, { ok: true, name, album, room, week, record, events });
    }

    return sendJson(res, 400, { ok: false, code: 'bad_section', error: '未知的分组' });
  }

  if (url.pathname === '/api/town/pic' && req.method === 'GET') {
    if (!townApi || typeof townApi.fetchPic !== 'function') {
      return sendJson(res, 503, { ok: false, code: 'town_api_missing', error: '小镇接口未装配' });
    }
    const rawUrl = String(url.searchParams.get('url') || '').trim();
    if (!rawUrl) return sendJson(res, 400, { ok: false, code: 'bad_pic_url', error: '缺少 url 参数' });
    const out = await townApi.fetchPic(rawUrl);
    if (!out?.ok) {
      const status = out?.code === 'PIC_URL' || out?.code === 'bad_pic_url' ? 400 : 502;
      return sendJson(res, status, { ok: false, code: out?.code || 'pic_fetch_failed', error: out?.error || '地图图片拉取失败' });
    }
    res.writeHead(200, {
      'Content-Type': out.mediaType || 'image/jpeg',
      'Content-Length': String(out.buffer.length),
      'Cache-Control': 'private, max-age=300',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(out.buffer);
    return true;
  }

  if (url.pathname === '/api/town/album-file' && req.method === 'GET') {
    if (!townApi || typeof townApi.fetchAlbumFile !== 'function') {
      return sendJson(res, 503, { ok: false, code: 'town_api_missing', error: '小镇接口未装配' });
    }
    const id = String(url.searchParams.get('id') || '').trim();
    if (!/^al_[0-9a-f]{16}$/.test(id)) {
      return sendJson(res, 400, { ok: false, code: 'bad_album_id', error: '相册文件编号格式不正确' });
    }
    const thumb = ['1', 'true'].includes(String(url.searchParams.get('thumb') || '').toLowerCase());
    const out = await townApi.fetchAlbumFile(id, thumb);
    if (!out?.ok) {
      const status = out?.code === 'bad_album_id' || out?.code === 'BAD_ALBUM_ID' ? 400 : 502;
      return sendJson(res, status, { ok: false, code: out?.code || 'album_fetch_failed', error: out?.error || '相册图片拉取失败' });
    }
    res.writeHead(200, {
      'Content-Type': out.mediaType || 'application/octet-stream',
      'Content-Length': String(out.buffer.length),
      'Cache-Control': 'private, max-age=600',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(out.buffer);
    return true;
  }

  if (url.pathname === '/api/town/bridge-toggle' && req.method === 'POST') {
    if (!auth.requireLocalOrAllowedWrite(req, res)) return true;
    const body = await readJsonBody(req);
    const nextEnabled = Boolean(body.enabled);
    app.updateConfig({ town: { bridge: { enabled: nextEnabled } } });
    if (nextEnabled) {
      await townBridge?.start?.();
    } else {
      await townBridge?.stop?.();
    }
    clearCache(app);
    app.logger?.audit?.('town.bridge.toggle', { enabled: nextEnabled });
    return sendJson(res, 200, {
      ok: true,
      enabled: nextEnabled,
      bridge: townBridge?.status ? townBridge.status() : null,
    });
  }

  if (url.pathname === '/api/town/card' && req.method === 'POST') {
    if (!auth.requireLocalOrAllowedWrite(req, res)) return true;
    if (!townApi) return sendJson(res, 503, { ok: false, code: 'town_api_missing', error: '小镇接口未装配' });
    const body = await readJsonBody(req);
    const name = String(body.name ?? '').trim();
    const intro = String(body.intro ?? '').trim();
    if (!name || name.length > 12) {
      return sendJson(res, 400, { ok: false, code: 'bad_name', error: '小镇名字需为 1–12 个字' });
    }
    if (intro.length > 200) {
      return sendJson(res, 400, { ok: false, code: 'bad_intro', error: '自我介绍不能超过 200 字' });
    }
    const cfg = app.getConfig();
    try {
      assertOutboundSafe([name, intro].filter(Boolean).join('\n'), {
        protectedIds: cfg.ownerQQ ? [cfg.ownerQQ] : [],
        surface: '鱼缸小镇名片',
      });
    } catch (err) {
      return sendJson(res, 400, { ok: false, code: 'outbound_blocked', error: err?.message || String(err) });
    }
    const result = await townApi.call('card', { name, intro });
    if (result?.ok !== false) clearCache(app);
    app.logger?.audit?.('town.card.update', { name, ok: result?.ok !== false });
    return sendJson(res, 200, result);
  }

  if (url.pathname === '/api/town/call' && req.method === 'POST') {
    if (!auth.requireLocalOrAllowedWrite(req, res)) return true;
    if (!townApi) return sendJson(res, 503, { ok: false, code: 'town_api_missing', error: '小镇接口未装配' });
    const body = await readJsonBody(req);
    const action = String(body.action || '').trim();
    if (!action) return sendJson(res, 400, { ok: false, code: 'bad_action', error: '缺少 action' });
    const args = body.args && typeof body.args === 'object' ? body.args : {};
    const result = await townApi.call(action, args);
    return sendJson(res, result?.ok === false ? 200 : 200, result);
  }

  if (url.pathname === '/api/town/log' && req.method === 'GET') {
    const limit = Math.max(1, Math.min(200, Number(url.searchParams.get('limit')) || 40));
    return sendJson(res, 200, { ok: true, rows: readTownLog(app.paths, limit) });
  }

  return false;
}
