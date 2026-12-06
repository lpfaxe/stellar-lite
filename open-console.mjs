import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createPaths } from './core/paths.js';
import { readConfig } from './core/config.js';
import { isConsoleUp, startService } from './scripts/service-ctl.mjs';

const noOpen = process.argv.includes('--no-open');

async function main() {
  const paths = createPaths();
  const cfg = readConfig(paths);
  const host = String(cfg.console?.host || '127.0.0.1');
  const port = Number(process.env.STELLAR_LITE_PORT || cfg.console?.port || 3400);
  const baseUrl = `http://${host}:${port}`;

  // 若云端 SSH 隧道控制台已在 127.0.0.1:3401 在线，优先直接打开隧道页，避免误拉起本地双实例抢 WS
  const tunnelUrl = 'http://127.0.0.1:3401';
  if (await isConsoleUp(tunnelUrl)) {
    if (!noOpen) {
      const opener = spawn('cmd.exe', ['/c', 'start', '', tunnelUrl], {
        detached: true,
        windowsHide: true,
        stdio: 'ignore',
      });
      opener.unref();
    }
    console.log(JSON.stringify({ ok: true, baseUrl: tunnelUrl, url: tunnelUrl, viaTunnel: true }, null, 2));
    return;
  }

  let startedPid = null;
  if (!(await isConsoleUp(baseUrl))) {
    const st = await startService({ waitMs: 10_000 });
    startedPid = st.appPid || st.watchdogPid || null;
  }

  let targetUrl = baseUrl;
  let hasOneTimeCode = false;
  const consoleTokenFile = path.join(paths.stateDir, 'console-token');
  if (fs.existsSync(consoleTokenFile)) {
    const tk = fs.readFileSync(consoleTokenFile, 'utf8').trim();
    if (tk) {
      try {
        const res = await fetch(`${baseUrl}/api/remote-link`, {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-console-token': tk,
          },
          body: JSON.stringify({ code: true }),
          signal: AbortSignal.timeout(3000),
        });
        if (res.ok) {
          const data = await res.json();
          if (data.loginUrl) {
            targetUrl = data.loginUrl;
            hasOneTimeCode = true;
          }
        }
      } catch {}
    }
  }

  if (!noOpen) {
    const opener = spawn('cmd.exe', ['/c', 'start', '', targetUrl], {
      detached: true,
      windowsHide: true,
      stdio: 'ignore',
    });
    opener.unref();
  }

  console.log(JSON.stringify({
    ok: true,
    baseUrl,
    url: targetUrl,
    startedPid,
    hasOneTimeCode,
  }, null, 2));
}

main().catch((err) => {
  console.error('[Stellar Lite 启动器] ' + (err?.message ?? String(err)));
  process.exit(1);
});
