import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const WORKER_TASK_NAME = 'StellarLite-Local-Workers';
const status = () => {
  let installed = false;
  if (process.platform === 'win32') { try { execFileSync('schtasks.exe', ['/Query', '/TN', WORKER_TASK_NAME], { stdio: 'ignore', timeout: 5000, windowsHide: true }); installed = true; } catch {} }
  return { ok: true, installed, name: WORKER_TASK_NAME, type: 'scheduled-task', role: 'local voice/audio workers only', optInMarker: path.join(ROOT, 'data', 'state', 'enable-workers'), optInMarkerPresent: fs.existsSync(path.join(ROOT, 'data', 'state', 'enable-workers')) };
};
const psQuote = (value) => "'" + String(value).replace(/'/g, "''") + "'";
function runPs(script, timeoutMs = 25000) {
  const encoded = Buffer.from("$ProgressPreference = 'SilentlyContinue'\n" + script, 'utf16le').toString('base64');
  return execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded], { encoding: 'utf8', timeout: timeoutMs, windowsHide: true });
}
export function installWorkerAutostart() {
  if (process.platform !== 'win32') throw new Error('Windows only');
  const vbs = path.join(ROOT, 'scripts', 'worker-guard-hidden.vbs');
  if (!fs.existsSync(vbs)) throw new Error('missing hidden worker launcher');
  const wscript = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'wscript.exe');
  const args = '//B //NoLogo "' + vbs + '"';
  const script = [
    "$ErrorActionPreference = 'Stop'",
    '$name = ' + psQuote(WORKER_TASK_NAME),
    '$action = New-ScheduledTaskAction -Execute ' + psQuote(wscript) + ' -Argument ' + psQuote(args) + ' -WorkingDirectory ' + psQuote(ROOT),
    '$atLogon = New-ScheduledTaskTrigger -AtLogOn -User ("$env:USERDOMAIN\\$env:USERNAME")',
    '$repeat = New-ScheduledTaskTrigger -Once -At ((Get-Date).AddMinutes(1)) -RepetitionInterval (New-TimeSpan -Minutes 1) -RepetitionDuration (New-TimeSpan -Days 3650)',
    '$settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -ExecutionTimeLimit (New-TimeSpan -Minutes 5)',
    '$existing = Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue',
    'if ($existing) { Unregister-ScheduledTask -TaskName $name -Confirm:$false }',
    'Register-ScheduledTask -TaskName $name -Action $action -Trigger @($atLogon,$repeat) -Settings $settings -Description ' + psQuote('Stellar Lite local voice/audio worker guard; never manages SSH tunnels or other services') + ' | Out-Null',
  ].join('\n');
  runPs(script);
  const after = status(); if (!after.installed) throw new Error('worker guard task not found after registration');
  return after;
}
export function uninstallWorkerAutostart() {
  if (process.platform !== 'win32') throw new Error('Windows only');
  runPs(["$t = Get-ScheduledTask -TaskName " + psQuote(WORKER_TASK_NAME) + " -ErrorAction SilentlyContinue", "if ($t) { Unregister-ScheduledTask -TaskName " + psQuote(WORKER_TASK_NAME) + " -Confirm:$false }"].join('\n'), 15000);
  return status();
}
if (process.argv[1] && path.resolve(process.argv[1]).toLowerCase() === path.resolve(fileURLToPath(import.meta.url)).toLowerCase()) {
  try {
    const cmd = process.argv[2] || 'status';
    const out = cmd === 'status' ? status() : cmd === 'install' ? installWorkerAutostart() : cmd === 'uninstall' ? uninstallWorkerAutostart() : (() => { throw new Error('use status|install|uninstall'); })();
    console.log(JSON.stringify(out, null, 2));
  } catch (err) { console.error('[workers-autostart] ' + String(err?.message || err)); process.exitCode = 1; }
}
