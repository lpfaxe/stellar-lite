#!/usr/bin/env node
/**
 * 家里的反向隧道（零外部依赖，不需要 ssh.exe）。
 *
 * 作用：把家里 SnowLuma 的 3002/3003 反向穿到云服务器 127.0.0.1，
 * 让云上的 Stellar Lite 以为 OneBot 就在本机；同时可选把云上的
 * 控制台 3400 拉到本机一个端口，方便在家打开面板。
 *
 * 用法：
 *   node scripts/tunnel.mjs --host <YOUR_SERVER_IP> --console 3401
 *   node scripts/tunnel.mjs --host <YOUR_SERVER_IP> --forwards 3002,3003 --console 0   # 0 = 不开控制台
 *
 * 环境变量：ECS_HOST / ECS_PORT / ECS_USER / ECS_KEY / STELLAR_TUNNEL_CONSOLE
 * 私钥默认 data/state/ssh/id_ed25519（可用 --key 或 ECS_KEY 覆盖）。
 * 断线 10 秒后自动重连；任何失败都打日志，不吞错。
 */
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { Client } from 'ssh2';
import { createPaths } from '../core/paths.js';
import { createHostVerifier } from './maint/transport.mjs';

const paths = createPaths();

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  if (i >= 0 && process.argv[i + 1] !== undefined) return process.argv[i + 1];
  return fallback;
}

const host = arg('host', process.env.ECS_HOST || '');
const port = Number(arg('port', process.env.ECS_PORT || 22));
const user = arg('user', process.env.ECS_USER || 'root');
const keyPath = arg('key', process.env.ECS_KEY || path.join(paths.stateDir, 'ssh', 'id_ed25519'));
const remotePorts = String(arg('forwards', process.env.STELLAR_TUNNEL_FORWARDS || '3002,3003'))
  .split(',')
  .map((s) => Number(s.trim()))
  .filter((n) => Number.isInteger(n) && n > 0);
const consolePort = Number(arg('console', process.env.STELLAR_TUNNEL_CONSOLE || 3401));
const reconnectMs = 10000;

function log(...args) {
  console.log(new Date().toISOString(), ...args);
}

if (!host) {
  log('[tunnel] 缺少服务器地址：请传 --host <YOUR_SERVER_IP> 或设置环境变量 ECS_HOST');
  process.exit(1);
}

if (!fs.existsSync(keyPath)) {
  log('[tunnel] 找不到私钥：' + keyPath);
  log('[tunnel] 先在家机生成：ssh-keygen -t ed25519 -f data/state/ssh/id_ed25519');
  log('[tunnel] 再把 .pub 内容贴到服务器 ~/.ssh/authorized_keys');
  process.exit(1);
}

const key = fs.readFileSync(keyPath);
let consoleServer = null;
let stopped = false;

function pipe(a, b, label) {
  const close = () => {
    try { a.destroy(); } catch {}
    try { b.destroy(); } catch {}
  };
  const onErr = (e) => { log('[tunnel] ' + label + ' 出错：' + e.message); close(); };
  a.on('error', onErr);
  b.on('error', onErr);
  a.on('close', close);
  b.on('close', close);
  a.pipe(b);
  b.pipe(a);
}

function startConsoleForward(conn) {
  if (!(consolePort > 0) || consoleServer) return;
  consoleServer = net.createServer((sock) => {
    conn.forwardOut('127.0.0.1', 0, '127.0.0.1', 3400, (err, stream) => {
      if (err) {
        log('[tunnel] 控制台转发失败：' + err.message);
        try { sock.destroy(); } catch {}
        return;
      }
      pipe(sock, stream, 'console');
    });
  });
  consoleServer.on('error', (e) => log('[tunnel] 本机控制台端口 ' + consolePort + ' 监听失败：' + e.message));
  consoleServer.listen(consolePort, '127.0.0.1', () => {
    log('[tunnel] 控制台已映射：http://127.0.0.1:' + consolePort + ' -> 服务器 3400');
  });
}

function connect() {
  if (stopped) return;
  const conn = new Client();
  let bound = 0;

  conn.on('ready', () => {
    log('[tunnel] SSH 已连接 ' + user + '@' + host + ':' + port);
    for (const p of remotePorts) {
      conn.forwardIn('127.0.0.1', p, (err) => {
        if (err) log('[tunnel] 远程端口 ' + p + ' 绑定失败：' + err.message);
        else {
          bound += 1;
          log('[tunnel] 远程 127.0.0.1:' + p + ' 已指向本机 ' + p);
        }
      });
    }
    startConsoleForward(conn);
  });

  conn.on('tcp connection', (info, accept, reject) => {
    if (!remotePorts.includes(Number(info.destPort))) return reject();
    const stream = accept();
    const local = net.connect(Number(info.destPort), '127.0.0.1');
    pipe(stream, local, ':' + info.destPort);
  });

  conn.on('error', (e) => log('[tunnel] 连接错误：' + e.message));
  conn.on('close', () => {
    if (consoleServer) {
      try { consoleServer.close(); } catch {}
      consoleServer = null;
    }
    if (stopped) return;
    log('[tunnel] 连接断开，' + reconnectMs / 1000 + ' 秒后重连');
    setTimeout(connect, reconnectMs);
  });

  conn.connect({
    host,
    port,
    username: user,
    privateKey: key,
    readyTimeout: 20000,
    keepaliveInterval: 30000,
    keepaliveCountMax: 3,
    hostHash: 'sha256',
    hostVerifier: createHostVerifier({
      paths,
      host,
      port,
      expectedFingerprint: process.env.ECS_SSH_FINGERPRINT || '',
      log,
    }),
  });
}

process.on('SIGINT', () => { stopped = true; process.exit(0); });
process.on('SIGTERM', () => { stopped = true; process.exit(0); });

log('[tunnel] 启动：' + host + ':' + port + '  转发 ' + remotePorts.join(',') + '，控制台 ' + (consolePort || '关闭'));
connect();
