import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { evaluateRoleEvidence, evaluateTaskPolicies, GUARD_RECENT_MS } from './verify-after-login.mjs';
import { buildQqLoginVerification, collectQqLoginVerification, normalizeQqVerification } from '../core/health/qq-login-evidence.js';
import { QqWsTrigger } from '../triggers/qq-ws.js';
import { startConsoleServer } from '../console/server.mjs';

// Batch 0B regression harness. Red-before: these verified-health cases are ignored by the old wsConnected-only evaluator.
let passed = 0; const failures = [];
function test(name, fn) { try { fn(); passed += 1; console.log('[PASS] ' + name); } catch (err) { failures.push(name + ': ' + err.message); console.log('[FAIL] ' + name + ' -- ' + err.message); } }
async function testAsync(name, fn) { try { await fn(); passed += 1; console.log('[PASS] ' + name); } catch (err) { failures.push(name + ': ' + err.message); console.log('[FAIL] ' + name + ' -- ' + err.message); } }
const good={valid:true,intent:{desired:'running',generation:2}};
const verifiedQQ = { enabled:true, snowlumaEnabled:true, wsConnected:true, targetUinMasked:'9000***003', verification:{ state:'online', loginVerified:true, wsIdentityVerified:true, wsConnected:true, heartbeatFresh:true, stale:false } };
const base={role:'cetus',qqUin:'900000003',processes:[{pid:10,ppid:1,kind:'watchdog'},{pid:11,ppid:10,kind:'app'}],intent:good,meta:{ok:true,qq:verifiedQQ},listeners:[{port:3400,use:[{address:'127.0.0.1',pid:11}]}],startTimes:{'10':'2026-12-18T01:00:00Z','11':'2026-12-18T01:00:01Z'}};
const withQQ = (qq) => ({...base,meta:{ok:true,qq:{...verifiedQQ,...qq}}});
const withEvidence = (verification, extra={}) => withQQ({ ...extra, verification:{...verifiedQQ.verification,...verification} });

// Original checks remain covered.
test('healthy verified evidence remains valid', () => { const r=evaluateRoleEvidence(base); assert.equal(r.valid,true); assert.equal(r.actual,'running'); assert.equal(r.appStartedAt,'2026-12-18T01:00:01Z'); });
test('stopped intent remains valid', () => { const r=evaluateRoleEvidence({...base,intent:{valid:true,intent:{desired:'stopped',generation:3}},processes:[],meta:{ok:false,qq:null},listeners:[{port:3400,use:[]}]}); assert.equal(r.valid,true); assert.equal(r.actual,'stopped'); });
test('maintenance intent remains valid without processes', () => { const r=evaluateRoleEvidence({...base,intent:{valid:true,intent:{desired:'maintenance',generation:4}},processes:[],meta:{ok:false,qq:null},listeners:[{port:3400,use:[]}]}); assert.equal(r.valid,true); assert.equal(r.actual,'stopped'); });
test('maintenance does not auto-start processes', () => { const r=evaluateRoleEvidence({...base,intent:{valid:true,intent:{desired:'maintenance',generation:4}}}); assert.equal(r.valid,false); assert.ok(r.problems.some((p)=>p.name.includes('no automatic start'))); });
test('stopped intent rejects running processes', () => { const r=evaluateRoleEvidence({...base,intent:{valid:true,intent:{desired:'stopped',generation:3}}}); assert.equal(r.valid,false); assert.equal(r.actual,'running'); });
test('invalid intent is rejected', () => { const r=evaluateRoleEvidence({...base,intent:{valid:false,error:'INTENT_ROLE_MISMATCH'}}); assert.equal(r.valid,false); });
test('disconnected WebSocket is rejected', () => { const r=evaluateRoleEvidence(withQQ({wsConnected:false})); assert.equal(r.valid,false); assert.ok(r.problems.some((p)=>p.name.includes('heartbeat'))); });
test('wrong process parent is rejected', () => { const r=evaluateRoleEvidence({...base,processes:[{pid:10,ppid:1,kind:'watchdog'},{pid:11,ppid:1,kind:'app'}]}); assert.equal(r.valid,false); });

// Batch 0B red-before cases: all have wsConnected=true and the correct masked config, but no verified health.
test('stale WebSocket is not healthy', () => { const r=evaluateRoleEvidence(withEvidence({state:'stale',stale:true})); assert.equal(r.valid,false); });
test('expired heartbeat is not healthy', () => { const r=evaluateRoleEvidence(withEvidence({state:'stale',heartbeatFresh:false,stale:true})); assert.equal(r.valid,false); });
test('missing heartbeat is not healthy', () => { const r=evaluateRoleEvidence(withEvidence({state:'awaiting_heartbeat',heartbeatFresh:false})); assert.equal(r.valid,false); });
test('disconnected verified status is not healthy even if legacy wsConnected lies', () => { const r=evaluateRoleEvidence(withEvidence({state:'disconnected',wsConnected:false})); assert.equal(r.valid,false); });
test('HTTP not logged in is not healthy', () => { const r=evaluateRoleEvidence(withEvidence({state:'not_logged_in',loginVerified:false})); assert.equal(r.valid,false); });
test('actual login/WS identity mismatch is not healthy', () => { const r=evaluateRoleEvidence(withEvidence({state:'identity_mismatch',loginVerified:false,wsIdentityVerified:false})); assert.equal(r.valid,false); });
test('prefilled selfId without observed frame identity is not healthy', () => { const r=evaluateRoleEvidence(withEvidence({state:'awaiting_identity',wsIdentityVerified:false})); assert.equal(r.valid,false); });
test('just-started grace period is pending, not healthy', () => { const r=evaluateRoleEvidence(withEvidence({state:'awaiting_heartbeat',heartbeatFresh:false,stale:false})); assert.equal(r.valid,false); });
test('missing legacy verification evidence is unknown, not healthy', () => { const r=evaluateRoleEvidence({...base,meta:{ok:true,qq:{enabled:true,wsConnected:true,targetUinMasked:'9000***003'}}}); assert.equal(r.valid,false); assert.equal(r.qqVerification?.state,'unknown'); });
test('explicitly disabled QQ is reported as skipped with a reason', () => { const r=evaluateRoleEvidence(withQQ({enabled:false,wsConnected:false,verification:{state:'disabled',skipReason:'qq_disabled',loginVerified:false,wsIdentityVerified:false,wsConnected:false,heartbeatFresh:false,stale:false}})); assert.equal(r.qqVerification?.state,'disabled'); assert.equal(r.qqVerification?.skipReason,'qq_disabled'); assert.equal(r.valid,true); assert.ok(r.checks.some((p)=>p.name.includes('QQ verification skipped'))); });

// ---- Shared server-side evidence builder, collector, and public whitelist ----
const NOW = Date.parse('2026-12-18T12:00:00.000Z');
const TARGET = '900000003';
const freshWs = { connected: true, lastOpenAt: NOW - 20000, lastHeartbeatAt: NOW - 1000, observedSelfId: TARGET, stale: false };
const goodLogin = { ok: true, enabled: true, loggedIn: true, online: true, good: true, uin: TARGET };
const evidence = (overrides = {}) => buildQqLoginVerification({ qqEnabled: true, snowlumaEnabled: true, targetUin: TARGET, wsStatus: freshWs, loginStatus: goodLogin, nowMs: NOW, ...overrides });
test('health builder verifies actual login, observed frame identity and fresh post-open heartbeat', () => { assert.deepEqual(evidence(), { state: 'online', loginVerified: true, wsIdentityVerified: true, wsConnected: true, heartbeatFresh: true, stale: false }); });
test('health builder ignores configured-prefilled selfId and reports pending identity', () => { const v = evidence({ wsStatus: { ...freshWs, selfId: TARGET, observedSelfId: '' } }); assert.equal(v.state, 'awaiting_identity'); assert.equal(v.wsIdentityVerified, false); assert.equal(v.heartbeatFresh, true); });
test('health builder distinguishes expired, missing, pre-open heartbeat, stale and disconnected', () => {
  let v = evidence({ wsStatus: { ...freshWs, lastOpenAt: NOW - 120000, lastHeartbeatAt: NOW - 90001 } }); assert.equal(v.state, 'stale'); assert.equal(v.heartbeatFresh, false); assert.equal(v.stale, true);
  v = evidence({ wsStatus: { ...freshWs, lastOpenAt: NOW - 1000, lastHeartbeatAt: 0 } }); assert.equal(v.state, 'awaiting_heartbeat'); assert.equal(v.heartbeatFresh, false);
  v = evidence({ wsStatus: { ...freshWs, lastOpenAt: NOW - 1000, lastHeartbeatAt: NOW - 5000 } }); assert.equal(v.state, 'awaiting_heartbeat'); assert.equal(v.heartbeatFresh, false);
  v = evidence({ wsStatus: { ...freshWs, stale: true } }); assert.equal(v.state, 'stale'); assert.equal(v.stale, true); assert.equal(v.heartbeatFresh, false);
  v = evidence({ wsStatus: { ...freshWs, connected: false } }); assert.equal(v.state, 'disconnected'); assert.equal(v.wsConnected, false);
});
test('health builder rejects not-logged-in and actual account mismatch even with fresh transport', () => {
  let v = evidence({ loginStatus: { ...goodLogin, loggedIn: false, online: false, good: false } }); assert.equal(v.state, 'not_logged_in'); assert.equal(v.loginVerified, false); assert.equal(v.wsConnected, true);
  v = evidence({ loginStatus: { ...goodLogin, uin: '999999999', loggedIn: false, online: false, good: false } }); assert.equal(v.state, 'identity_mismatch'); assert.equal(v.loginVerified, false);
  v = evidence({ loginStatus: { ...goodLogin, online: false } }); assert.equal(v.loginVerified, false); assert.equal(v.state, 'not_logged_in');
});
test('health builder reports explicit QQ/SnowLuma disabled with skip reason and no health claims', () => {
  let v = evidence({ qqEnabled: false }); assert.equal(v.state, 'disabled'); assert.equal(v.skipReason, 'qq_disabled'); assert.equal(v.wsConnected, false); assert.equal(v.loginVerified, false);
  v = evidence({ snowlumaEnabled: false }); assert.equal(v.state, 'snowluma_disabled'); assert.equal(v.wsIdentityVerified, false);
});
test('public verification normalizer strips raw account, token, history and error fields', () => {
  const raw = { state: 'online', loginVerified: true, wsIdentityVerified: true, wsConnected: true, heartbeatFresh: true, stale: false, uin: TARGET, selfId: TARGET, token: 'secret', nickname: 'secret-name', history: [1, 2], error: 'x', skipReason: 'qq_disabled' };
  const v = normalizeQqVerification(raw); assert.deepEqual(Object.keys(v).sort(), ['heartbeatFresh', 'loginVerified', 'stale', 'state', 'wsConnected', 'wsIdentityVerified']); assert.equal(JSON.stringify(v).includes(TARGET), false); assert.equal(v.skipReason, undefined);
  const d = normalizeQqVerification({ state: 'disabled', skipReason: 'qq_disabled', uin: TARGET }); assert.deepEqual(Object.keys(d).sort(), ['heartbeatFresh', 'loginVerified', 'skipReason', 'stale', 'state', 'wsConnected', 'wsIdentityVerified']);
});
await testAsync('async health collector skips probe when QQ explicitly disabled', async () => { let calls = 0; const v = await collectQqLoginVerification({ qqEnabled: false, checkLogin: async () => { calls += 1; return goodLogin; }, getWsStatus: () => freshWs }); assert.equal(calls, 0); assert.equal(v.state, 'disabled'); assert.equal(v.skipReason, 'qq_disabled'); });
await testAsync('async health collector reuses one read-only login probe result and never sends', async () => { let calls = 0, sends = 0; const onebot = { checkLoginStatus: async () => { calls += 1; return { ...goodLogin, nickname: 'private-nickname', token: 'secret' }; }, sendPrivateMessage: async () => { sends += 1; } }; const v = await collectQqLoginVerification({ qqEnabled: true, snowlumaEnabled: true, targetUin: TARGET, checkLogin: () => onebot.checkLoginStatus(), getWsStatus: () => freshWs, nowMs: NOW }); assert.equal(v.state, 'online'); assert.equal(calls, 1); assert.equal(sends, 0); assert.equal(JSON.stringify(v).includes('secret'), false); });
await testAsync('async health collector fails closed on probe timeout', async () => { let calls = 0; const v = await collectQqLoginVerification({ qqEnabled: true, snowlumaEnabled: true, targetUin: TARGET, checkLogin: () => { calls += 1; return new Promise(() => {}); }, getWsStatus: () => freshWs, nowMs: NOW, timeoutMs: 15 }); assert.equal(calls, 1); assert.equal(v.state, 'unknown'); assert.equal(v.loginVerified, false); });
await testAsync('qq-ws observes identity only from inbound frames and resets transport evidence on open', async () => {
  const oldWS = globalThis.WebSocket; let fake = null; let trig = null;
  class FakeWS { constructor(url) { this.url = url; this.handlers = {}; fake = this; } addEventListener(t, h) { (this.handlers[t] ||= []).push(h); } close() {} }
  globalThis.WebSocket = FakeWS;
  try {
    const cfg = { qq: { enabled: true }, snowluma: { enabled: true, targetUin: TARGET, wsUrl: 'ws://127.0.0.1:3001', wsToken: 'synthetic' }, ownerQQ: '', ownerName: '' };
    const logger = { info() {}, warn() {}, error() {}, debug() {} };
    trig = new QqWsTrigger({ getConfig: () => cfg, socialStore: { get: () => ({ activeMembers: [] }) }, waitQueue: {}, memoryService: {}, eventBus: {}, logger });
    trig.running = true; trig._connect(); assert.ok(fake); assert.equal(trig.selfId, TARGET); assert.equal(trig.observedSelfId, '');
    trig.observedSelfId = 'stale-observed'; trig.lastHeartbeatAt = 123;
    for (const h of fake.handlers.open || []) h();
    assert.equal(trig.connected, true); assert.equal(trig.observedSelfId, ''); assert.equal(trig.lastHeartbeatAt, 0); assert.ok(trig.lastOpenAt > 0);
    await trig._handleFrame(JSON.stringify({ post_type: 'meta_event', meta_event_type: 'heartbeat' })); assert.equal(trig.observedSelfId, '');
    await trig._handleFrame(JSON.stringify({ post_type: 'meta_event', meta_event_type: 'heartbeat', self_id: TARGET })); assert.equal(trig.observedSelfId, TARGET); assert.ok(trig.lastHeartbeatAt >= trig.lastOpenAt);
    const v = buildQqLoginVerification({ targetUin: TARGET, wsStatus: trig.status(), loginStatus: goodLogin, nowMs: Date.now() }); assert.equal(v.state, 'online');
  } finally { if (trig) trig.running = false; globalThis.WebSocket = oldWS; }
});
test('evaluator rejects internally inconsistent online verification flags', () => { assert.equal(evaluateRoleEvidence(withEvidence({ stale: true })).valid, false); assert.equal(evaluateRoleEvidence(withEvidence({ heartbeatFresh: false })).valid, false); });

// ---- Scheduled-task policy (pure; no task/service mutations) ----
const BOOT = Date.parse('2026-12-18T01:00:00.000Z');
const TNOW = Date.parse('2026-12-18T01:10:00.500Z');
const RECENT = new Date(TNOW - 60000).toISOString();
const AFTER = new Date(BOOT + 30000).toISOString();
const allExpected = { cetusGuard: true, velaGuard: true, workersGuard: true, runtimeAutostart: true };
const taskRow = (name, extra = {}) => ({ name, installed: true, state: 'Ready', lastRunTime: RECENT, lastTaskResult: 0, nextRunTime: new Date(TNOW + 60000).toISOString(), ...extra });
function goodTaskRows() { return [taskRow('StellarLite-Cetus-Guard'), taskRow('StellarLite-Vela-Guard'), taskRow('StellarLite-Local-Workers'), taskRow('StellarLite-Runtime-Autostart', { lastRunTime: AFTER }), taskRow('StellarLite-Tunnel-Guard', { state: 'Disabled', lastRunTime: null, lastTaskResult: null, nextRunTime: null }), taskRow('StellarLite-LocalBackup-Cetus', { nextRunTime: new Date(TNOW + 3600000).toISOString() }), taskRow('StellarLite-LocalBackup-Vela', { nextRunTime: new Date(TNOW + 3600000).toISOString() })]; }
function evalTasks(rows = goodTaskRows(), expectations = allExpected, nowMs = TNOW) { return evaluateTaskPolicies({ tasks: rows, bootTime: new Date(BOOT).toISOString(), nowMs, expectations }); }
test('task policy accepts expected guards/workers/runtime and current backups without mutating input', () => { const rows = goodTaskRows(); const before = JSON.stringify(rows); const r = evalTasks(rows); assert.equal(r.ok, true, r.problems.join('; ')); assert.equal(r.tasks.length, 7); assert.equal(r.naturalLogonVerified, false); assert.equal(JSON.stringify(rows), before); assert.equal(r.tasks.find((t) => t.name.endsWith('Tunnel-Guard')).expectedEnabled, false); const u = evalTasks([...rows, { name: 'Synthetic-Unmanaged', installed: true, state: 'Ready', lastRunTime: null, lastTaskResult: 0, nextRunTime: null }]); assert.equal(u.ok, true, u.problems.join('; ')); assert.equal(u.tasks.find((t) => t.name === 'Synthetic-Unmanaged').policy, 'unmanaged'); });
test('task policy rejects disabled, not-run-after-boot, failed and stale guards', () => { for (const mutation of [{ state: 'Disabled' }, { lastRunTime: new Date(BOOT - 1000).toISOString() }, { lastTaskResult: 1 }, { lastRunTime: new Date(TNOW - GUARD_RECENT_MS - 1).toISOString() }]) { const rows = goodTaskRows(); Object.assign(rows[0], mutation); const r = evalTasks(rows); assert.equal(r.ok, false); assert.ok(r.problems.some((p) => p.includes('Cetus-Guard')), JSON.stringify(mutation)); } });
test('task policy honors expected enablement and runtime task only requires post-boot success', () => { let r = evalTasks(goodTaskRows(), { ...allExpected, cetusGuard: false }); assert.equal(r.ok, false); assert.ok(r.problems.some((p) => p.includes('Cetus-Guard') && p.includes('unexpectedly enabled'))); const rows = goodTaskRows(); rows[0].state = 'Disabled'; r = evalTasks(rows, { ...allExpected, cetusGuard: false }); assert.equal(r.ok, true, r.problems.join('; ')); r = evalTasks(goodTaskRows().map((t, i) => i === 3 ? { ...t, lastRunTime: new Date(BOOT - 1000).toISOString() } : t)); assert.equal(r.ok, false); assert.ok(r.problems.some((p) => p.includes('Runtime-Autostart'))); const later = TNOW + 3600000; const aged = goodTaskRows(); for (const t of aged) { if (t.name.endsWith('Guard') || t.name.endsWith('Workers')) t.lastRunTime = new Date(later - 1000).toISOString(); if (t.name.includes('LocalBackup')) t.nextRunTime = new Date(later + 3600000).toISOString(); } r = evalTasks(aged, allExpected, later); assert.equal(r.ok, true, r.problems.join('; ')); });
test('daily backup policy does not alarm before due, but flags overdue, failed and disabled backups', () => { const rows = goodTaskRows(); Object.assign(rows[5], { lastRunTime: new Date(BOOT - 86400000).toISOString(), nextRunTime: new Date(TNOW + 3600000).toISOString() }); let r = evalTasks(rows); assert.equal(r.ok, true, r.problems.join('; ')); Object.assign(rows[5], { lastRunTime: null, lastTaskResult: null }); r = evalTasks(rows); assert.equal(r.ok, true, r.problems.join('; ')); rows[5].nextRunTime = new Date(TNOW - 1).toISOString(); r = evalTasks(rows); assert.equal(r.ok, false); assert.ok(r.problems.some((p) => p.includes('LocalBackup-Cetus'))); const failed = goodTaskRows(); failed[5].lastTaskResult = 1; assert.equal(evalTasks(failed).ok, false); const disabled = goodTaskRows(); disabled[5].state = 'Disabled'; assert.equal(evalTasks(disabled).ok, false); });
test('retired tunnel guard must stay disabled and expected tasks cannot be missing', () => { const rows = goodTaskRows(); rows[4].state = 'Ready'; let r = evalTasks(rows); assert.equal(r.ok, false); assert.ok(r.problems.some((p) => p.includes('Tunnel-Guard'))); rows[4].installed = false; rows[4].state = 'Absent'; r = evalTasks(rows); assert.equal(r.ok, true, r.problems.join('; ')); r = evalTasks(goodTaskRows().filter((t) => !t.name.endsWith('LocalBackup-Vela'))); assert.equal(r.ok, false); assert.ok(r.problems.some((p) => p.includes('LocalBackup-Vela'))); r = evalTasks(goodTaskRows(), { ...allExpected, workersGuard: false }); assert.equal(r.ok, false); assert.ok(r.problems.some((p) => p.includes('Local-Workers'))); });

// ---- Real loopback HTTP metadata route: safe verification only ----
await testAsync('loopback instance-meta exposes verified whitelist only, no raw fields, and disabled skips probe', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'stellar-lite-after-login-http-'));
  const stateDir = path.join(tmp, 'state'); fs.mkdirSync(stateDir, { recursive: true });
  const cfg = { characterId: 'cetus', selfName: 'Cetus', console: { instanceId: 'cetus', cookieName: 'sl_test_session' }, qq: { enabled: true }, snowluma: { enabled: true, targetUin: TARGET } };
  let loginCalls = 0, sends = 0; let srv = null;
  const wsStat = { enabled: true, connected: true, lastOpenAt: Date.now() - 1000, lastHeartbeatAt: Date.now() - 100, observedSelfId: TARGET, selfId: TARGET, stale: false };
  const app = { getConfig: () => cfg, paths: { root: tmp, dataDir: tmp, stateDir, publicDir: path.join(tmp, 'public') }, logger: { info() {}, warn() {}, error() {}, audit() {} }, eventBus: { status: () => ({}) }, memoryService: { stats: () => ({ topics: 0 }) }, qqWs: { status: () => wsStat }, onebot: { checkLoginStatus: async () => { loginCalls += 1; return { ok: true, enabled: true, loggedIn: true, online: true, good: true, uin: TARGET, nickname: 'PRIVATE_NICK_SENTINEL', token: 'PRIVATE_TOKEN_SENTINEL', error: 'PRIVATE_ERROR_SENTINEL' }; }, sendPrivateMessage: async () => { sends += 1; } } };
  try {
    srv = await startConsoleServer(app, { portOverride: 0, hostOverride: '127.0.0.1' });
    let res = await fetch(srv.url + '/api/instance-meta', { cache: 'no-store' }); assert.equal(res.status, 200); let body = await res.json();
    assert.equal(body.qq.verification.state, 'online'); assert.equal(body.qq.verification.loginVerified, true); assert.equal(body.qq.verification.wsIdentityVerified, true); assert.equal(body.qq.verification.heartbeatFresh, true); assert.equal(body.qq.targetUinMasked, '9000***003');
    assert.deepEqual(Object.keys(body.qq.verification).sort(), ['heartbeatFresh', 'loginVerified', 'stale', 'state', 'wsConnected', 'wsIdentityVerified']);
    const all = JSON.stringify(body); assert.equal(all.includes(TARGET), false); assert.equal(all.includes('PRIVATE_'), false); assert.equal(all.includes('observedSelfId'), false); assert.equal(loginCalls, 1); assert.equal(sends, 0);
    cfg.qq.enabled = false; res = await fetch(srv.url + '/api/instance-meta', { cache: 'no-store' }); assert.equal(res.status, 200); body = await res.json(); assert.equal(body.qq.verification.state, 'disabled'); assert.equal(body.qq.verification.skipReason, 'qq_disabled'); assert.equal(loginCalls, 1); assert.equal(sends, 0);
  } finally { if (srv) await srv.close(); fs.rmSync(tmp, { recursive: true, force: true }); }
});
console.log('AFTER_LOGIN_READONLY_TESTS_PASSED=' + passed + ' FAILED=' + failures.length);
if (failures.length) { console.log('FAILURES:\n' + failures.join('\n')); process.exitCode = 1; }
