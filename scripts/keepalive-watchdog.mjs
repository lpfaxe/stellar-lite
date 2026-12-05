import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createPaths, ensureDataDirs } from '../core/paths.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MAX_LOG_BYTES = 2 * 1024 * 1024;
const RESTART_EXIT_CODE = 75;

/**
 * 精准识别归属本项目的 Node 进程命令行，绝不误匹配原版 Stellar 或 SnowLuma。
 */
export function isStellarLiteProcessCmd(cmd = '') {
  const s = String(cmd || '').replace(/\\/g, '/').toLowerCase();
  if (!s || !s.includes('stellar-lite')) return false;
  if (s.includes('dsh/robot/stellar') || s.includes('stellar-publish') || s.includes('stellar-manager') || s.includes('snowluma')) {
    return false;
  }
  return s.includes('index.js') || s.includes('keepalive-watchdog.mjs');
}

/**
 * 崩溃退避计算：正常 3s，若窗口期内连续崩溃 >= maxRapid 次则退避到 30s 防死循环。
 */
export function computeBackoffMs(crashTimestamps = [], { now = Date.now(), windowMs = 60_000, maxRapid = 5 } = {}) {
  const recent = (Array.isArray(crashTimestamps) ? crashTimestamps : []).filter((t) => Number.isFinite(t) && now - t <= windowMs);
  return recent.length >= maxRapid ? 30_000 : 3_000;
}

/**
 * 仅当 stop-service.flag 中记录的时间戳 >= 当前 watchdog 启动时间时才触发退出，
 * 忽略遗留或损坏的旧标记，根治 restart 时序竞态（PITFALLS #010）。
 */
export function shouldStopByFlag(flagContent, startedAt) {
  const ts = Number(String(flagContent ?? '').trim());
  return Number.isFinite(ts) && Number.isFinite(startedAt) && ts >= startedAt;
}

function removeFileSync(filePath) {
  if (!fs.existsSync(filePath)) return;
  try {
    fs.unlinkSync(filePath);
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
  }
}

function hasFreshStopFlag(stopFlag, startedAt) {
  if (!fs.existsSync(stopFlag)) return false;
  try {
    const raw = fs.readFileSync(stopFlag, 'utf8');
    if (shouldStopByFlag(raw, startedAt)) return true;
    // Windows + Node v24 下 rmSync 对含中文路径可能静默失效，单文件统一用 unlinkSync（PITFALLS #010）
    removeFileSync(stopFlag);
    return false;
  } catch {
    return false;
  }
}

function isPidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch {
    return false;
  }
}

function appendLog(logFile, chunk) {
  try {
    fs.mkdirSync(path.dirname(logFile), { recursive: true });
    if (fs.existsSync(logFile) && fs.statSync(logFile).size > MAX_LOG_BYTES) {
      const tail = fs.readFileSync(logFile, 'utf8').slice(-256 * 1024);
      fs.writeFileSync(logFile, tail, 'utf8');
    }
    fs.appendFileSync(logFile, chunk);
  } catch {}
}

async function runWatchdog() {
  const paths = ensureDataDirs(createPaths());
  const pidFile = path.join(paths.stateDir, 'watchdog.pid');
  const stopFlag = path.join(paths.stateDir, 'stop-service.flag');
  const logFile = path.join(paths.logsDir, 'service-stdout.log');
  const startedAt = Date.now();

  if (fs.existsSync(pidFile)) {
    try {
      const prev = Number(fs.readFileSync(pidFile, 'utf8').trim());
      if (prev && prev !== process.pid && isPidAlive(prev)) {
        process.exit(0);
      }
    } catch {}
  }

  fs.writeFileSync(pidFile, String(process.pid) + '\n', 'utf8');
  hasFreshStopFlag(stopFlag, startedAt);
  let child = null;
  let stopping = false;
  const crashes = [];

  const cleanupPid = () => {
    try {
      if (fs.existsSync(pidFile) && Number(fs.readFileSync(pidFile, 'utf8').trim()) === process.pid) {
        removeFileSync(pidFile);
      }
    } catch {}
  };

  const shutdown = () => {
    stopping = true;
    if (child && !child.killed) {
      try { child.kill('SIGTERM'); } catch {}
    }
    setTimeout(() => {
      cleanupPid();
      process.exit(0);
    }, 800);
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  process.on('exit', cleanupPid);

  while (!stopping) {
    if (hasFreshStopFlag(stopFlag, startedAt)) {
      try { removeFileSync(stopFlag); } catch {}
      break;
    }

    appendLog(logFile, `\n[${new Date().toISOString()}] [watchdog pid=${process.pid}] starting index.js\n`);
    const exitInfo = await new Promise((resolve) => {
      child = spawn(process.execPath, [path.join(ROOT, 'index.js')], {
        cwd: ROOT,
        env: {
          ...process.env,
          STELLAR_LITE_WATCHDOG: '1',
          STELLAR_LITE_WATCHDOG_PID: String(process.pid),
        },
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      child.stdout?.on('data', (d) => appendLog(logFile, d));
      child.stderr?.on('data', (d) => appendLog(logFile, d));
      child.on('exit', (code, signal) => resolve({ code, signal }));
      child.on('error', (err) => {
        appendLog(logFile, `[watchdog] spawn error: ${err?.message ?? err}\n`);
        resolve({ code: 1, signal: null });
      });
    });
    child = null;

    if (stopping || hasFreshStopFlag(stopFlag, startedAt)) {
      try { removeFileSync(stopFlag); } catch {}
      break;
    }

    if (exitInfo.code === 0) {
      appendLog(logFile, `[${new Date().toISOString()}] [watchdog] child exited cleanly (0), stopping watchdog.\n`);
      break;
    }

    if (exitInfo.code === RESTART_EXIT_CODE) {
      appendLog(logFile, `[${new Date().toISOString()}] [watchdog] graceful restart requested (75), respawning...\n`);
      await new Promise((r) => setTimeout(r, 500));
      continue;
    }

    const now = Date.now();
    crashes.push(now);
    while (crashes.length > 20) crashes.shift();
    const waitMs = computeBackoffMs(crashes, { now });
    appendLog(logFile, `[${new Date().toISOString()}] [watchdog] child exited code=${exitInfo.code} signal=${exitInfo.signal}, respawning in ${waitMs}ms\n`);
    await new Promise((r) => setTimeout(r, waitMs));
  }

  cleanupPid();
}

const isMain = Boolean(
  process.argv[1] &&
    path.resolve(process.argv[1]).toLowerCase() === path.resolve(fileURLToPath(import.meta.url)).toLowerCase(),
);
if (isMain) {
  runWatchdog().catch((err) => {
    console.error('[watchdog] fatal:', err?.message ?? err);
    process.exit(1);
  });
}
