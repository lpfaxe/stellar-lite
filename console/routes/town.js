import fs from 'node:fs';
import path from 'node:path';
import { sendJson, readJsonBody } from '../http-util.js';

const LOG_TAIL = 200;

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

export async function handleTownRoutes({ req, res, url, app, auth }) {
  const { townApi, townBridge } = app;

  if (url.pathname === '/api/town/overview' && req.method === 'GET') {
    const cfg = app.getConfig();
    const enabled = Boolean(cfg.town?.enabled);
    let status = null;
    let err = null;
    if (enabled && townApi) {
      try {
        status = await townApi.call('status', {});
      } catch (e) {
        err = { code: e?.code || 'town_error', error: e?.message || String(e), hint: e?.hint || '' };
      }
    }
    return sendJson(res, 200, {
      ok: true,
      enabled,
      bridge: townBridge?.status ? townBridge.status() : null,
      status,
      error: err,
      actions: townApi ? {
        read: townApi.readActions(),
        write: townApi.writeActions(),
        blocked: townApi.blockedActions(),
      } : null,
      log: readTownLog(app.paths, 30),
    });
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
