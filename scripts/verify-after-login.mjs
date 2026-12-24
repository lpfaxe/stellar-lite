#!/usr/bin/env node
// Strictly read-only post-logon diagnostics. Never starts, stops, restarts, signals or configures a role/worker/task.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createPaths, LITE_ROOT } from '../core/paths.js';
import { readRuntimeIntent } from './runtime-intent.mjs';
import { isManagedInstanceProcess } from './local-runtime.mjs';
import { trustedPowerShellEnv } from './local-backup.mjs';
import { normalizeQqVerification } from '../core/health/qq-login-evidence.js';
export const ROLE_TASKS = ['StellarLite-Cetus-Guard','StellarLite-Vela-Guard','StellarLite-Local-Workers','StellarLite-Runtime-Autostart','StellarLite-Tunnel-Guard','StellarLite-LocalBackup-Cetus','StellarLite-LocalBackup-Vela'];
const ISO = (d) => d instanceof Date && Number.isFinite(d.getTime()) ? d.toISOString() : null;
function runRead(cmd, args, env, timeout = 20000) { const r = spawnSync(cmd, args, { env, encoding: 'utf8', timeout, windowsHide: true, maxBuffer: 8*1024*1024 }); if (r.error || r.status !== 0) throw new Error('read-only host query failed: ' + (r.error?.code || ('exit ' + r.status))); return String(r.stdout || '').trim(); }
function psJson(script) { const t = trustedPowerShellEnv(process.env); const out = runRead(t.exe, ['-NoLogo','-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-Command', script], t.env, 90000); return JSON.parse(out || 'null'); }
export function evaluateRoleEvidence(input, nowMs = Date.now()) {
  const p = []; const role = input.role; let qqVerification = null;
  if (!input.intent.valid) p.push('invalid runtime intent: ' + input.intent.error);
  const desired = input.intent.valid ? input.intent.intent.desired : 'unknown';
  const apps = input.processes.filter((x) => x.kind === 'app'); const dogs = input.processes.filter((x) => x.kind === 'watchdog');
  const ownerOk = apps.length === 1 && dogs.length === 1 && apps[0].ppid === dogs[0].pid;
  const actual = apps.length === 0 && dogs.length === 0 ? 'stopped' : (ownerOk && input.meta.ok ? 'running' : 'degraded');
  const check = (name, ok, detail) => p.push({ name, ok: Boolean(ok), detail });
  if (desired === 'running') {
    check('role running with one managed app owned by its watchdog', actual === 'running', actual + ' apps=' + apps.length + ' watchdogs=' + dogs.length + ' parentOwned=' + ownerOk);
    for (const l of input.listeners) check('role port has exactly one loopback listener owned by app', l.use.length === 1 && l.use[0].address === '127.0.0.1' && l.use[0].pid === apps[0]?.pid, JSON.stringify(l.use));
    if (input.meta.qq) {
      const qqEvidence = input.meta.qq;
      const qqEnabled = qqEvidence.enabled !== false;
      const wantMasked = String(input.qqUin || '').slice(0,4) + '***' + String(input.qqUin || '').slice(-3);
      // The mask comes from configuration; it proves only which account is requested, never current health.
      check('QQ identity matches registry', qqEvidence.targetUinMasked === wantMasked, qqEvidence.targetUinMasked === wantMasked ? 'masked identity matches' : 'mask mismatch');
      if (!qqEnabled) {
        qqVerification = { state: 'disabled', skipReason: 'qq_disabled', loginVerified: false, wsIdentityVerified: false, wsConnected: false, heartbeatFresh: false, stale: false };
        check('QQ verification skipped (qq_disabled)', qqVerification.state === 'disabled' && qqVerification.skipReason === 'qq_disabled', 'state=' + qqVerification.state + ' skipReason=' + qqVerification.skipReason);
      } else {
        qqVerification = normalizeQqVerification(qqEvidence.verification);
        check('QQ login verified against registered account', qqVerification.loginVerified === true, 'loginVerified=' + qqVerification.loginVerified + ' state=' + qqVerification.state);
        check('QQ WebSocket identity observed from inbound frame matches registered account', qqVerification.wsIdentityVerified === true, 'wsIdentityVerified=' + qqVerification.wsIdentityVerified + ' state=' + qqVerification.state);
        check('QQ heartbeat/WebSocket verified fresh and connected', qqEvidence.wsConnected === true && qqVerification.state === 'online' && qqVerification.wsConnected === true && qqVerification.heartbeatFresh === true && qqVerification.stale === false, 'state=' + qqVerification.state + ' wsConnected=' + qqVerification.wsConnected + ' heartbeatFresh=' + qqVerification.heartbeatFresh + ' stale=' + qqVerification.stale);
      }
    }
  } else if (desired === 'stopped' || desired === 'maintenance') {
    check('stopped/maintenance intent respected by self-check (no automatic start)', input.processes.length === 0, actual + ' processes=' + input.processes.length);
    check('no role listener while stopped/maintenance', input.listeners.every((l) => l.use.length === 0), JSON.stringify(input.listeners.map((l) => l.use)));
  } else check('runtime intent readable', false, 'invalid or unknown desired state');
  return { role, desired, actual, runtimeIntentValid: input.intent.valid, valid: p.every((x) => x.ok), problems: p.filter((x) => !x.ok), checks: p, appPid: apps[0]?.pid || null, watchdogPid: dogs[0]?.pid || null, appStartedAt: input.startTimes?.[String(apps[0]?.pid)] || null, watchdogStartedAt: input.startTimes?.[String(dogs[0]?.pid)] || null, identity: input.meta.ok ? { id: input.meta.id, selfName: input.meta.selfName, port: input.meta.port } : null, qq: input.meta.qq || null, qqVerification, ports: input.listeners, generation: desired === 'running' ? input.intent.intent.generation : null };
}
export const GUARD_RECENT_MS = 10 * 60 * 1000;
function taskTimeMs(value) { if (value === null || value === undefined || value === '') return null; const ms = value instanceof Date ? value.getTime() : Date.parse(String(value)); return Number.isFinite(ms) ? ms : null; }
function taskEnabled(task) { if (task.installed !== true) return false; const s = String(task.state || '').toLowerCase(); return !['absent', 'disabled', 'unknown', ''].includes(s); }

// Policy-only evaluation: never calls Task Scheduler mutators, services, or role controls.
// Guards are expected only when that role opted into autostart; workers follow their opt-in
// marker. Backups are always expected, and a not-yet-due daily backup is not an alarm.
export function evaluateTaskPolicies({ tasks = [], bootTime = null, nowMs = Date.now(), expectations = {} } = {}) {
  const now = Number(nowMs); const bootMs = taskTimeMs(bootTime);
  const expected = { cetusGuard: expectations.cetusGuard !== false, velaGuard: expectations.velaGuard !== false, workersGuard: expectations.workersGuard !== false, runtimeAutostart: expectations.runtimeAutostart !== false };
  const specs = [
    { name: 'StellarLite-Cetus-Guard', kind: 'guard', expected: expected.cetusGuard },
    { name: 'StellarLite-Vela-Guard', kind: 'guard', expected: expected.velaGuard },
    { name: 'StellarLite-Local-Workers', kind: 'guard', expected: expected.workersGuard },
    { name: 'StellarLite-Runtime-Autostart', kind: 'runtime', expected: expected.runtimeAutostart },
    { name: 'StellarLite-Tunnel-Guard', kind: 'tunnel', expected: false },
    { name: 'StellarLite-LocalBackup-Cetus', kind: 'backup', expected: true },
    { name: 'StellarLite-LocalBackup-Vela', kind: 'backup', expected: true },
  ];
  const source = Array.isArray(tasks) ? tasks : [];
  const byName = new Map(source.filter((t) => t && t.name).map((t) => [t.name, t]));
  const out = []; const problems = []; const seen = new Set();
  for (const spec of specs) {
    seen.add(spec.name);
    const raw = byName.get(spec.name) || { name: spec.name, installed: false, state: 'Absent', lastRunTime: null, lastTaskResult: null, nextRunTime: null };
    const t = { ...raw }; t.installed = raw.installed === true; t.state = String(raw.state || (t.installed ? 'Unknown' : 'Absent'));
    const enabled = taskEnabled(t);
    const lastMs = taskTimeMs(raw.lastRunTime); const nextMs = taskTimeMs(raw.nextRunTime);
    const hasLast = raw.lastRunTime !== null && raw.lastRunTime !== undefined && raw.lastRunTime !== '';
    const result = (raw.lastTaskResult === null || raw.lastTaskResult === undefined || raw.lastTaskResult === '') ? null : Number(raw.lastTaskResult);
    const ranAfterBoot = lastMs !== null && bootMs !== null && lastMs >= bootMs;
    const taskProblems = []; const add = (message) => taskProblems.push('task ' + spec.name + ': ' + message);
    if (spec.kind === 'tunnel') {
      if (enabled) add('retired tunnel guard must remain Disabled or Absent (state=' + t.state + ')');
    } else if (spec.kind === 'backup') {
      if (!enabled) add('expected enabled daily backup but state=' + (t.installed ? t.state : 'Absent'));
      else {
        if (hasLast && lastMs === null) add('lastRunTime is invalid');
        if (hasLast && result !== 0) add('last task result is not 0 (' + result + ')');
        if (!ranAfterBoot && (nextMs === null || nextMs <= now)) add('enabled but overdue/never ran since boot and nextRunTime is not in the future (nextRunTime=' + raw.nextRunTime + ')');
      }
    } else if (spec.expected) {
      if (!enabled) add('expected enabled by policy but state=' + (t.installed ? t.state : 'Absent') + '; lastTaskResult=' + result);
      else if (!ranAfterBoot) add('enabled but has not run since this boot (lastRunTime=' + raw.lastRunTime + ')');
      else {
        if (result !== 0) add('last task result is not 0 (' + result + ')');
        if (spec.kind === 'guard') { const age = now - lastMs; if (!(age >= 0 && age <= GUARD_RECENT_MS)) add('last run is not recent (ageMs=' + age + ', maxAgeMs=' + GUARD_RECENT_MS + ')'); }
      }
    } else if (enabled) add('unexpectedly enabled when policy expects it inactive (state=' + t.state + ')');
    const enriched = { ...t, installed: t.installed, state: t.state, ranAfterBoot, expectedEnabled: spec.expected, policy: spec.kind, problems: taskProblems };
    out.push(enriched); for (const message of taskProblems) problems.push(message);
  }
  for (const raw of source) { if (!raw || !raw.name || seen.has(raw.name)) continue; const lastMs = taskTimeMs(raw.lastRunTime); out.push({ ...raw, expectedEnabled: null, policy: 'unmanaged', ranAfterBoot: lastMs !== null && bootMs !== null && lastMs >= bootMs, problems: [] }); }
  return { tasks: out, problems, ok: problems.length === 0, naturalLogonVerified: false, expectations: expected, guardRecentMs: GUARD_RECENT_MS };
}

export async function collectReadOnlyEvidence() {
  const now = new Date(); const registryFile = path.join(LITE_ROOT, 'local-instances.json'); const registry = JSON.parse(fs.readFileSync(registryFile, 'utf8'));
  const host = psJson("$ErrorActionPreference='Stop'; $os=Get-CimInstance Win32_OperatingSystem; $rows=@(); foreach($n in @("+ROLE_TASKS.map((x)=>"'"+x+"'").join(',')+")){ $t=Get-ScheduledTask -TaskName $n -ErrorAction SilentlyContinue; $o=[ordered]@{name=$n;installed=$false;state='Absent';lastRunTime=$null;lastTaskResult=$null;nextRunTime=$null}; if($t){$i=Get-ScheduledTaskInfo -TaskName $n; $o.installed=$true; $o.state=[string]$t.State; if($i.LastRunTime -and $i.LastRunTime.Year -gt 2000){$o.lastRunTime=$i.LastRunTime.ToUniversalTime().ToString('o')}; $o.lastTaskResult=$i.LastTaskResult; if($i.NextRunTime -and $i.NextRunTime.Year -gt 2000){$o.nextRunTime=$i.NextRunTime.ToUniversalTime().ToString('o')}}; $rows+=[pscustomobject]$o }; [pscustomobject]@{bootTime=$os.LastBootUpTime.ToUniversalTime().ToString('o');tasks=$rows}|ConvertTo-Json -Depth 5 -Compress");
  const ps = trustedPowerShellEnv(process.env); const procOut = runRead(ps.exe, ['-NoLogo','-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-Command', "[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false); Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Select-Object ProcessId,ParentProcessId,CommandLine | ConvertTo-Json -Compress"], ps.env);
  const parsed = procOut ? JSON.parse(procOut) : []; const nodes = (Array.isArray(parsed) ? parsed : [parsed]).map((x) => ({ pid: Number(x.ProcessId), ppid: Number(x.ParentProcessId), cmd: String(x.CommandLine || '') }));
  const net = runRead(path.join(process.env.SystemRoot || 'C:\\Windows','System32','netstat.exe'), ['-ano','-p','tcp'], process.env).split(/\r?\n/); const listeners = []; for (const line of net) { const m = line.match(/^\s*TCP\s+(\S+)\s+\S+\s+LISTENING\s+(\d+)\s*$/i); if (!m) continue; const i=m[1].lastIndexOf(':'); if(i<1) continue; listeners.push({address:m[1].slice(0,i).replace(/^\[|\]$/g,''), port:Number(m[1].slice(i+1)), pid:Number(m[2])}); }
  const roles = []; const allPids = new Set();
  for (const row of registry.instances) {
    const ctx = { instance: row, paths: createPaths(row.home), registryFile, root: LITE_ROOT };
    const intent = readRuntimeIntent(ctx, { autostart: Boolean(row.autostart) });
    const processes = nodes.filter((p) => ['watchdog','app'].some((kind) => isManagedInstanceProcess(p.cmd, { root: LITE_ROOT, instanceId: row.id, home: ctx.paths.dataDir, kind }))).map((p) => ({ ...p, kind: isManagedInstanceProcess(p.cmd,{root:LITE_ROOT,instanceId:row.id,home:ctx.paths.dataDir,kind:'watchdog'}) ? 'watchdog' : 'app' }));
    for (const p of processes) allPids.add(p.pid);
    let meta = { ok:false, qq:null }; try { const res = await fetch('http://127.0.0.1:' + row.port + '/api/instance-meta', { signal: AbortSignal.timeout(8000), cache:'no-store' }); if (res.ok) { const j = await res.json(); meta = { ...j, ok: j.ok === true && j.id === row.id && j.characterId === row.id && j.selfName === row.name && Number(j.port) === Number(row.port) }; } } catch {}
    const pListeners = [3400,3410].includes(row.port) ? [ { port: row.port, use: listeners.filter((x) => x.port === row.port && (x.pid !== undefined)) } ] : [{ port: row.port, use: listeners.filter((x)=>x.port===row.port) }];
    roles.push({ row, ctx, intent, processes, meta, listeners: pListeners });
  }
  const workerPorts = [8791,8792]; const workers = []; for (const port of workerPorts) { let health=null; try { const r=await fetch('http://127.0.0.1:'+port+'/health',{signal:AbortSignal.timeout(2500)}); if(r.ok) health=await r.json(); } catch {} const ls=listeners.filter((x)=>x.port===port); if(ls.length) for(const x of ls) allPids.add(x.pid); workers.push({port,healthy:Boolean(health&&health.ok===true),service:health?.service||null,version:health?.version||null,provider:health?.provider||null,rvcConfigured:health?.rvcConfigured??null,rvcRunning:health?.rvc?.running??null,listeners:ls}); }
  let startTimes = {}; if (allPids.size) { try { const ids=[...allPids].filter((n)=>Number.isInteger(n)&&n>0).join(','); const st=psJson("$ErrorActionPreference='Stop'; $o=@(); foreach($i in @("+ids+")){ $p=Get-Process -Id $i -ErrorAction SilentlyContinue; if($p){$o+=[pscustomobject]@{pid=$p.Id;startTime=$p.StartTime.ToUniversalTime().ToString('o')}} }; ConvertTo-Json -InputObject @($o) -Compress"); startTimes=Object.fromEntries((Array.isArray(st)?st.flat(5):st?[st]:[]).filter((x)=>x&&x.pid).map((x)=>[String(x.pid),x.startTime])); } catch {} }
  const roleReports = roles.map((r) => evaluateRoleEvidence({ role:r.row.id, qqUin:r.row.qqUin, processes:r.processes, intent:r.intent, meta:r.meta, listeners:r.listeners, startTimes }, now.getTime()));
  const bootTime = host.bootTime;
  const rawTasks = (Array.isArray(host.tasks) ? host.tasks : [host.tasks]).filter(Boolean);
  const instanceRows = Array.isArray(registry.instances) ? registry.instances : [];
  const autostartByRole = Object.fromEntries(instanceRows.map((r) => [String(r.id || '').toLowerCase(), r.autostart === true]));
  const workersExpected = fs.existsSync(path.join(LITE_ROOT, 'data', 'state', 'enable-workers'));
  const taskPolicy = evaluateTaskPolicies({
    tasks: rawTasks, bootTime, nowMs: now.getTime(),
    expectations: {
      cetusGuard: autostartByRole.cetus === true, velaGuard: autostartByRole.vela === true,
      workersGuard: workersExpected, runtimeAutostart: instanceRows.some((r) => r.autostart === true),
    },
  });
  const tasks = taskPolicy.tasks;
  const currentProblems = [];
  for (const r of roleReports) for (const p of r.problems) currentProblems.push(r.role + ': ' + p.name + ' (' + p.detail + ')');
  for (const w of workers) if (workersExpected && !w.healthy) currentProblems.push('worker ' + w.port + ': health not ok');
  const currentHealth = { ok: currentProblems.length === 0, problems: currentProblems };
  const autostartVerification = { ok: taskPolicy.ok, problems: taskPolicy.problems, naturalLogonVerified: false, guardRecentMs: taskPolicy.guardRecentMs };
  const problems = [...currentProblems, ...taskPolicy.problems];
  return {
    command: 'verify:after-login', readOnly: true, naturalLogonVerified: false,
    note: 'Read-only evidence only. currentHealth covers current process/listener/QQ evidence. autostartVerification covers scheduled-task enablement and post-boot executions; it is policy evidence, not proof of a natural Windows logon. naturalLogonVerified stays false until real logon and process-start correlation evidence exists. No role, worker or task was started or changed.',
    checkedAt: now.toISOString(), bootTime, currentHealth, autostartVerification, roles: roleReports, workers, tasks, problems, ok: problems.length === 0,
  };
}
function printText(r) {
  console.log('Stellar Lite post-logon read-only self-check');
  console.log('checkedAt=' + r.checkedAt + ' bootTime=' + r.bootTime + ' naturalLogonVerified=' + r.naturalLogonVerified);
  console.log('CURRENT HEALTH (current process/listener/QQ evidence; no service actions): ' + (r.currentHealth?.ok ? 'OK' : 'ATTENTION') + ' problems=' + (r.currentHealth?.problems?.length || 0));
  for (const role of r.roles) {
    const q = role.qqVerification;
    console.log(role.role + ': desired=' + role.desired + ' actual=' + role.actual + ' appPid=' + role.appPid + ' watchdogPid=' + role.watchdogPid + ' appStartedAt=' + role.appStartedAt + ' heartbeat=' + role.qq?.wsConnected + ' qqState=' + (q?.state || 'n/a') + ' loginVerified=' + q?.loginVerified + ' wsIdentityVerified=' + q?.wsIdentityVerified + ' heartbeatFresh=' + q?.heartbeatFresh + ' stale=' + q?.stale + ' generation=' + role.generation + ' valid=' + role.valid);
    for (const p of role.problems) console.log('  PROBLEM: ' + p.name + ' (' + p.detail + ')');
  }
  for (const p of r.currentHealth?.problems || []) if (p.startsWith('worker ')) console.log('  CURRENT PROBLEM: ' + p); // role details were printed above with their checks
  for (const w of r.workers) console.log('worker ' + w.service + ':' + w.port + ' healthy=' + w.healthy + ' rvcConfigured=' + w.rvcConfigured + ' listeners=' + JSON.stringify(w.listeners));
  console.log('AUTOSTART VERIFICATION (scheduled-task policy + post-boot execution evidence, not natural-logon proof): ' + (r.autostartVerification?.ok ? 'OK' : 'ATTENTION') + ' problems=' + (r.autostartVerification?.problems?.length || 0) + ' naturalLogonVerified=' + r.autostartVerification?.naturalLogonVerified);
  for (const t of r.tasks) console.log('task ' + t.name + ' policy=' + t.policy + ' expectedEnabled=' + t.expectedEnabled + ' installed=' + t.installed + ' state=' + t.state + ' lastRunTime=' + t.lastRunTime + ' ranAfterBoot=' + t.ranAfterBoot + ' lastTaskResult=' + t.lastTaskResult + ' nextRunTime=' + t.nextRunTime + ' problems=' + (t.problems?.length || 0));
  for (const p of r.autostartVerification?.problems || []) console.log('  AUTOSTART PROBLEM: ' + p);
  console.log('RESULT ' + (r.ok ? 'OK' : 'ATTENTION') + ' problems=' + r.problems.length);
}
const isMain = process.argv[1] && path.resolve(process.argv[1]).toLowerCase() === path.resolve(fileURLToPath(import.meta.url)).toLowerCase();
if (isMain) { try { const r=await collectReadOnlyEvidence(); if(process.argv.includes('--json')) console.log(JSON.stringify(r,null,2)); else printText(r); process.exitCode=r.ok?0:1; } catch(e){ console.error('read-only check failed: '+String(e?.message||e)); process.exitCode=2; } }