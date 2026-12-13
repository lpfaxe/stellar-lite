import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createPaths } from '../core/paths.js';
import { readConfig } from '../core/config.js';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_TUNNEL_URL = 'http://127.0.0.1:3401';

export async function isUrlReachable(url, timeoutMs = 1500) {
  try {
    const base = String(url || '').replace(/\/+$/, '');
    const res = await fetch(`${base}/login.css`, { signal: AbortSignal.timeout(timeoutMs) });
    return res.status < 500;
  } catch {
    return false;
  }
}

export async function resolveConsoleTarget({
  cfg = {},
  tunnelUrl = DEFAULT_TUNNEL_URL,
  checkUrlFn = isUrlReachable,
  startTunnelFn = null,
  waitMs = 6000,
} = {}) {
  const cleanTunnel = String(tunnelUrl || DEFAULT_TUNNEL_URL).replace(/\/+$/, '');
  if (await checkUrlFn(cleanTunnel)) {
    return { url: cleanTunnel, source: 'tunnel', startedTunnel: false };
  }

  let startedTunnel = false;
  if (typeof startTunnelFn === 'function') {
    const launched = await startTunnelFn();
    if (launched) {
      startedTunnel = true;
      const deadline = Date.now() + Math.max(1000, Number(waitMs) || 6000);
      while (Date.now() < deadline) {
        if (await checkUrlFn(cleanTunnel)) {
          return { url: cleanTunnel, source: 'tunnel-started', startedTunnel };
        }
        await new Promise((r) => setTimeout(r, 400));
      }
    }
  }

  const remoteUrl = String(process.env.STELLAR_REMOTE_CONSOLE_URL || cfg?.console?.remoteUrl || '').trim().replace(/\/+$/, '');
  if (remoteUrl && await checkUrlFn(remoteUrl, 2500)) {
    return { url: remoteUrl, source: 'remote', startedTunnel };
  }

  const localHost = String(cfg?.console?.host || '127.0.0.1');
  const localPort = Number(process.env.STELLAR_LITE_PORT || cfg?.console?.port || 3400);
  const localUrl = `http://${localHost}:${localPort}`;
  if (await checkUrlFn(localUrl)) {
    return { url: localUrl, source: 'local-running', startedTunnel };
  }

  return {
    url: remoteUrl || cleanTunnel,
    source: remoteUrl ? 'remote-fallback' : 'tunnel-offline',
    startedTunnel,
  };
}

function launchHiddenVbs(vbsPath) {
  if (!fs.existsSync(vbsPath)) return false;
  const child = spawn('wscript.exe', [vbsPath], {
    cwd: ROOT_DIR,
    detached: true,
    windowsHide: true,
    stdio: 'ignore',
  });
  child.unref();
  return true;
}

function openInBrowser(url) {
  const opener = spawn('cmd.exe', ['/c', 'start', '', url], {
    detached: true,
    windowsHide: true,
    stdio: 'ignore',
  });
  opener.unref();
}

async function main() {
  const noOpen = process.argv.includes('--no-open');
  const noTunnel = process.argv.includes('--no-tunnel');
  const paths = createPaths();
  const cfg = readConfig(paths);
  const vbsPath = path.join(ROOT_DIR, 'scripts', 'start-tunnel.vbs');

  const resolved = await resolveConsoleTarget({
    cfg,
    startTunnelFn: noTunnel ? null : () => launchHiddenVbs(vbsPath),
  });

  if (!noOpen && resolved.url) {
    openInBrowser(resolved.url);
  }
  console.log(JSON.stringify({ ok: true, ...resolved }, null, 2));
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) {
  main().catch((err) => {
    console.error('[Cetus 控制台快捷启动器] ' + (err?.message ?? String(err)));
    process.exit(1);
  });
}
