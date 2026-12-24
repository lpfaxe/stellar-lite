import { availabilityFor } from './monitor.js';
import fs from 'node:fs';
import path from 'node:path';

export function backupHealth(stateDir, characterId, now = Date.now()) {
  if (!stateDir) return {state:'unknown'};
  try {
    const file = path.join(stateDir,'backup-health.json');
    const st = fs.lstatSync(file);
    if (!st.isFile() || st.size > 8192) return {state:'invalid'};
    const raw = JSON.parse(fs.readFileSync(file,'utf8'));
    const checkedAt = Number(raw.checkedAt), savedAt = Number(raw.savedAt) || 0;
    if (!(checkedAt > 0) || checkedAt > now + 300000 || savedAt > checkedAt + 300000 || !Array.isArray(raw.checked)) return {state:'invalid'};
    const stores = {
      memory:raw.checked.includes('characters/' + characterId + '/memory/memory.db'),
      work:raw.checked.includes('work/work-ledger.db'),
      initiative:raw.checked.includes('initiative/initiative.db'),
      reminders:raw.checked.includes('state/reminders.db'),
    };
    const stale = now - checkedAt > 45 * 60000;
    const state = raw.failed ? 'failed' : stale ? 'stale' :
      savedAt > 0 && Object.values(stores).every(Boolean) ? 'ok' : 'incomplete';
    return {state,checkedAt,savedAt,stores,stale,rehearsalAt:Number(raw.rehearsalAt)||null,rehearsalOk:raw.rehearsalOk === true};
  } catch(err) { return {state:err.code === 'ENOENT' ? 'unknown' : 'invalid'}; }
}

export async function workerProbe(config, service, port, request = fetch) {
  if (config?.enabled !== true) return { state:'disabled' };
  let target;
  try { target = new URL(config.workerUrl || 'http://127.0.0.1:' + port); }
  catch { return { state:'invalid' }; }
  if (target.protocol !== 'http:' || !['localhost','127.0.0.1','[::1]'].includes(target.hostname)
      || ![String(port), ...(service === 'voice-worker' ? ['8793'] : [])].includes(target.port)
      || target.username || target.password || target.pathname !== '/' || target.search || target.hash) {
    return { state:'unsupported' };
  }
  const started = Date.now();
  try {
    const res = await request(new URL('/health',target), { signal:AbortSignal.timeout(2200), redirect:'error' });
    if (!res.ok) return { state:'http_error' };
    const data = await res.json();
    if (data.ok !== true || data.service !== service) return { state:'mismatch' };
    return { state: 'online', ms:Date.now()-started, busy: Boolean(data.busy || data.rvc?.starting), queue:Number(data.queueLength) || 0 };
  } catch { return { state:'unreachable' }; }
}

export function diagnose(ws, login) {
  if (!ws.enabled) return { state:'disabled', detail:'当前实例未启用 QQ 通道。' };
  if (login?.uin && ws.targetUin && String(login.uin) !== String(ws.targetUin))
    return { state:'mismatch', detail:'OneBot HTTP 账号与本角色不符。请核对实例绑定和转发端口。' };
  if (ws.connected && ws.selfId && ws.targetUin && String(ws.selfId) !== String(ws.targetUin))
    return { state:'mismatch', detail:'WebSocket 账号与本角色不符，请先核对绑定。' };
  if (!login?.loggedIn || login.online === false || login.good === false) {
    return { state:'unavailable', detail: ws.connected && !ws.stale
      ? 'WebSocket 仍连接，HTTP 登录检查失败。请核对 QQ 登录、OneBot HTTP 和对应反向转发。'
      : 'HTTP 登录和 WebSocket 均异常。先检查本机 SnowLuma、登录和 SSH 反向转发。' };
  }
  if (ws.stale) return { state:'stale', detail:'HTTP 登录正常，但 WebSocket 心跳过期。请检查长连接和反向转发。' };
  if (!ws.connected) return { state:'disconnected', detail:'HTTP 登录正常，WebSocket 尚未连接。请检查 WS 端口和最近的重连情况。' };
  return { state:'online', detail:'OneBot HTTP 登录、账号与 WebSocket 正常。' };
}

async function loginCheck(client) {
  let timer;
  try {
    return await Promise.race([client.checkLoginStatus(),new Promise(resolve => {
      timer = setTimeout(() => resolve(null),5000);
    })]);
  } catch { return null; }
  finally { clearTimeout(timer); }
}

export async function collectHealth(app) {
  const cfg = app.getConfig();
  const [login,voice,audio] = await Promise.all([
    app.qqWs.status().enabled ? loginCheck(app.onebot) : null,
    workerProbe(cfg.voice,'voice-worker',8791), workerProbe(cfg.audio?.events,'audio-worker',8792),
  ]);
  const ws = app.qqWs.status();
  const bus = app.eventBus.status();
  const last = app.turnTraceStore?.list(1)?.[0];
  const failure = app.agentLoop?.getLastFailure?.();
  const times = { incoming:0, outgoing:0 };
  for (const chat of app.socialStore?.all?.() || []) {
    times.incoming = Math.max(times.incoming, Number(chat.lastIncomingAt)||0);
    times.outgoing = Math.max(times.outgoing, Number(chat.lastAiReplyAt)||0);
  }
  const lastDisconnect = app.logger?.readRecent('triggers',500).find(item => ['qq.ws.close','qq.ws.stale'].includes(item.event));
  return {
    ok:true, at:Date.now(), name:String(cfg.selfName || '当前实例'), uptime:Math.floor(process.uptime()),
    stopped:Boolean(bus.stop?.stopped), pending:Number(bus.pendingCount)||0, failed:Number(bus.failureCount)||0,
    outbox: Number(app.outbox?.status?.().pending)||0, reminders:app.reminderService?.store?.counts?.() || {},
    qq: { ...diagnose(ws,login), ...times, http:ws.enabled && login ? Boolean(login.loggedIn && login.online !== false && login.good !== false) : null,
      ws:ws.enabled ? !!(ws.connected && !ws.stale) : null,
      heartbeat:Number(ws.lastHeartbeatAt)||null, close:Number(lastDisconnect?.ts)||null, code:Number(ws.lastCloseCode)||null, reconnects:Number(ws.reconnects)||0,
    },
    voice, audio, model:{lastAt:Number(last?.at)||null, failureAt:Number(failure?.at)||null},
    backup:backupHealth(app.paths?.stateDir,cfg.characterId), availability:availabilityFor(app),
  };
}
