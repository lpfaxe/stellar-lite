import { sendJson, readJsonBody } from '../http-util.js';
import { clientIp, requestScope } from '../auth.js';

export async function handleAccessRoutes({ req, res, url, app, auth }) {
  if (url.pathname === '/api/security' && req.method === 'GET') {
    const ip = clientIp(req);
    const scope = requestScope(req);
    return sendJson(res, 200, {
      ok: true,
      scope,
      clientIp: ip,
      canWrite: scope === 'local' || auth.isRemoteWriteAllowed(ip),
      remoteAllowed: auth.readRemoteAllow(),
      passphraseLength: auth.passphrase.length,
      sessions: auth.listSessions(req),
    });
  }

  if (url.pathname === '/api/passphrase' && req.method === 'POST') {
    if (!auth.requireLocalOrAllowedWrite(req, res)) return true;
    const body = await readJsonBody(req);
    try {
      auth.setPassphrase(body.passphrase || '');
      app.logger.audit('auth.passphrase.change', {});
      return sendJson(res, 200, { ok: true });
    } catch (err) {
      return sendJson(res, 400, { ok: false, message: err?.message ?? String(err) });
    }
  }

  if (url.pathname === '/api/login-code' && req.method === 'POST') {
    if (!auth.requireLocalOrAllowedWrite(req, res)) return true;
    const info = auth.issueOneTimeCode();
    return sendJson(res, 200, { ok: true, ...info });
  }

  if (url.pathname === '/api/remote-allow' && req.method === 'POST') {
    if (!auth.requireLocalOrAllowedWrite(req, res)) return true;
    const body = await readJsonBody(req);
    const list = Array.isArray(body.prefixes) ? body.prefixes : [];
    auth.saveRemoteAllow(list);
    return sendJson(res, 200, { ok: true, remoteAllowed: auth.readRemoteAllow() });
  }

  if (url.pathname === '/api/remote-allow/add-current' && req.method === 'POST') {
    if (!auth.requireLocalOrAllowedWrite(req, res)) return true;
    const ip = clientIp(req);
    const next = auth.addRemoteAllow(ip);
    app.logger.audit('auth.remote_allow.add_current', { ip });
    return sendJson(res, 200, { ok: true, added: ip, remoteAllowed: next });
  }

  if (url.pathname === '/api/sessions/revoke' && req.method === 'POST') {
    if (!auth.requireLocalOrAllowedWrite(req, res)) return true;
    const body = await readJsonBody(req);
    const resRevoke = auth.revokeSessions({
      idPrefix: String(body.idPrefix || '').trim(),
      allOthers: Boolean(body.allOthers),
      currentReq: req,
    });
    app.logger.audit('auth.sessions.revoke', { removed: resRevoke.removed, allOthers: Boolean(body.allOthers) });
    return sendJson(res, 200, { ...resRevoke, sessions: auth.listSessions(req) });
  }

  return false;
}
