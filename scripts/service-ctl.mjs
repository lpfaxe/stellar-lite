import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createPaths, ensureDataDirs } from '../core/paths.js';
import { readConfig } from '../core/config.js';
import { isStellarLiteProcessCmd } from './keepalive-watchdog.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

async function loadMaintSync() {
  const syncPath = path.join(ROOT, 'scripts', 'maint', 'sync.mjs');
  if (!fs.existsSync(syncPath)) return null;
  return await import('./maint/sync.mjs');
}
const START_VBS = path.join(ROOT, 'start-service.vbs');
const AUTOSTART_NAME = 'StellarLite-Keepalive.vbs';

function startupDir() {
  const appData = process.env.APPDATA || path.join(process.env.USERPROFILE || '', 'AppData', 'Roaming');
  return path.join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup');
}

export function getAutostartStatus() {
  const dir = startupDir();
  const file = path.join(dir, AUTOSTART_NAME);
  return {
    installed: Boolean(dir && fs.existsSync(file)),
    name: AUTOSTART_NAME,
    file,
    startupDir: dir,
  };
}

export function installAutostart() {
  const dir = startupDir();
  if (!dir) throw new Error('未能解析当前用户 Windows 启动目录');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, AUTOSTART_NAME);
  const vbs = [
    'Dim sh, cmd',
    'Set sh = CreateObject("WScript.Shell")',
    `cmd = "wscript.exe " & Chr(34) & "${START_VBS.replace(/"/g, '""')}" & Chr(34)`,
    'sh.Run cmd, 0, False',
    '',
  ].join('\r\n');
  // VBScript 含中文路径时必须写 UTF-16LE BOM，否则 wscript 按 ANSI 解析会乱码
  const bom = Buffer.from([0xff, 0xfe]);
  const body = Buffer.from(vbs, 'utf16le');
  fs.writeFileSync(file, Buffer.concat([bom, body]));
  return { ok: true, ...getAutostartStatus() };
}

function removeFileSync(filePath) {
  if (!fs.existsSync(filePath)) return;
  try {
    fs.unlinkSync(filePath);
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
  }
}

export function uninstallAutostart() {
  const info = getAutostartStatus();
  removeFileSync(info.file);
  return { ok: true, ...getAutostartStatus() };
}

function listNodeProcesses() {
  if (process.platform !== 'win32') return [];
  try {
    const out = execFileSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        "Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Select-Object ProcessId,ParentProcessId,CommandLine | ConvertTo-Json -Compress",
      ],
      { encoding: 'utf8', timeout: 8000 },
    ).trim();
    if (!out) return [];
    const parsed = JSON.parse(out);
    const list = Array.isArray(parsed) ? parsed : [parsed];
    return list
      .filter((p) => p && isStellarLiteProcessCmd(p.CommandLine))
      .map((p) => ({
        pid: Number(p.ProcessId),
        ppid: Number(p.ParentProcessId),
        cmd: String(p.CommandLine || ''),
        kind: String(p.CommandLine || '').toLowerCase().includes('keepalive-watchdog.mjs') ? 'watchdog' : 'app',
      }));
  } catch {
    return [];
  }
}

export async function isConsoleUp(baseUrl) {
  try {
    const res = await fetch(`${baseUrl}/login.css`, { signal: AbortSignal.timeout(1200) });
    return res.ok;
  } catch {
    return false;
  }
}

export function spawnWatchdogDetached() {
  const paths = ensureDataDirs(createPaths());
  const stopFlag = path.join(paths.stateDir, 'stop-service.flag');
  if (fs.existsSync(stopFlag)) {
    try {
      removeFileSync(stopFlag);
    } catch (err) {
      throw new Error(`无法清理停止标记 ${stopFlag}: ${err?.message ?? err}`);
    }
    if (fs.existsSync(stopFlag)) {
      throw new Error(`停止标记 ${stopFlag} 删除后仍然存在，中止拉起 watchdog`);
    }
  }
  if (process.platform === 'win32') {
    const watchdogScript = path.join(ROOT, 'scripts', 'keepalive-watchdog.mjs');
    const cmdLine = `"${process.execPath}" "${watchdogScript}"`;
    const psScript = [
      '$startup = New-CimInstance -ClassName Win32_ProcessStartup -Property @{ ShowWindow = [uint16]0 } -ClientOnly',
      `$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = '${cmdLine.replace(/'/g, "''")}'; CurrentDirectory = '${ROOT.replace(/'/g, "''")}'; ProcessStartupInformation = $startup }`,
      'Write-Output ("WMI_RET=" + $r.ReturnValue + " PID=" + $r.ProcessId)',
    ].join('; ');
    const encoded = Buffer.from(psScript, 'utf16le').toString('base64');
    const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], {
      encoding: 'utf8',
      timeout: 15000,
    }).trim();
    return { ok: /WMI_RET=0\b/.test(out), raw: out };
  }
  return { ok: false, raw: 'unsupported platform' };
}

export async function getServiceStatus() {
  const paths = ensureDataDirs(createPaths());
  const cfg = readConfig(paths);
  const host = String(cfg.console?.host || '127.0.0.1');
  const port = Number(process.env.STELLAR_LITE_PORT || cfg.console?.port || 3400);
  const baseUrl = `http://${host}:${port}`;
  const up = await isConsoleUp(baseUrl);
  const procs = listNodeProcesses();
  const watchdog = procs.find((p) => p.kind === 'watchdog') || null;
  const appProc = procs.find((p) => p.kind === 'app') || null;
  return {
    ok: true,
    running: up && Boolean(appProc || procs.length),
    consoleReachable: up,
    baseUrl,
    port,
    managedByWatchdog: Boolean(watchdog),
    watchdogPid: watchdog?.pid || null,
    appPid: appProc?.pid || null,
    processes: procs,
    autostart: getAutostartStatus(),
  };
}

export async function startService({ waitMs = 15_000, skipMaint = false } = {}) {
  const paths = ensureDataDirs(createPaths());
  const cfg = readConfig(paths);
  const host = String(cfg.console?.host || '127.0.0.1');
  const port = Number(process.env.STELLAR_LITE_PORT || cfg.console?.port || 3400);
  const baseUrl = `http://${host}:${port}`;

  if (await isConsoleUp(baseUrl)) {
    const st = await getServiceStatus();
    if (st.managedByWatchdog) {
      return { ...st, alreadyRunning: true };
    }
  }

  // 远程维护交接：必须发生在 watchdog 拉起应用之前（单写者），失败不阻断启动但要说清楚
  const maintCfg = cfg.memory?.remoteMaintenance && typeof cfg.memory.remoteMaintenance === 'object' ? cfg.memory.remoteMaintenance : {};
  const skipMaintEffective = Boolean(skipMaint) || Boolean(String(process.env.STELLAR_LITE_SKIP_MAINT || '').trim());
  if (maintCfg.enabled === true && !skipMaintEffective) {
    console.log('[maint] 远程维护交接：先在服务器跑记忆维护，再启动本地服务…');
    let maintRes;
    try {
      const maintMod = await loadMaintSync();
      maintRes = maintMod?.runHandoff
        ? await maintMod.runHandoff({ mode: 'pre-start', log: (line) => console.log(line) })
        : { ok: false, code: 'maint.not-installed', error: '当前分支未包含远程维护模块', hint: '如需云服务器部署与远程维护，请切换到 feat/server-deploy 分支并运行 npm install' };
    } catch (err) {
      maintRes = { ok: false, code: 'maint.hook-crash', error: String(err?.message ?? err), hint: '看 scripts/maint/sync.mjs 的输出' };
    }
    if (maintRes && maintRes.ok === false) {
      console.warn('[maint] 交接失败（' + (maintRes.code || 'unknown') + '）：' + (maintRes.error || ''));
      if (maintRes.hint) console.warn('[maint] 下一步：' + maintRes.hint);
      console.warn('[maint] 本地库未被改动，继续启动本地服务。要跳过交接：start --skip-maint 或设 STELLAR_LITE_SKIP_MAINT=1');
    } else if (maintRes && !maintRes.skipped) {
      console.log('[maint] 交接完成 · 结果库 ' + String(maintRes.resultHash || '').slice(0, 12) + ' · 用时 ' + Math.round((maintRes.durationMs || 0) / 1000) + 's'
        + (maintRes.backupFile ? ' · 备份 ' + maintRes.backupFile : ''));
    }
  }

  const spawnRes = spawnWatchdogDetached();
  if (!spawnRes.ok) {
    throw new Error(`Windows WMI 启动守护进程失败: ${spawnRes.raw}`);
  }

  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    if (await isConsoleUp(baseUrl)) {
      return await getServiceStatus();
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error(`Stellar Lite 未能在 ${waitMs}ms 内启动于 ${baseUrl}`);
}

export async function stopService({ pushMaint = true } = {}) {
  const paths = ensureDataDirs(createPaths());
  const cfg = readConfig(paths);
  const stopFlag = path.join(paths.stateDir, 'stop-service.flag');
  const pidFile = path.join(paths.stateDir, 'watchdog.pid');
  fs.writeFileSync(stopFlag, String(Date.now()), 'utf8');

  const procs = listNodeProcesses();
  const ordered = [
    ...procs.filter((p) => p.kind === 'watchdog'),
    ...procs.filter((p) => p.kind === 'app'),
  ];
  const stoppedPids = [];
  for (const p of ordered) {
    try {
      process.kill(p.pid, 'SIGTERM');
      stoppedPids.push(p.pid);
    } catch {}
  }

  await new Promise((r) => setTimeout(r, 600));
  for (const p of listNodeProcesses()) {
    try {
      execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `Stop-Process -Id ${p.pid} -Force -ErrorAction SilentlyContinue`], { timeout: 5000 });
      if (!stoppedPids.includes(p.pid)) stoppedPids.push(p.pid);
    } catch {}
  }

  try { removeFileSync(pidFile); } catch {}
  try { removeFileSync(stopFlag); } catch {}

  // 收工前把最新的记忆库推给服务器，夜里由服务器 cron 跑维护；失败只警告（不能因为服务器不可达就停不掉）
  const maintCfg = cfg.memory?.remoteMaintenance && typeof cfg.memory.remoteMaintenance === 'object' ? cfg.memory.remoteMaintenance : {};
  let push = null;
  const skipMaintEffective = Boolean(String(process.env.STELLAR_LITE_SKIP_MAINT || '').trim());
  if (maintCfg.enabled === true && pushMaint && !skipMaintEffective) {
    console.log('[maint] 收工前把记忆库快照推给服务器（夜里由服务器维护）…');
    try {
      const maintMod = await loadMaintSync();
      push = maintMod?.runPush
        ? await maintMod.runPush({ log: (line) => console.log(line) })
        : { ok: false, code: 'maint.not-installed', error: '当前分支未包含远程维护模块', hint: '如需云服务器部署与远程维护，请切换到 feat/server-deploy 分支并运行 npm install' };
    } catch (err) {
      push = { ok: false, code: 'maint.hook-crash', error: String(err?.message ?? err), hint: '看 scripts/maint/sync.mjs 的输出' };
    }
    if (push && push.ok === false) {
      console.warn('[maint] 推送失败（' + (push.code || 'unknown') + '）：' + (push.error || ''));
      if (push.hint) console.warn('[maint] 下一步：' + push.hint);
      console.warn('[maint] 服务已停；记忆维护会退回到下次启动时的一次性交接。要跳过推送：设 STELLAR_LITE_SKIP_MAINT=1');
    } else if (push && push.ok) {
      console.log('[maint] 已推送 · ' + String(push.baseHash || '').slice(0, 12) + ' · 服务器半夜跑，下次启动自动装回');
    }
  }
  return { ok: true, stoppedPids, maintPush: push ? { ok: push.ok, code: push.code || '', baseHash: push.baseHash || '', pending: Boolean(push.ok) } : null };
}

export async function restartService({ skipMaint = false } = {}) {
  const stopped = await stopService({ pushMaint: false });
  await new Promise((r) => setTimeout(r, 400));
  const started = await startService({ skipMaint });
  return { ok: true, stoppedPids: stopped.stoppedPids, ...started };
}

const isMain = Boolean(
  process.argv[1] &&
    path.resolve(process.argv[1]).toLowerCase() === path.resolve(fileURLToPath(import.meta.url)).toLowerCase(),
);
if (isMain) {
  const cmd = String(process.argv[2] || 'status').trim().toLowerCase();
  const run = async () => {
    if (cmd === 'status') return await getServiceStatus();
    const skipMaint = process.argv.includes('--skip-maint');
    if (cmd === 'start') return await startService({ skipMaint });
    if (cmd === 'stop') return await stopService();
    if (cmd === 'restart') return await restartService({ skipMaint });
    if (cmd === 'install-autostart') return installAutostart();
    if (cmd === 'uninstall-autostart') return uninstallAutostart();
    throw new Error(`未知命令: ${cmd} (支持: status | start | stop | restart | install-autostart | uninstall-autostart)`);
  };
  run()
    .then((res) => console.log(JSON.stringify(res, null, 2)))
    .catch((err) => {
      console.error('[service-ctl] ' + (err?.message ?? err));
      process.exit(1);
    });
}
