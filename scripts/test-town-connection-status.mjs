// 范围 D 模块测试：小镇桥接连接状态（假时钟 + 模拟事件）与 Console 五态展示。
// 不联网、不发真实消息、不动插件；只读导入仓库真实模块。
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createTownBridge } from '../core/town/bridge.js';
import { handleTownRoutes } from '../console/routes/town.js';
import {
  TOWN_BRIDGE_STATES, resolveTownBridgeState, bridgeStateLabel,
  renderTownBridgePill, renderTownBridgeDetails, fmtObservedMs,
} from '../console/public/js/town-connection.js';
import { fmtTime } from '../console/public/js/ui.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LEGACY_FIELDS = [
  'enabled', 'running', 'connected', 'townName', 'startedAt', 'answered', 'skipped', 'invalid', 'late',
  'jingyuAnswered', 'failures', 'lastError', 'pluginVersion', 'userAgent', 'lastTurnAt', 'lastAnswerAt',
  'lastTurn', 'lastSkipped',
];
const NEW_FIELDS = [
  'connectionState', 'lastConnectedAt', 'lastDisconnectedAt', 'lastDisconnectReason', 'lastRecoveredAt',
  'reconnectCount', 'consecutiveConnectionFailures', 'connectionFailures', 'businessFailures',
  'lastConnectionError', 'lastConnectionErrorAt', 'lastBusinessError', 'lastBusinessErrorAt', 'lastContactAt', 'observedMs',
];
const TURN_DEADLINE_SEC = Math.floor(Date.UTC(2027, 0, 1) / 1000);

function makeTurn(id, kind = 'activity') {
  return { turn_id: id, kind, deadline: TURN_DEADLINE_SEC, packet: { messages: [{ role: 'user', content: 'test' }] } };
}

function networkError(text) {
  const e = new Error('NETWORK: ' + text);
  e.code = 'NETWORK';
  return e;
}

function createClock(start = Date.UTC(2026, 11, 18, 12, 0, 0)) {
  let t = start;
  let seq = 0;
  const timers = [];
  const flush = async (rounds = 12) => {
    for (let i = 0; i < rounds; i += 1) await new Promise((r) => setImmediate(r));
  };
  const now = () => t;
  const sleep = (ms) => {
    const d = Math.max(0, Number(ms) || 0);
    if (d === 0) return Promise.resolve();
    return new Promise((resolve) => { timers.push({ at: t + d, seq: seq++, resolve }); });
  };
  const advance = async (ms) => {
    const target = t + Math.max(0, Number(ms) || 0);
    for (let guard = 0; guard < 5000; guard += 1) {
      await flush();
      let idx = -1;
      let best = Infinity;
      let bestSeq = Infinity;
      for (let i = 0; i < timers.length; i += 1) {
        const tm = timers[i];
        if (tm.at <= target && (tm.at < best || (tm.at === best && tm.seq < bestSeq))) {
          best = tm.at;
          bestSeq = tm.seq;
          idx = i;
        }
      }
      if (idx < 0) break;
      const due = timers.splice(idx, 1)[0];
      t = Math.max(t, due.at);
      due.resolve();
      await flush();
    }
    if (target > t) t = target;
    await flush();
    return t;
  };
  return { now, sleep, advance, flush, get time() { return t; } };
}

function createTownSim() {
  const statusQ = [];
  const turnsQ = [];
  const answerQ = [];
  const turnWaiters = [];
  const stats = { clients: 0, statusCalls: 0, turnsCalls: 0, answerCalls: 0, answers: [] };
  const sim = { stats };
  function takeValue(q) {
    const item = q.shift();
    if (item && item.error) throw item.error;
    return item ? item.value : undefined;
  }
  function deliverTurn(entry, waiter) {
    if (entry && entry.error) { waiter.reject(entry.error); return; }
    const v = entry && Object.prototype.hasOwnProperty.call(entry, 'value') ? entry.value : { turns: [] };
    waiter.resolve(v);
  }
  sim.queueStatus = (value) => { statusQ.push({ value }); };
  sim.failStatus = (error) => { statusQ.push({ error }); };
  sim.okTurns = (turns = []) => {
    const entry = { value: { turns } };
    if (turnWaiters.length) deliverTurn(entry, turnWaiters.shift());
    else turnsQ.push(entry);
  };
  sim.failTurns = (error) => {
    const entry = { error };
    if (turnWaiters.length) deliverTurn(entry, turnWaiters.shift());
    else turnsQ.push(entry);
  };
  sim.queueAnswer = (entry) => { answerQ.push(entry); };
  const client = {
    status: async () => {
      stats.statusCalls += 1;
      const v = takeValue(statusQ);
      return v === undefined ? { name: '测试镇' } : v;
    },
    turns: (wait, signal) => {
      stats.turnsCalls += 1;
      if (turnsQ.length) {
        const entry = turnsQ.shift();
        if (entry.error) return Promise.reject(entry.error);
        return Promise.resolve(entry.value);
      }
      return new Promise((resolve, reject) => {
        const waiter = { resolve, reject };
        turnWaiters.push(waiter);
        const onAbort = () => {
          const i = turnWaiters.indexOf(waiter);
          if (i >= 0) turnWaiters.splice(i, 1);
          reject(Object.assign(new Error('aborted'), { name: 'AbortError', code: 'ABORTED' }));
        };
        if (signal && signal.aborted) onAbort();
        else if (signal) signal.addEventListener('abort', onAbort, { once: true });
      });
    },
    answer: async (id, answer) => {
      stats.answerCalls += 1;
      stats.answers.push({ id, answer });
      if (answerQ.length) {
        const item = answerQ.shift();
        if (item && item.error) throw item.error;
        if (item && item.pending) return await item.pending;
        return item && item.value !== undefined ? item.value : true;
      }
      return true;
    },
  };
  sim.client = client;
  sim.clientFactory = () => { stats.clients += 1; return client; };
  return sim;
}

function createHarness(options = {}) {
  const clock = options.clock || createClock();
  const sim = options.sim || createTownSim();
  const bridgeCfg = {
    enabled: true, code: 'fbo_test_secret_value', waitSeconds: 25, answerWithinMs: 4000, sessionPrefix: 'town',
    ...(options.bridgeCfg || {}),
  };
  const cfg = { town: { enabled: true, bridge: bridgeCfg } };
  const logs = [];
  const logger = {
    info: (...args) => { logs.push({ level: 'info', args }); },
    warn: (...args) => { logs.push({ level: 'warn', args }); },
  };
  const modules = {
    buildTurnPrompt: options.buildTurnPrompt || ((turn) => 'PROMPT:' + turn.turn_id),
    toAnswer: (turn, text) => (String(text).trim().startsWith('{') ? String(text).trim() : null),
    ...(options.modulesPatch || {}),
  };
  const inbox = [];
  const inboxStore = { ingest: (entry) => { inbox.push(entry); } };
  const runImpl = options.agentRun || (async () => ({ ok: true, replyText: '{"say":"ok"}' }));
  const agentLoop = { run: async (opts) => runImpl(opts) };
  const bridge = createTownBridge({
    getConfig: () => cfg,
    agentLoop,
    inboxStore,
    logger,
    modules,
    clientFactory: sim.clientFactory,
    now: clock.now,
    sleep: clock.sleep,
  });
  return { bridge, cfg, sim, logs, clock, inbox, modules };
}

function assertLegacyAndNewKeys(s) {
  for (const key of LEGACY_FIELDS) assert.ok(Object.prototype.hasOwnProperty.call(s, key), '旧 API 字段缺失：' + key);
  for (const key of NEW_FIELDS) assert.ok(Object.prototype.hasOwnProperty.call(s, key), '新 API 字段缺失：' + key);
}

let passed = 0;
const failures = [];
async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log('ok ' + passed + ' - ' + name);
  } catch (error) {
    failures.push({ name, error });
    console.error('not ok - ' + name);
    console.error(error && error.stack ? error.stack : String(error));
  }
}

await test('旧 API 字段保留：未启用不启动；已启用未连接时为未知；首连不计重连', async () => {
  const clock = createClock();
  const off = createHarness({ clock, bridgeCfg: { enabled: false } });
  const sOff0 = off.bridge.status();
  assertLegacyAndNewKeys(sOff0);
  assert.equal(sOff0.enabled, false);
  assert.equal(sOff0.running, false);
  assert.equal(sOff0.connected, false);
  assert.equal(sOff0.connectionState, 'disabled');
  assert.equal(sOff0.reconnectCount, 0);
  await off.bridge.start();
  await clock.flush();
  assert.equal(off.sim.stats.clients, 0, '未启用不应创建客户端');
  assert.equal(off.bridge.status().connectionState, 'disabled');

  const sim = createTownSim();
  sim.okTurns([makeTurn('t1')]);
  const h = createHarness({ clock, sim });
  const before = h.bridge.status();
  assert.equal(before.enabled, true);
  assert.equal(before.connectionState, 'unknown', '启动前没有观测，应为未知');
  const t0 = clock.now();
  await h.bridge.start();
  await clock.flush();
  const s = h.bridge.status();
  assert.equal(s.running, true);
  assert.equal(s.connected, true, '旧字段 connected 继续表示已连通');
  assert.equal(s.connectionState, 'connected');
  assert.equal(s.lastConnectedAt, t0);
  assert.equal(s.lastContactAt, t0);
  assert.equal(s.lastRecoveredAt, 0, '首连不算恢复');
  assert.equal(s.reconnectCount, 0, '首连不计重连');
  assert.equal(s.consecutiveConnectionFailures, 0);
  assert.equal(s.connectionFailures, 0);
  assert.equal(s.businessFailures, 0);
  assert.equal(s.failures, 0);
  assert.equal(s.answered, 1);
  assert.equal(s.lastAnswerAt, t0);
  assert.equal(s.lastDisconnectedAt, 0);
  assert.equal(s.townName, '测试镇');

  // 后续成功接触只更新 lastContactAt；重复成功事件不重计重连/恢复
  await clock.advance(5000);
  const t1 = clock.now();
  sim.okTurns([]);
  await clock.flush();
  const s2 = h.bridge.status();
  assert.equal(s2.lastContactAt, t1);
  assert.equal(s2.lastConnectedAt, t0, '仍连着时 lastConnectedAt 不漂移');
  assert.equal(s2.reconnectCount, 0);
  assert.equal(s2.lastRecoveredAt, 0);
  assert.equal(s2.failures, 0);

  // 重复投递同一个已处理回合：不重复调模型、不重复计数
  sim.okTurns([makeTurn('t1')]);
  await clock.advance(1000);
  const s3 = h.bridge.status();
  assert.equal(s3.answered, 1, '重复回合不应重复作答');
  assert.equal(s3.lastAnswerAt, t0);
  assert.equal(s3.reconnectCount, 0);

  await h.bridge.stop();
  assert.equal(h.bridge.status().running, false);
  assert.equal(h.bridge.status().connected, false);
  assert.equal(h.bridge.status().connectionState, 'disconnected');
});

await test('网络失败：重连中、连续失败累加、首次断开时间不漂移、恢复后重连次数只加一次', async () => {
  const clock = createClock();
  const h = createHarness({ clock });
  const { bridge, sim } = h;
  await bridge.start();
  await clock.flush();
  const t0 = clock.now();
  assert.equal(bridge.status().connectionState, 'connected');

  await clock.advance(1000);
  const t1 = clock.now();
  sim.failTurns(networkError('ECONNRESET'));
  await clock.flush();
  let s = bridge.status();
  assert.equal(s.running, true);
  assert.equal(s.connected, false);
  assert.equal(s.connectionState, 'reconnecting');
  assert.equal(s.lastDisconnectedAt, t1);
  assert.equal(s.lastDisconnectReason, 'network');
  assert.equal(s.lastRecoveredAt, 0);
  assert.equal(s.reconnectCount, 0);
  assert.equal(s.consecutiveConnectionFailures, 1);
  assert.equal(s.connectionFailures, 1);
  assert.equal(s.businessFailures, 0);
  assert.equal(s.failures, 1);
  assert.equal(s.lastConnectionErrorAt, t1);
  assert.equal(s.lastConnectionError, 'NETWORK: ECONNRESET');
  assert.equal(s.lastBusinessError, '');
  assert.equal(s.lastBusinessErrorAt, 0);
  assert.equal(s.lastConnectedAt, t0);
  assert.equal(s.lastContactAt, t0);

  // 退避期间仍在重连中；同一故障不会再次累计
  await clock.advance(1000);
  s = bridge.status();
  assert.equal(s.connectionState, 'reconnecting');
  assert.equal(s.consecutiveConnectionFailures, 1);
  assert.equal(s.lastDisconnectedAt, t1);

  // 第二次重试（新的真实失败事件）才累加连续失败数；不覆盖首次断开时间
  sim.failStatus(networkError('ETIMEDOUT'));
  await clock.advance(1000);
  const t2 = clock.now();
  assert.equal(t2, t1 + 2000);
  s = bridge.status();
  assert.equal(s.connectionState, 'reconnecting');
  assert.equal(s.consecutiveConnectionFailures, 2);
  assert.equal(s.connectionFailures, 2);
  assert.equal(s.failures, 2);
  assert.equal(s.lastDisconnectedAt, t1, '重复失败不得覆盖真正的首次断开时间');
  assert.equal(s.lastConnectionErrorAt, t2);
  assert.equal(s.lastConnectionError, 'NETWORK: ETIMEDOUT');
  assert.equal(s.lastRecoveredAt, 0);
  assert.equal(s.reconnectCount, 0);

  // 真恢复：status 成功 + turns 成功发生在同一时刻，只记一次恢复
  sim.queueStatus({ name: '测试镇' });
  sim.okTurns([]);
  await clock.advance(4000);
  const t3 = clock.now();
  assert.equal(t3, t2 + 4000, '退避应翻倍到 4 秒');
  s = bridge.status();
  assert.equal(s.connected, true);
  assert.equal(s.connectionState, 'connected');
  assert.equal(s.lastConnectedAt, t3);
  assert.equal(s.lastRecoveredAt, t3);
  assert.equal(s.lastContactAt, t3);
  assert.equal(s.reconnectCount, 1);
  assert.equal(s.consecutiveConnectionFailures, 0, '恢复后连续失败清零');
  assert.equal(s.connectionFailures, 2, '历史连接失败累计保留');
  assert.equal(s.failures, 2);
  assert.equal(s.businessFailures, 0);
  assert.equal(s.lastDisconnectedAt, t1);
  assert.equal(s.lastConnectionError, 'NETWORK: ETIMEDOUT');
  assert.equal(s.lastConnectionErrorAt, t2);

  // 恢复后的重复成功不重复计重连/恢复
  await clock.advance(5000);
  const t4 = clock.now();
  sim.okTurns([]);
  await clock.flush();
  s = bridge.status();
  assert.equal(s.lastContactAt, t4);
  assert.equal(s.lastConnectedAt, t3);
  assert.equal(s.lastRecoveredAt, t3);
  assert.equal(s.reconnectCount, 1);
  assert.equal(s.consecutiveConnectionFailures, 0);

  // 第二次断线→恢复：重连次数 2，恢复时间更新
  await clock.advance(1000);
  const t5 = clock.now();
  sim.failTurns(networkError('ECONNRESET'));
  await clock.flush();
  s = bridge.status();
  assert.equal(s.connectionState, 'reconnecting');
  assert.equal(s.lastDisconnectedAt, t5);
  assert.equal(s.consecutiveConnectionFailures, 1);
  assert.equal(s.connectionFailures, 3);
  assert.equal(s.reconnectCount, 1, '恢复之前不加重连次数');
  assert.equal(s.lastRecoveredAt, t3);
  sim.queueStatus({ name: '测试镇' });
  sim.okTurns([]);
  await clock.advance(2000);
  const t6 = clock.now();
  s = bridge.status();
  assert.equal(s.connectionState, 'connected');
  assert.equal(s.reconnectCount, 2);
  assert.equal(s.lastRecoveredAt, t6);
  assert.equal(s.lastConnectedAt, t6);
  assert.equal(s.lastDisconnectedAt, t5);
  assert.equal(s.consecutiveConnectionFailures, 0);
  assert.equal(s.connectionFailures, 3);

  // 正常停机：有断开时间与 stopped 原因，但不是故障；观测时长冻结
  await bridge.stop();
  await clock.flush();
  const tStop = clock.now();
  s = bridge.status();
  assert.equal(s.running, false);
  assert.equal(s.connected, false);
  assert.equal(s.connectionState, 'disconnected');
  assert.equal(s.lastDisconnectedAt, tStop);
  assert.equal(s.lastDisconnectReason, 'stopped');
  assert.equal(s.failures, 3, '正常停机不增加失败');
  assert.equal(s.connectionFailures, 3);
  assert.equal(s.businessFailures, 0);
  assert.equal(s.reconnectCount, 2);
  assert.equal(s.lastRecoveredAt, t6);
  assert.equal(s.observedMs, tStop - t0);
  assert.equal(s.lastConnectionError, 'NETWORK: ECONNRESET');
  await clock.advance(10000);
  s = bridge.status();
  assert.equal(s.observedMs, tStop - t0, '停机后观测时长不再增长');
  assert.equal(s.lastDisconnectedAt, tStop);
  assert.equal(s.failures, 3);
  assert.equal(s.reconnectCount, 2);
  await bridge.stop();
  assert.equal(bridge.status().failures, 3);

  // 再次启动：首连不算重连/恢复，历史计数和最近恢复时间保留，观测累计
  const tRestart = clock.now();
  // 停止后旧 client 可能被复用，不再发 status 握手；真实 turns 成功才确认连接。
  sim.okTurns([]);
  await bridge.start();
  await clock.flush();
  s = bridge.status();
  assert.equal(s.connectionState, 'connected');
  assert.equal(s.lastConnectedAt, tRestart);
  assert.equal(s.lastRecoveredAt, t6, '干净重启首连不改写最近恢复时间');
  assert.equal(s.reconnectCount, 2, '干净重启首连不加重连次数');
  assert.equal(s.consecutiveConnectionFailures, 0);
  assert.equal(s.failures, 3);
  assert.equal(s.lastError, '', '旧字段 lastError 启动时仍清空');
  assert.equal(s.observedMs, tStop - t0, '停机时段不计入已观测运行时长');
  await clock.advance(3000);
  await bridge.stop();
  s = bridge.status();
  assert.equal(s.observedMs, (tStop - t0) + 3000, '跨启停累计本进程观测时长');
  assert.equal(s.failures, 3);
  assert.equal(s.reconnectCount, 2);
  assert.equal(s.lastDisconnectReason, 'stopped');
});

await test('启动后首次连接失败再成功：不计重连；只有真实网络失败恢复才记 recovered', async () => {
  const clock = createClock();
  const h = createHarness({ clock });
  const { bridge, sim } = h;
  const t0 = clock.now();
  sim.failStatus(networkError('ECONNREFUSED'));
  await bridge.start();
  await clock.flush();
  let s = bridge.status();
  assert.equal(s.connectionState, 'reconnecting');
  assert.equal(s.connected, false);
  assert.equal(s.lastConnectedAt, 0);
  assert.equal(s.lastDisconnectedAt, 0, '从未连上过就没有中断时间');
  assert.equal(s.lastRecoveredAt, 0);
  assert.equal(s.reconnectCount, 0);
  assert.equal(s.consecutiveConnectionFailures, 1);
  assert.equal(s.connectionFailures, 1);
  assert.equal(s.failures, 1);
  assert.equal(s.lastConnectionErrorAt, t0);

  sim.queueStatus({ name: '测试镇' });
  await clock.advance(2000);
  const t1 = clock.now();
  s = bridge.status();
  assert.equal(s.connectionState, 'connected');
  assert.equal(s.connected, true);
  assert.equal(s.lastConnectedAt, t1);
  assert.equal(s.lastRecoveredAt, t1, '首次连接失败后真正连上，属于从网络错误恢复');
  assert.equal(s.reconnectCount, 0, '首连仍不计重连');
  assert.equal(s.consecutiveConnectionFailures, 0);
  assert.equal(s.connectionFailures, 1);
  assert.equal(s.lastDisconnectedAt, 0);
  assert.equal(s.lastConnectionErrorAt, t0);
  await bridge.stop();
  s = bridge.status();
  assert.equal(s.connectionState, 'disconnected');
  assert.equal(s.lastDisconnectReason, 'stopped');
  assert.equal(s.lastDisconnectedAt, t1);
  assert.equal(s.failures, 1, '正常停机不增加失败');
  assert.equal(s.reconnectCount, 0);
});

await test('业务失败但连接正常：独立计数/时间/脱敏限长，不置恢复；旧 failures 为合计', async () => {
  const clock = createClock();
  const secretBiz = 'fbo_LEAK_BIZ_123456';
  const secretHint = 'HINT_SECRET_98765';
  const sim = createTownSim();
  sim.okTurns([makeTurn('bad')]);
  const h = createHarness({
    clock, sim,
    agentRun: async (opts) => {
      if (opts.queryText === 'PROMPT:bad') {
        return {
          ok: false,
          code: 'quota_exceeded',
          error: '额度不足 ' + secretBiz + ' Bearer abc.def.ghi token=hunter2 ' + 'B'.repeat(500),
          hint: '请检查 token=' + secretHint,
        };
      }
      return { ok: true, replyText: '{"say":"ok"}' };
    },
    buildTurnPrompt: (turn) => {
      if (turn.turn_id === 'promptfail') {
        const e = new Error('提示词构造失败 fbo_PROMPT_LEAK_777 password=topsecret ' + 'P'.repeat(400));
        throw e;
      }
      return 'PROMPT:' + turn.turn_id;
    },
  });
  const { bridge, logs } = h;
  const t0 = clock.now();
  await bridge.start();
  await clock.flush();
  let s = bridge.status();
  assert.equal(s.connectionState, 'connected');
  assert.equal(s.connected, true);
  assert.equal(s.failures, 1);
  assert.equal(s.businessFailures, 1);
  assert.equal(s.connectionFailures, 0);
  assert.equal(s.consecutiveConnectionFailures, 0);
  assert.equal(s.lastBusinessErrorAt, t0);
  assert.equal(s.lastError, s.lastBusinessError, '旧 lastError 保留为最近一条错误摘要');
  assert.equal(s.lastConnectionError, '', '业务错误不写入连接错误');
  assert.equal(s.lastConnectionErrorAt, 0);
  assert.equal(s.lastRecoveredAt, 0, '业务失败后仍连接不算恢复');
  assert.equal(s.reconnectCount, 0);
  assert.equal(s.lastDisconnectedAt, 0);
  assert.equal(s.answered, 0);
  assert.ok(s.lastBusinessError.includes('quota_exceeded'), '应保留错误码');
  assert.ok(s.lastBusinessError.length <= 240, '业务错误摘要应限长');
  assert.ok(s.lastBusinessError.endsWith('…'));
  for (const leaked of [secretBiz, secretHint, 'abc.def.ghi', 'hunter2']) {
    assert.ok(!s.lastBusinessError.includes(leaked), '业务错误摘要泄露：' + leaked);
    assert.ok(!JSON.stringify(logs).includes(leaked), '日志泄露：' + leaked);
  }
  assert.ok(!JSON.stringify(s).includes(secretBiz));
  assert.ok(s.lastBusinessError.includes('fbo_***'), 'fbo 接入码应脱敏');
  assert.ok(s.lastBusinessError.includes('Bearer ***'));
  assert.ok(s.lastBusinessError.includes('token=***'));

  // 第二类业务失败：提示词构造抛错。连接保持正常，连续连接失败仍为 0
  await clock.advance(1000);
  const t1 = clock.now();
  sim.okTurns([makeTurn('promptfail')]);
  await clock.flush();
  s = bridge.status();
  assert.equal(s.connected, true);
  assert.equal(s.connectionState, 'connected');
  assert.equal(s.failures, 2);
  assert.equal(s.businessFailures, 2);
  assert.equal(s.connectionFailures, 0);
  assert.equal(s.consecutiveConnectionFailures, 0);
  assert.equal(s.lastBusinessErrorAt, t1);
  assert.ok(s.lastBusinessError.includes('提示词构造失败'));
  assert.ok(s.lastBusinessError.length <= 240);
  for (const leaked of ['fbo_PROMPT_LEAK_777', 'topsecret']) {
    assert.ok(!s.lastBusinessError.includes(leaked), '提示词错误摘要泄露：' + leaked);
    assert.ok(!JSON.stringify(logs).includes(leaked), '日志泄露：' + leaked);
  }
  assert.equal(s.lastBusinessError.endsWith('…'), true, '超长摘要必须带省略号');
  assert.equal(s.lastRecoveredAt, 0);
  assert.equal(s.lastConnectionError, '');
  assert.equal(s.lastConnectionErrorAt, 0);

  // 业务失败后健康的回合成功：连接仍正常；仍不标恢复（此前不是网络失败）
  await clock.advance(1000);
  const t2 = clock.now();
  sim.okTurns([makeTurn('good')]);
  await clock.flush();
  s = bridge.status();
  assert.equal(s.answered, 1);
  assert.equal(s.lastAnswerAt, t2);
  assert.equal(s.connected, true);
  assert.equal(s.connectionState, 'connected');
  assert.equal(s.lastRecoveredAt, 0);
  assert.equal(s.reconnectCount, 0);
  assert.equal(s.lastDisconnectedAt, 0);
  assert.equal(s.failures, 2);
  assert.ok(s.lastBusinessError.includes('提示词构造失败'), '没有新业务错误时保留上一条业务错误');
  assert.equal(s.lastBusinessErrorAt, t1);

  // 之后真正网络断线→恢复：才写 lastRecoveredAt/reconnectCount，业务错误仍独立保留
  await clock.advance(1000);
  const t3 = clock.now();
  sim.failTurns(networkError('ECONNRESET'));
  await clock.flush();
  s = bridge.status();
  assert.equal(s.connectionState, 'reconnecting');
  assert.equal(s.connected, false);
  assert.equal(s.connectionFailures, 1);
  assert.equal(s.businessFailures, 2);
  assert.equal(s.failures, 3, '旧 failures = 连接失败 + 已计数业务失败');
  assert.equal(s.consecutiveConnectionFailures, 1);
  assert.equal(s.lastDisconnectedAt, t3);
  assert.equal(s.lastBusinessErrorAt, t1, '网络失败不覆盖最近业务错误时间');
  assert.equal(s.lastRecoveredAt, 0);
  assert.equal(s.lastConnectionError, 'NETWORK: ECONNRESET');
  assert.equal(s.lastConnectionErrorAt, t3);
  assert.equal(s.lastError, 'NETWORK: ECONNRESET', '旧 lastError 继续表示最近一条错误');

  sim.queueStatus({ name: '测试镇' });
  sim.okTurns([]);
  await clock.advance(2000);
  const t4 = clock.now();
  s = bridge.status();
  assert.equal(s.connectionState, 'connected');
  assert.equal(s.lastRecoveredAt, t4);
  assert.equal(s.reconnectCount, 1);
  assert.equal(s.consecutiveConnectionFailures, 0);
  assert.equal(s.connectionFailures, 1);
  assert.equal(s.businessFailures, 2);
  assert.equal(s.failures, 3);
  assert.equal(s.lastBusinessErrorAt, t1);
  assert.ok(s.lastBusinessError.includes('提示词构造失败'));
  await bridge.stop();
  assert.equal(bridge.status().failures, 3);
});

await test('网络错误摘要脱敏限长：不带原始响应体、URL 查询与凭据；日志同样干净', async () => {
  const clock = createClock();
  const h = createHarness({ clock });
  const { bridge, sim } = h;
  await bridge.start();
  await clock.flush();
  const secretParts = ['fbo_LEAK_NET_123456', 'Bearer abc.def.ghi', 'SESSDATA=LEAKCOOKIE', 'password=LEAKPASSWORD', 'LEAKQUERY', 'LEAKUSERINFO', 'RAW_RESPONSE_SECRET_BODY'];
  const err = new Error('NETWORK: ECONNRESET ' + secretParts[0] + ' ' + secretParts[1] + ' ' + secretParts[2] + ' ' + secretParts[3]
    + ' https://LEAKUSERINFO:LEAKPASSWORD@example.test/town/api?q=LEAKQUERY ' + 'Z'.repeat(500));
  err.code = 'NETWORK';
  err.retryAfter = 0;
  err.data = { body: secretParts[6], raw: secretParts[6] };
  sim.failTurns(err);
  await clock.flush();
  const s = bridge.status();
  assert.equal(s.connectionState, 'reconnecting');
  assert.equal(s.lastConnectionError, s.lastError);
  assert.ok(s.lastConnectionError.length <= 240, '连接错误摘要必须限长');
  assert.ok(s.lastConnectionError.startsWith('NETWORK: ECONNRESET'));
  assert.ok(s.lastConnectionError.endsWith('…'));
  const statusJson = JSON.stringify(s);
  const logsJson = JSON.stringify(h.logs);
  for (const leaked of ['fbo_LEAK_NET_123456', 'abc.def.ghi', 'LEAKCOOKIE', 'LEAKPASSWORD', 'LEAKQUERY', 'LEAKUSERINFO', 'RAW_RESPONSE_SECRET_BODY']) {
    assert.ok(!statusJson.includes(leaked), 'status 泄露：' + leaked);
    assert.ok(!logsJson.includes(leaked), '日志泄露：' + leaked);
  }
  assert.ok(s.lastConnectionError.includes('fbo_***'));
  assert.ok(s.lastConnectionError.includes('Bearer ***'));
  assert.ok(s.lastConnectionError.includes('SESSDATA=***'));
  assert.ok(s.lastConnectionError.includes('password=***'));
  assert.ok(s.lastConnectionError.includes('https://example.test/town/api'), 'URL 应只保留 origin+path');
  assert.equal(s.lastConnectionError.includes('?'), false);
  assert.equal(s.lastConnectionError.includes('#'), false);
  assert.ok(!s.lastConnectionError.includes('LEAKPASSWORD'));
  // 网络失败后退避计时挂在假时钟上；推进时钟让 sleep 醒来，running=false 使其正常退出。
  const stopping = bridge.stop();
  await clock.advance(1000);
  await stopping;
});

await test('旧 API 字段缺失：五态回退保守且详情/状态条无 undefined/NaN', async () => {
  assert.deepEqual(Object.keys(TOWN_BRIDGE_STATES).sort(), ['connected', 'disabled', 'disconnected', 'reconnecting', 'unknown']);
  const expectLabels = { connected: '已连接', reconnecting: '重连中', disconnected: '已断开', disabled: '未启用', unknown: '未知' };
  for (const [key, label] of Object.entries(expectLabels)) {
    assert.equal(TOWN_BRIDGE_STATES[key].label, label);
    assert.equal(bridgeStateLabel(key), label);
    const pill = renderTownBridgePill(key);
    assert.ok(pill.includes('data-bridge-state="' + key + '"'));
    assert.ok(pill.includes('>' + label + '</span>'));
    assert.ok(pill.includes('pill ' + TOWN_BRIDGE_STATES[key].tone));
  }
  assert.ok(renderTownBridgePill('garbage').includes('data-bridge-state="unknown"'));
  assert.equal(resolveTownBridgeState(null), 'unknown');
  assert.equal(resolveTownBridgeState(undefined), 'unknown');
  assert.equal(resolveTownBridgeState(null, { enabled: false }), 'disabled');
  assert.equal(resolveTownBridgeState({}), 'unknown');
  assert.equal(resolveTownBridgeState({}, { enabled: true }), 'unknown');
  assert.equal(resolveTownBridgeState({ enabled: false, running: false, connected: false }), 'disabled');
  assert.equal(resolveTownBridgeState({ enabled: false, connected: true, connectionState: 'connected' }), 'disabled');
  assert.equal(resolveTownBridgeState({ enabled: true, running: true, connected: true }), 'connected');
  assert.equal(resolveTownBridgeState({ enabled: true, running: false, connected: false }), 'disconnected');
  assert.equal(resolveTownBridgeState({ enabled: true, running: true, connected: false }), 'unknown');
  assert.equal(resolveTownBridgeState({ enabled: true, connected: false }), 'unknown');
  assert.equal(resolveTownBridgeState({ enabled: true, running: true, connected: false, connectionState: 'reconnecting' }), 'reconnecting');
  assert.equal(resolveTownBridgeState({ connectionState: 'connected', running: true, connected: true }), 'connected');
  assert.equal(resolveTownBridgeState({ connectionState: 'connected', running: false, connected: false }), 'disconnected');
  assert.equal(resolveTownBridgeState({ connectionState: 'reconnecting', running: false }), 'disconnected');
  assert.equal(resolveTownBridgeState({ connectionState: 'unknown', running: true }), 'unknown');
  assert.equal(resolveTownBridgeState({ connectionState: 'weird', running: false }), 'disconnected', '未知枚举值回退旧字段');
  assert.equal(resolveTownBridgeState({ connectionState: 'weird' }), 'unknown');
  assert.equal(resolveTownBridgeState({ enabled: true, running: true, connected: true }, { enabled: false }), 'disabled');

  const legacyStates = [
    [{ enabled: true, running: true, connected: true, townName: '旧Cetus', answered: 2 }, 'connected'],
    [{ enabled: true, running: false, connected: false, townName: '旧Vela', failures: 5, lastError: 'NETWORK: ECONNRESET' }, 'disconnected'],
    [{ enabled: false, running: false, connected: false }, 'disabled'],
    [{}, 'unknown'],
  ];
  for (const [legacy, expected] of legacyStates) {
    assert.equal(resolveTownBridgeState(legacy), expected);
    const html = renderTownBridgeDetails(legacy, { enabled: legacy.enabled });
    assert.ok(html.includes('data-bridge-state="' + expected + '"'));
    assert.ok(html.includes('旧版桥接字段'), '旧字段应明确说明无法区分');
    assert.equal(html.includes('undefined'), false);
    assert.equal(html.includes('NaN'), false);
    assert.ok(html.includes(expectLabels[expected]));
  }
  const oldHtml = renderTownBridgeDetails({ enabled: true, running: true, connected: false, failures: 3, lastError: 'boom <x>' }, { enabled: true });
  assert.ok(oldHtml.includes('data-bridge-state="unknown"'));
  assert.ok(oldHtml.includes('3 次'));
  assert.ok(oldHtml.includes('boom &lt;x&gt;'));
  assert.ok(renderTownBridgeDetails(null, { enabled: false }).includes('data-bridge-state="disabled"'));
  assert.ok(renderTownBridgeDetails(undefined, { enabled: true }).includes('data-bridge-state="unknown"'));
  assert.equal(renderTownBridgeDetails(null).includes('undefined'), false);
});

await test('五态展示、详情字段、覆盖范围与转义；不把回答成功率当在线率', async () => {
  const base = {
    enabled: true, running: true, connected: true, connectionState: 'connected', townName: 'Cetus', answered: 9,
    startedAt: Date.UTC(2026, 11, 18, 10, 0, 0), observedMs: 3_723_000,
    lastConnectedAt: Date.UTC(2026, 11, 18, 11, 0, 0), lastContactAt: Date.UTC(2026, 11, 18, 11, 59, 0),
    lastDisconnectedAt: Date.UTC(2026, 11, 18, 11, 30, 0), lastDisconnectReason: 'network',
    lastRecoveredAt: Date.UTC(2026, 11, 18, 11, 31, 0), reconnectCount: 2,
    consecutiveConnectionFailures: 0, connectionFailures: 3, businessFailures: 4,
    lastConnectionError: 'NETWORK: ECONNRESET', lastConnectionErrorAt: Date.UTC(2026, 11, 18, 11, 30, 0),
    lastBusinessError: 'quota_exceeded: <img src=x onerror=alert(1)> & more', lastBusinessErrorAt: Date.UTC(2026, 11, 18, 11, 45, 0),
    lastAnswerAt: Date.UTC(2026, 11, 18, 11, 50, 0), lastTurnAt: Date.UTC(2026, 11, 18, 11, 49, 0),
    failures: 7, lastError: 'quota_exceeded: <img src=x onerror=alert(1)> & more',
  };
  const html = renderTownBridgeDetails(base, { enabled: true });
  for (const expected of [
    'data-bridge-state="connected"', '桥接连接 · 已连接', '最近连接', '最近中断', '最近恢复', '重连次数', '连续连接失败',
    '累计连接失败', '最近连接错误', '最近业务错误', '最近成功回合', '最近收到回合',
    fmtTime(base.lastConnectedAt), fmtTime(base.lastDisconnectedAt), fmtTime(base.lastRecoveredAt),
    fmtTime(base.lastConnectionErrorAt), fmtTime(base.lastBusinessErrorAt), fmtTime(base.lastAnswerAt), fmtTime(base.lastTurnAt),
    '网络失败', '2 次', '3 次', '4 次', 'ECONNRESET',
    'quota_exceeded: &lt;img src=x onerror=alert(1)&gt; &amp; more',
    '统计范围', '本进程内存累计', '重启清零', '已观测 1 小时 2 分 3 秒', '24 小时可用率', '回答成功率',
  ]) {
    assert.ok(html.includes(expected), '详情缺少或未正确渲染：' + expected);
  }
  assert.equal(html.includes('<img'), false, '业务错误必须转义');
  assert.equal(html.includes('onerror=alert(1)>'), false);
  assert.equal(html.includes('undefined'), false);
  assert.equal(html.includes('NaN'), false);
  assert.equal(html.includes('>null<'), false);

  // 各状态的详情一致使用五态；未知/未启用单列，不折算在线率
  const expectLabels = { connected: '已连接', reconnecting: '重连中', disconnected: '已断开', disabled: '未启用', unknown: '未知' };
  for (const [key, label] of Object.entries(expectLabels)) {
    const h2 = renderTownBridgeDetails({ ...base, connectionState: key }, { enabled: key !== 'disabled' });
    assert.ok(h2.includes('data-bridge-state="' + key + '"'));
    assert.ok(h2.includes('桥接连接 · ' + label));
  }
  const unknown = renderTownBridgeDetails({ connectionState: 'unknown', observedMs: 0 }, { enabled: true });
  assert.ok(unknown.includes('已观测 不足 1 秒') || unknown.includes('已观测 —'));
  const legacyEmpty = renderTownBridgeDetails({}, { enabled: true });
  assert.ok(legacyEmpty.includes('未知') && legacyEmpty.includes('没有观测时长'));
  const disabled = renderTownBridgeDetails(null, { enabled: false });
  assert.ok(disabled.includes('未启用'));
  assert.ok(disabled.includes('最近中断') && disabled.includes('—'));
  const legacy = renderTownBridgeDetails({ enabled: true, running: false, connected: false }, { enabled: true });
  assert.equal(legacy.includes('undefined'), false);

  assert.equal(fmtObservedMs(0), '不足 1 秒');
  assert.equal(fmtObservedMs(-5), '—');
  assert.equal(fmtObservedMs(undefined), '—');
  assert.equal(fmtObservedMs(3723000), '1 小时 2 分 3 秒');
  assert.equal(fmtObservedMs(90061000), '1 天 1 小时 1 分 1 秒');

  // 页面/样式接线检查（静态，无浏览器依赖）
  const page = fs.readFileSync(path.join(ROOT, 'console/public/js/pages/town.js'), 'utf8');
  assert.ok(page.includes("from '../town-connection.js'"));
  assert.ok(page.includes('renderTownBridgePill(bridgeState)'));
  assert.ok(page.includes('renderTownBridgeDetails(ov.bridge, { enabled: bridgeOn })'));
  assert.equal(page.includes('bridge.running && bridge.connected'), false, '旧的状态条不再把已答当在线依据');
  const css = fs.readFileSync(path.join(ROOT, 'console/public/style.css'), 'utf8');
  for (const selector of ['.town-bridge-details', '.town-bridge-grid', '.town-bridge-item', '.town-bridge-scope', '.pill.muted']) {
    assert.ok(css.includes(selector + ' '), '缺少样式：' + selector);
  }
});

function startConsoleServer(app) {
  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      const handled = await handleTownRoutes({ req, res, url, app, auth: { requireLocalOrAllowedWrite: () => true } });
      if (!handled && !res.headersSent) { res.writeHead(404); res.end(); }
    } catch (error) {
      if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: error && error.message ? error.message : String(error) }));
    }
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, base: 'http://127.0.0.1:' + server.address().port }));
  });
}

function stopConsoleServer(server) {
  return new Promise((resolve) => {
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    server.close(() => resolve());
  });
}

await test('两个控制台各自读取自己的桥接状态，不互串（真实路由处理 + 假客户端）', async () => {
  const dirA = fs.mkdtempSync(path.join(os.tmpdir(), 'town-console-a-'));
  const dirB = fs.mkdtempSync(path.join(os.tmpdir(), 'town-console-b-'));
  const clockA = createClock(Date.UTC(2026, 11, 18, 9, 0, 0));
  const clockB = createClock(Date.UTC(2026, 11, 18, 14, 0, 0));
  const simA = createTownSim();
  simA.okTurns([makeTurn('a1')]);
  const hA = createHarness({ clock: clockA, sim: simA });
  const simB = createTownSim();
  const hB = createHarness({ clock: clockB, sim: simB });
  let srvA;
  let srvB;
  try {
    await hA.bridge.start();
    await clockA.flush();
    await hB.bridge.start();
    await clockB.flush();
    await clockB.advance(1000);
    const tBFail = clockB.now();
    simB.failTurns(networkError('ECONNRESET'));
    await clockB.flush();
    assert.equal(hA.bridge.status().connectionState, 'connected');
    assert.equal(hB.bridge.status().connectionState, 'reconnecting');

    const appA = {
      paths: { logsDir: dirA },
      getConfig: () => ({ town: { enabled: false, bridge: { enabled: true } } }),
      townBridge: hA.bridge, townApi: null, inboxStore: null,
    };
    const appB = {
      paths: { logsDir: dirB },
      getConfig: () => ({ town: { enabled: false, bridge: { enabled: true } } }),
      townBridge: hB.bridge, townApi: null, inboxStore: null,
    };
    srvA = await startConsoleServer(appA);
    srvB = await startConsoleServer(appB);
    const [ovA, ovB] = await Promise.all([
      fetch(srvA.base + '/api/town/overview').then((r) => r.json()),
      fetch(srvB.base + '/api/town/overview').then((r) => r.json()),
    ]);
    assert.equal(ovA.ok, true);
    assert.equal(ovB.ok, true);
    assert.equal(ovA.bridge.connectionState, 'connected');
    assert.equal(ovA.bridge.connected, true);
    assert.equal(ovA.bridge.answered, 1);
    assert.equal(ovA.bridge.reconnectCount, 0);
    assert.equal(ovA.bridge.connectionFailures, 0);
    assert.equal(ovA.bridge.lastDisconnectedAt, 0);
    assert.equal(ovA.bridge.startedAt, Date.UTC(2026, 11, 18, 9, 0, 0));
    assert.equal(ovB.bridge.connectionState, 'reconnecting');
    assert.equal(ovB.bridge.connected, false);
    assert.equal(ovB.bridge.answered, 0);
    assert.equal(ovB.bridge.reconnectCount, 0);
    assert.equal(ovB.bridge.consecutiveConnectionFailures, 1);
    assert.equal(ovB.bridge.connectionFailures, 1);
    assert.equal(ovB.bridge.failures, 1);
    assert.equal(ovB.bridge.lastDisconnectedAt, tBFail);
    assert.equal(ovB.bridge.lastDisconnectReason, 'network');
    assert.equal(ovB.bridge.lastConnectionError, 'NETWORK: ECONNRESET');
    assert.equal(ovB.bridge.startedAt, Date.UTC(2026, 11, 18, 14, 0, 0));
    assert.notDeepEqual(ovA.bridge, ovB.bridge);
    // 旧字段也随各自实例返回
    for (const key of LEGACY_FIELDS) {
      assert.ok(Object.prototype.hasOwnProperty.call(ovA.bridge, key));
      assert.ok(Object.prototype.hasOwnProperty.call(ovB.bridge, key));
    }

    // 只动 A：A 收到成功接触，B 的字段完全不变
    const bBefore = JSON.stringify(ovB.bridge);
    const aContactBefore = ovA.bridge.lastContactAt;
    await clockA.advance(5000);
    const tA2 = clockA.now();
    simA.okTurns([]);
    await clockA.flush();
    const ovA2 = await fetch(srvA.base + '/api/town/overview').then((r) => r.json());
    const ovB2 = await fetch(srvB.base + '/api/town/overview').then((r) => r.json());
    assert.equal(ovA2.bridge.connectionState, 'connected');
    assert.equal(ovA2.bridge.lastContactAt, tA2);
    assert.ok(ovA2.bridge.lastContactAt > aContactBefore);
    assert.equal(ovA2.bridge.reconnectCount, 0);
    assert.equal(JSON.stringify(ovB2.bridge), bBefore, 'A 的成功接触不得改变 B 的状态');

    // 只动 B：B 恢复并计一次重连，A 不受影响
    const aBefore = JSON.stringify(ovA2.bridge);
    simB.queueStatus({ name: '测试镇' });
    simB.okTurns([]);
    await clockB.advance(2000);
    const tBRecover = clockB.now();
    await clockB.flush();
    const ovA3 = await fetch(srvA.base + '/api/town/overview').then((r) => r.json());
    const ovB3 = await fetch(srvB.base + '/api/town/overview').then((r) => r.json());
    assert.equal(ovB3.bridge.connectionState, 'connected');
    assert.equal(ovB3.bridge.lastRecoveredAt, tBRecover);
    assert.equal(ovB3.bridge.reconnectCount, 1);
    assert.equal(ovB3.bridge.consecutiveConnectionFailures, 0);
    assert.equal(ovA3.bridge.connectionState, 'connected');
    assert.equal(JSON.stringify(ovA3.bridge), aBefore, 'B 的恢复不得改变 A 的状态');
    assert.equal(ovA3.bridge.answered, 1);
    assert.equal(ovB3.bridge.answered, 0);
  } finally {
    await hA.bridge.stop().catch(() => {});
    await hB.bridge.stop().catch(() => {});
    if (srvA) await stopConsoleServer(srvA.server);
    if (srvB) await stopConsoleServer(srvB.server);
    fs.rmSync(dirA, { recursive: true, force: true });
    fs.rmSync(dirB, { recursive: true, force: true });
  }
});

// 统一清理可能仍 pending 的假时钟任务，避免测试进程被句柄挂住
for (const item of failures) console.error('FAILED: ' + item.name);
if (failures.length) {
  console.error('town connection status: ' + (passed) + ' passed, ' + failures.length + ' failed');
  process.exitCode = 1;
} else {
  console.log('town connection status: ' + passed + ' passed, 0 failed');
}
