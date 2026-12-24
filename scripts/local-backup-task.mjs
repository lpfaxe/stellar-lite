#!/usr/bin/env node
// Stellar Lite local backup Windows scheduled-task tool.
// PREVIEW IS THE DEFAULT. Installation/uninstallation requires an explicit --apply.
// No code here touches formal role processes, ACLs, or the existing StellarLite-* tasks.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  LITE_ROOT, ROLES, DEFAULT_BACKUP_ROOT, BackupError, fail, publicError,
  loadRegistryHomes, resolveBackupRoot, resolveLatestBackupDir, inspectDirectoryAcl, currentUserSid, trustedPowerShellEnv,
} from './local-backup.mjs';

const __filename = fileURLToPath(import.meta.url);
const SCRIPT_DIR = path.dirname(__filename);
export const DEFAULT_TASK_PREFIX = 'StellarLite-LocalBackup';
export const DEFAULT_TIMES = { cetus: '03:15', vela: '03:45' };
const TASK_MODULE_PATH = path.join(SCRIPT_DIR, 'local-backup-hidden.vbs');

function optStr(v) { return typeof v === 'string' ? v : undefined; }

export function psQuote(s) {
  return "'" + String(s).replace(/'/g, "''") + "'";
}

export function validateTaskPrefix(prefix) {
  const p = String(prefix || '');
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,50}$/.test(p)) fail('INVALID_TASK_PREFIX', 'task prefix must be short ASCII letters/digits/underscore/hyphen');
  return p;
}

export function validateScheduleTime(t) {
  const s = String(t || '');
  const m = s.match(/^([01]\d|2[0-3]):([0-5]\d)$/);
  if (!m) fail('INVALID_SCHEDULE_TIME', 'schedule time must be HH:MM (24-hour local time)');
  return { hhmm: s, hour: Number(m[1]), minute: Number(m[2]) };
}

function nextOccurrence(nowMs, time) {
  const d = new Date(nowMs);
  const [hh, mm] = time.split(':').map(Number);
  const cand = new Date(d.getFullYear(), d.getMonth(), d.getDate(), hh, mm, 0, 0);
  if (cand.getTime() <= nowMs) cand.setDate(cand.getDate() + 1);
  return cand;
}

function readLatestSummary(dest, role) {
  try {
    const r = resolveLatestBackupDir(dest, role);
    return { present: true, batch: r.pointer.batch, batchId: r.pointer.batchId, completedAt: r.pointer.completedAt, manifestSha256: r.pointer.manifestSha256 };
  } catch (err) {
    const e = publicError(err);
    return { present: false, error: e.code };
  }
}

export function buildTaskSpecs(options = {}) {
  const nowMs = options.now !== undefined ? new Date(options.now).getTime() : Date.now();
  if (!Number.isFinite(nowMs)) fail('INVALID_TIME', 'now must be a valid time');
  const prefix = validateTaskPrefix(options.prefix || DEFAULT_TASK_PREFIX);
  const roles = (options.roles && options.roles.length ? options.roles : ROLES.slice());
  for (const r of roles) if (!ROLES.includes(r)) fail('INVALID_ROLE', 'task role must be cetus or vela');
  const dest = path.resolve(options.dest || resolveBackupRoot(undefined));
  const registryHomes = loadRegistryHomes();
  const homes = Object.assign({}, registryHomes, options.homes || {});
  const repoRoot = path.resolve(options.repoRoot || LITE_ROOT);
  const vbsPath = path.join(repoRoot, 'scripts', 'local-backup-hidden.vbs');
  const nodeExe = path.resolve(options.nodeExe || process.execPath);
  const specs = [];
  for (const role of roles) {
    const time = validateScheduleTime((options.times && options.times[role]) || DEFAULT_TIMES[role]);
    if (!homes[role]) fail('ROLE_HOME_UNKNOWN', 'role home is missing for task: ' + role);
    const home = path.resolve(homes[role]);
    const next = nextOccurrence(nowMs, time.hhmm);
    const offsetMinutes = Math.round((next.getTime() - nowMs) / 60000);
    if (offsetMinutes <= 0 || offsetMinutes > 1440) fail('TASK_TIME_OUT_OF_WINDOW', 'schedule time is not a next daily occurrence within 24 hours');
    const name = prefix + '-' + role.charAt(0).toUpperCase() + role.slice(1);
    const taskArgs = '"' + vbsPath + '" backup --role ' + role + ' --home "' + home + '" --dest "' + dest + '"';
    const description = 'Stellar Lite local per-role backup (' + role + '). Daily at ' + time.hhmm + ' local time; missed runs catch up after login/start (StartWhenAvailable); does not wake the computer; per-role mutex (MultipleInstances IgnoreNew). Installed only after explicit apply.';
    const installScript = [
      "$ProgressPreference = 'SilentlyContinue'",
      "$ErrorActionPreference = 'Stop'",
      'Import-Module ScheduledTasks -ErrorAction Stop',
      '$taskName = ' + psQuote(name),
      '$action = New-ScheduledTaskAction -Execute ' + psQuote('wscript.exe') + ' -Argument ' + psQuote(taskArgs) + ' -WorkingDirectory ' + psQuote(repoRoot),
      '$at = [datetime]::Today.AddHours(' + time.hour + ').AddMinutes(' + time.minute + ')',
      '$trigger = New-ScheduledTaskTrigger -Daily -At $at',
      '$settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Hours 2) -Priority 7',
      '$principal = New-ScheduledTaskPrincipal -UserId ([System.Security.Principal.WindowsIdentity]::GetCurrent().Name) -LogonType Interactive -RunLevel Limited',
      '$desc = ' + psQuote(description),
      'Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Description $desc -Force | Out-Null',
    ].join('\r\n');
    const uninstallScript = [
      "$ProgressPreference = 'SilentlyContinue'",
      "$ErrorActionPreference = 'Stop'",
      'Import-Module ScheduledTasks -ErrorAction Stop',
      '$taskName = ' + psQuote(name),
      '$t = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue',
      'if ($null -ne $t) { Unregister-ScheduledTask -TaskName $taskName -Confirm:$false }',
    ].join('\r\n');
    specs.push({
      name, role, scheduleTime: time.hhmm,
      schedule: {
        kind: 'daily-local-once', atLocal: time.hhmm, nextRunAt: next.toISOString(), offsetMinutes,
        missedRuns: 'StartWhenAvailable catch-up; only the latest missed occurrence is delivered by Task Scheduler',
        wakeComputer: false, multipleInstances: 'IgnoreNew', executionTimeLimit: 'PT2H',
        logonType: 'Interactive', runLevel: 'Limited',
      },
      action: { execute: 'wscript.exe', script: vbsPath, arguments: taskArgs, workingDirectory: repoRoot, nodeExe, hiddenWindow: true },
      settings: { multipleInstances: 'IgnoreNew', startWhenAvailable: true, wakeToRun: false, allowStartIfOnBatteries: true, dontStopIfGoingOnBatteries: true, executionTimeLimit: 'PT2H', priority: 7, logonType: 'Interactive', runLevel: 'Limited' },
      description,
      installScript, uninstallScript,
      safety: { doesNotWake: true, perRoleMutex: true, doesNotRestartRoles: true, defaultPreviewOnly: true },
    });
  }
  for (let i = 0; i < specs.length; i += 1) {
    for (let j = i + 1; j < specs.length; j += 1) {
      const toMin = (hhmm) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));
      const rawDiff = Math.abs(toMin(specs[i].scheduleTime) - toMin(specs[j].scheduleTime));
      const diff = Math.min(rawDiff, 1440 - rawDiff);
      if (diff < 10 || diff > 720) fail('TASK_TIMES_NOT_STAGGERED', 'role backup schedules must be staggered by at least 10 minutes');
    }
  }
  return specs;
}

function publicSpec(s) {
  return {
    name: s.name, role: s.role, scheduleTime: s.scheduleTime, schedule: s.schedule,
    action: s.action, settings: s.settings, description: s.description,
    installScript: s.installScript, uninstallScript: s.uninstallScript, safety: s.safety,
  };
}

export function defaultRunPs(script, timeout = 30000) {
  const trusted = trustedPowerShellEnv(process.env);
  const encoded = Buffer.from(script, 'utf16le').toString('base64');
  const r = spawnSync(trusted.exe, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded], {
    env: trusted.env, encoding: 'utf8', timeout, windowsHide: true, maxBuffer: 8 * 1024 * 1024,
  });
  if (r.error) fail('TASK_POWERSHELL_UNAVAILABLE', 'scheduled-task PowerShell could not be started');
  if (r.status !== 0) fail('TASK_POWERSHELL_FAILED', 'scheduled-task PowerShell command failed (exit ' + r.status + ')');
  return String(r.stdout || '');
}

function parseJsonRows(stdout) {
  const text = String(stdout || '').trim();
  if (!text) return [];
  let start = text.indexOf('[');
  const objStart = text.indexOf('{');
  if (start < 0 || (objStart >= 0 && objStart < start)) start = objStart;
  if (start < 0) return [];
  try {
    const parsed = JSON.parse(text.slice(start));
    return Array.isArray(parsed) ? parsed : [parsed];
  } catch { fail('TASK_STATUS_PARSE_FAILED', 'scheduled-task status output was not valid JSON'); }
}

export function createWindowsTaskBackend(opts = {}) {
  const runPs = opts.runPs || defaultRunPs;
  return {
    register(spec) {
      if (!spec || !spec.installScript) fail('TASK_SPEC_INVALID', 'missing task installation script');
      runPs(spec.installScript, opts.timeout || 30000);
      return { ok: true };
    },
    unregister(name) {
      const script = [
        "$ProgressPreference = 'SilentlyContinue'",
        "$ErrorActionPreference = 'Stop'",
        'Import-Module ScheduledTasks -ErrorAction Stop',
        '$taskName = ' + psQuote(name),
        '$t = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue',
        'if ($null -ne $t) { Unregister-ScheduledTask -TaskName $taskName -Confirm:$false }',
      ].join('\r\n');
      runPs(script, opts.timeout || 20000);
      return { ok: true };
    },
    query(names) {
      const lines = [
        "$ProgressPreference = 'SilentlyContinue'",
        "$ErrorActionPreference = 'Stop'",
        '[Console]::OutputEncoding = [Text.Encoding]::UTF8',
        'Import-Module ScheduledTasks -ErrorAction Stop',
        '$names = @(' + names.map(psQuote).join(',') + ')',
        '$rows = @()',
        'foreach ($n in $names) {',
        '  $t = Get-ScheduledTask -TaskName $n -ErrorAction SilentlyContinue',
        '  if ($null -eq $t) { $rows += [pscustomobject]@{ name = $n; installed = $false }; continue }',
        '  $info = $null',
        '  try { $info = Get-ScheduledTaskInfo -TaskName $n -ErrorAction SilentlyContinue } catch {}',
        '  $act = $null; try { $act = @($t.Actions) | Select-Object -First 1 } catch {}',
        '  $trg = $null; try { $trg = @($t.Triggers) | Select-Object -First 1 } catch {}',
        '  $last = $null; $nextRt = $null; $lastRes = $null',
        '  if ($null -ne $info) {',
        '    $lastRes = $info.LastTaskResult',
        '    if ($info.LastRunTime -and $info.LastRunTime.Year -gt 2000) { $last = $info.LastRunTime.ToString("o") }',
        '    if ($info.NextRunTime) { $nextRt = $info.NextRunTime.ToString("o") }',
        '  }',
        '  $exec = $null; $args = $null; if ($null -ne $act) { $exec = [string]$act.Execute; $args = [string]$act.Arguments }',
        '  $sb = $null; if ($null -ne $trg -and $trg.StartBoundary) { $sb = [string]$trg.StartBoundary }',
        '  $rows += [pscustomobject]@{',
        '    name = $n; installed = $true; state = [string]$t.State;',
        '    lastRunTime = $last; lastTaskResult = $lastRes; nextRunTime = $nextRt;',
        '    execute = $exec; arguments = $args; startBoundary = $sb;',
        '    multipleInstances = [string]$t.Settings.MultipleInstances;',
        '    wakeToRun = [bool]$t.Settings.WakeToRun;',
        '    startWhenAvailable = [bool]$t.Settings.StartWhenAvailable;',
        '    executionTimeLimit = [string]$t.Settings.ExecutionTimeLimit;',
        '  }',
        '}',
        'ConvertTo-Json -InputObject @($rows) -Depth 4 -Compress',
      ];
      const out = runPs(lines.join('\r\n'), opts.timeout || 20000);
      const rows = parseJsonRows(out);
      const byName = new Map(rows.map((r) => [r.name, r]));
      return names.map((n) => byName.get(n) || { name: n, installed: false });
    },
  };
}

export function runTaskAction(action, options = {}) {
  const act = String(action || 'preview');
  if (!['preview', 'install', 'status', 'uninstall'].includes(act)) fail('INVALID_TASK_ACTION', 'task action must be preview/install/status/uninstall');
  const specs = buildTaskSpecs(options);
  const backend = options.backend || createWindowsTaskBackend();
  const names = specs.map((s) => s.name);
  const prefix = specs.length ? specs[0].name.replace(/-[^-]+$/, '') : (options.prefix || DEFAULT_TASK_PREFIX);
  const base = { ok: true, stage: 'task', action: act, taskPrefix: prefix, defaultPreviewOnly: true, tasks: specs.map(publicSpec) };
  if (act === 'preview') {
    return Object.assign(base, { applied: false, installed: false, message: 'PREVIEW ONLY. Nothing was installed. Use install --apply to register these tasks.' });
  }
  if (act === 'status') {
    const rows = backend.query(names);
    const byRole = new Map(specs.map((s) => [s.name, s.role]));
    return Object.assign(base, {
      applied: false,
      tasks: rows.map((r) => Object.assign({ role: byRole.get(r.name) }, r, { latestBackup: readLatestSummary(options.dest || resolveBackupRoot(undefined), byRole.get(r.name)) })),
      note: 'Read-only status query. No task, ACL, or role process was changed.',
    });
  }
  if (act === 'install') {
    if (!options.apply) {
      return Object.assign(base, { mode: 'preview', applied: false, installed: false, wouldInstall: names, message: 'PREVIEW ONLY. Nothing was installed. Re-run install --apply to register.' });
    }
    for (const spec of specs) {
      try { backend.register(spec); }
      catch (err) { fail('TASK_INSTALL_FAILED', 'scheduled task registration failed for ' + spec.role + ' (' + publicError(err).code + ')'); }
    }
    const rows = backend.query(names);
    for (const n of names) {
      const row = rows.find((r) => r.name === n);
      if (!row || !row.installed) fail('TASK_INSTALL_NOT_VERIFIED', 'registered task was not visible after install: ' + n);
    }
    return { ok: true, stage: 'task', action: act, applied: true, installed: true, tasks: rows, reinstalledScripts: names.length, note: 'Tasks installed by explicit apply. Existing StellarLite-* guard/runtime tasks were not touched.' };
  }
  // uninstall
  if (!options.apply) {
    return Object.assign(base, { mode: 'preview', applied: false, installed: null, wouldUninstall: names, message: 'PREVIEW ONLY. Nothing was removed. Re-run uninstall --apply to unregister only the named backup tasks.' });
  }
  for (const n of names) {
    try { backend.unregister(n); }
    catch (err) { fail('TASK_UNINSTALL_FAILED', 'scheduled task removal failed (' + publicError(err).code + ')'); }
  }
  const rows = backend.query(names);
  for (const row of rows) if (row.installed) fail('TASK_UNINSTALL_NOT_VERIFIED', 'backup task still appears installed: ' + row.name);
  return { ok: true, stage: 'task', action: act, applied: true, installed: false, removed: names, remaining: rows, note: 'Only these backup task names were unregistered. Backup files on disk were not deleted.' };
}

const HELP = [
  'Stellar Lite local backup scheduled-task tool (Windows Task Scheduler).',
  '',
  'PREVIEW IS DEFAULT. install/uninstall do nothing unless --apply is explicitly supplied.',
  'Usage:',
  '  node scripts/local-backup-task.mjs preview [--role cetus|vela|all] [--dest DIR] [--prefix NAME] [--cetus-time HH:MM] [--vela-time HH:MM]',
  '  node scripts/local-backup-task.mjs install [same options] [--apply]',
  '  node scripts/local-backup-task.mjs status [--role cetus|vela|all] [--dest DIR] [--prefix NAME]',
  '  node scripts/local-backup-task.mjs uninstall [--role cetus|vela|all] [--prefix NAME] [--apply]',
  '',
  'Task defaults: per-role daily once at 03:15 (cetus) / 03:45 (vela) LOCAL wall-clock time; hidden wscript launcher;',
  'MultipleInstances=IgnoreNew per role; StartWhenAvailable catches up a missed run after logon/start; no wake; Interactive/Limited.',
  'Tasks are named StellarLite-LocalBackup-Cetus / StellarLite-LocalBackup-Vela. Existing guard/runtime tasks are never modified.',
  '--home-cetus DIR / --home-vela DIR may override homes only for synthetic preview/tests; --home DIR is accepted when --role is one role.',
].join('\n');

function parseCliArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a.startsWith('--')) {
      let key = a.slice(2); let val = null;
      const eq = key.indexOf('=');
      if (eq >= 0) { val = key.slice(eq + 1); key = key.slice(0, eq); }
      else if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) { val = argv[i + 1]; i += 1; }
      out[key] = val === null ? true : val;
    } else out._.push(a);
  }
  return out;
}

async function cliMain(argv) {
  if (argv.length && (argv[0] === '--help' || argv[0] === '-h' || argv[0] === 'help')) return { text: HELP };
  let action, rest;
  if (!argv.length) { action = 'preview'; rest = []; }
  else if (argv[0].startsWith('--')) { action = 'preview'; rest = argv; }
  else { action = argv[0]; rest = argv.slice(1); }
  const o = parseCliArgs(rest);
  if (o.help) return { text: HELP };
  const roleArg = optStr(o.role) || 'all';
  let roles;
  if (roleArg === 'all') roles = ROLES.slice();
  else if (ROLES.includes(roleArg)) roles = [roleArg];
  else fail('INVALID_ROLE', '--role must be cetus, vela, or all');
  const homes = {};
  if (optStr(o.home)) {
    if (roles.length !== 1) fail('INVALID_ARGUMENT', '--home is allowed with a single --role; use --home-cetus/--home-vela for both');
    homes[roles[0]] = path.resolve(optStr(o.home));
  }
  if (optStr(o['home-cetus'])) homes.cetus = path.resolve(optStr(o['home-cetus']));
  if (optStr(o['home-vela'])) homes.vela = path.resolve(optStr(o['home-vela']));
  const times = {};
  if (optStr(o['cetus-time'])) times.cetus = optStr(o['cetus-time']);
  if (optStr(o['vela-time'])) times.vela = optStr(o['vela-time']);
  const options = {
    roles, homes, times, dest: optStr(o.dest) ? path.resolve(optStr(o.dest)) : resolveBackupRoot(undefined),
    prefix: optStr(o.prefix) || DEFAULT_TASK_PREFIX, apply: !!o.apply,
  };
  if (action === 'install' || action === 'uninstall' || action === 'status') {
    options.dest = optStr(o.dest) ? path.resolve(optStr(o.dest)) : resolveBackupRoot(undefined);
  }
  return { value: runTaskAction(action, options) };
}

let isMain = false;
try { isMain = !!(process.argv[1] && path.resolve(process.argv[1]).toLowerCase() === __filename.toLowerCase()); } catch { isMain = false; }
if (isMain) {
  try {
    const { value, text } = await cliMain(process.argv.slice(2));
    if (text !== undefined) console.log(text);
    else console.log(JSON.stringify(value, null, 2));
  } catch (err) {
    console.log(JSON.stringify({ ok: false, error: publicError(err) }, null, 2));
    process.exitCode = 1;
  }
}
