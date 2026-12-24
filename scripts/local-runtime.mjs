import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { assertValidDataDir, createPaths, ensureDataDirs, LITE_ROOT } from '../core/paths.js';
import { readConfig } from '../core/config.js';
import { resolveInstanceIdentity } from '../core/instances/registry.js';
import { readRuntimeIntent, writeRuntimeIntent, nextIntent, markOperationDone, withIntentLock, operationMarker, describeLock, INTENT_FILE } from './runtime-intent.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const DEFAULT_LOCAL_REGISTRY = path.join(ROOT, 'local-instances.json');
export const STOP_FLAG = 'stop-service.flag';
export const LEGACY_AUTOSTART_NAME = 'StellarLite-Keepalive.vbs';
const WATCHDOG_SCRIPT = path.join(ROOT, 'scripts', 'keepalive-watchdog.mjs');
const APP_SCRIPT = path.join(ROOT, 'index.js');

function fail(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function normPathKey(value) {
  const resolved = path.resolve(String(value || '').trim()).replace(/[\\/]+$/, '');
  return (process.platform === 'win32' ? resolved.toLowerCase() : resolved).replace(/\\/g, '/');
}

function startupDir() {
  const appData = process.env.APPDATA || path.join(process.env.USERPROFILE || '', 'AppData', 'Roaming');
  return path.join(appData, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup');
}

/** Legacy read-only fact for the old Startup-folder tunnel launcher. Never installs it. */
export function legacyAutostartStatus() {
  const dir = startupDir();
  const file = path.join(dir, LEGACY_AUTOSTART_NAME);
  return { installed: fs.existsSync(file), name: LEGACY_AUTOSTART_NAME, file, startupDir: dir, legacy: true };
}

export function normalizeLocalInstance(raw) {
  if (!raw || typeof raw !== 'object') throw fail('REGISTRY_INVALID', '本地实例登记项不是对象');
  const id = String(raw.id || '').trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9_-]{1,31}$/.test(id)) throw fail('REGISTRY_INVALID', '本地实例 id 无效（需 2–32 位小写字母、数字、下划线或连字符）');
  const name = String(raw.name || '').trim();
  if (!name) throw fail('REGISTRY_INVALID', '本地实例 ' + id + ' 缺少角色名 name');
  if (typeof raw.home !== 'string') throw fail('REGISTRY_INVALID', '本地实例 ' + id + ' 的 home 必须是字符串');
  const homeRaw = assertValidDataDir(raw.home, 'local-instance(' + id + ').home');
  if (!path.isAbsolute(homeRaw)) throw fail('REGISTRY_INVALID', '本地实例 ' + id + ' 的 home 必须是绝对路径');
  const home = path.resolve(homeRaw);
  for (const forbidden of [path.join(ROOT, 'data'), path.join(ROOT, 'data-vela')]) {
    if (normPathKey(home) === normPathKey(forbidden)) throw fail('REGISTRY_INVALID', '本地实例 ' + id + ' 不可使用旧本机历史目录 ' + forbidden);
  }
  const port = Number(raw.port);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw fail('REGISTRY_INVALID', '本地实例 ' + id + ' 的 port 无效');
  const qqUin = String(raw.qqUin || '').trim();
  if (!/^\d{5,15}$/.test(qqUin)) throw fail('REGISTRY_INVALID', '本地实例 ' + id + ' 的 qqUin 无效');
  return { id, name, home, port, qqUin, autostart: raw.autostart === true };
}

export function readLocalRegistry(file = process.env.STELLAR_LITE_REGISTRY || DEFAULT_LOCAL_REGISTRY) {
  const resolved = path.resolve(String(file || DEFAULT_LOCAL_REGISTRY));
  if (!fs.existsSync(resolved)) throw fail('REGISTRY_MISSING', '找不到本地实例登记文件：' + resolved + '；请从 local-instances.example.json 复制后填写自己的私有实例设置。');
  let parsed;
  try { parsed = JSON.parse(fs.readFileSync(resolved, 'utf8')); } catch (err) { throw fail('REGISTRY_INVALID', '本地实例登记文件不是有效 JSON：' + String(err?.message || err)); }
  const rawList = Array.isArray(parsed) ? parsed : parsed?.instances;
  if (!Array.isArray(rawList) || rawList.length === 0) throw fail('REGISTRY_INVALID', '本地实例登记文件没有 instances');
  const out = rawList.map(normalizeLocalInstance);
  const seen = new Map();
  for (const key of ['id', 'port', 'qqUin']) {
    const m = new Map();
    for (const row of out) {
      const k = key === 'id' ? row.id : key === 'port' ? String(row.port) : row.qqUin;
      if (m.has(k)) throw fail('REGISTRY_CONFLICT', '本地实例 ' + key + ' 重复：' + row.id + ' 与 ' + m.get(k));
      m.set(k, row.id);
    }
  }
  const homes = new Map();
  for (const row of out) {
    const k = normPathKey(row.home);
    if (homes.has(k)) throw fail('REGISTRY_CONFLICT', '本地实例数据根重复：' + row.id + ' 与 ' + homes.get(k));
    for (const [otherKey, otherId] of homes) {
      if (k.startsWith(otherKey + '/') || otherKey.startsWith(k + '/')) throw fail('REGISTRY_CONFLICT', '本地实例数据根不可嵌套：' + row.id + ' 与 ' + otherId);
    }
    homes.set(k, row.id);
  }
  seen.set('registry', resolved);
  return { file: resolved, raw: parsed, instances: out };
}

function writeLocalRegistryAtomic(registry, mutate) {
  const raw = registry.raw && typeof registry.raw === 'object' && !Array.isArray(registry.raw)
    ? JSON.parse(JSON.stringify(registry.raw))
    : { version: 1, instances: registry.instances.map((x) => ({ ...x })) };
  if (Array.isArray(raw)) {
    // Array-shaped registry is supported for reads; upgrades to the documented v1 shape on first write.
  } else {
    raw.version = raw.version || 1;
    raw.updatedAt = Date.now();
    raw.instances = (raw.instances || []).map((row) => ({ ...row }));
    if (typeof mutate === 'function') mutate(raw.instances);
    const check = raw.instances.map(normalizeLocalInstance);
    if (check.length !== registry.instances.length) throw fail('REGISTRY_INVALID', '不支持通过此命令增删实例');
  }
  const tmp = registry.file + '.tmp-' + process.pid + '-' + Math.random().toString(16).slice(2, 8);
  fs.writeFileSync(tmp, JSON.stringify(raw, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, registry.file);
  return readLocalRegistry(registry.file);
}

export function setRoleAutostart(id, enabled, registryFile) {
  const registry = readLocalRegistry(registryFile);
  const target = registry.instances.find((x) => x.id === String(id || '').toLowerCase());
  if (!target) throw fail('INSTANCE_NOT_FOUND', '本地实例登记中找不到 ' + id);
  if (Array.isArray(registry.raw)) throw fail('REGISTRY_INVALID', '数组格式登记文件不支持写回，请先改为 { instances: [...] }');
  const next = writeLocalRegistryAtomic(registry, (rows) => {
    for (const row of rows) if (String(row.id).toLowerCase() === target.id) row.autostart = Boolean(enabled);
  });
  return { ok: true, instance: next.instances.find((x) => x.id === target.id), registryFile: next.file };
}

export function parseCliArgs(argv = process.argv.slice(2)) {
  const out = { command: '', instanceId: '', home: '', registryFile: '', waitMs: undefined, timeoutMs: undefined, skipMaint: false };
  const valueFlags = new Map([
    ['--instance', 'instanceId'], ['--home', 'home'], ['--registry', 'registryFile'],
    ['--wait-ms', 'waitMs'], ['--timeout-ms', 'timeoutMs'],
  ]);
  for (let i = 0; i < argv.length; i += 1) {
    const a = String(argv[i] ?? '');
    if (a === '--skip-maint') { out.skipMaint = true; continue; }
    if (a === '--help' || a === '-h') { out.help = true; continue; }
    let flag = a; let value; const eq = a.indexOf('=');
    if (eq > 0) { flag = a.slice(0, eq); value = a.slice(eq + 1); }
    if (valueFlags.has(flag)) {
      if (value === undefined) { i += 1; value = argv[i]; }
      if (value === undefined || String(value).startsWith('--')) throw fail('CLI_INVALID', '参数 ' + flag + ' 缺少值');
      out[valueFlags.get(flag)] = value;
    } else if (a.startsWith('--')) {
      throw fail('CLI_INVALID', '未知参数：' + a);
    } else if (!out.command) out.command = a.toLowerCase();
    else throw fail('CLI_INVALID', '多余的参数：' + a);
  }
  if (out.waitMs !== undefined) out.waitMs = Number(out.waitMs);
  if (out.timeoutMs !== undefined) out.timeoutMs = Number(out.timeoutMs);
  out.command = out.command || 'status';
  return out;
}

export function resolveInstanceContext({ instanceId = '', home = '', registryFile = '' } = {}, env = process.env) {
  const file = registryFile || env.STELLAR_LITE_REGISTRY || DEFAULT_LOCAL_REGISTRY;
  const registry = readLocalRegistry(file);
  let id = String(instanceId || env.STELLAR_LITE_INSTANCE || '').trim().toLowerCase();
  const homeRaw = home !== '' && home !== undefined
    ? assertValidDataDir(home, 'home')
    : (!id && env.STELLAR_LITE_HOME !== undefined && env.STELLAR_LITE_HOME !== ''
      ? assertValidDataDir(env.STELLAR_LITE_HOME, 'STELLAR_LITE_HOME')
      : '');
  if (!id && homeRaw) {
    const targetKey = normPathKey(homeRaw);
    const found = registry.instances.find((x) => normPathKey(x.home) === targetKey);
    if (!found) throw fail('INSTANCE_NOT_FOUND', '登记文件中没有数据根为 ' + homeRaw + ' 的实例');
    id = found.id;
  }
  if (!id) throw fail('INSTANCE_REQUIRED', '必须明确指定 --instance <cetus|vela>；不接受无角色默认实例');
  const instance = registry.instances.find((x) => x.id === id);
  if (!instance) throw fail('INSTANCE_NOT_FOUND', '本地实例登记中找不到 ' + id);
  if (homeRaw && normPathKey(homeRaw) !== normPathKey(instance.home)) throw fail('INSTANCE_HOME_MISMATCH', '指定数据根与登记文件中的 ' + id + ' 不一致');
  const paths = createPaths(instance.home);
  return { instance, registryFile: registry.file, registry, root: ROOT, paths };
}

export function contextFromEnv(env = process.env) {
  const id = String(env.STELLAR_LITE_INSTANCE || '').trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9_-]{1,31}$/.test(id)) throw fail('INSTANCE_REQUIRED', '缺少受管实例环境标识 STELLAR_LITE_INSTANCE');
  const rawHome = env.STELLAR_LITE_HOME;
  if (typeof rawHome !== 'string') throw fail('INSTANCE_HOME_MISSING', '缺少字符串数据根 STELLAR_LITE_HOME');
  const home = assertValidDataDir(rawHome, 'STELLAR_LITE_HOME');
  if (!path.isAbsolute(home)) throw fail('INSTANCE_HOME_MISSING', '缺少绝对数据根 STELLAR_LITE_HOME');
  const port = Number(env.STELLAR_LITE_PORT);
  return {
    root: ROOT,
    paths: createPaths(home),
    registryFile: path.resolve(env.STELLAR_LITE_REGISTRY || DEFAULT_LOCAL_REGISTRY),
    instance: { id, name: id.charAt(0).toUpperCase() + id.slice(1), home: path.resolve(home), port: Number.isInteger(port) && port > 0 ? port : null, qqUin: '' },
    fromEnv: true,
  };
}

function coerceContext(ctx) {
  return ctx && ctx.instance && ctx.paths ? ctx : resolveInstanceContext(ctx || {});
}

export function validateInstanceConfig(ctx, cfg = readConfig(ctx.paths)) {
  const row = ctx.instance;
  const port = Number(cfg?.console?.port || 0);
  const identity = resolveInstanceIdentity(cfg, ctx.paths, port);
  if (identity.id !== row.id || identity.characterId !== row.id || identity.selfName !== row.name) {
    throw fail('IDENTITY_MISMATCH', '实例配置身份不符：登记 ' + row.id + '/' + row.name + '，配置 ' + identity.id + '/' + identity.selfName);
  }
  if (port !== row.port) throw fail('IDENTITY_MISMATCH', '实例 ' + row.id + ' 端口不符：登记 ' + row.port + '，配置 ' + port);
  const host = String(cfg?.console?.host || '127.0.0.1');
  if (host !== '127.0.0.1') throw fail('IDENTITY_MISMATCH', '实例 ' + row.id + ' 控制台必须只绑定 127.0.0.1，当前 ' + host);
  if (cfg?.snowluma?.enabled && String(cfg.snowluma.targetUin || '') !== row.qqUin) {
    throw fail('IDENTITY_MISMATCH', '实例 ' + row.id + ' 的 SnowLuma targetUin 与登记 QQ 不符');
  }
  return identity;
}

function buildInstanceEnv(ctx) {
  const env = { ...process.env };
  for (const key of ['STELLAR_LITE_WATCHDOG', 'STELLAR_LITE_WATCHDOG_PID', 'STELLAR_LITE_MANAGED_EPOCH', 'STELLAR_LITE_HOME', 'STELLAR_LITE_INSTANCE', 'STELLAR_LITE_PORT', 'STELLAR_LITE_REGISTRY']) delete env[key];
  env.STELLAR_LITE_HOME = ctx.paths.dataDir;
  env.STELLAR_LITE_INSTANCE = ctx.instance.id;
  env.STELLAR_LITE_PORT = String(ctx.instance.port || ctx.instance.portFromEnv || 0);
  if (ctx.registryFile) env.STELLAR_LITE_REGISTRY = ctx.registryFile;
  return env;
}

function normalizeCmdPath(value) {
  return String(value || '').replace(/\\/g, '/').replace(/\/+/g, '/').toLowerCase();
}

function commandOption(cmd, name) {
  const dq = '"';
  const sq = String.fromCharCode(39);
  const safe = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp('(?:^|\\s)' + safe + '(?:\\s+|=)(?:' + dq + '([^' + dq + ']*)' + dq + '|' + sq + '([^' + sq + ']*)' + sq + '|(\\S+))', 'i');
  const m = re.exec(String(cmd || ''));
  return m ? (m[1] ?? m[2] ?? m[3] ?? '') : '';
}

/** Exact Windows command-line ownership: shared code path + role id + absolute home (+ script kind). */
export function isManagedInstanceProcess(cmd, { root = ROOT, instanceId, home, kind } = {}) {
  if (!cmd || !instanceId || !home || !['app', 'watchdog'].includes(kind)) return false;
  const normalized = normalizeCmdPath(cmd);
  const expectedScript = normalizeCmdPath(path.join(root, kind === 'watchdog' ? 'scripts/keepalive-watchdog.mjs' : 'index.js'));
  const at = normalized.indexOf(expectedScript);
  if (at < 0) return false;
  const next = normalized[at + expectedScript.length];
  if (next && !/[\s"']/.test(next)) return false;
  if (kind === 'app' && normalized.includes(normalizeCmdPath(path.join(root, 'scripts/keepalive-watchdog.mjs')))) return false;
  const gotId = commandOption(cmd, '--instance').trim().toLowerCase();
  if (gotId !== String(instanceId).toLowerCase()) return false;
  const gotHome = commandOption(cmd, '--home').trim();
  if (!gotHome) return false;
  return normalizeCmdPath(path.resolve(gotHome).replace(/[\\/]+$/, '')) === normalizeCmdPath(path.resolve(home).replace(/[\\/]+$/, ''));
}

function listNodeProcessesRaw() {
  if (process.platform !== 'win32') return [];
  let out = '';
  try {
    out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Select-Object ProcessId,ParentProcessId,CommandLine | ConvertTo-Json -Compress"], { encoding: 'utf8', timeout: 8000, windowsHide: true }).trim();
  } catch (err) { throw fail('PROCESS_QUERY_FAILED', '无法枚举 Windows 进程，拒绝猜测并继续启动：' + String(err?.message || err)); }
  if (!out) return [];
  let parsed;
  try { parsed = JSON.parse(out); } catch { throw fail('PROCESS_QUERY_FAILED', 'Windows 进程查询输出不是有效 JSON'); }
  return (Array.isArray(parsed) ? parsed : [parsed]).filter(Boolean).map((p) => ({ pid: Number(p.ProcessId), ppid: Number(p.ParentProcessId), cmd: String(p.CommandLine || '') }));
}

export function listInstanceProcesses(ctx) {
  const owned = [];
  for (const p of listNodeProcessesRaw()) {
    for (const kind of ['watchdog', 'app']) {
      if (isManagedInstanceProcess(p.cmd, { root: ctx.root || ROOT, instanceId: ctx.instance.id, home: ctx.paths.dataDir, kind })) {
        owned.push({ pid: p.pid, ppid: p.ppid, cmd: p.cmd, kind, instanceId: ctx.instance.id });
        break;
      }
    }
  }
  return owned;
}

export async function isConsoleUp(baseUrl) {
  try { const res = await fetch(baseUrl + '/login.css', { signal: AbortSignal.timeout(1200) }); return res.ok; } catch { return false; }
}

export function isPortListening(port, host = '127.0.0.1', timeoutMs = 700) {
  return new Promise((resolve) => {
    const sock = net.createConnection({ host, port });
    let done = false;
    const finish = (v) => { if (done) return; done = true; try { sock.destroy(); } catch {} resolve(v); };
    sock.setTimeout(timeoutMs, () => finish(false));
    sock.once('connect', () => finish(true));
    sock.once('error', () => finish(false));
  });
}

// One request per socket. A blocking Windows process query can outlive a pooled
// socket's keep-alive timeout before Node gets to process its close event.
function readInstanceMeta(baseUrl, timeoutMs) {
  return new Promise((resolve, reject) => {
    const req = http.get(new URL('/api/instance-meta', baseUrl), {
      agent: false, signal: AbortSignal.timeout(timeoutMs),
      headers: { Accept: 'application/json', Connection: 'close' },
    }, res => {
      const status = res.statusCode;
      if (status !== 200) { res.resume(); resolve({ status }); return; }
      let body = '';
      res.setEncoding('utf8');
      res.on('error', reject);
      res.on('data', part => {
        body += part;
        if (body.length > 131072) res.destroy(Object.assign(new Error('metadata too large'),{code:'META_LIMIT'}));
      });
      res.on('end', () => {
        try { resolve({ status, data: JSON.parse(body) }); }
        catch { resolve({ status, invalid: true }); }
      });
    });
    req.on('error', reject);
  });
}

export async function probeInstance(baseUrl, expected, timeoutMs = 1500, retryTransport = false) {
  const started = Date.now();
  const attempts = [];
  const budget = Math.max(1, Math.floor(timeoutMs));
  for (;;) {
    try {
      const {status, data, invalid} = await readInstanceMeta(baseUrl, Math.max(1, budget - (Date.now()-started)));
      const ok = data?.ok === true && data.id === expected.id && data.characterId === expected.id && data.selfName === expected.name && Number(data.port) === Number(expected.port);
      return { reachable:true, metadata:status === 200 && !invalid, ok, httpStatus:status, attempts, elapsedMs:Date.now()-started,
        failure:ok ? null : status !== 200 ? 'HTTP_STATUS' : invalid ? 'INVALID_METADATA' : 'IDENTITY_MISMATCH',
        identity:data ? {id:data.id,selfName:data.selfName,port:Number(data.port),stopped:Boolean(data.stopped),qq:data.qq||null} : null };
    } catch (err) {
      const failure = err.code || err.name;
      attempts.push(failure);
      if (retryTransport && attempts.length === 1 && ['ECONNRESET','EPIPE','ECONNREFUSED','ETIMEDOUT'].includes(failure) && Date.now()-started+100 < budget) {
        await pause(60);
        continue;
      }
      return {reachable:false,metadata:false,ok:false,failure,attempts,elapsedMs:Date.now()-started};
    }
  }
}

export function getAutostartStatus(ctx = null) {
  if (!ctx && process.env.STELLAR_LITE_INSTANCE && process.env.STELLAR_LITE_HOME) {
    try { ctx = contextFromEnv(); } catch { ctx = null; }
  }
  if (!ctx) return legacyAutostartStatus();
  const c = coerceContext(ctx);
  const name = 'StellarLite-' + c.instance.id.charAt(0).toUpperCase() + c.instance.id.slice(1) + '-Guard';
  let installed = false;
  if (process.platform === 'win32') {
    try { execFileSync('schtasks.exe', ['/Query', '/TN', name], { stdio: 'ignore', timeout: 5000, windowsHide: true }); installed = true; } catch { installed = false; }
  }
  return { installed, name, type: 'scheduled-task', instanceId: c.instance.id };
}

function runPsEncoded(script, timeoutMs = 20000) {
  const quietScript = "$ProgressPreference = 'SilentlyContinue'\n" + script;
  const encoded = Buffer.from(quietScript, 'utf16le').toString('base64');
  return execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded], { encoding: 'utf8', timeout: timeoutMs, windowsHide: true });
}

function psQuote(value) { return "'" + String(value).replace(/'/g, "''") + "'"; }

export function installAutostart(ctx) {
  const c = coerceContext(ctx);
  const info = getAutostartStatus(c);
  if (process.platform !== 'win32') throw fail('UNSUPPORTED_PLATFORM', 'Windows 角色自启仅支持 win32');
  const vbs = path.join(c.root, 'scripts', 'instance-guard-hidden.vbs');
  const wscript = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'wscript.exe');
  const args = '//B //NoLogo "' + vbs + '" ' + c.instance.id + ' --registry "' + c.registryFile + '"';
  const script = [
    "$ErrorActionPreference = 'Stop'",
    '$name = ' + psQuote(info.name),
    '$action = New-ScheduledTaskAction -Execute ' + psQuote(wscript) + ' -Argument ' + psQuote(args) + ' -WorkingDirectory ' + psQuote(c.root),
    '$atLogon = New-ScheduledTaskTrigger -AtLogOn -User ("$env:USERDOMAIN\\$env:USERNAME")',
    '$repeat = New-ScheduledTaskTrigger -Once -At ((Get-Date).AddMinutes(1)) -RepetitionInterval (New-TimeSpan -Minutes 1) -RepetitionDuration (New-TimeSpan -Days 3650)',
    '$settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -ExecutionTimeLimit (New-TimeSpan -Minutes 5)',
    '$existing = Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue',
    'if ($existing) { Unregister-ScheduledTask -TaskName $name -Confirm:$false }',
    'Register-ScheduledTask -TaskName $name -Action $action -Trigger @($atLogon,$repeat) -Settings $settings -Description ' + psQuote('Stellar Lite local instance guard (' + c.instance.id + '); exact-role watchdog only') + ' | Out-Null',
  ].join('\n');
  runPsEncoded(script, 25000);
  const after = getAutostartStatus(c);
  if (!after.installed) throw fail('AUTOSTART_INSTALL_FAILED', '计划任务注册后仍未查到 ' + info.name);
  return { ok: true, ...after };
}

export function uninstallAutostart(ctx) {
  const c = coerceContext(ctx);
  const info = getAutostartStatus(c);
  if (process.platform === 'win32') {
    const script = ["$t = Get-ScheduledTask -TaskName " + psQuote(info.name) + " -ErrorAction SilentlyContinue", 'if ($t) { Unregister-ScheduledTask -TaskName ' + psQuote(info.name) + ' -Confirm:$false }'].join('\n');
    try { runPsEncoded(script, 15000); } catch (err) { if (getAutostartStatus(c).installed) throw fail('AUTOSTART_UNINSTALL_FAILED', String(err?.message || err)); }
  }
  return { ok: true, ...getAutostartStatus(c) };
}

export function spawnWatchdogDetached(ctx, { generation = null } = {}) {
  const c = coerceContext(ctx);
  const paths = ensureDataDirs(createPaths(c.instance.home));
  const report = readRuntimeIntent({ ...c, paths }, { autostart: Boolean(c.instance.autostart) });
  const gen = Number.isInteger(generation) ? generation : Number(report.intent?.generation);
  if (!report.valid) throw fail('INTENT_INVALID', '运行意图不可用，拒绝派生 watchdog：' + report.error);
  if (report.intent.desired !== 'running') throw fail('INTENT_NOT_RUNNING', '运行意图为 ' + report.intent.desired + '，拒绝派生 watchdog');
  if (!Number.isInteger(gen) || gen <= 0) throw fail('INTENT_GENERATION', '运行意图缺少已提交的显式代次，拒绝派生 watchdog');
  const stopFlag = path.join(paths.stateDir, STOP_FLAG);
  // The manager holds the role lock and already stopped the old watchdog. Remove only the legacy flag for the new epoch.
  if (fs.existsSync(stopFlag)) fs.unlinkSync(stopFlag);
  const args = [WATCHDOG_SCRIPT, '--instance', c.instance.id, '--home', paths.dataDir, '--registry', c.registryFile];
  const env = buildInstanceEnv({ ...c, paths });
  env.STELLAR_LITE_WATCHDOG = '0';
  env.STELLAR_LITE_INTENT_GENERATION = String(gen);
  // The epoch is minted BEFORE spawning the watchdog, so a stop during spawn cannot look stale.
  env.STELLAR_LITE_MANAGED_EPOCH = String(Date.now());
  const child = spawn(process.execPath, args, { cwd: c.root || ROOT, env, detached: true, windowsHide: true, stdio: 'ignore' });
  if (!child.pid) throw fail('WATCHDOG_SPAWN_FAILED', '未能取得新 watchdog 的 PID');
  child.unref();
  return { ok: true, pid: child.pid, instanceId: c.instance.id, generation: gen, execPath: process.execPath };
}

export async function getServiceStatus(ctx) {
  const c = coerceContext(ctx);
  const paths = ensureDataDirs(createPaths(c.instance.home));
  const cfg = readConfig(paths);
  validateInstanceConfig(c, cfg);
  const port = c.instance.port;
  const baseUrl = 'http://127.0.0.1:' + port;
  const procs = listInstanceProcesses(c);
  const watchdogs = procs.filter((p) => p.kind === 'watchdog');
  const apps = procs.filter((p) => p.kind === 'app');
  const probe = await probeInstance(baseUrl, c.instance, 1800, apps.length === 1 && watchdogs.length === 1 && apps[0].ppid === watchdogs[0].pid);
  const duplicates = watchdogs.length > 1 || apps.length > 1;
  const running = Boolean(probe.ok && apps.length === 1 && !duplicates);
  const watchdog = watchdogs.length === 1 ? watchdogs[0] : null;
  const app = apps.length === 1 ? apps[0] : null;
  const intentReport = readRuntimeIntent({ ...c, paths }, { autostart: Boolean(c.instance.autostart) });
  const intent = intentReport.valid ? intentReport.intent : null;
  const lock = describeLock({ ...c, paths });
  return {
    ok: true, instanceId: c.instance.id, name: c.instance.name, home: paths.dataDir, baseUrl, port,
    running, probeDiagnostics: { failure: probe.failure, attempts: probe.attempts, elapsedMs: probe.elapsedMs, status: probe.httpStatus }, consoleReachable: probe.reachable, metadataReachable: Boolean(probe.metadata), identityMatches: Boolean(probe.ok), identity: probe.identity || null,
    managedByWatchdog: Boolean(watchdog && app && app.ppid === watchdog.pid), watchdogPresent: Boolean(watchdog), watchdogPid: watchdog?.pid || null,
    appPid: app?.pid || null, duplicateCount: duplicates, processes: procs, autostart: getAutostartStatus(c), checkedAt: Date.now(),
    autostartPolicy: Boolean(c.instance.autostart), desiredState: intent?.desired || 'unknown', runtimeIntent: intent ? { ...intent, missing: intentReport.missing, source: intentReport.source } : null,
    intentValid: intentReport.valid, intentMissing: Boolean(intentReport.missing), intentError: intentReport.error || null, intentFile: intentReport.path,
    recentFailure: intent?.lastFailure || null, incompleteOperation: intent?.operation || null, operationLock: lock,
  };
}

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function recordIntentFailure(ctx, intent, err) {
  if (!intent) return;
  try {
    const now = Date.now();
    writeRuntimeIntent(ctx, { ...intent, updatedAt: now, lastFailure: { at: now, code: String(err?.code || 'OPERATION_FAILED').slice(0, 64), message: String(err?.message || err).slice(0, 240), operation: intent.operation?.kind || 'unknown' } });
  } catch {}
}

async function drainForIntent(c, { timeoutMs = 35000, leaveLegacyStopFlag = false, stamp = Date.now(), before = null } = {}) {
  const paths = c.paths;
  const stopFlag = path.join(paths.stateDir, STOP_FLAG);
  before = before || listInstanceProcesses(c);
  fs.writeFileSync(stopFlag, String(stamp), 'utf8');
  if (!before.length) {
    // Explicit stop keeps a fresh legacy flag to fence an old watchdog during rolling upgrade.
    if (!leaveLegacyStopFlag) { try { if (fs.readFileSync(stopFlag, 'utf8').trim() === String(stamp)) fs.unlinkSync(stopFlag); } catch {} }
    return { alreadyStopped: true, stoppedPids: [], elapsedMs: 0 };
  }
  const deadline = stamp + Math.max(1000, Number(timeoutMs) || 35000);
  let left = before;
  while (Date.now() < deadline) {
    await pause(250);
    left = listInstanceProcesses(c);
    if (!left.length) break;
  }
  if (left.length) throw fail('STOP_TIMEOUT', '实例 ' + c.instance.id + ' 排空超时，仍在运行的受管 PID：' + left.map((p) => p.pid).join(',') + '；未强杀任何进程');
  try { if (fs.existsSync(stopFlag) && fs.readFileSync(stopFlag, 'utf8').trim() === String(stamp)) fs.unlinkSync(stopFlag); } catch {}
  return { alreadyStopped: false, stoppedPids: before.map((p) => p.pid), elapsedMs: Date.now() - stamp };
}

async function startServiceUnlocked(c, { waitMs = 15000, origin = 'manual', operationKind = 'start' } = {}) {
  const paths = ensureDataDirs(createPaths(c.instance.home));
  const cfg = readConfig(paths);
  validateInstanceConfig(c, cfg);
  const port = c.instance.port;
  const baseUrl = 'http://127.0.0.1:' + port;
  const report = readRuntimeIntent({ ...c, paths });
  if (origin === 'guard' && !report.valid) throw fail('INTENT_INVALID', 'guard 不会覆盖无效意图：' + report.error);
  if (report.valid && report.intent.desired === 'maintenance') throw fail('MAINTENANCE_ACTIVE', '实例 ' + c.instance.id + ' 处于维护中，普通 start 被拒绝；请显式 maintenance-exit');
  const before = listInstanceProcesses(c);
  const apps = before.filter((p) => p.kind === 'app');
  const dogs = before.filter((p) => p.kind === 'watchdog');
  if (apps.length > 1 || dogs.length > 1) throw fail('DUPLICATE_INSTANCE', '实例 ' + c.instance.id + ' 已有重复受管进程，拒绝再启动');
  if (await isPortListening(port)) {
    const probe = await probeInstance(baseUrl, c.instance);
    if (!probe.ok) throw fail('PORT_CONFLICT', '端口 ' + port + ' 已被其它服务占用或身份不符；不会把该端口当成实例 ' + c.instance.id + '，也不会杀占用者');
    if (!apps.length) throw fail('UNMANAGED_CONSOLE', '端口 ' + port + ' 上身份匹配但找不到带工作目录参数的受管主程序，拒绝接管或重复启动');
  }
  if (apps.length === 1 && !dogs.length) {
    if (await isPortListening(port)) return { ...(await getServiceStatus(c)), alreadyRunning: true };
    throw fail('UNMANAGED_INSTANCE', '实例 ' + c.instance.id + ' 有不受 watchdog 管理的主程序 PID ' + apps[0].pid + '；请先停止它，不会重复启动');
  }
  const canonicalRunning = report.valid && !report.missing && report.intent.desired === 'running' && report.intent.generation > 0;
  let intent;
  let wrote = false;
  if (canonicalRunning && (apps.length || dogs.length)) {
    intent = report.intent;
    wrote = Boolean(intent.operation);
  } else {
    if (apps.length) throw fail('UNMANAGED_INSTANCE', '发现残留主程序，拒绝重复启动');
    // Invalid persisted state can only be superseded by an explicit human start, never by guard/watchdog.
    intent = nextIntent(c, report.valid ? report.intent : null, { desired: 'running', operation: operationMarker(origin === 'guard' ? 'guard-start' : operationKind, origin) });
    wrote = true;
  }
  let spawned = null;
  try {
    if (!dogs.length) spawned = spawnWatchdogDetached(c, { generation: intent.generation });
    const deadline = Date.now() + Math.max(1000, Number(waitMs) || 15000);
    let last = null;
    while (Date.now() < deadline) {
      last = await getServiceStatus(c);
      if (last.running && last.watchdogPresent) {
        if (wrote && intent.operation) {
          const done = markOperationDone(c, intent);
          last = { ...last, runtimeIntent: { ...done, missing: false, source: 'file' }, incompleteOperation: null, recentFailure: done.lastFailure || null };
        }
        return { ...last, alreadyRunning: !spawned, launchedWatchdogPid: spawned?.pid || null };
      }
      if (last.duplicateCount) throw fail('DUPLICATE_INSTANCE', '等待期间发现实例 ' + c.instance.id + ' 出现重复受管进程');
      await pause(250);
    }
    throw fail('START_TIMEOUT', '实例 ' + c.instance.id + ' 未在 ' + waitMs + 'ms 内由受管 watchdog 就绪；未强杀，请读 ' + path.join(paths.logsDir, 'service-stdout.log'));
  } catch (err) {
    if (wrote) recordIntentFailure(c, intent, err);
    throw err;
  }
}

export async function startService(ctx, { waitMs = 15000 } = {}) {
  const c = coerceContext(ctx);
  return withIntentLock(c, () => startServiceUnlocked(c, { waitMs, origin: 'manual', operationKind: 'start' }));
}

async function stopServiceUnlocked(c, { timeoutMs = 35000, operationKind = 'stop' } = {}) {
  const paths = ensureDataDirs(createPaths(c.instance.home));
  const report = readRuntimeIntent({ ...c, paths });
  const before = listInstanceProcesses(c);
  const base = report.valid ? report.intent : null;
  // Explicit stop always wins, even over malformed or foreign state, and persists stopped before drain.
  const intent = nextIntent(c, base, { desired: 'stopped', resumeDesired: null, operation: operationMarker(operationKind) });
  try {
    const stopped = await drainForIntent(c, { timeoutMs, leaveLegacyStopFlag: true, before });
    const done = markOperationDone(c, intent);
    return { ok: true, alreadyStopped: stopped.alreadyStopped, instanceId: c.instance.id, desiredState: 'stopped', stoppedPids: stopped.stoppedPids, elapsedMs: stopped.elapsedMs, runtimeIntent: { ...done, missing: false, source: 'file' } };
  } catch (err) { recordIntentFailure(c, intent, err); throw err; }
}

export async function stopService(ctx, { timeoutMs = 35000 } = {}) {
  const c = coerceContext(ctx);
  return withIntentLock(c, () => stopServiceUnlocked(c, { timeoutMs, operationKind: 'stop' }));
}

export async function restartService(ctx, { waitMs = 15000, timeoutMs = 35000 } = {}) {
  const c = coerceContext(ctx);
  return withIntentLock(c, async () => {
    const paths = ensureDataDirs(createPaths(c.instance.home));
    const cfg = readConfig(paths);
    validateInstanceConfig(c, cfg);
    const report = readRuntimeIntent({ ...c, paths });
    if (!report.valid) throw fail('INTENT_INVALID', '运行意图不可用，restart 拒绝隐式改写；请检查或显式 start：' + report.error);
    if (report.intent.desired === 'stopped') throw fail('INTENT_STOPPED', '实例 ' + c.instance.id + ' 已手动停止；restart 不隐式唤醒，请显式 start');
    if (report.intent.desired === 'maintenance') throw fail('MAINTENANCE_ACTIVE', '实例 ' + c.instance.id + ' 正在维护；请先显式 maintenance-exit');
    const before = listInstanceProcesses(c);
    const intent = nextIntent(c, report.intent, { desired: 'running', operation: operationMarker('restart', 'same-role-lock') });
    let stopped = { stoppedPids: [], elapsedMs: 0 };
    if (before.length) {
      try { stopped = await drainForIntent(c, { timeoutMs, before }); }
      catch (err) { recordIntentFailure(c, intent, err); throw err; }
    } else { try { const f = path.join(paths.stateDir, STOP_FLAG); if (fs.existsSync(f)) fs.unlinkSync(f); } catch {} }
    // Keep one role lock across drain and restart, so guard cannot race into the gap.
    const started = await startServiceUnlocked(c, { waitMs, origin: 'manual', operationKind: 'restart' });
    return { ...started, stoppedPids: stopped.stoppedPids, restartElapsedMs: stopped.elapsedMs };
  });
}

export async function maintenanceEnter(ctx, { timeoutMs = 35000 } = {}) {
  const c = coerceContext(ctx);
  return withIntentLock(c, async () => {
    const paths = ensureDataDirs(createPaths(c.instance.home));
    const report = readRuntimeIntent({ ...c, paths });
    if (!report.valid) throw fail('INTENT_INVALID', '运行意图不可用，拒绝进入维护：' + report.error);
    if (report.intent.desired === 'maintenance') {
      return { ...(await getServiceStatus(c)), alreadyInMaintenance: true, resumeDesired: report.intent.resumeDesired };
    }
    const previous = report.intent.desired;
    if (!['running', 'stopped'].includes(previous)) throw fail('INTENT_INVALID', '无法记录维护前状态');
    const before = listInstanceProcesses(c);
    const intent = nextIntent(c, report.intent, { desired: 'maintenance', resumeDesired: previous, operation: operationMarker('maintenance-enter', previous) });
    try {
      const drained = await drainForIntent(c, { timeoutMs, before });
      const done = markOperationDone(c, intent);
      return { ...(await getServiceStatus(c)), alreadyInMaintenance: false, resumeDesired: previous, drainedPids: drained.stoppedPids, runtimeIntent: { ...done, missing: false, source: 'file' } };
    } catch (err) { recordIntentFailure(c, intent, err); throw err; }
  });
}

export async function maintenanceExit(ctx, { waitMs = 15000 } = {}) {
  const c = coerceContext(ctx);
  return withIntentLock(c, async () => {
    const paths = ensureDataDirs(createPaths(c.instance.home));
    const report = readRuntimeIntent({ ...c, paths });
    if (!report.valid) throw fail('INTENT_INVALID', '运行意图不可用，拒绝退出维护：' + report.error);
    if (report.intent.desired !== 'maintenance') {
      return { ...(await getServiceStatus(c)), alreadyOutOfMaintenance: true, restoredState: report.intent.desired };
    }
    const resume = report.intent.resumeDesired;
    if (resume === 'stopped') {
      const intent = nextIntent(c, report.intent, { desired: 'stopped', resumeDesired: null, operation: operationMarker('maintenance-exit', 'restore-stopped') });
      const done = markOperationDone(c, intent);
      return { ...(await getServiceStatus(c)), alreadyOutOfMaintenance: false, restoredState: 'stopped', runtimeIntent: { ...done, missing: false, source: 'file' } };
    }
    if (resume !== 'running') throw fail('INTENT_INVALID', '维护前状态非法，拒绝猜测');
    nextIntent(c, report.intent, { desired: 'running', resumeDesired: null, operation: operationMarker('maintenance-exit', 'restore-running') });
    const started = await startServiceUnlocked(c, { waitMs, origin: 'manual', operationKind: 'maintenance-exit' });
    return { ...started, alreadyOutOfMaintenance: false, restoredState: 'running' };
  });
}

export async function guardInstance(ctx) {
  const c = coerceContext(ctx);
  if (!c.instance.autostart && !c.ignoreAutostartFlag) return { ok: true, skipped: true, reason: 'autostart disabled', instanceId: c.instance.id };
  return withIntentLock(c, async () => {
    const report = readRuntimeIntent({ ...c, paths: createPaths(c.instance.home) });
    if (!report.valid) {
      const st = await getServiceStatus(c);
      return { ...st, ok: false, ensured: false, skipped: true, action: 'blocked', reason: '运行意图不可用：' + report.error };
    }
    if (report.intent.desired !== 'running') {
      const st = await getServiceStatus(c);
      return { ...st, ensured: true, skipped: true, action: 'none', reason: 'runtime intent ' + report.intent.desired };
    }
    const st = await getServiceStatus(c);
    if (st.duplicateCount) throw fail('DUPLICATE_INSTANCE', '实例 ' + c.instance.id + ' 存在重复受管进程，guard 不处理');
    if (st.appPid || st.watchdogPid) {
      if (!st.watchdogPresent) throw fail('UNMANAGED_INSTANCE', '实例 ' + c.instance.id + ' 有未托管主程序，guard 不重复启动');
      if (st.metadataReachable && !st.identityMatches) throw fail('IDENTITY_MISMATCH', '实例 ' + c.instance.id + ' 端口响应身份不符，guard 不操作');
      return { ...st, ensured: true, action: 'none' };
    }
    const started = await startServiceUnlocked(c, { waitMs: 15000, origin: 'guard', operationKind: 'guard-start' });
    return { ...started, ensured: true, action: 'started' };
  });
}

function helpText() {
  return [
    '用法: node scripts/service-ctl.mjs <command> --instance <cetus|vela> [--registry <file>]',
    '命令: status | start | stop | restart | maintenance-enter | maintenance-exit | guard | install-autostart | uninstall-autostart | enable-autostart | disable-autostart',
    'stop/maintenance 先原子保存每角色 runtime-intent，再写兼容 stop-service.flag 并等待 watchdog+app 排空；不会强杀。',
  ].join('\n');
}

export async function runCli(argv = process.argv.slice(2), env = process.env) {
  const opts = parseCliArgs(argv);
  if (opts.help) return { text: helpText() };
  const ctx = resolveInstanceContext(opts, env);
  const cmd = opts.command;
  if (cmd === 'status') return await getServiceStatus(ctx);
  if (cmd === 'start') return await startService(ctx, { waitMs: opts.waitMs || 15000, skipMaint: true });
  if (cmd === 'stop') return await stopService(ctx, { timeoutMs: opts.timeoutMs || 35000 });
  if (cmd === 'restart') return await restartService(ctx, { waitMs: opts.waitMs || 15000, timeoutMs: opts.timeoutMs || 35000 });
  if (cmd === 'maintenance-enter') return await maintenanceEnter(ctx, { timeoutMs: opts.timeoutMs || 35000 });
  if (cmd === 'maintenance-exit') return await maintenanceExit(ctx, { waitMs: opts.waitMs || 15000 });
  if (cmd === 'guard') return await guardInstance(ctx);
  if (cmd === 'install-autostart') return installAutostart(ctx);
  if (cmd === 'uninstall-autostart') return uninstallAutostart(ctx);
  if (cmd === 'enable-autostart') return setRoleAutostart(ctx.instance.id, true, ctx.registryFile);
  if (cmd === 'disable-autostart') return setRoleAutostart(ctx.instance.id, false, ctx.registryFile);
  throw fail('CLI_INVALID', '未知命令: ' + cmd);
}

const isMain = Boolean(process.argv[1] && path.resolve(process.argv[1]).toLowerCase() === path.resolve(fileURLToPath(import.meta.url)).toLowerCase());
if (isMain) {
  runCli().then((res) => { console.log(res?.text || JSON.stringify(res, null, 2)); }).catch((err) => {
    console.error('[service-ctl:' + (err?.code || 'error') + '] ' + (err?.message ?? err));
    process.exitCode = 1;
  });
}