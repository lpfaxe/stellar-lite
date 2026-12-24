#!/usr/bin/env node
/**
 * 隧道守护 + 云端记忆回传守护：
 *  1) 家里没人盯着时保持 3002/3003 反穿与 3401 控制台映射，子进程退出 10 秒后重拉；
 *  2) 启动 15 秒后及每 15 分钟自动检查云端记忆与核心数据变化，有更新时通过 WAL 热快照回传本地 data/backups/cloud-sync/；
 *     可通过 STELLAR_CLOUD_BACKUP_INTERVAL_MS=0 禁用定时回传。
 *  3) 单实例：data/state/tunnel-keepalive.pid；日志：data/logs/tunnel.log。
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createPaths } from '../core/paths.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const paths = createPaths();
const logDir = paths.logDir || path.join(paths.dataDir, 'logs');
const stateDir = paths.stateDir || path.join(paths.dataDir, 'state');
fs.mkdirSync(logDir, { recursive: true });
fs.mkdirSync(stateDir, { recursive: true });

const logFile = path.join(logDir, 'tunnel.log');
const pidFile = path.join(stateDir, 'tunnel-keepalive.pid');
const tunnelScript = path.join(here, 'tunnel.mjs');
const backupScript = path.join(here, 'cloud-backup.mjs');

const BACKUP_INTERVAL_MS = (() => {
  const raw = process.env.STELLAR_CLOUD_BACKUP_INTERVAL_MS;
  if (raw === undefined || raw === '') return 15 * 60 * 1000;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : 15 * 60 * 1000;
})();

function log(...args) {
  const line = new Date().toISOString() + ' ' + args.map((a) => String(a)).join(' ');
  try {
    fs.appendFileSync(logFile, line + '\n');
  } catch {}
  console.log(line);
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

try {
  const old = Number(fs.readFileSync(pidFile, 'utf8').trim());
  if (Number.isInteger(old) && old > 0 && old !== process.pid && alive(old)) {
    log('[keepalive] 已有守护在跑 pid=' + old + '，本次退出');
    process.exit(0);
  }
} catch {}
fs.writeFileSync(pidFile, String(process.pid));

let child = null;
let backupChild = null;
let backupRunning = false;
let initBackupTimer = null;
let backupIntervalTimer = null;
let stopping = false;

function pipeLines(stream, tag) {
  stream.setEncoding('utf8');
  let buf = '';
  stream.on('data', (chunk) => {
    buf += chunk;
    const lines = buf.split('\n');
    buf = lines.pop();
    for (const l of lines) if (l.trim()) log(tag + l);
  });
}

function start() {
  if (stopping) return;
  const forwards = process.env.STELLAR_TUNNEL_FORWARDS || '3002,3003,3000,3001';
  const consoles = process.env.STELLAR_TUNNEL_CONSOLES || '3401:3400,3411:3410';
  log('[keepalive] 启动隧道 forwards=' + forwards + ' consoles=' + consoles);
  child = spawn(process.execPath, [tunnelScript, '--forwards', forwards, '--consoles', consoles], {
    cwd: path.dirname(here),
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  pipeLines(child.stdout, '');
  pipeLines(child.stderr, '[err] ');
  child.on('exit', (code, signal) => {
    log('[keepalive] 隧道退出 code=' + code + ' signal=' + signal + '，10 秒后重启');
    child = null;
    if (!stopping) setTimeout(start, 10000);
  });
  child.on('error', (e) => log('[keepalive] 启动失败：' + e.message));
}

const BACKUP_TARGETS = [
  { label: 'Cetus', remoteData: '/var/lib/stellar-lite', syncDir: 'cloud-sync', stateName: 'cloud-backup-state.json' },
  { label: 'Vela', remoteData: '/var/lib/stellar-lite-vela', syncDir: 'cloud-sync-vela', stateName: 'cloud-backup-state-vela.json' },
];

function runSingleBackup(target) {
  return new Promise((resolve) => {
    const args = [
      backupScript,
      '--remote-data', target.remoteData,
      '--sync-dir', target.syncDir,
      '--state-name', target.stateName,
    ];
    const p = spawn(process.execPath, args, {
      cwd: path.dirname(here),
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    backupChild = p;
    pipeLines(p.stderr, `[${target.label}] `);
    p.on('exit', (code, signal) => {
      if (backupChild === p) backupChild = null;
      if (code !== 0 && !stopping) {
        log(`[backup:${target.label}] 云端回传异常退出 code=${code} signal=${signal}（不影响隧道，将在下周期重试）`);
      }
      resolve(code === 0);
    });
    p.on('error', (e) => {
      if (backupChild === p) backupChild = null;
      log(`[backup:${target.label}] 启动回传脚本失败：${e.message}`);
      resolve(false);
    });
  });
}

async function triggerCloudBackup() {
  if (stopping || BACKUP_INTERVAL_MS <= 0 || !fs.existsSync(backupScript)) return;
  if (backupRunning) {
    log('[backup] 上一轮云端回传尚未结束，跳过本轮触发');
    return;
  }
  backupRunning = true;
  try {
    for (const target of BACKUP_TARGETS) {
      if (stopping) break;
      await runSingleBackup(target);
    }
  } finally {
    backupRunning = false;
  }
}

function stop() {
  stopping = true;
  if (initBackupTimer) clearTimeout(initBackupTimer);
  if (backupIntervalTimer) clearInterval(backupIntervalTimer);
  try {
    if (child) child.kill();
  } catch {}
  try {
    if (backupChild) backupChild.kill();
  } catch {}
  setTimeout(() => process.exit(0), 200);
}

process.on('SIGINT', stop);
process.on('SIGTERM', stop);

start();

if (BACKUP_INTERVAL_MS > 0 && fs.existsSync(backupScript)) {
  initBackupTimer = setTimeout(triggerCloudBackup, 15_000);
  backupIntervalTimer = setInterval(triggerCloudBackup, BACKUP_INTERVAL_MS);
  log('[backup] 已开启云端记忆增量回传（间隔 ' + Math.round(BACKUP_INTERVAL_MS / 60000) + ' 分钟）');
}
