import fs from 'node:fs';
import path from 'node:path';
import { startHealthMonitor } from './core/health/monitor.js';
import { createStellarLiteApp } from './core/app.js';
import { startConsoleServer } from './console/server.mjs';
import { spawnWatchdogDetached, contextFromEnv } from './scripts/service-ctl.mjs';
import { shouldStopByFlag } from './scripts/keepalive-watchdog.mjs';
import { readRuntimeIntent, watchdogIntentReason } from './scripts/runtime-intent.mjs';

const args = new Set(process.argv.slice(2));
const consoleOnly = args.has('--console-only');
if (!consoleOnly && process.env.STELLAR_LITE_WATCHDOG !== '1') {
  console.error('[Stellar Lite] 普通启动已禁用：请用实例级服务命令（node scripts/service-ctl.mjs start --instance <cetus|vela>）启动，或使用 --console-only 做不含消息/后台的离线调试。');
  process.exit(1);
}

const app = createStellarLiteApp();
app.startedAt = Date.now();
app.managedByWatchdog = process.env.STELLAR_LITE_WATCHDOG === '1';
app.watchdogPid = Number(process.env.STELLAR_LITE_WATCHDOG_PID || 0) || null;
const managedEpoch = Number(process.env.STELLAR_LITE_MANAGED_EPOCH) || app.startedAt;
const managedGeneration = Number(process.env.STELLAR_LITE_INTENT_GENERATION || 0) || 0;
const managedRole = String(process.env.STELLAR_LITE_INSTANCE || '');
const stopFlag = app.managedByWatchdog ? path.join(app.paths.stateDir, 'stop-service.flag') : null;
const stopRequested = () => {
  if (!stopFlag) return false;
  try { if (fs.existsSync(stopFlag) && shouldStopByFlag(fs.readFileSync(stopFlag, 'utf8'), managedEpoch)) return true; } catch { return true; }
  // Old watchdog versions do not pass a generation; they are fenced by the flag written by every stop/restart.
  if (!managedRole) return false;
  return Boolean(watchdogIntentReason(readRuntimeIntent({ instance: { id: managedRole }, paths: app.paths }, { autostart: true }), managedGeneration));
};

let shuttingDown = false;
let stopHealth;
let stopWatch = null;
const clearStopWatch = () => { if (stopWatch) { clearInterval(stopWatch); stopWatch = null; } };

const srv = await startConsoleServer(app);
app.consolePort = srv.port;

const shutdown = async (exitCode = 0) => {
  if (shuttingDown) return;
  shuttingDown = true;
  clearStopWatch();
  try { await app.eventBus?.drain?.(10_000); } catch {}
  stopHealth?.();
  app.stop();
  await srv.close();
  process.exit(exitCode);
};

app.requestRestart = async () => {
  if (shuttingDown || stopRequested()) return;
  shuttingDown = true;
  clearStopWatch();
  const underWatchdog = app.managedByWatchdog;
  try { await app.eventBus?.drain?.(10_000); } catch {}
  stopHealth?.();
  app.stop();
  await srv.close();
  if (underWatchdog) process.exit(75);
  try { spawnWatchdogDetached(contextFromEnv()); }
  catch (err) { try { app.logger?.error('system', 'process.restart_spawn_error', { error: err?.message || String(err) }); } catch {} }
  process.exit(0);
};

if (!consoleOnly) {
  if (!stopRequested()) {
    stopHealth = startHealthMonitor(app);
    app.startBackground();
  } else {
    console.log('[Stellar Lite] 收到本实例停止标记：不启动 QQ、定时器或其它后台触发。');
  }
}
if (app.managedByWatchdog && !shuttingDown) {
  stopWatch = setInterval(() => { if (!shuttingDown && stopRequested()) void shutdown(0); }, 200);
  stopWatch.unref?.();
  if (stopRequested()) void shutdown(0);
}

console.log(`[Stellar Lite] 控制台已启动：${srv.url}`);
console.log(`[Stellar Lite] 数据目录：${app.paths.dataDir}`);
console.log(`[Stellar Lite] 模型配置：${app.getConfig().model?.model || 'dsv4.1'} @ ${app.getConfig().model?.baseUrl}`);
console.log(`[Stellar Lite] 本机首次口令文件：${srv.auth.tokenFile}`);
if (app.managedByWatchdog) {
  console.log(`[Stellar Lite] 托管模式：Windows 实例守护进程 (instance=${process.env.STELLAR_LITE_INSTANCE || '-'}, watchdog pid=${app.watchdogPid || '-'})`);
}
if (consoleOnly) {
  console.log('[Stellar Lite] 运行模式：仅控制台（--console-only，未开启 QQ WS 与定时触发）');
}

process.on('unhandledRejection', (err) => {
  try { app.logger?.error('system', 'process.unhandled_rejection', { error: err?.stack || err?.message || String(err) }); } catch {}
});
process.on('uncaughtException', (err) => {
  try { app.logger?.error('system', 'process.uncaught_exception', { error: err?.stack || err?.message || String(err) }); } catch {}
});

process.on('SIGINT', () => { void shutdown(0); });
process.on('SIGTERM', () => { void shutdown(0); });
