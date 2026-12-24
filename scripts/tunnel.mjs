#!/usr/bin/env node
/**
 * 家里的反向隧道（零外部依赖，不需要 ssh.exe）。
 *
 * 作用：把家里 SnowLuma 的 3002/3003 反向穿到云服务器 127.0.0.1，
 * 让云上的 Stellar Lite 以为 OneBot 就在本机；同时可选把云上的
 * 控制台 3400 拉到本机一个端口，方便在家打开面板。
 *
 * 用法：
 *   node scripts/tunnel.mjs
 *   node scripts/tunnel.mjs --host 192.0.2.10 --console 3401
 *   node scripts/tunnel.mjs --forwards 3002,3003,3000,3001 --consoles 3401:3400,3411:3410
 *   node scripts/tunnel.mjs --forwards 3002,3003 --console 0   # 0 = 不开控制台
 *
 * 环境变量：ECS_HOST / ECS_PORT / ECS_USER / ECS_KEY / STELLAR_TUNNEL_CONSOLE / STELLAR_TUNNEL_CONSOLES
 * 私钥默认 data/state/ssh/id_ed25519（可用 --key 或 ECS_KEY 覆盖）。
 * 断线 10 秒后自动重连；任何失败都打日志，不吞错。
 */
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from 'ssh2';
import { createPaths } from '../core/paths.js';
import { createHostVerifier } from './maint/transport.mjs';
import { startLivenessProbe } from './tunnel-probe.mjs';

export function parseConsoleMappings(consolesArg = '', legacyConsolePort = 3401) {
  const raw = String(consolesArg || '').trim();
  if (raw) {
    const out = [];
    const seenLocal = new Set();
    for (const part of raw.split(',')) {
      const s = part.trim();
      if (!s) continue;
      const pieces = s.split(':');
      const localPort = Number(pieces[0]);
      const remotePort = pieces.length > 1 ? Number(pieces[1]) : 3400;
      if (!Number.isInteger(localPort) || localPort < 1 || localPort > 65535) continue;
      if (!Number.isInteger(remotePort) || remotePort < 1 || remotePort > 65535) continue;
      if (seenLocal.has(localPort)) continue;
      seenLocal.add(localPort);
      out.push({ localPort, remotePort });
    }
    return out;
  }
  const single = Number(legacyConsolePort);
  if (Number.isInteger(single) && single >= 1 && single <= 65535) {
    return [{ localPort: single, remotePort: 3400 }];
  }
  return [];
}

const DEFAULT_FORWARD_RETRY_MS = [2000, 5000, 10000, 20000, 30000];

/**
 * 为一条已就绪的 SSH 连接建立反向端口映射；失败的端口按退避自动重试。
 *
 * 为什么必须重试：断线重连的瞬间，旧 sshd 会话可能还没释放 127.0.0.1:3002/3003，
 * forwardIn 会失败（Unable to bind）。旧实现只打日志不重试，连接虽活着（心跳也通过），
 * 但云上 3002/3003 一直没有监听，QQ WS 从此每 50 秒重连一次全都失败（2026-12-16）。
 * 失败的端口按 2s→5s→10s→20s→30s（封顶）重试，直到成功或连接关闭。
 *
 * @returns {() => void} stop：连接关闭时调用，清掉所有待重试的定时器
 */
export function startReverseForwards(conn, ports, { log = () => {}, retryDelaysMs = DEFAULT_FORWARD_RETRY_MS } = {}) {
  const delays = Array.isArray(retryDelaysMs) && retryDelaysMs.length ? retryDelaysMs : DEFAULT_FORWARD_RETRY_MS;
  const timers = new Map();
  let stopped = false;
  const retryDelay = (attempt) => {
    const ms = Number(delays[Math.min(Math.max(0, attempt - 1), delays.length - 1)]);
    return Number.isFinite(ms) && ms > 0 ? ms : 30000;
  };
  const attemptBind = (port, attempt) => {
    if (stopped) return;
    let settled = false;
    const onFail = (err) => {
      if (settled || stopped) return;
      settled = true;
      const reason = err && err.message ? err.message : String(err || '未知错误');
      const delay = retryDelay(attempt);
      log('[tunnel] 远程端口 ' + port + ' 绑定失败：' + reason + '（第 ' + attempt + ' 次，' + delay + 'ms 后重试）');
      const timer = setTimeout(() => {
        timers.delete(port);
        attemptBind(port, attempt + 1);
      }, delay);
      if (typeof timer.unref === 'function') timer.unref();
      timers.set(port, timer);
    };
    try {
      conn.forwardIn('127.0.0.1', port, (err) => {
        if (err) { onFail(err); return; }
        if (settled || stopped) return;
        settled = true;
        log('[tunnel] 远程 127.0.0.1:' + port + ' 已指向本机 ' + port);
      });
    } catch (e) {
      onFail(e);
    }
  };
  for (const p of ports) attemptBind(p, 1);
  return () => {
    stopped = true;
    for (const timer of timers.values()) clearTimeout(timer);
    timers.clear();
  };
}

function arg(name, fallback) {
  const i = process.argv.indexOf(`--${name}`);
  if (i >= 0 && process.argv[i + 1] !== undefined) return process.argv[i + 1];
  return fallback;
}

function log(...args) {
  console.log(new Date().toISOString(), ...args);
}

function startTunnelCli() {
  const paths = createPaths();
  const host = String(arg('host', process.env.ECS_HOST || '')).trim();
  if (!host) { console.error('缺少 SSH 主机：请显式传 --host 或设置 ECS_HOST。'); process.exit(2); }
  const port = Number(arg('port', process.env.ECS_PORT || 22));
  const user = arg('user', process.env.ECS_USER || 'root');
  const keyPath = arg('key', process.env.ECS_KEY || path.join(paths.stateDir, 'ssh', 'id_ed25519'));
  const remotePorts = String(arg('forwards', process.env.STELLAR_TUNNEL_FORWARDS || '3002,3003'))
    .split(',')
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isInteger(n) && n > 0);
  const consoleArg = arg('consoles', process.env.STELLAR_TUNNEL_CONSOLES || '');
  const consolePort = Number(arg('console', process.env.STELLAR_TUNNEL_CONSOLE || 3401));
  const consoleMappings = parseConsoleMappings(consoleArg, consolePort);
  const reconnectMs = 10000;

  if (!fs.existsSync(keyPath)) {
    log('[tunnel] 找不到私钥：' + keyPath);
    log('[tunnel] 先在家机生成：ssh-keygen -t ed25519 -f data/state/ssh/id_ed25519');
    log('[tunnel] 再把 .pub 内容贴到服务器 ~/.ssh/authorized_keys');
    process.exit(1);
  }

  const key = fs.readFileSync(keyPath);
  const consoleServers = [];
  const consoleSockets = new Set();
  let stopped = false;
  let stopProbe = null;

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
    if (!consoleMappings.length || consoleServers.length) return;
    for (const { localPort, remotePort } of consoleMappings) {
      const srv = net.createServer((sock) => {
        consoleSockets.add(sock);
        sock.on('close', () => consoleSockets.delete(sock));
        let settled = false;
        const guard = setTimeout(() => {
          if (settled) return;
          settled = true;
          log('[tunnel] 控制台转发超时(10s)，关闭本地连接');
          try { sock.destroy(); } catch {}
        }, 10_000);
        if (typeof guard.unref === 'function') guard.unref();
        conn.forwardOut('127.0.0.1', 0, '127.0.0.1', remotePort, (err, stream) => {
          if (settled) {
            try { stream?.destroy?.(); } catch {}
            return;
          }
          settled = true;
          clearTimeout(guard);
          if (err) {
            log('[tunnel] 控制台转发失败(' + localPort + '->' + remotePort + ')：' + err.message);
            try { sock.destroy(); } catch {}
            return;
          }
          pipe(sock, stream, 'console:' + localPort + '->' + remotePort);
        });
      });
      srv.on('error', (e) => log('[tunnel] 本机控制台端口 ' + localPort + ' 监听失败：' + e.message));
      srv.listen(localPort, '127.0.0.1', () => {
        log('[tunnel] 控制台已映射：http://127.0.0.1:' + localPort + ' -> 服务器 ' + remotePort);
      });
      consoleServers.push(srv);
    }
  }

  function connect() {
    if (stopped) return;
    const conn = new Client();
    let stopForwards = null;

    conn.on('ready', () => {
      log('[tunnel] SSH 已连接 ' + user + '@' + host + ':' + port);
      stopForwards = startReverseForwards(conn, remotePorts, { log });
      startConsoleForward(conn);
      if (stopProbe) { stopProbe(); stopProbe = null; }
      stopProbe = startLivenessProbe(conn, {
        log,
        onDead: () => { try { conn.destroy(); } catch {} },
      });
    });

    conn.on('tcp connection', (info, accept, reject) => {
      if (!remotePorts.includes(Number(info.destPort))) return reject();
      const stream = accept();
      const local = net.connect(Number(info.destPort), '127.0.0.1');
      pipe(stream, local, ':' + info.destPort);
    });

    conn.on('error', (e) => log('[tunnel] 连接错误：' + e.message));
    conn.on('close', () => {
      if (stopProbe) { stopProbe(); stopProbe = null; }
      if (stopForwards) { stopForwards(); stopForwards = null; }
      for (const sock of [...consoleSockets]) {
        try { sock.destroy(); } catch {}
      }
      consoleSockets.clear();
      while (consoleServers.length) {
        const srv = consoleServers.pop();
        try { srv.close(); } catch {}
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
      keepaliveInterval: 15000,
      keepaliveCountMax: 2,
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

  const desc = consoleMappings.length
    ? consoleMappings.map((m) => `${m.localPort}->${m.remotePort}`).join(',')
    : '关闭';
  log('[tunnel] 启动：' + host + ':' + port + '  转发 ' + remotePorts.join(',') + '，控制台 ' + desc);
  connect();
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  startTunnelCli();
}
