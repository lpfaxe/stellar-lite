import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createPaths, ensureDataDirs } from '../core/paths.js';
import { parseCliArgs, resolveInstanceContext, validateInstanceConfig, STOP_FLAG } from './local-runtime.mjs';
import { readRuntimeIntent, watchdogIntentReason } from './runtime-intent.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MAX_LOG_BYTES = 2 * 1024 * 1024;
const RESTART_EXIT_CODE = 75;
const STOP_GRACE_MS = 25_000;

/** Legacy pure predicate retained for the old contract tests; lifecycle decisions use exact role+home ownership. */
export function isStellarLiteProcessCmd(cmd = '') {
  const s = String(cmd || '').replace(/\\/g, '/').toLowerCase();
  if (!s || !s.includes('stellar-lite')) return false;
  if (s.includes('dsh/robot/stellar') || s.includes('stellar-publish') || s.includes('stellar-manager') || s.includes('snowluma')) return false;
  return s.includes('index.js') || s.includes('keepalive-watchdog.mjs');
}

export function computeBackoffMs(crashTimestamps = [], { now = Date.now(), windowMs = 60_000, maxRapid = 5 } = {}) {
  const recent = (Array.isArray(crashTimestamps) ? crashTimestamps : []).filter((t) => Number.isFinite(t) && now - t <= windowMs);
  return recent.length >= maxRapid ? 30_000 : 3_000;
}

export function shouldStopByFlag(flagContent, startedAt) {
  const ts = Number(String(flagContent ?? '').trim());
  return Number.isFinite(ts) && Number.isFinite(startedAt) && ts >= startedAt;
}

function removeFileSync(filePath) {
  if (!fs.existsSync(filePath)) return;
  try { fs.unlinkSync(filePath); } catch (err) { if (err?.code !== 'ENOENT') throw err; }
}

function freshStopFlag(stopFlag, startedAt) {
  if (!fs.existsSync(stopFlag)) return false;
  try {
    const raw = fs.readFileSync(stopFlag, 'utf8');
    if (shouldStopByFlag(raw, startedAt)) return true;
    removeFileSync(stopFlag);
    return false;
  } catch { return false; }
}

function isPidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try { process.kill(n, 0); return true; } catch (err) { return err?.code === 'EPERM'; }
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

function acquirePidFile(pidFile) {
  for (let attempt = 0; attempt < 6; attempt += 1) {
    try {
      const fd = fs.openSync(pidFile, 'wx');
      try { fs.writeFileSync(fd, String(process.pid) + '\n', 'utf8'); } finally { fs.closeSync(fd); }
      return true;
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
      let prev = NaN;
      try { prev = Number(fs.readFileSync(pidFile, 'utf8').trim()); } catch {}
      if (Number.isInteger(prev) && prev !== process.pid && isPidAlive(prev)) return false;
      try {
        if (Number(fs.readFileSync(pidFile, 'utf8').trim()) === prev) removeFileSync(pidFile);
      } catch {}
    }
  }
  return false;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function runWatchdog() {
  const opts = parseCliArgs(process.argv.slice(2));
  const ctx = resolveInstanceContext({ instanceId: opts.instanceId, home: opts.home, registryFile: opts.registryFile });
  const role = ctx.instance.id;
  validateInstanceConfig(ctx);
  const paths = ensureDataDirs(createPaths(ctx.instance.home));
  const pidFile = path.join(paths.stateDir, 'watchdog.pid');
  const stopFlag = path.join(paths.stateDir, STOP_FLAG);
  const logFile = path.join(paths.logsDir, 'service-stdout.log');
  const minted = Number(process.env.STELLAR_LITE_MANAGED_EPOCH);
  const startedAt = Number.isFinite(minted) && minted > 0 ? minted : Date.now();
  const expectedGeneration = Number(process.env.STELLAR_LITE_INTENT_GENERATION || 0) || 0;
  const intentCtx = { ...ctx, paths };
  let lastIntentBlock = '';
  if (!acquirePidFile(pidFile)) {
    appendLog(logFile, '[' + new Date().toISOString() + '] [watchdog ' + role + '] another live watchdog owns ' + pidFile + '; exit without spawn.\n');
    return;
  }
  let stopRequested = false;
  const requestStop = () => { stopRequested = true; };
  process.on('SIGINT', requestStop);
  process.on('SIGTERM', requestStop);
  const cleanupPid = () => {
    try { if (fs.existsSync(pidFile) && Number(fs.readFileSync(pidFile, 'utf8').trim()) === process.pid) removeFileSync(pidFile); } catch {}
  };
  process.on('exit', cleanupPid);
  const intentBlocksRun = () => {
    const reason = watchdogIntentReason(readRuntimeIntent(intentCtx, { autostart: Boolean(ctx.instance.autostart) }), expectedGeneration);
    if (reason) {
      if (reason !== lastIntentBlock) appendLog(logFile, '[' + new Date().toISOString() + '] [watchdog ' + role + '] intent blocks run: ' + reason + ' expectedGeneration=' + expectedGeneration + '; no automatic respawn.\n');
      lastIntentBlock = reason;
      return true;
    }
    lastIntentBlock = '';
    return false;
  };
  const isStopping = () => stopRequested || intentBlocksRun() || freshStopFlag(stopFlag, startedAt);
  const waitInterruptible = async (ms) => {
    const until = Date.now() + ms;
    while (Date.now() < until && !stopRequested && !intentBlocksRun() && !freshStopFlag(stopFlag, startedAt)) await sleep(Math.min(200, Math.max(0, until - Date.now())));
  };
  const crashes = [];
  let child = null;
  try {
    while (!isStopping()) {
      appendLog(logFile, '\n[' + new Date().toISOString() + '] [watchdog ' + role + ' pid=' + process.pid + '] starting index.js\n');
      const exitInfo = await new Promise((resolve) => {
        let settled = false;
        let graceTimer = null;
        let poll = null;
        const finish = (info) => {
          if (settled) return;
          settled = true;
          if (poll) clearInterval(poll);
          if (graceTimer) clearTimeout(graceTimer);
          resolve(info);
        };
        child = spawn(process.execPath, [path.join(ROOT, 'index.js'), '--instance', role, '--home', paths.dataDir, '--registry', ctx.registryFile], {
          cwd: ROOT,
          env: {
            ...process.env,
            STELLAR_LITE_WATCHDOG: '1',
            STELLAR_LITE_WATCHDOG_PID: String(process.pid),
            STELLAR_LITE_MANAGED_EPOCH: String(startedAt),
            STELLAR_LITE_HOME: paths.dataDir,
            STELLAR_LITE_INSTANCE: role,
            STELLAR_LITE_PORT: String(ctx.instance.port),
            STELLAR_LITE_REGISTRY: ctx.registryFile,
          },
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        poll = setInterval(() => {
          if (stopRequested || intentBlocksRun() || freshStopFlag(stopFlag, startedAt)) {
            stopRequested = true;
            if (!graceTimer) {
              appendLog(logFile, '[' + new Date().toISOString() + '] [watchdog ' + role + '] stop requested; waiting up to ' + STOP_GRACE_MS + 'ms for graceful drain.\n');
              graceTimer = setTimeout(() => {
                if (settled || !child) return;
                appendLog(logFile, '[' + new Date().toISOString() + '] [watchdog ' + role + '] drain grace elapsed; stopping only own child pid=' + child.pid + '\n');
                try { child.kill(); } catch {}
              }, STOP_GRACE_MS);
            }
          }
        }, 200);
        child.stdout?.on('data', (d) => appendLog(logFile, d));
        child.stderr?.on('data', (d) => appendLog(logFile, d));
        child.once('exit', (code, signal) => finish({ code, signal }));
        child.once('error', (err) => {
          appendLog(logFile, '[watchdog ' + role + '] spawn error: ' + (err?.message ?? err) + '\n');
          finish({ code: 1, signal: null });
        });
      });
      child = null;
      if (stopRequested || intentBlocksRun() || freshStopFlag(stopFlag, startedAt)) break;
      if (exitInfo.code === 0) {
        appendLog(logFile, '[' + new Date().toISOString() + '] [watchdog ' + role + '] child exited cleanly (0), stopping watchdog.\n');
        break;
      }
      if (exitInfo.code === RESTART_EXIT_CODE) {
        appendLog(logFile, '[' + new Date().toISOString() + '] [watchdog ' + role + '] graceful restart requested (75), respawning...\n');
        await waitInterruptible(500);
        continue;
      }
      const now = Date.now();
      crashes.push(now);
      while (crashes.length > 20) crashes.shift();
      const waitMs = computeBackoffMs(crashes, { now });
      appendLog(logFile, '[' + new Date().toISOString() + '] [watchdog ' + role + '] child exited code=' + exitInfo.code + ' signal=' + exitInfo.signal + ', respawning in ' + waitMs + 'ms\n');
      await waitInterruptible(waitMs);
    }
  } finally { cleanupPid(); }
}

const isMain = Boolean(process.argv[1] && path.resolve(process.argv[1]).toLowerCase() === path.resolve(fileURLToPath(import.meta.url)).toLowerCase());
if (isMain) {
  runWatchdog().catch((err) => {
    console.error('[watchdog] fatal: ' + (err?.message ?? err));
    process.exit(1);
  });
}
