// Offline role-isolated intent/lifecycle reliability drill. No real accounts, keys, tasks or network peers.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import crypto from 'node:crypto';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createPaths, ensureDataDirs } from '../core/paths.js';
import { loadDefaultConfig } from '../core/config.js';
import { resolveInstanceContext, readLocalRegistry, setRoleAutostart, getServiceStatus, startService, stopService, restartService, guardInstance, maintenanceEnter, maintenanceExit } from './local-runtime.mjs';
import { readRuntimeIntent, nextIntent, operationMarker, withIntentLock, lockPathFor, intentPathFor, writeRuntimeIntent } from './runtime-intent.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const stamp = Date.now() + '-' + process.pid;
const sandbox = path.join(ROOT, '.tmp', 'runtime-intent-drill-' + stamp);
const registryFile = path.join(sandbox, 'registry.json');
let passed = 0;
const note = (name, detail) => console.log('[INTENT PASS ' + (++passed) + '] ' + name + (detail ? ' — ' + detail : ''));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e?.code === 'EPERM'; } };
async function waitFor(fn, ms = 15000, interval = 150) { const end = Date.now() + ms; let last; while (Date.now() < end) { last = await fn(); if (last) return last; await sleep(interval); } throw new Error('waitFor timeout, last=' + JSON.stringify(last)); }
function freePort() { return new Promise((resolve, reject) => { const s = net.createServer(); s.once('error', reject); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); }); }
function makeConfig(id, name, port, uin) {
  const c = loadDefaultConfig(); c.characterId = id; c.selfName = name;
  c.console = { ...(c.console || {}), host: '127.0.0.1', port, passphrase: '', trustProxy: false, remoteUrl: '', instanceId: id, cookieName: 'sl_sess_' + id, accent: '#3694e0', instancesFile: '' };
  c.model = { ...(c.model || {}), apiKey: '', baseUrl: 'http://127.0.0.1:9/v1', model: 'offline-test-no-call' };
  c.snowluma = { ...(c.snowluma || {}), enabled: false, targetUin: uin, httpToken: '', wsToken: '', httpUrl: 'http://127.0.0.1:9', wsUrl: 'ws://127.0.0.1:9' };
  c.voice = { ...(c.voice || {}), enabled: false, workerUrl: 'http://127.0.0.1:9' };
  c.audio = { ...(c.audio || {}), enabled: false, asr: {}, events: { ...(c.audio?.events || {}), workerUrl: 'http://127.0.0.1:9' } };
  c.ocr = { ...(c.ocr || {}), apiKey: '', apiUrl: 'http://127.0.0.1:9' };
  if (c.town?.bridge) c.town.bridge = { ...c.town.bridge, code: '', pluginLib: '' };
  if (c.tieba) c.tieba = { ...c.tieba, enabled: false, pythonPath: '', browserPath: '' };
  if (c.memory) c.memory = { ...c.memory, remoteMaintenance: null };
  for (const key of ['qq', 'bili', 'qzone', 'town', 'audio', 'voice', 'tieba', 'rss', 'inbox', 'work', 'coordinator', 'friend', 'proactive', 'autonomy', 'mind', 'approvals', 'qqVisuals', 'life', 'images']) { if (c[key] && typeof c[key] === 'object') c[key] = { ...c[key], enabled: false }; else c[key] = false; }
  return c;
}
for (const key of ['STELLAR_LITE_API_KEY', 'DEEPSEEK_API_KEY', 'STELLAR_LITE_PORT', 'STELLAR_LITE_INSTANCE', 'STELLAR_LITE_HOME', 'STELLAR_LITE_REGISTRY', 'STELLAR_LITE_WATCHDOG', 'STELLAR_LITE_WATCHDOG_PID', 'STELLAR_LITE_MANAGED_EPOCH', 'STELLAR_LITE_INTENT_GENERATION']) delete process.env[key];
let c1 = null; let c2 = null; let dummy = null; let blocker = null; const blockerSockets = new Set();
try {
  assert.equal(process.platform, 'win32');
  const [port1, port2] = await Promise.all([freePort(), freePort()]); assert.notEqual(port1, port2);
  fs.mkdirSync(sandbox, { recursive: true }); const d1 = path.join(sandbox, '角色 一'); const d2 = path.join(sandbox, 'role-two');
  for (const d of [d1, d2]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(registryFile, JSON.stringify({ version: 1, instances: [ { id: 'drill-cetus', name: 'Drill-Cetus', home: d1, port: port1, qqUin: '100001', autostart: false }, { id: 'drill-vela', name: 'Drill-Vela', home: d2, port: port2, qqUin: '100002', autostart: false } ] }, null, 2));
  c1 = resolveInstanceContext({ instanceId: 'drill-cetus', registryFile }); c2 = resolveInstanceContext({ instanceId: 'drill-vela', registryFile });
  ensureDataDirs(createPaths(d1)); ensureDataDirs(createPaths(d2));
  fs.writeFileSync(path.join(d1, 'config.json'), JSON.stringify(makeConfig('drill-cetus', 'Drill-Cetus', port1, '100001'))); fs.writeFileSync(path.join(d2, 'config.json'), JSON.stringify(makeConfig('drill-vela', 'Drill-Vela', port2, '100002')));
  const legacyOff = readRuntimeIntent(c1); const legacyOn = readRuntimeIntent(c1, { autostart: true }); assert.equal(legacyOff.valid && legacyOff.missing, true); assert.equal(legacyOff.intent.desired, 'stopped'); assert.equal(legacyOn.intent.desired, 'running'); assert.equal(fs.existsSync(intentPathFor(c1)), false, '读取缺失状态不能偷偷写文件');
  const pure = { instance: { id: 'pure-role', autostart: false }, paths: createPaths(path.join(sandbox, 'pure-home')) }; fs.mkdirSync(pure.paths.stateDir, { recursive: true });
  const p1 = nextIntent(pure, legacyOff.intent, { desired: 'maintenance', resumeDesired: legacyOff.intent.desired, operation: operationMarker('pure') }); assert.equal(readRuntimeIntent(pure).intent.generation, 1); assert.equal(fs.readdirSync(pure.paths.stateDir).filter((x) => x.endsWith('.tmp')).length, 0); assert.equal(p1.resumeDesired, 'stopped');
  await withIntentLock(pure, async () => { assert.equal(fs.existsSync(lockPathFor(pure)), true); }); assert.equal(fs.existsSync(lockPathFor(pure)), false);
  fs.writeFileSync(lockPathFor(pure), JSON.stringify({ pid: 999999, token: 'expired', createdAt: Date.now() - 500000 })); const recovered = await withIntentLock(pure, async (info) => info.recoveredStaleLock, { ttlMs: 1000 }); assert.ok(recovered); assert.equal(fs.existsSync(lockPathFor(pure)), false);
  note('持久 intent 原子写、旧安装策略推导、角色不串、过期锁回收', '缺失仍沿用 autostart；纯临时角色');

  setRoleAutostart('drill-cetus', true, registryFile); c1 = resolveInstanceContext({ instanceId: 'drill-cetus', registryFile });
  const first = await guardInstance(c1); assert.equal(first.action, 'started'); assert.equal(first.running, true); let a1 = first.appPid; let w1 = first.watchdogPid; assert.ok(a1 && w1 && a1 !== w1);
  const i1 = readRuntimeIntent(c1); assert.equal(i1.missing, false); assert.equal(i1.intent.desired, 'running'); assert.equal(i1.intent.generation, 1);
  note('兼容首次缺失状态：autostart 允许的旧角色可由 guard 拉起', 'generation=1');
  const started2 = await startService(c2, { waitMs: 20000 }); assert.equal(started2.running, true); assert.equal(started2.autostartPolicy, false); assert.equal(readLocalRegistry(registryFile).instances[1].autostart, false); assert.equal(readRuntimeIntent(c2).intent.desired, 'running');
  const p2a = started2.appPid; const p2w = started2.watchdogPid; const c2IntentRaw = fs.readFileSync(intentPathFor(c2), 'utf8');
  assert.equal((await guardInstance(c2)).skipped, true); assert.equal((await getServiceStatus(c2)).appPid, p2a);
  note('显式 start 不偷偷开启 autostart；禁自启角色仍在运行', 'c2 policy=false');

  const stopped = await stopService(c1, { timeoutMs: 35000 }); assert.equal(stopped.alreadyStopped, false); assert.equal(stopped.desiredState, 'stopped');
  let s = await getServiceStatus(c1); assert.equal(s.processes.length, 0); assert.equal(s.desiredState, 'stopped'); assert.equal(s.runtimeIntent.resumeDesired, null); assert.equal(s.incompleteOperation, null); assert.equal(fs.existsSync(path.join(c1.paths.stateDir, 'stop-service.flag')), false); const genStopped = s.runtimeIntent.generation;
  for (let i = 0; i < 3; i += 1) { const raw = execFileSync(process.execPath, ['--no-warnings', path.join(ROOT, 'scripts', 'service-ctl.mjs'), 'guard', '--instance', 'drill-cetus', '--registry', registryFile], { encoding: 'utf8', timeout: 15000 }); const r = JSON.parse(raw); assert.equal(r.ok, true); assert.equal(r.skipped, true); assert.equal(r.reason, 'runtime intent stopped'); assert.equal(r.processes.length, 0); }
  note('stop 先持久化 stopped；三个全新 guard 进程连续三轮均不拉起', 'generation=' + genStopped);
  const again = await startService(c1, { waitMs: 20000 }); assert.equal(again.running, true); assert.ok(again.runtimeIntent.generation > genStopped); a1 = again.appPid; w1 = again.watchdogPid; assert.equal((await startService(c1)).alreadyRunning, true);
  note('显式 start 恰好一套 watchdog/app；再次 start 幂等', 'watchdog=' + w1 + ', app=' + a1);
  process.kill(a1); const crashed = await waitFor(async () => { const st = await getServiceStatus(c1); return st.running && st.appPid && st.appPid !== a1 && st.watchdogPid === w1 ? st : null; }, 20000);
  note('子进程异常退出同代 watchdog 自动恢复', 'old app=' + a1 + ', new app=' + crashed.appPid);
  const aCrash = crashed.appPid; process.kill(aCrash); await sleep(100); const stopDuringBackoff = await stopService(c1, { timeoutMs: 35000 }); assert.equal(stopDuringBackoff.alreadyStopped, false); await sleep(3500); s = await getServiceStatus(c1); assert.equal(s.processes.length, 0); assert.equal(s.desiredState, 'stopped'); assert.equal((await guardInstance(c1)).action, 'none');
  note('崩溃退避期间 stop 后不复活；额外等待超过重试间隔仍唯一零进程', 'stoppedPids including recovering watchdog');

  console.log('[INTENT STAGE] before conflict server'); blocker = net.createServer((sock) => { blockerSockets.add(sock); sock.on('close', () => blockerSockets.delete(sock)); sock.resume(); }); await new Promise((resolve) => blocker.listen(port1, '127.0.0.1', resolve)); console.log('[INTENT STAGE] conflict server listening');
  await assert.rejects(() => startService(c1, { waitMs: 5000 }), (e) => e.code === 'PORT_CONFLICT'); s = await getServiceStatus(c1); assert.equal(s.desiredState, 'stopped'); assert.equal(s.processes.length, 0);
  console.log('[INTENT STAGE] PORT_CONFLICT assertion passed'); for (const sock of blockerSockets) sock.destroy(); await new Promise((resolve, reject) => blocker.close((e) => e ? reject(e) : resolve())); blocker = null; console.log('[INTENT STAGE] conflict server closed');
  note('其他程序占用端口安全拒绝，不杀占用者、不写 running 意图', 'PORT_CONFLICT');
  console.log('[INTENT STAGE] starting after conflict'); const restartedAgain = await startService(c1, { waitMs: 20000 }); assert.equal(restartedAgain.running, true); const beforeConcurrent = restartedAgain.appPid; console.log('[INTENT STAGE] before concurrent', beforeConcurrent);
  const concurrent = [startService(c1, { waitMs: 25000 }), guardInstance(c1), restartService(c1, { waitMs: 25000, timeoutMs: 35000 }), startService(c1, { waitMs: 25000 })]; const results = await Promise.allSettled(concurrent); console.log('[INTENT STAGE] concurrent settled', results.map((r) => r.status + ':' + (r.status === 'rejected' ? r.reason?.code : r.value?.action || r.value?.alreadyRunning))); assert.equal(results.some((r) => r.status === 'rejected'), false, JSON.stringify(results.filter((r) => r.status === 'rejected'))); s = await getServiceStatus(c1); assert.equal(s.running, true); assert.equal(s.processes.filter((p) => p.kind === 'app').length, 1); assert.equal(s.processes.filter((p) => p.kind === 'watchdog').length, 1); assert.equal(s.managedByWatchdog, true); assert.notEqual(s.appPid, beforeConcurrent);
  note('并发 start/guard/restart 全部串行成功，仍恰好一 watchdog 一 app', 'app=' + s.appPid + ', watchdog=' + s.watchdogPid);

  assert.equal(readLocalRegistry(registryFile).instances[0].autostart, true); const mA = await maintenanceEnter(c1, { timeoutMs: 35000 }); assert.equal(mA.alreadyInMaintenance, false); assert.equal(mA.resumeDesired, 'running'); assert.equal(mA.desiredState, 'maintenance'); assert.equal(mA.processes.length, 0); const mGen = mA.runtimeIntent.generation;
  assert.equal((await guardInstance(c1)).action, 'none'); await assert.rejects(() => startService(c1), (e) => e.code === 'MAINTENANCE_ACTIVE'); await assert.rejects(() => restartService(c1), (e) => e.code === 'MAINTENANCE_ACTIVE');
  const mA2 = await maintenanceEnter(c1); assert.equal(mA2.alreadyInMaintenance, true); assert.equal(mA2.resumeDesired, 'running'); assert.equal(mA2.runtimeIntent.generation, mGen); assert.equal((await getServiceStatus(c1)).processes.length, 0); assert.equal(readLocalRegistry(registryFile).instances[0].autostart, true);
  const exited = await maintenanceExit(c1, { waitMs: 20000 }); assert.equal(exited.alreadyOutOfMaintenance, false); assert.equal(exited.restoredState, 'running'); assert.equal(exited.running, true); assert.equal((await getServiceStatus(c1)).desiredState, 'running'); assert.equal(readLocalRegistry(registryFile).instances[0].autostart, true);
  note('维护前运行：先阻止再排空，重复进入不覆盖 resume，start/restart 被拒，exit 恢复运行不改策略', 'resume=running');
  await stopService(c1, { timeoutMs: 35000 }); const beforeMaintenanceStop = readRuntimeIntent(c1).intent.generation; const mB = await maintenanceEnter(c1); assert.equal(mB.alreadyInMaintenance, false); assert.equal(mB.resumeDesired, 'stopped'); assert.equal(mB.desiredState, 'maintenance'); assert.equal(mB.processes.length, 0); assert.equal((await maintenanceEnter(c1)).resumeDesired, 'stopped'); assert.equal((await getServiceStatus(c1)).processes.length, 0); const exB = await maintenanceExit(c1); assert.equal(exB.restoredState, 'stopped'); assert.equal(exB.running, false); assert.equal(exB.desiredState, 'stopped'); assert.equal(exB.processes.length, 0); assert.ok(exB.runtimeIntent.generation > beforeMaintenanceStop);
  assert.equal((await guardInstance(c1)).action, 'none'); note('维护前已手动停止：exit 仍 stopped，不隐式启动', 'resume=stopped');

  fs.writeFileSync(intentPathFor(c1), '{ not-json'); s = await getServiceStatus(c1); assert.equal(s.intentValid, false); assert.match(s.intentError, /INTENT|Syntax|JSON/i); const gBad = await guardInstance(c1); assert.equal(gBad.ok, false); assert.equal(gBad.action, 'blocked'); assert.equal(gBad.processes.length, 0);
  const recoveredManual = await startService(c1, { waitMs: 20000 }); assert.equal(recoveredManual.running, true); assert.equal(recoveredManual.intentValid, true); assert.equal(readRuntimeIntent(c1).intent.role, 'drill-cetus');
  note('损坏 intent 状态可读报错，guard 禁止自动拉起；只有显式 start 可覆盖恢复', 'no auto-start');
  await stopService(c1, { timeoutMs: 35000 }); fs.writeFileSync(intentPathFor(c1), JSON.stringify({ version: 1, role: 'drill-vela', desired: 'running', resumeDesired: null, generation: 9, updatedAt: Date.now(), operation: null, lastFailure: null })); assert.equal((await getServiceStatus(c1)).intentValid, false); assert.equal((await guardInstance(c1)).action, 'blocked'); assert.equal((await getServiceStatus(c1)).processes.length, 0); assert.equal((await startService(c1, { waitMs: 20000 })).running, true);
  note('错误角色 intent 不串进另一实例；guard 阻止、显式 start 恢复', 'INTENT_ROLE_MISMATCH');
  setRoleAutostart('drill-cetus', false, registryFile); c1 = resolveInstanceContext({ instanceId: 'drill-cetus', registryFile }); assert.equal((await guardInstance(c1)).skipped, true); assert.equal((await startService(c1)).alreadyRunning, true); await stopService(c1, { timeoutMs: 35000 }); assert.equal((await guardInstance(c1)).action, undefined);
  note('运行中禁自启不杀当前实例；停止后 guard 尊重禁自启；手动 start 仍不改策略', 'policy=false');

  // Re-enable autostart policy only for this isolated role; persisted stopped must still beat it.
  setRoleAutostart('drill-cetus', true, registryFile); c1 = resolveInstanceContext({ instanceId: 'drill-cetus', registryFile }); assert.equal((await guardInstance(c1)).action, 'none');
  dummy = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)', path.join(ROOT, 'scripts', 'keepalive-watchdog.mjs'), '--instance', 'drill-cetus', '--home', d1, '--registry', registryFile], { windowsHide: true, stdio: 'ignore' });
  const dummySeen = await waitFor(async () => { const st = await getServiceStatus(c1); return st.processes.some((p) => p.pid === dummy.pid && p.kind === 'watchdog') ? st : null; }, 8000); assert.ok(dummySeen); await assert.rejects(() => stopService(c1, { timeoutMs: 1 }), (e) => e.code === 'STOP_TIMEOUT' && e.message.includes(String(dummy.pid)));
  s = await getServiceStatus(c1); assert.equal(s.desiredState, 'stopped'); assert.equal(s.recentFailure.code, 'STOP_TIMEOUT'); assert.equal(s.incompleteOperation.kind, 'stop'); assert.equal(s.processes.some((p) => p.pid === dummy.pid), true); assert.equal((await guardInstance(c1)).action, 'none');
  note('排空超时只报告存活 PID、不强杀；stopped 与失败/未完成操作离线可读，guard 不拉起', 'injected unresponsive temp watchdog only');
  dummy.kill(); await waitFor(() => !alive(dummy.pid), 5000); dummy = null; s = await getServiceStatus(c1); assert.equal(s.processes.length, 0); assert.equal(s.incompleteOperation.kind, 'stop');
  const healed = await startService(c1, { waitMs: 20000 }); assert.equal(healed.running, true); assert.equal(healed.incompleteOperation, null); assert.equal(healed.recentFailure.code, 'STOP_TIMEOUT'); assert.equal((await getServiceStatus(c2)).appPid, p2a); assert.equal((await getServiceStatus(c2)).watchdogPid, p2w); assert.equal(fs.readFileSync(intentPathFor(c2), 'utf8'), c2IntentRaw);
  note('显式恢复清掉未完成操作并保留最近失败记录；c2 PID/意图文件哈希全程未变', 'role independent');
  await stopService(c1, { timeoutMs: 35000 }); await stopService(c2, { timeoutMs: 35000 }); s = await getServiceStatus(c1); const s2 = await getServiceStatus(c2); assert.equal(s.processes.length + s2.processes.length, 0); assert.equal(s.desiredState, 'stopped'); assert.equal(s2.desiredState, 'stopped');
  note('最终两角色清零且持久 stopped，不借泛杀', 'cleanup via API');
  console.log('RUNTIME_INTENT_TESTS_PASSED=' + passed);
} finally {
  if (dummy) { try { dummy.kill(); } catch {} }
  if (blocker) { try { for (const sock of blockerSockets) sock.destroy(); await new Promise((r) => blocker.close(() => r())); } catch {} }
  for (const ctx of [c1, c2]) { if (!ctx) continue; try { const r = await stopService(ctx, { timeoutMs: 35000 }); if (!r.alreadyStopped) console.log('[intent cleanup] stopped ' + ctx.instance.id); } catch (e) { console.error('[intent cleanup] ' + (e?.message || e)); } }
  if (fs.existsSync(sandbox)) { const resolved = path.resolve(sandbox); const allowed = path.resolve(ROOT, '.tmp'); if (resolved.startsWith(allowed + path.sep) && path.basename(resolved).startsWith('runtime-intent-drill-')) fs.rmSync(resolved, { recursive: true, force: true }); else console.error('refused cleanup ' + resolved); }
}