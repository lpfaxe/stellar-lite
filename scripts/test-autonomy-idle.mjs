import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { AutonomyEngine } from '../core/autonomy/engine.js';
import { AutonomyStore } from '../core/autonomy/store.js';
import { AutonomyJournal } from '../core/autonomy/journal.js';
import { InitiativeCoordinator } from '../core/initiative/coordinator.js';
import { InitiativeStore } from '../core/initiative/store.js';

const tickMs = 15 * 60_000;
function makeWorld(root, opts = {}) {
  const dir = fs.mkdtempSync(path.join(root, 'autonomy-idle-'));
  const stateDir = path.join(dir, 'state'); fs.mkdirSync(stateDir, { recursive: true });
  const env = { now: new Date(2026, 11, 17, 12, 0, 0, 0).getTime(), stopped: false, allowed: true };
  const cfg = {
    characterId: 'cetus', selfName: 'Cetus', ownerQQ: '910001',
    autonomy: { enabled: false, mode: 'free', dryRun: false, tickMinutes: 15, maxIdleTickMinutes: 120, maxTotalPerDay: 6, maxPerPersonPerDay: 3, quietHours: ['23:30', '08:30'], ...(opts.autonomy || {}) },
    coordinator: { enabled: true, dryRun: false, tickIntervalMs: 15000, maxModelRunsPerDay: 6, pollMinutes: 60, exploreWhenIdle: 'on', ...(opts.coordinator || {}) },
    work: { enabled: false, ...(opts.work || {}) },
    governance: {},
  };
  const tasks = [], enqueues = []; let settle = null;
  const bus = opts.bus || {
    isStopped: () => env.stopped,
    hasSessionWork: (k) => k === 'autonomy:free' && tasks.some((t) => !t.done),
    status: () => ({ activeSessions: tasks.some((t) => !t.done) ? ['autonomy:free'] : [], pendingCount: 0 }),
    enqueue: (task) => {
      enqueues.push(task); const row = { done: false }; tasks.push(row);
      return new Promise((resolve) => { settle = (v = { ok: true }) => { row.done = true; resolve(v); }; });
    },
  };
  const store = new AutonomyStore({ stateDir });
  const journal = new AutonomyJournal({ stateDir, role: 'cetus', aggregateWindowMs: 0 });
  const life = opts.life || { freeCandidate: ({ now }) => ({ available: true, projectId: 'project-1', title: '观鸟', reason: 'next_step', score: 0.8, now }) };
  const engine = new AutonomyEngine({
    paths: { stateDir }, getConfig: () => cfg, logger: null, memoryService: null, notesStore: null,
    socialStore: null, eventBus: bus, llmClient: null, usageLedger: { checkBudget: () => ({ allowed: env.allowed }) },
    mind: null, store, journal, life, now: () => env.now, leaseTtlMs: 30 * 60_000,
  });
  const initiativeStore = new InitiativeStore({ filePath: path.join(dir, 'initiative.db'), now: () => env.now });
  const coordinator = new InitiativeCoordinator({
    store: initiativeStore, workLedger: opts.workLedger || null, workRunner: opts.workRunner || null,
    llmClient: null, usageLedger: { checkBudget: () => ({ allowed: env.allowed }), todaySummary: () => ({ limitedCostCny: 0, dailyLimitCny: 5 }) },
    governor: null, onebot: null, socialStore: null, getConfig: () => cfg, getRole: () => 'cetus', journal,
    feedFetcher: async () => { throw new Error('不应抓取'); }, now: () => env.now, logger: null,
  });
  coordinator.setIdleExplorer((args) => engine.exploreWhenIdle(args));
  const finish = (v = { ok: true }) => { if (settle) { const f = settle; settle = null; f(v); } };
  return { dir, stateDir, env, cfg, tasks, enqueues, bus, store, journal, engine, coordinator, life, finish, initiativeStore };
}
const cleanup = (w) => { try { w.coordinator.stop(); w.engine.stop(); w.initiativeStore.close(); } catch {} fs.rmSync(w.dir, { recursive: true, force: true }); };

export async function runAutonomyIdleTests({ testCase, tmpRoot }) {
  await testCase('Autonomy Idle A1: 协调器 no_due 共享派发一次，flag/锁/结果摘要完整', async () => {
    const w = makeWorld(tmpRoot);
    try {
      const first = await w.coordinator.tick({ trigger: 'timer' });
      assert.equal(first.ran, true); assert.equal(first.kind, 'free'); assert.equal(first.explore.action, 'free_turn');
      assert.equal(w.enqueues.length, 1);
      const t = w.enqueues[0];
      assert.equal(t.sessionKey, 'autonomy:free'); assert.equal(t.conversationKey, '');
      assert.equal(t.autonomySelf, true); assert.equal(t.isOwner, false); assert.equal(t.trusted, false);
      assert.equal(t.executionSource, 'autonomy'); assert.equal(t.category, 'other');
      assert.ok(t.autonomyTurnId);
      const second = await w.coordinator.tick({ trigger: 'timer' });
      assert.equal(second.ran, false); assert.equal(w.enqueues.length, 1);
      assert.equal(second.explore.reason, 'free_in_flight');
      const settled = w.engine.noteFreeOutcome({ acted: false, turnId: t.autonomyTurnId, outcomeInfo: { durationMs: 1234, modelCalls: 2, costCny: 0.0123 }, lifeProgress: false });
      assert.equal(settled.ok !== false, true);
      w.engine.noteFreeOutcome({ acted: false, turnId: t.autonomyTurnId, outcomeInfo: { durationMs: 999, modelCalls: 4, costCny: 9 }, lifeProgress: false });
      const dup = w.engine.noteFreeOutcome({ acted: true, turnId: t.autonomyTurnId });
      assert.equal(dup.duplicate, true, '同一回合只能结算一次');
      assert.equal(w.store.idleStreak(), 1, '失败/无行动只退避一次');
      w.finish({ ok: true }); await new Promise((r) => setImmediate(r));
      const sum = w.journal.summary({ now: w.env.now });
      assert.equal(sum.latest.turnId, t.autonomyTurnId); assert.equal(sum.latest.outcome, 'no_action');
      assert.equal(sum.latest.modelCalls, 2); assert.ok(Math.abs(sum.latest.costCny - 0.0123) < 1e-9);
      assert.equal(sum.latest.durationMs, 1234);
      assert.ok(!JSON.stringify(sum).includes('想'), '摘要不保存正文/推理');
    } finally { cleanup(w); }
  });

  await testCase('Autonomy Idle A2: off/shadow 不唤醒模型、不消费任务，旧模式仍走共享派发', async () => {
    const off = makeWorld(tmpRoot, { coordinator: { exploreWhenIdle: 'off' } });
    try {
      const r = await off.coordinator.tick({ trigger: 'timer' });
      assert.equal(r.ran, false); assert.equal(r.explore.reason, 'explore_disabled'); assert.equal(off.enqueues.length, 0);
      assert.equal(off.store.status(off.env.now).total, 0);
    } finally { cleanup(off); }
    const sh = makeWorld(tmpRoot, { coordinator: { exploreWhenIdle: 'shadow' } });
    try {
      const r = await sh.coordinator.tick({ trigger: 'timer' });
      assert.equal(r.ran, false); assert.equal(r.explore.decision, 'shadow'); assert.equal(r.explore.wouldRun, true);
      assert.equal(sh.enqueues.length, 0); assert.equal(sh.store.status(sh.env.now).total, 0);
      assert.equal(sh.journal.summary({ now: sh.env.now }).latest.decision, 'shadow');
    } finally { cleanup(sh); }
    const legacy = makeWorld(tmpRoot, { autonomy: { enabled: true }, coordinator: { enabled: false } });
    try {
      const r = await legacy.engine.tick({ force: true });
      assert.equal(r.action, 'free_turn'); assert.equal(legacy.enqueues.length, 1);
      const c = await legacy.engine.exploreWhenIdle({ trigger: 'timer', now: legacy.env.now });
      assert.equal(c.ok, false); assert.equal(c.reason, 'coordinator_disabled'); assert.equal(legacy.enqueues.length, 1);
    } finally { cleanup(legacy); }
  });

  await testCase('Autonomy Idle A3: 双开/双关、急停、安静、预算、日限、冷却、事件积压门禁', async () => {
    const dual = makeWorld(tmpRoot, { autonomy: { enabled: true } });
    try {
      const r = await dual.coordinator.tick({ trigger: 'timer' });
      assert.equal(r.reason, 'legacy_autonomy_enabled'); assert.equal(dual.enqueues.length, 0);
      const e = await dual.engine.exploreWhenIdle({ now: dual.env.now });
      assert.equal(e.reason, 'legacy_autonomy_enabled'); assert.equal(dual.enqueues.length, 0);
    } finally { cleanup(dual); }
    const bothOff = makeWorld(tmpRoot, { coordinator: { enabled: false } });
    try {
      const r = await bothOff.engine.exploreWhenIdle({ now: bothOff.env.now });
      assert.equal(r.reason, 'coordinator_disabled');
      const d = await bothOff.engine.tick({ force: true });
      assert.equal(d.reason, 'disabled'); assert.equal(bothOff.enqueues.length, 0);
    } finally { cleanup(bothOff); }
    const w = makeWorld(tmpRoot);
    try {
      w.env.stopped = true; assert.equal((await w.engine.exploreWhenIdle({ now: w.env.now })).reason, 'stopped');
      w.env.stopped = false; w.env.now = new Date(2026, 11, 17, 23, 45).getTime();
      assert.equal((await w.engine.exploreWhenIdle({ now: w.env.now })).reason, 'quiet_hours');
      assert.equal((await w.engine.exploreWhenIdle({ now: w.env.now, force: true })).reason, 'quiet_hours');
      w.env.now = new Date(2026, 11, 17, 12, 0).getTime(); w.env.allowed = false;
      assert.equal((await w.engine.exploreWhenIdle({ now: w.env.now })).reason, 'budget');
      w.env.allowed = true;
      for (let i = 0; i < 6; i += 1) w.store.record({ targetKey: 'autonomy:free', status: 'free_turn', count: true, now: w.env.now });
      assert.equal((await w.engine.exploreWhenIdle({ now: w.env.now })).reason, 'total_daily_cap');
    } finally { cleanup(w); }
    const busy = makeWorld(tmpRoot, { bus: { isStopped: () => false, hasSessionWork: () => false, status: () => ({ activeSessions: ['owner:chat'], pendingCount: 0 }), enqueue: () => { throw new Error('不得入队'); } } });
    try { assert.equal((await busy.engine.exploreWhenIdle({ now: busy.env.now })).reason, 'busy'); } finally { cleanup(busy); }
  });

  await testCase('Autonomy Idle A4: 跨天恢复、旧租约转 unknown 不自动重试、到期工作抢占', async () => {
    const w = makeWorld(tmpRoot);
    try {
      const first = await w.engine.exploreWhenIdle({ trigger: 'timer', now: w.env.now });
      assert.equal(first.action, 'free_turn'); const t = w.enqueues[0];
      // 不结算、模拟进程崩溃：新实例在租约过期后只标未知并释放租约，不补发。
      const nextDay = w.env.now + 24 * 3600_000;
      const e2 = new AutonomyEngine({ paths: { stateDir: w.stateDir }, getConfig: () => w.cfg, logger: null, memoryService: null, notesStore: null, socialStore: null, eventBus: w.bus, llmClient: null, usageLedger: { checkBudget: () => ({ allowed: true }) }, mind: null, store: new AutonomyStore({ stateDir: w.stateDir }), journal: w.journal, life: w.life, now: () => nextDay, leaseTtlMs: 30 * 60_000 });
      const expired = await e2.exploreWhenIdle({ trigger: 'timer', now: nextDay });
      assert.equal(expired.reason, 'lease_expired'); assert.equal(w.enqueues.length, 1);
      assert.equal(e2.store.pendingFree(), null);
      assert.equal(w.journal.summary({ now: nextDay }).latest.outcome, 'unknown');
      assert.equal(w.journal.summary({ now: nextDay }).latest.turnId, t.autonomyTurnId);
      // 前一个假 enqueue 还悬着，换成独立世界验证跨日重新派发。
    } finally { cleanup(w); }
    const w2 = makeWorld(tmpRoot);
    try {
      const first = await w2.engine.exploreWhenIdle({ trigger: 'timer', now: w2.env.now });
      assert.equal(first.action, 'free_turn'); const t = w2.enqueues[0];
      w2.engine.noteFreeOutcome({ acted: true, turnId: t.autonomyTurnId, outcomeInfo: { modelCalls: 1, costCny: 0.001 }, lifeProgress: true });
      w2.finish({ ok: true }); await new Promise((r) => setImmediate(r));
      const nextDay = w2.env.now + 24 * 3600_000; w2.env.now = nextDay;
      const e2 = new AutonomyEngine({ paths: { stateDir: w2.stateDir }, getConfig: () => w2.cfg, logger: null, memoryService: null, notesStore: null, socialStore: null, eventBus: w2.bus, llmClient: null, usageLedger: { checkBudget: () => ({ allowed: true }) }, mind: null, store: new AutonomyStore({ stateDir: w2.stateDir }), journal: w2.journal, life: w2.life, now: () => nextDay });
      const again = await e2.exploreWhenIdle({ trigger: 'timer', now: nextDay });
      assert.equal(again.action, 'free_turn'); assert.equal(w2.enqueues.length, 2);
    } finally { cleanup(w2); }
    const due = new Date(2026, 11, 17, 12, 0).getTime(); let explored = 0;
    const wd = makeWorld(tmpRoot, { work: { enabled: true }, workLedger: { nextDue: () => ({ id: 'w1', dueAt: due }), countModelRuns: () => 0 }, workRunner: { tick: async () => ({ ok: true, ran: true, runId: 'r1', outcome: 'finished' }) } });
    try { wd.coordinator.setIdleExplorer(() => { explored += 1; return { ok: true }; }); const r = await wd.coordinator.tick({ trigger: 'timer' }); assert.equal(r.ran, true); assert.equal(explored, 0); } finally { cleanup(wd); }
    const fail = makeWorld(tmpRoot, { work: { enabled: true }, workLedger: { nextDue: () => ({ id: 'w2', dueAt: due }), countModelRuns: () => 0 }, workRunner: { tick: async () => ({ ok: false, ran: false, reason: 'execution_failed' }) } });
    try { fail.coordinator.setIdleExplorer(() => { explored += 1; return { ok: true }; }); const r = await fail.coordinator.tick({ trigger: 'timer' }); assert.equal(r.ok, false); assert.equal(explored, 0); } finally { cleanup(fail); }
  });
}
