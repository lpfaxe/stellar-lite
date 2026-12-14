import { sendJson, readJsonBody } from '../http-util.js';

// 控制面只有主人可操作。分享仅是低频、仅主人私聊的普通消息；没有自由收件人、群发或内容编辑接口。
function statusFor(err) {
  const code = String(err?.code || '');
  if (['source_not_found', 'candidate_not_found'].includes(code)) return 404;
  if (['source_exists', 'candidate_invalid_state', 'candidate_invalid_action', 'attempt_invalid_state'].includes(code)) return 409;
  if (code === 'owner_forbidden') return 403;
  return 400;
}
function routeError(res, err) { return sendJson(res, statusFor(err), { ok: false, code: err?.code || 'initiative_route_error', error: err?.message || String(err) }); }
function decodePart(value) { try { return decodeURIComponent(value); } catch { return ''; } }

export async function handleInitiativeRoutes({ req, res, url, app, auth }) {
  const p = url.pathname;
  if (p !== '/api/initiative' && !p.startsWith('/api/initiative/')) return false;
  const coordinator = app.initiativeCoordinator || null;
  const store = app.initiativeStore || null;
  if (!coordinator || !store) return sendJson(res, 503, { ok: false, code: 'initiative_unavailable', error: '自主总闸尚未启用' });
  try {
    if (req.method === 'GET' && (p === '/api/initiative/overview' || p === '/api/initiative/status')) {
      return sendJson(res, 200, { ok: true, ...coordinator.status() });
    }
    if (req.method === 'POST' && p.startsWith('/api/initiative/')) {
      if (!auth.requireLocalOrAllowedWrite(req, res)) return true;
    }
    if (p === '/api/initiative/tick' && req.method === 'POST') {
      const summary = await coordinator.tick({ trigger: 'owner_console' });
      return sendJson(res, 200, { ok: true, summary });
    }
    if (p === '/api/initiative/friend/pause' && req.method === 'POST') {
      const out = store.pauseFriend(coordinator.now(), 'owner_console');
      return sendJson(res, 200, { ok: true, ...out });
    }
    if (p === '/api/initiative/friend/resume' && req.method === 'POST') {
      const out = store.resumeFriend(coordinator.now());
      return sendJson(res, 200, { ok: true, ...out });
    }
    if (p === '/api/initiative/sources' && req.method === 'POST') {
      const body = await readJsonBody(req, 16 * 1024);
      const source = store.addSource({ url: body.url, name: body.name }, coordinator.now());
      return sendJson(res, 201, { ok: true, source });
    }
    const sourceAction = /^\/api\/initiative\/sources\/([^/]+)\/(mute|resume)$/.exec(p);
    if (sourceAction && req.method === 'POST') {
      const id = decodePart(sourceAction[1]);
      const out = sourceAction[2] === 'mute' ? store.muteSource(id, coordinator.now()) : store.resumeSource(id, coordinator.now());
      return sendJson(res, 200, { ok: true, ...out });
    }
    const candidateAction = /^\/api\/initiative\/candidates\/([^/]+)\/(keep|dismiss|mute)$/.exec(p);
    if (candidateAction && req.method === 'POST') {
      const id = decodePart(candidateAction[1]);
      if (candidateAction[2] === 'mute') {
        const candidate = store.getCandidate(id);
        if (!candidate) return sendJson(res, 404, { ok: false, code: 'candidate_not_found', error: '找不到这个候选' });
        const out = store.muteSource(candidate.sourceId, coordinator.now());
        return sendJson(res, 200, { ok: true, ...out, candidateId: id });
      }
      const out = store.ownerDecide(id, candidateAction[2], coordinator.now());
      return sendJson(res, 200, { ok: true, ...out });
    }
    return sendJson(res, 405, { ok: false, code: 'method_not_allowed', error: '总闸接口不支持该请求方法或路径' });
  } catch (err) { return routeError(res, err); }
}
