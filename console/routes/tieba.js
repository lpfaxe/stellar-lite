import { sendJson, readJsonBody } from '../http-util.js';

const STATUS_BY_CODE = {
  tieba_disabled: 403,
  tieba_owner_only: 403,
  search_not_authorized: 403,
  search_grant_used: 403,
  search_grant_revoked: 403,
  search_grant_expired: 403,
  search_query_mismatch: 403,
  thread_not_whitelisted: 403,
  forum_not_whitelisted: 403,
  forum_exists: 409,
  forum_limit: 409,
  whitelist_exists: 409,
  whitelist_limit: 409,
  login_in_progress: 409,
  login_required: 409,
  session_expired: 409,
  session_invalid: 409,
  rate_limited: 429,
  timeout: 504,
  tieba_timeout: 504,
  upstream_error: 502,
  upstream_invalid_response: 502,
  upstream_response_too_large: 502,
  security_verification: 502,
  qr_not_available: 404,
  thread_unavailable: 404,
};

function statusFor(err) {
  const code = String(err?.code || '');
  if (STATUS_BY_CODE[code]) return STATUS_BY_CODE[code];
  const sc = Number(err?.statusCode ?? err?.status);
  if (Number.isInteger(sc) && sc >= 400 && sc <= 599) return sc;
  if (/^invalid_/.test(code)) return 400;
  return 500;
}

function sendErr(res, err, fallbackCode = 'tieba_route_error') {
  const code = String(err?.code || fallbackCode);
  return sendJson(res, statusFor(err), { ok: false, code, message: String(err?.message || '贴吧控制台操作失败') });
}

function plainObject(value) { return Boolean(value) && typeof value === 'object' && !Array.isArray(value) ? value : {}; }

/**
 * 贴吧只读的控制面。所有 /api/tieba* 都在 console/server.mjs 的 auth.gate 之后。
 * 可变接口必须通过 requireLocalOrAllowedWrite；Cetus 工具不能调用这些管理接口。
 */
export async function handleTiebaRoutes({ req, res, url, app, auth }) {
  const p = url.pathname;
  if (p !== '/api/tieba' && !p.startsWith('/api/tieba/')) return false;
  const svc = app.tiebaService;
  if (!svc) return sendJson(res, 503, { ok: false, code: 'tieba_unavailable', message: '贴吧只读服务尚未初始化。' });
  const method = String(req.method || 'GET').toUpperCase();
  try {
    if (!svc.isEnabled() && !(p === '/api/tieba' && method === 'GET')) {
      return sendJson(res, 403, { ok: false, code: 'tieba_disabled', message: '贴吧只读功能未启用，需要同时配置 tieba.enabled=true 与 tools.enabled.tieba=true。' });
    }
    if (p === '/api/tieba' && method === 'GET') {
      if (!svc.isEnabled()) {
        const today = svc.getToday();
        const zeros = { total: 0, browse: 0, search: 0, forum: 0, sign: 0, okCount: 0, failed: 0 };
        return sendJson(res, 200, {
          ok: true, enabled: false,
          login: { state: 'disabled', message: '贴吧只读功能未启用。', hasSession: false, sessionExpired: false, qrReady: false, attemptId: null, expiresAt: null, savedAt: null, errorCode: null },
          forums: [], searchGrant: null, today: { day: today.day, ...zeros }, maxForums: typeof svc.maxForums === 'function' ? svc.maxForums() : 20, serverNow: Date.now(),
        });
      }
      const today = svc.getToday();
      return sendJson(res, 200, {
        ok: true, enabled: true,
        login: svc.getLoginStatus(), forums: svc.listForumsForConsole(), searchGrant: svc.getSearchGrantView(),
        today, maxForums: svc.maxForums(), serverNow: Date.now(),
      });
    }
    if (p === '/api/tieba/activity' && method === 'GET') {
      const out = svc.getActivity(url.searchParams.get('day') || undefined);
      return sendJson(res, 200, { ok: true, enabled: true, ...out });
    }
    if (p === '/api/tieba/login/status' && method === 'GET') {
      return sendJson(res, 200, { ok: true, login: svc.getLoginStatus() });
    }
    if (p === '/api/tieba/login/qr' && method === 'GET') {
      const buf = svc.getLoginQr(url.searchParams.get('id') || '');
      if (!buf || res.headersSent) return sendJson(res, 404, { ok: false, code: 'qr_not_available', message: '二维码不存在或已失效，请重新发起登录。' });
      res.writeHead(200, {
        'Content-Type': 'image/png',
        'Content-Length': String(buf.length),
        'Cache-Control': 'no-store, max-age=0',
        'Pragma': 'no-cache',
        'X-Content-Type-Options': 'nosniff',
      });
      res.end(buf);
      return true;
    }
    if (method === 'POST' && p.startsWith('/api/tieba/')) {
      if (!auth.requireLocalOrAllowedWrite(req, res)) return true;
      const body = plainObject(await readJsonBody(req, 16 * 1024));
      if (p === '/api/tieba/login/start') {
        return sendJson(res, 200, { ok: true, login: svc.startLogin() });
      }
      if (p === '/api/tieba/login/cancel') {
        const out = svc.cancelLogin();
        return sendJson(res, 200, { ok: true, cancelled: Boolean(out.cancelled), login: out.login || svc.getLoginStatus() });
      }
      if (p === '/api/tieba/login/logout') {
        return sendJson(res, 200, svc.logout());
      }
      if (p === '/api/tieba/forums/add') {
        const input = body.input ?? body.url ?? body.forum ?? body.kw ?? body.fid ?? '';
        const item = await svc.addForum(input);
        return sendJson(res, 200, { ok: true, item });
      }
      if (p === '/api/tieba/forums/remove') {
        return sendJson(res, 200, svc.removeForum(body.fid ?? body.id));
      }
      if (p === '/api/tieba/search-grant') {
        const searchGrant = svc.issueSearchGrant({ query: body.query, ttlSeconds: body.ttlSeconds });
        return sendJson(res, 200, { ok: true, searchGrant });
      }
      if (p === '/api/tieba/search-grant/revoke') {
        const out = svc.revokeSearchGrant();
        return sendJson(res, 200, { ok: true, revoked: out.revoked, searchGrant: out.searchGrant });
      }
      return sendJson(res, 404, { ok: false, code: 'not_found', message: '贴吧接口不存在。' });
    }
    return sendJson(res, 404, { ok: false, code: 'not_found', message: '贴吧接口不存在。' });
  } catch (err) {
    return sendErr(res, err);
  }
}
