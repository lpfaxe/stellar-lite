// Offline, role-isolated lifecycle drill. This test never registers a scheduled task.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import { createPaths, ensureDataDirs } from '../core/paths.js';
import { loadDefaultConfig } from '../core/config.js';
import {
  resolveInstanceContext, validateInstanceConfig, isManagedInstanceProcess, isConsoleUp, probeInstance,
  readLocalRegistry, setRoleAutostart, getServiceStatus, startService, stopService, restartService, guardInstance,
} from './local-runtime.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const stamp = Date.now() + '-' + process.pid;
const sandbox = path.join(ROOT, '.tmp', 'local-runtime-drill-' + stamp);
const registryFile = path.join(sandbox, 'registry.json');
let passed = 0;
const note = (name, detail) => { console.log('[PASS ' + (++passed) + '] ' + name + (detail ? ' — ' + detail : '')); };

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => { const port = srv.address().port; srv.close(() => resolve(port)); });
  });
}
function makeConfig(id, name, port, uin) {
  const c = loadDefaultConfig();
  c.characterId = id; c.selfName = name;
  c.console = { ...(c.console || {}), host: '127.0.0.1', port, passphrase: '', trustProxy: false, remoteUrl: '', instanceId: id, cookieName: 'sl_sess_' + id, accent: '#3694e0', instancesFile: '' };
  c.model = { ...(c.model || {}), apiKey: '', baseUrl: 'http://127.0.0.1:9/v1', model: 'offline-test-no-call' };
  c.snowluma = { ...(c.snowluma || {}), enabled: false, targetUin: uin, httpToken: '', wsToken: '', httpUrl: 'http://127.0.0.1:9', wsUrl: 'ws://127.0.0.1:9' };
  c.voice = { ...(c.voice || {}), enabled: false, workerUrl: 'http://127.0.0.1:9' };
  c.audio = { ...(c.audio || {}), enabled: false, asr: {}, events: { ...(c.audio?.events || {}), workerUrl: 'http://127.0.0.1:9' } };
  c.ocr = { ...(c.ocr || {}), apiKey: '', apiUrl: 'http://127.0.0.1:9' };
  if (c.town?.bridge) c.town.bridge = { ...c.town.bridge, code: '', pluginLib: '' };
  if (c.tieba) c.tieba = { ...c.tieba, enabled: false, pythonPath: '', browserPath: '' };
  if (c.memory) c.memory = { ...c.memory, remoteMaintenance: null };
  for (const key of ['qq', 'bili', 'qzone', 'town', 'audio', 'voice', 'tieba', 'rss', 'inbox', 'work', 'coordinator', 'friend', 'proactive', 'autonomy', 'mind', 'approvals', 'qqVisuals', 'life', 'images']) {
    if (c[key] && typeof c[key] === 'object') c[key] = { ...c[key], enabled: false }; else c[key] = false;
  }
  return c;
}
function alive(pid) { try { process.kill(pid, 0); return true; } catch (e) { return e?.code === 'EPERM'; } }

for (const key of ['STELLAR_LITE_API_KEY', 'DEEPSEEK_API_KEY', 'STELLAR_ASR_BASE_URL', 'STELLAR_ASR_API_KEY', 'STELLAR_ASR_MODEL', 'STELLAR_AUDIO_EVENTS_URL', 'STELLAR_OCR_API_KEY', 'STELLAR_OCR_PROVIDER', 'STELLAR_LITE_PORT', 'STELLAR_LITE_INSTANCE', 'STELLAR_LITE_HOME', 'STELLAR_LITE_REGISTRY', 'STELLAR_LITE_WATCHDOG', 'STELLAR_LITE_WATCHDOG_PID', 'STELLAR_LITE_MANAGED_EPOCH']) delete process.env[key];

let c1 = null; let c2 = null;
let keep = false;
try {
  assert.equal(process.platform, 'win32', '本地 Windows 实例演练必须在 Windows 上运行');
  const [port1, port2] = await Promise.all([freePort(), freePort()]);
  if (port1 === port2) throw new Error('临时端口碰撞');
  fs.mkdirSync(sandbox, { recursive: true });
  const d1 = path.join(sandbox, 'role-one'); const d2 = path.join(sandbox, 'role-two');
  for (const d of [d1, d2]) fs.mkdirSync(d, { recursive: true });
  const registry = { version: 1, instances: [
    { id: 'drill-cetus', name: 'Drill-Cetus', home: d1, port: port1, qqUin: '100001', autostart: false },
    { id: 'drill-vela', name: 'Drill-Vela', home: d2, port: port2, qqUin: '100002', autostart: false },
  ] };
  fs.writeFileSync(registryFile, JSON.stringify(registry, null, 2) + '\n', 'utf8');
  const reg = readLocalRegistry(registryFile); assert.equal(reg.instances.length, 2);
  c1 = resolveInstanceContext({ instanceId: 'drill-cetus', registryFile });
  c2 = resolveInstanceContext({ instanceId: 'drill-vela', registryFile });
  ensureDataDirs(createPaths(d1)); ensureDataDirs(createPaths(d2));
  fs.writeFileSync(path.join(d1, 'config.json'), JSON.stringify(makeConfig('drill-cetus', 'Drill-Cetus', port1, '100001'), null, 2));
  fs.writeFileSync(path.join(d2, 'config.json'), JSON.stringify(makeConfig('drill-vela', 'Drill-Vela', port2, '100002'), null, 2));
  assert.equal(validateInstanceConfig(c1).id, 'drill-cetus'); assert.equal(validateInstanceConfig(c2).id, 'drill-vela');
  note('隔离配置身份校验', '两个临时数据根 / 两个高端口 / 全部外发关闭');

  const cmd1 = '"C:\\Program Files\\nodejs\\node.exe" "' + path.join(ROOT, 'index.js') + '" --instance drill-cetus --home "' + d1 + '" --registry "' + registryFile + '"';
  assert.equal(isManagedInstanceProcess(cmd1, { instanceId: 'drill-cetus', home: d1, kind: 'app' }), true);
  assert.equal(isManagedInstanceProcess(cmd1, { instanceId: 'drill-vela', home: d2, kind: 'app' }), false, '同代码不能跨角色匹配');
  assert.equal(isManagedInstanceProcess(cmd1, { instanceId: 'drill-cetus', home: d2, kind: 'app' }), false, '同角色错数据根不能匹配');
  assert.equal(isManagedInstanceProcess(cmd1 + ' --forwards 8791', { instanceId: 'drill-cetus', home: d1, kind: 'app' }), true);
  assert.equal(isManagedInstanceProcess(cmd1.replace('index.js', 'keepalive-watchdog.mjs'), { instanceId: 'drill-cetus', home: d1, kind: 'app' }), false);
  assert.equal(isManagedInstanceProcess('node D:\\ExampleWorker\\index.js --instance drill-cetus --home "' + d1 + '"', { instanceId: 'drill-cetus', home: d1, kind: 'app' }), false);
  note('精确命令行归属判定', '角色、绝对数据根、脚本类型及边界均参与');

  const regBroken = JSON.parse(JSON.stringify(registry)); regBroken.instances[1].port = port1; fs.writeFileSync(sandbox + '\\bad-port.json', JSON.stringify(regBroken));
  assert.throws(() => readLocalRegistry(sandbox + '\\bad-port.json'), /REGISTRY_CONFLICT|重复/);
  const regNested = JSON.parse(JSON.stringify(registry)); regNested.instances[1].home = path.join(d1, 'nested'); fs.writeFileSync(sandbox + '\\bad-nested.json', JSON.stringify(regNested));
  assert.throws(() => readLocalRegistry(sandbox + '\\bad-nested.json'), /REGISTRY_CONFLICT|嵌套/);
  note('重复端口与嵌套数据根拒绝', '不猜默认角色，也不共享业务目录');

  const cfgBad = path.join(d2, 'config.bad.json');
  const wrongPort = makeConfig('drill-vela', 'Drill-Vela', port1, '100002'); fs.writeFileSync(cfgBad, JSON.stringify(wrongPort));
  assert.throws(() => validateInstanceConfig(c2, wrongPort), /端口不符/);
  const wrongQq = makeConfig('drill-vela', 'Drill-Vela', port2, '100002'); wrongQq.snowluma.targetUin = '100001'; wrongQq.snowluma.enabled = true;
  assert.throws(() => validateInstanceConfig(c2, wrongQq), /targetUin|QQ/);
  const wrongHost = makeConfig('drill-vela', 'Drill-Vela', port2, '100002'); wrongHost.console.host = '0.0.0.0';
  assert.throws(() => validateInstanceConfig(c2, wrongHost), /127\.0\.0\.1/);
  note('配置串角色/错端口/错账号/公网绑定拒绝', '失败路径明确，不落入默认实例');

  const before1 = await getServiceStatus(c1); const before2 = await getServiceStatus(c2);
  assert.equal(before1.running, false); assert.equal(before1.appPid, null); assert.equal(before1.watchdogPid, null);
  assert.equal(before2.running, false); assert.equal(before2.appPid, null); assert.deepEqual(before1.processes, []);
  note('初始状态只读探测', 'Python/WMI 经 Node 子进程正常识别，临时角色均未运行');
  assert.equal(typeof (await guardInstance(c1)).skipped, 'boolean');
  const g0 = await guardInstance(c1); assert.equal(g0.skipped, true); assert.equal(g0.reason, 'autostart disabled');
  assert.equal((await getServiceStatus(c1)).appPid, null);
  note('guard 尊重每角色自启开关', '禁用角色不启动');
  setRoleAutostart('drill-cetus', true, registryFile);
  c1 = resolveInstanceContext({ instanceId: 'drill-cetus', registryFile });
  const g1 = await guardInstance(c1);
  assert.equal(g1.ensured, true); assert.equal(g1.action, 'started'); assert.equal(g1.running, true); assert.equal(g1.managedByWatchdog, true);
  const p1w = g1.watchdogPid; const p1a = g1.appPid; assert.ok(p1w && p1a && p1w !== p1a);
  note('首角色经 guard 自启', 'watchdog=' + p1w + ', app=' + p1a + ', 地址=' + g1.baseUrl);
  const g1again = await guardInstance(c1); assert.equal(g1again.action, 'none'); assert.equal(g1again.appPid, p1a); assert.equal(g1again.watchdogPid, p1w);
  const again = await startService(c1, { waitMs: 10000 }); assert.equal(again.alreadyRunning, true); assert.equal(again.appPid, p1a);
  const s1 = await getServiceStatus(c1); assert.equal(s1.running, true); assert.equal(s1.identityMatches, true); assert.equal(s1.identity.id, 'drill-cetus'); assert.equal(s1.instanceId, 'drill-cetus');
  assert.equal(s1.home.toLowerCase(), path.resolve(d1).toLowerCase()); assert.equal(s1.watchdogPid, p1w); assert.equal(s1.appPid, p1a);
  assert.equal(await isConsoleUp(s1.baseUrl), true);
  note('重复 start / guard 幂等且 metadata 身份正确', '未产生第二套进程');
  const s2a = await getServiceStatus(c2); assert.equal(s2a.running, false); assert.equal(s2a.appPid, null); assert.equal(s2a.watchdogPid, null); assert.equal(s2a.processes.length, 0);
  assert.equal(alive(p1a), true); assert.equal(alive(p1w), true);
  note('角色二视角看不到角色一进程', '两个实例共享代码但进程/数据根/端口独立');
  setRoleAutostart('drill-vela', true, registryFile);
  c2 = resolveInstanceContext({ instanceId: 'drill-vela', registryFile });
  const g2 = await guardInstance(c2); assert.equal(g2.action, 'started'); assert.equal(g2.running, true); assert.equal(g2.managedByWatchdog, true);
  const p2w = g2.watchdogPid; const p2a = g2.appPid;
  assert.notEqual(p2w, p1w); assert.notEqual(p2a, p1a); assert.equal(g2.identity.id, 'drill-vela'); assert.equal(g2.identity.selfName, 'Drill-Vela');
  const s1b = await getServiceStatus(c1); assert.equal(s1b.appPid, p1a); assert.equal(s1b.watchdogPid, p1w); assert.equal(s1b.running, true);
  note('双实例并存且互相隔离', '角色一 PIDs 未变；角色二 watchdog=' + p2w + ', app=' + p2a);
  const r1 = await restartService(c1, { waitMs: 30000, timeoutMs: 35000 });
  assert.equal(r1.running, true); assert.ok(r1.appPid && r1.appPid !== p1a, '重启应生成新 app PID'); assert.ok(r1.watchdogPid && r1.watchdogPid !== p1w, '重启应生成新 watchdog PID');
  assert.ok(r1.stoppedPids.includes(p1a) && r1.stoppedPids.includes(p1w));
  const s2b = await getServiceStatus(c2); assert.equal(s2b.running, true); assert.equal(s2b.appPid, p2a); assert.equal(s2b.watchdogPid, p2w);
  const p1aNew = r1.appPid; const p1wNew = r1.watchdogPid;
  note('单角色优雅重启不波及另一角色', '旧角色一 PID ' + p1a + '/' + p1w + ' 已退出；新 PID ' + p1aNew + '/' + p1wNew + '；角色二未变');
  const st1 = await stopService(c1, { timeoutMs: 35000 });
  assert.equal(st1.alreadyStopped, false); assert.deepEqual(new Set(st1.stoppedPids), new Set([p1aNew, p1wNew]));
  const s1c = await getServiceStatus(c1); assert.equal(s1c.running, false); assert.equal(s1c.processes.length, 0);
  assert.equal(fs.existsSync(path.join(d1, 'state', 'stop-service.flag')), false);
  const s2c = await getServiceStatus(c2); assert.equal(s2c.running, true, JSON.stringify({probe:s2c.probeDiagnostics,app:s2c.appPid,dog:s2c.watchdogPid,duplicates:s2c.duplicateCount})); assert.equal(s2c.appPid, p2a); assert.equal(s2c.watchdogPid, p2w);
  note('stop 仅排空指定角色并清理自身 flag', '另一角色 PIDs 不变且仍健康');
  assert.equal((await stopService(c1)).alreadyStopped, true);
  const started1again = await startService(c1, { waitMs: 30000 }); assert.equal(started1again.running, true); assert.equal(started1again.managedByWatchdog, true); assert.notEqual(started1again.appPid, p2a);
  note('角色一停止后可独立再启动', '双实例仍各自独立');
  const st2 = await stopService(c2, { timeoutMs: 35000 }); assert.equal(st2.alreadyStopped, false);
  const afterStop2 = await getServiceStatus(c2); assert.equal(afterStop2.processes.length, 0);
  const s1after = await getServiceStatus(c1); assert.equal(s1after.running, true); assert.equal(s1after.appPid, started1again.appPid);
  note('反向停止只影响角色二', '角色一保持运行');
  const stLast = await stopService(c1, { timeoutMs: 35000 }); assert.equal(stLast.alreadyStopped, false);
  const final1 = await getServiceStatus(c1); const final2 = await getServiceStatus(c2);
  assert.equal(final1.processes.length + final2.processes.length, 0);
  assert.equal(fs.existsSync(path.join(d1, 'state', 'stop-service.flag')), false); assert.equal(fs.existsSync(path.join(d2, 'state', 'stop-service.flag')), false);
  assert.equal(alive(p1a), false); assert.equal(alive(p1w), false); assert.equal(alive(p2a), false); assert.equal(alive(p2w), false);
  note('全部优雅停止且无残留', 'watchdog 与 app 均退出；未使用泛杀；未注册系统任务');
  console.log('LOCAL_RUNTIME_TESTS_PASSED=' + passed);
} finally {
  for (const [ctx, label] of [[c1, 'cetus'], [c2, 'vela']]) {
    if (!ctx) continue;
    try { const r = await stopService(ctx, { timeoutMs: 35000 }); if (!r.alreadyStopped) console.log('[cleanup] stopped ' + label + ' pids=' + r.stoppedPids.join(',')); }
    catch (e) { console.error('[cleanup] ' + label + ': ' + (e?.message || e)); }
  }
  if (!keep && fs.existsSync(sandbox)) {
    const resolved = path.resolve(sandbox); const allowed = path.resolve(ROOT, '.tmp');
    if (resolved.startsWith(allowed + path.sep) && path.basename(resolved).startsWith('local-runtime-drill-')) fs.rmSync(resolved, { recursive: true, force: true });
    else console.error('[cleanup] refused unexpected path ' + resolved);
  }
}

// Extended C reliability drill: persistent per-role intent, maintenance, concurrency, fault recovery, and state corruption.
await import('./test-runtime-intent.mjs');
