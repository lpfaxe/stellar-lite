import { spawn } from 'node:child_process';

function sleep(ms) { return new Promise(function (resolve) { setTimeout(resolve, Math.max(1, Number(ms) || 1)); }); }
function mkErr(code, message, cause = null) { const e = new Error(message); e.code = code; if (cause) e.cause = cause; return e; }
function normLaunch(raw) {
  if (!raw || typeof raw !== 'object' || !String(raw.command || '').trim()) return null;
  return { command: String(raw.command).trim(), args: Array.isArray(raw.args) ? raw.args.map(String) : [], cwd: raw.cwd ? String(raw.cwd) : undefined };
}

export function createRvcLifecycle({ config = {}, log = function (o) { console.log(JSON.stringify(o)); }, spawnImpl = spawn, healthCheck = null, now = function () { return Date.now(); } } = {}) {
  const raw = config.rvcLifecycle || {};
  const autoStart = raw.autoStart === true;
  const launch = normLaunch(raw.launch);
  const baseUrl = String(config.rvc && config.rvc.baseUrl || 'http://127.0.0.1:4892').replace(/\/+$/, '');
  const healthUrl = String(raw.healthUrl || (baseUrl + '/health'));
  const idleShutdownMs = raw.idleShutdownMs === undefined ? 120000 : Math.max(0, Number(raw.idleShutdownMs) || 0);
  const startTimeoutMs = raw.startTimeoutMs === undefined ? 120000 : Math.max(1000, Number(raw.startTimeoutMs) || 120000);
  const pollIntervalMs = raw.pollIntervalMs === undefined ? 500 : Math.max(10, Math.min(5000, Number(raw.pollIntervalMs) || 500));
  const stopTimeoutMs = raw.stopTimeoutMs === undefined ? 5000 : Math.max(100, Number(raw.stopTimeoutMs) || 5000);
  let child = null; let owned = false; let active = 0; let starting = null; let idleTimer = null; let spawnCount = 0; let lastError = ''; let lastStopReason = '';
  let stderrTail = '';

  async function defaultHealth() {
    try { const r = await fetch(healthUrl, { signal: AbortSignal.timeout(1500) }); if (!r.ok) return null; const j = await r.json().catch(function () { return null; }); return j && j.ok ? j : null; } catch { return null; }
  }
  const check = typeof healthCheck === 'function' ? healthCheck : defaultHealth;

  function status() {
    return { autoStart, owned, running: Boolean(child), starting: Boolean(starting), activeRequests: active, spawnCount, idleShutdownMs, lastError: lastError.slice(0, 300), lastStopReason };
  }
  function _clearIdle() { if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; } }
  function _scheduleIdle() {
    _clearIdle();
    if (active > 0 || !owned || !child || idleShutdownMs <= 0) return;
    idleTimer = setTimeout(function () { idleTimer = null; stop('idle').catch(function (e) { lastError = String(e && e.message || e); log({ evt: 'rvc_lifecycle.stop_error', error: lastError }); }); }, idleShutdownMs);
    try { idleTimer.unref?.(); } catch {}
  }

  async function _start() {
    if (child) return;
    const live = await check();
    if (live) { owned = false; lastError = ''; return; }
    if (!autoStart) throw mkErr('rvc_not_running', 'RVC 服务未运行，且 rvcLifecycle.autoStart=false');
    if (!launch) throw mkErr('rvc_launch_missing', '已启用 RVC 按需启动但缺少 rvcLifecycle.launch.command');
    spawnCount += 1;
    let exited = false; let exitCode = null; let spawnErr = null; stderrTail = '';
    const c = spawnImpl(launch.command, launch.args, { cwd: launch.cwd || undefined, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    child = c; owned = false;
    c.stderr?.on('data', function (d) { stderrTail = (stderrTail + String(d)).slice(-2000); });
    c.stdout?.on('data', function () { /* discard; do not log model paths or prompt text */ });
    c.once('error', function (e) { spawnErr = e; });
    c.once('exit', function (code, signal) { exited = true; exitCode = code; if (child === c) { child = null; owned = false; } if (!spawnErr && !lastStopReason) lastError = 'rvc exited before ready: code=' + String(code) + ' signal=' + String(signal || ''); });
    const deadline = now() + startTimeoutMs;
    try {
      while (now() < deadline) {
        if (spawnErr) throw mkErr('rvc_spawn_failed', 'RVC 启动失败：' + String(spawnErr.message || spawnErr), spawnErr);
        if (exited && child !== c) throw mkErr('rvc_exited_early', 'RVC 启动前就退出（code=' + String(exitCode) + '）：' + (stderrTail.trim().slice(-300) || 'no stderr'));
        const h = await check();
        if (h) { if (child === c) { owned = true; lastError = ''; lastStopReason = ''; } log({ evt: 'rvc_lifecycle.started', pid: c.pid || null, spawnCount }); if (h && h.model_loaded === false) { /* models can load on first convert; health alone is enough */ } return; }
        await sleep(pollIntervalMs);
      }
      throw mkErr('rvc_start_timeout', 'RVC 在 ' + startTimeoutMs + 'ms 内未就绪：' + (stderrTail.trim().slice(-300) || 'no stderr'));
    } catch (e) {
      lastError = String(e && e.message || e).slice(0, 300);
      try { c.kill('SIGKILL'); } catch {}
      if (child === c) child = null; owned = false;
      throw e;
    }
  }

  async function ensureRunning() {
    if (child) return;
    if (starting) return starting;
    starting = _start().finally(function () { starting = null; });
    return starting;
  }

  async function withServer(fn) {
    if (typeof fn !== 'function') throw new Error('withServer requires a function');
    active += 1; _clearIdle();
    try { await ensureRunning(); return await fn(); }
    catch (e) { lastError = String(e && e.message || e).slice(0, 300); throw e; }
    finally { active = Math.max(0, active - 1); _scheduleIdle(); }
  }

  async function stop(reason = 'idle') {
    _clearIdle();
    const c = child;
    if (!c || !owned) return false;
    lastStopReason = String(reason || 'stop'); owned = false; child = null;
    let exited = false;
    const done = new Promise(function (resolve) { if (c.exitCode !== null) return resolve(); c.once('exit', function () { exited = true; resolve(); }); });
    try { c.kill('SIGTERM'); } catch {}
    const timer = setTimeout(function () { if (!exited) { try { c.kill('SIGKILL'); } catch {} } }, stopTimeoutMs);
    await Promise.race([done, sleep(stopTimeoutMs + 500)]);
    clearTimeout(timer);
    log({ evt: 'rvc_lifecycle.stopped', reason: lastStopReason, pid: c.pid || null });
    return true;
  }
  async function close() { await stop('shutdown'); }

  return { status, ensureRunning, withServer, stop, close, get child() { return child; }, get owned() { return owned; }, healthUrl, idleShutdownMs };
}
