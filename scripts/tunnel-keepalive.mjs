#!/usr/bin/env node
/**
 * 隧道守护：家里没人盯着时也要把 3002/3003 反穿到云服务器。
 *
 * 做法：起一个子进程跑 scripts/tunnel.mjs；子进程退出就记日志、等 10 秒再起。
 * 单实例：data/state/tunnel-keepalive.pid 里记自己的 pid，发现已有存活的守护就直接退出。
 * 日志：data/logs/tunnel.log（追加）。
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
let stopping = false;

function start() {
  if (stopping) return;
  log('[keepalive] 启动隧道');
  child = spawn(process.execPath, [tunnelScript], {
    cwd: path.dirname(here),
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
  const pipe = (stream, tag) => {
    stream.setEncoding('utf8');
    let buf = '';
    stream.on('data', (chunk) => {
      buf += chunk;
      const lines = buf.split('\n');
      buf = lines.pop();
      for (const l of lines) if (l.trim()) log(tag + l);
    });
  };
  pipe(child.stdout, '');
  pipe(child.stderr, '[err] ');
  child.on('exit', (code, signal) => {
    log('[keepalive] 隧道退出 code=' + code + ' signal=' + signal + '，10 秒后重启');
    child = null;
    if (!stopping) setTimeout(start, 10000);
  });
  child.on('error', (e) => log('[keepalive] 启动失败：' + e.message));
}

function stop() {
  stopping = true;
  try {
    if (child) child.kill();
  } catch {}
  setTimeout(() => process.exit(0), 200);
}

process.on('SIGINT', stop);
process.on('SIGTERM', stop);

start();
