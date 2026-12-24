import fs from 'node:fs';
import path from 'node:path';
import { snowLumaHomeCandidates } from './snowluma-conn.js';
import { execFileSync, spawn } from 'node:child_process';

function cleanHost(raw) {
  const h = String(raw || '').trim();
  if (!h || h === '0.0.0.0' || h === '::') return '127.0.0.1';
  return h;
}

function isLoopbackHost(h) {
  const s = String(h || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  return s === '127.0.0.1' || s === 'localhost' || s === '::1';
}

export function resolveSnowLumaWebui(cfg = {}) {
  const sl = cfg.snowluma || {};
  let host = '127.0.0.1';
  let port = 0;
  const roots = snowLumaHomeCandidates({ cfg });

  for (const root of roots) {
    for (const rel of [['config', 'runtime.json'], ['app', 'config', 'runtime.json']]) {
      try {
        const runtime = JSON.parse(fs.readFileSync(path.join(root, ...rel), 'utf8'));
        if (Number(runtime?.webuiPort) > 0) port = Number(runtime.webuiPort);
        host = cleanHost(runtime?.webuiHost || host);
        if (port > 0) break;
      } catch {}
    }
    if (port > 0) break;
  }

  const explicitPort = Number(sl.webuiPort);
  if (Number.isInteger(explicitPort) && explicitPort > 0 && explicitPort <= 65535) {
    port = explicitPort;
  }

  const explicitUrl = String(sl.webuiUrl || '').trim();
  if (explicitUrl) {
    let u;
    try {
      u = new URL(explicitUrl);
    } catch {
      throw makeWebuiError('SNOWLUMA_WEBUI_UNSAFE_HOST', 'SnowLuma 控制台地址格式不合法', '请在配置中改为 http://127.0.0.1:5099');
    }
    if (!['http:', 'https:'].includes(u.protocol) || !isLoopbackHost(cleanHost(u.hostname))) {
      throw makeWebuiError('SNOWLUMA_WEBUI_UNSAFE_HOST', 'SnowLuma 控制台地址仅允许本机回环地址（127.0.0.1 / localhost / ::1）', '请在配置中改为 http://127.0.0.1:5099');
    }
    if (u.port) port = Number(u.port);
    host = cleanHost(u.hostname || host);
    return { host, port: port || 5099, url: `${u.protocol}//${host}:${port || 5099}` };
  }

  if (!isLoopbackHost(host)) throw makeWebuiError('SNOWLUMA_WEBUI_UNSAFE_HOST', 'SnowLuma 控制台仅允许本机回环地址', '请在配置中改为 http://127.0.0.1:5099');
  if (!Number.isInteger(port) || port < 1 || port > 65535) port = 5099;
  return { host, port, url: `http://${host}:${port}` };
}

export function getWebuiPassFile(paths) {
  return path.join(paths.stateDir, 'snowluma-webui.pass');
}

export function getWebuiPassword(paths) {
  const candidates = [
    getWebuiPassFile(paths),
    path.join(process.env.USERPROFILE || '', '.dsh', 'stellar', 'state', 'snowluma-webui.pass'),
  ].filter(Boolean);

  for (const file of candidates) {
    try {
      if (fs.existsSync(file)) {
        const val = fs.readFileSync(file, 'utf8').trim();
        if (val) return val;
      }
    } catch {}
  }
  return '';
}

export function saveWebuiPassword(paths, password) {
  const clean = String(password || '').trim();
  if (!clean) throw new Error('SnowLuma 控制台密码不能为空');
  const file = getWebuiPassFile(paths);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  const fd = fs.openSync(tmp, 'w', 0o600);
  try {
    fs.writeFileSync(fd, clean + '\n', 'utf8');
  } finally {
    try { fs.closeSync(fd); } catch {}
  }
  fs.renameSync(tmp, file);
  return true;
}

export function findQqExecutable(cfg = {}) {
  const sl = cfg.snowluma || {};
  const candidates = [
    sl.qqExePath,
    process.env.QQ_EXE_PATH,
    ...[process.env.ProgramFiles, process.env['ProgramFiles(x86)']].filter(Boolean).flatMap(base => ['QQ','Tencent/QQ','Tencent/QQNT'].map(rel => path.join(base, rel, 'QQ.exe'))),
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Programs', 'QQ', 'QQ.exe') : '',
  ]
    .map((p) => String(p || '').trim())
    .filter(Boolean);

  for (const p of candidates) {
    try {
      if (fs.existsSync(p) && fs.statSync(p).isFile() && /^qq\.exe$/i.test(path.basename(p))) {
        return p;
      }
    } catch {}
  }

  if (process.platform === 'win32') {
    try {
      const out = execFileSync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', "(Get-Process -Name 'QQ' -ErrorAction SilentlyContinue | Select-Object -First 1).Path"],
        { encoding: 'utf8', timeout: 2500, windowsHide: true },
      ).trim();
      if (out && fs.existsSync(out) && /^qq\.exe$/i.test(path.basename(out))) {
        return out;
      }
    } catch {}
  }

  return '';
}

export function launchQqLoginWindow(cfg = {}) {
  if (process.platform !== 'win32') {
    throw new Error('当前系统不是 Windows，无法拉起 PC QQ 登录窗');
  }
  const exe = findQqExecutable(cfg);
  if (!exe) {
    throw new Error('未找到 QQ.exe，请设置 snowluma.qqExePath 或 QQ_EXE_PATH');
  }
  const child = spawn(exe, [], {
    cwd: path.dirname(exe),
    detached: true,
    stdio: 'ignore',
    windowsHide: false,
  });
  child.unref();
  return { ok: true, exe, pid: child.pid || null };
}

function makeWebuiError(code, message, hint = '') {
  return Object.assign(new Error(String(message || code)), { code, hint });
}

export async function snowLumaWebuiRequest(cfg, paths, pathname, { method = 'GET', body = null, password = '', timeoutMs = 8000 } = {}) {
  const webui = resolveSnowLumaWebui(cfg);
  const pass = String(password || '').trim() || getWebuiPassword(paths);
  if (!pass) {
    throw makeWebuiError('SNOWLUMA_WEBUI_PASSWORD_MISSING', '尚未配置 SnowLuma 控制台密码', `请输入 SnowLuma (${webui.url}) 的访问密码`);
  }

  let loginRes;
  try {
    loginRes = await fetch(`${webui.url}/api/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: pass }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    throw makeWebuiError('SNOWLUMA_WEBUI_DOWN', `连不上 SnowLuma 控制台（${webui.url}）：${err?.message ?? err}`, '请确认 SnowLuma 已启动');
  }

  const loginData = await loginRes.json().catch(() => ({}));
  if (loginData?.needsTotp === true) {
    throw makeWebuiError('SNOWLUMA_WEBUI_TOTP', 'SnowLuma 控制台开启了二次验证（TOTP）', `请先打开 ${webui.url} 完成登录`);
  }
  if (!loginRes.ok || typeof loginData?.token !== 'string' || !loginData.token) {
    throw makeWebuiError('SNOWLUMA_WEBUI_LOGIN_FAILED', 'SnowLuma 控制台密码不正确', '请检查并重新输入密码');
  }

  let res;
  try {
    res = await fetch(`${webui.url}${pathname}`, {
      method,
      headers: {
        'X-SnowLuma-Token': loginData.token,
        ...(body != null ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body != null ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    throw makeWebuiError('SNOWLUMA_WEBUI_DOWN', `SnowLuma 请求失败：${err?.message ?? err}`);
  }

  const data = await res.json().catch(() => ({}));
  if (res.status === 401) {
    throw makeWebuiError('SNOWLUMA_WEBUI_AUTH', 'SnowLuma 会话已失效');
  }
  if (!res.ok || data?.ok === false || data?.success === false) {
    throw makeWebuiError('SNOWLUMA_WEBUI_HTTP', data?.error || data?.message || `SnowLuma 返回 HTTP ${res.status}`, data?.hint || '');
  }
  return data;
}

function formatProcess(p) {
  const uin = String(p?.uin || p?.account?.uin || '').replace(/\D/g, '').slice(0, 15);
  return {
    pid: Number.isSafeInteger(Number(p?.pid)) ? Number(p.pid) : null,
    uin,
    nickname: String(p?.account?.nickname || p?.nickname || p?.name || '').slice(0, 60),
    status: String(p?.status || '').slice(0, 40),
    loggedIn: p?.loggedIn === true,
    injected: p?.injected === true,
    error: String(p?.error || p?.account?.error || '').slice(0, 200),
  };
}

export async function getSnowLumaSnapshot(cfg, paths, { password = '' } = {}) {
  const webui = resolveSnowLumaWebui(cfg);
  try {
    const [processesRaw, accountsRaw] = await Promise.all([
      snowLumaWebuiRequest(cfg, paths, '/api/processes', { password }),
      snowLumaWebuiRequest(cfg, paths, '/api/qq-list', { password }).catch(() => ({ list: [] })),
    ]);
    return {
      ok: true,
      webuiUrl: webui.url,
      webuiUp: true,
      needsPassword: false,
      code: 'OK',
      error: '',
      processes: (Array.isArray(processesRaw?.list) ? processesRaw.list : []).map(formatProcess),
      accounts: (Array.isArray(accountsRaw?.list) ? accountsRaw.list : []).map((a) => ({
        uin: String(a?.uin || '').replace(/\D/g, '').slice(0, 15),
        nickname: String(a?.nickname || a?.name || '').slice(0, 60),
        online: a?.online === true,
      })),
    };
  } catch (err) {
    const code = err?.code || 'SNOWLUMA_ERROR';
    return {
      ok: false,
      webuiUrl: webui.url,
      webuiUp: code !== 'SNOWLUMA_WEBUI_DOWN',
      needsPassword: code === 'SNOWLUMA_WEBUI_PASSWORD_MISSING' || code === 'SNOWLUMA_WEBUI_LOGIN_FAILED',
      code,
      error: err?.message ?? String(err),
      hint: err?.hint || '',
      processes: [],
      accounts: [],
    };
  }
}

export async function loadQqProcess(cfg, paths, pid, { password = '' } = {}) {
  const n = Number(pid);
  if (!Number.isSafeInteger(n) || n <= 0) throw new Error('QQ 进程 PID 无效');
  const res = await snowLumaWebuiRequest(cfg, paths, `/api/processes/${n}/load`, { method: 'POST', body: {}, password });
  return { ok: true, process: formatProcess(res?.process ?? res ?? {}) };
}

export async function unloadQqProcess(cfg, paths, pid, { password = '' } = {}) {
  const n = Number(pid);
  if (!Number.isSafeInteger(n) || n <= 0) throw new Error('QQ 进程 PID 无效');
  const res = await snowLumaWebuiRequest(cfg, paths, `/api/processes/${n}/unload`, { method: 'POST', body: {}, password });
  return { ok: true, process: formatProcess(res?.process ?? res ?? {}) };
}

export async function refreshQqProcesses(cfg, paths, { password = '' } = {}) {
  const res = await snowLumaWebuiRequest(cfg, paths, '/api/processes/refresh', { method: 'POST', body: {}, password });
  return { ok: true, list: (Array.isArray(res?.list) ? res.list : []).map(formatProcess) };
}

export async function updateAccountOneBotPorts(cfg, paths, uin, { httpPort = 3002, wsPort = 3003, password = '' } = {}) {
  const cleanUin = String(uin || '').replace(/\D/g, '');
  if (!cleanUin) throw new Error('缺少目标 QQ 号 uin');
  const cur = await snowLumaWebuiRequest(cfg, paths, `/api/config/${encodeURIComponent(cleanUin)}`, { password });
  const conf = JSON.parse(JSON.stringify(cur?.config || {}));
  conf.networks = conf.networks || {};
  if (Array.isArray(conf.networks.httpServers) && conf.networks.httpServers[0]) {
    conf.networks.httpServers[0].port = Number(httpPort);
    conf.networks.httpServers[0].host = conf.networks.httpServers[0].host || '127.0.0.1';
  }
  if (Array.isArray(conf.networks.wsServers) && conf.networks.wsServers[0]) {
    conf.networks.wsServers[0].port = Number(wsPort);
    conf.networks.wsServers[0].host = conf.networks.wsServers[0].host || '127.0.0.1';
  }
  const saved = await snowLumaWebuiRequest(cfg, paths, `/api/config/${encodeURIComponent(cleanUin)}`, {
    method: 'POST',
    body: conf,
    password,
  });
  return { ok: true, config: saved?.config || conf };
}
