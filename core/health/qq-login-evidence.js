// Read-only QQ login/transport evidence shared by authenticated status views and
// the pre-authenticated loopback instance-meta route. Only derived booleans and
// a small enum leave the trusted server; raw accounts, tokens and errors do not.
export const QQ_HEARTBEAT_MAX_AGE_MS = 90_000;

const VERIFICATION_STATES = new Set([
  'online', 'disabled', 'snowluma_disabled', 'disconnected', 'not_logged_in',
  'identity_mismatch', 'stale', 'awaiting_heartbeat', 'awaiting_identity', 'unknown',
]);
const SKIP_REASONS = new Set(['qq_disabled', 'snowluma_disabled']);

export function normalizeQqVerification(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const state = VERIFICATION_STATES.has(src.state) ? src.state : 'unknown';
  const out = {
    state,
    loginVerified: src.loginVerified === true,
    wsIdentityVerified: src.wsIdentityVerified === true,
    wsConnected: src.wsConnected === true,
    heartbeatFresh: src.heartbeatFresh === true,
    stale: src.stale === true,
  };
  if (state === 'disabled' && SKIP_REASONS.has(src.skipReason)) out.skipReason = src.skipReason;
  return out;
}

export function buildQqLoginVerification({
  qqEnabled = true, snowlumaEnabled = true, targetUin = '', wsStatus = {}, loginStatus = null,
  nowMs = Date.now(), maxAgeMs = QQ_HEARTBEAT_MAX_AGE_MS,
} = {}) {
  if (qqEnabled === false) {
    return { state: 'disabled', skipReason: 'qq_disabled', loginVerified: false, wsIdentityVerified: false, wsConnected: false, heartbeatFresh: false, stale: false };
  }
  if (!snowlumaEnabled) {
    return { state: 'snowluma_disabled', loginVerified: false, wsIdentityVerified: false, wsConnected: false, heartbeatFresh: false, stale: false };
  }
  const ws = wsStatus && typeof wsStatus === 'object' ? wsStatus : {};
  const login = loginStatus && typeof loginStatus === 'object' ? loginStatus : null;
  const target = String(targetUin || '').trim();
  const connected = ws.connected === true;
  const observed = String(ws.observedSelfId || '').trim();
  const wsIdentityVerified = connected && target.length > 0 && observed.length > 0 && observed === target;
  const loginUin = login ? String(login.uin || '').trim() : '';
  const loginVerified = Boolean(login) && target.length > 0 && login.enabled !== false && login.ok !== false
    && login.loggedIn === true && login.online === true && login.good === true && loginUin === target;
  const lastHeartbeatAt = Number(ws.lastHeartbeatAt) || 0;
  const lastOpenAt = Number(ws.lastOpenAt) || 0;
  // A heartbeat received before the current transport opened is not evidence
  // for this transport. The open handler resets it to zero, while legacy stats
  // may still expose an older timestamp, so require ordering explicitly.
  const heartbeatAfterOpen = connected && lastOpenAt > 0 && lastHeartbeatAt > 0 && lastHeartbeatAt >= lastOpenAt;
  const ageMs = heartbeatAfterOpen ? nowMs - lastHeartbeatAt : null;
  const explicitStale = ws.stale === true;
  const heartbeatFresh = heartbeatAfterOpen && ageMs >= 0 && ageMs <= maxAgeMs && !explicitStale;
  const stale = explicitStale || (heartbeatAfterOpen && ageMs > maxAgeMs)
    || (connected && !heartbeatAfterOpen && lastOpenAt > 0 && nowMs - lastOpenAt > maxAgeMs);
  let state = 'online';
  if (!connected) state = 'disconnected';
  else if (!target) state = 'unknown';
  else if (!login) state = 'unknown';
  else if (!loginVerified) state = (loginUin && loginUin !== target) ? 'identity_mismatch' : 'not_logged_in';
  else if (!wsIdentityVerified) state = observed ? 'identity_mismatch' : 'awaiting_identity';
  else if (stale) state = 'stale';
  else if (!heartbeatAfterOpen) state = 'awaiting_heartbeat';
  else if (!heartbeatFresh) state = 'stale';
  return { state, loginVerified, wsIdentityVerified, wsConnected: connected, heartbeatFresh, stale };
}

export async function collectQqLoginVerification({
  qqEnabled = true, snowlumaEnabled = true, targetUin = '', getWsStatus = null, checkLogin = null,
  nowMs = Date.now, timeoutMs = 5000,
} = {}) {
  if (qqEnabled === false) return buildQqLoginVerification({ qqEnabled: false });
  if (!snowlumaEnabled) return buildQqLoginVerification({ qqEnabled, snowlumaEnabled: false });
  let wsStatus = {};
  try { wsStatus = typeof getWsStatus === 'function' ? (getWsStatus() || {}) : {}; } catch {}
  let loginStatus = null;
  if (typeof checkLogin === 'function') {
    let timer = null;
    try {
      // checkLoginStatus() already has its own short cache; never pass a force/
      // fresh flag here and never send a QQ message just to verify health.
      loginStatus = await Promise.race([
        Promise.resolve().then(() => checkLogin()),
        new Promise((resolve) => { timer = setTimeout(() => resolve(null), Math.max(1, Number(timeoutMs) || 5000)); }),
      ]);
    } catch { loginStatus = null; } finally { if (timer) clearTimeout(timer); }
  }
  const now = typeof nowMs === 'function' ? nowMs() : nowMs;
  return buildQqLoginVerification({ qqEnabled, snowlumaEnabled, targetUin, wsStatus, loginStatus, nowMs: now });
}
