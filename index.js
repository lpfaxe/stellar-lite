import { createStellarLiteApp } from './core/app.js';
import { startConsoleServer } from './console/server.mjs';
import { spawnWatchdogDetached } from './scripts/service-ctl.mjs';

const args = new Set(process.argv.slice(2));
const consoleOnly = args.has('--console-only');

const app = createStellarLiteApp();
app.startedAt = Date.now();
app.managedByWatchdog = process.env.STELLAR_LITE_WATCHDOG === '1';
app.watchdogPid = Number(process.env.STELLAR_LITE_WATCHDOG_PID || 0) || null;

const srv = await startConsoleServer(app);
app.consolePort = srv.port;

if (!consoleOnly) {
  app.startBackground();
}

console.log(`[Stellar Lite] 控制台已启动：${srv.url}`);
console.log(`[Stellar Lite] 数据目录：${app.paths.dataDir}`);
console.log(`[Stellar Lite] 模型配置：${app.getConfig().model?.model || 'dsv4.1'} @ ${app.getConfig().model?.baseUrl}`);
console.log(`[Stellar Lite] 本机首次口令文件：${srv.auth.tokenFile}`);
if (app.managedByWatchdog) {
  console.log(`[Stellar Lite] 托管模式：Windows 系统守护进程 (watchdog pid=${app.watchdogPid || '-'})`);
}
if (consoleOnly) {
  console.log('[Stellar Lite] 运行模式：仅控制台（--console-only，未开启 QQ WS 与定时触发）');
}

let shuttingDown = false;
const shutdown = async (exitCode = 0) => {
  if (shuttingDown) return;
  shuttingDown = true;
  try { await app.eventBus?.drain?.(10_000); } catch {}
  app.stop();
  await srv.close();
  process.exit(exitCode);
};

app.requestRestart = async () => {
  if (shuttingDown) return;
  shuttingDown = true;
  const underWatchdog = app.managedByWatchdog;
  try { await app.eventBus?.drain?.(10_000); } catch {}
  app.stop();
  await srv.close();
  if (underWatchdog) {
    process.exit(75);
  }
  try {
    spawnWatchdogDetached();
  } catch {}
  process.exit(0);
};

process.on('unhandledRejection', (err) => {
  try { app.logger?.error('system', 'process.unhandled_rejection', { error: err?.stack || err?.message || String(err) }); } catch {}
});
process.on('uncaughtException', (err) => {
  try { app.logger?.error('system', 'process.uncaught_exception', { error: err?.stack || err?.message || String(err) }); } catch {}
});

process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));
