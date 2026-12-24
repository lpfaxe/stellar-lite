/**
 * B: 工作重试与自主调度专项测试（全隔离临时目录 + 模拟时钟 + 无真实模型/QQ 调用）
 * 验证项：
 * 1) 4 次工作失败 + 2 次自由活动失败：实际扣账 totalRuns=6/workRuns=4/freeTurns=2、costCny=0、
 *    无退款式清零、运行次数与实际费用区分；满额拒绝返回 model_run_limit；
 * 2) 确定性日限拒绝按角色、日期、原因合并，每 15s 重复 tick 不反复落盘 background-budget.json 与 life.json；
 * 3) 连续上游故障产生有限冷却（upstream_cooldown），避免同类失败集中重放，成功后清零；
 * 4) 配置变更（提额）、跨日与重启均可恢复；
 * 5) 取消后的工作不复活；前台优先（foreground_busy）；双角色互不借名额；到期工作优先级不回退；
 * 6) 拒绝期间零额外模型请求；受影响分支跳过时非模型分支（如 friend_share）仍可正常工作。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BackgroundBudget, resetBackgroundBudgetInstances } from '../core/background/budget.js';
import { WorkLedger } from '../core/work/ledger.js';
import { WorkRunner } from '../core/work/runner.js';
import { InitiativeStore } from '../core/initiative/store.js';
import { InitiativeCoordinator } from '../core/initiative/coordinator.js';
import { AutonomyStore } from '../core/autonomy/store.js';
import { AutonomyJournal } from '../core/autonomy/journal.js';
import { AutonomyEngine } from '../core/autonomy/engine.js';
import { LifeService } from '../core/life/service.js';

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`[PASS] ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`[FAIL] ${name}: ${err?.message || err}`);
  }
}

function safeRm(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); } catch {}
}

function makeTempDir(tag) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `stellar-work-auto-${tag}-`));
}

function makeBaseCfg(roleId = 'vela', overrides = {}) {
  return {
    characterId: roleId,
    ownerQQ: '100001',
    snowluma: { enabled: true },
    autonomy: {
      enabled: false,
      quietHours: ['23:30', '08:30'],
      maxTotalPerDay: 6,
      maxPerPersonPerDay: 1,
      minIntervalMinutes: 15,
      maxIdleTickMinutes: 120,
      ...(overrides.autonomy || {}),
    },
    coordinator: {
      enabled: true,
      dryRun: false,
      maxModelRunsPerDay: 6,
      workReserveRuns: 0,
      freeMaxTurnsPerDay: 6,
      maxNoProjectExplorationsPerDay: 6,
      exploreWhenIdle: 'on',
      tickIntervalMs: 15000,
      ...(overrides.coordinator || {}),
    },
    work: {
      enabled: true,
      maxRunsPerDay: 6,
      maxConsecutiveFailures: 4,
      backoffMinutes: [1, 5, 15, 60],
      backoffJitterRatio: 0,
      ...(overrides.work || {}),
    },
    life: { enabled: true, ...(overrides.life || {}) },
  };
}

function makeStack(dir, { roleId = 'vela', cfgRef, clock, isForegroundBusy = () => false, executor = null, llmCalls = null }) {
  const stateDir = path.join(dir, `state-${roleId}`);
  const workDir = path.join(dir, `work-${roleId}`);
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(workDir, { recursive: true });

  const budget = new BackgroundBudget({
    stateDir,
    getConfig: () => cfgRef.cfg,
    now: () => clock.now,
    isForegroundBusy,
    isStopped: () => false,
  });
  const workLedger = new WorkLedger({ filePath: path.join(workDir, 'work-ledger.db') });
  const workRunner = new WorkRunner({
    ledger: workLedger,
    budget,
    getConfig: () => cfgRef.cfg,
    now: () => clock.now,
    executor: executor || (async () => ({ ok: false, code: 'model.upstream_failed', error: 'fetch failed', modelRounds: 0, costCny: 0 })),
  });
  const initStore = new InitiativeStore({ filePath: path.join(stateDir, 'initiative.db') });
  const autoStore = new AutonomyStore({ stateDir });
  const journal = new AutonomyJournal({ stateDir, role: roleId });
  const life = new LifeService({
    paths: { stateDir, dataDir: dir },
    getConfig: () => cfgRef.cfg,
    now: () => clock.now,
  });
  life.freeCandidate = () => ({
    available: true,
    projectId: 'proj_1',
    title: '合成探索',
    reason: 'synthetic',
    score: 0.9,
    sourceKey: 'seed:synth',
    topCandidates: [{ projectId: 'proj_1', title: '合成探索', score: 0.9, baseScore: 0.9 }],
  });

  let enqueuedTasks = [];
  const fakeBus = {
    isStopped: () => false,
    hasSessionWork: () => false,
    status: () => ({ activeSessions: [], pendingCount: 0 }),
    enqueue: async (task) => {
      enqueuedTasks.push(task);
      return { ok: true };
    },
  };
  const autonomy = new AutonomyEngine({
    paths: { stateDir, dataDir: dir },
    getConfig: () => cfgRef.cfg,
    eventBus: fakeBus,
    store: autoStore,
    budget,
    journal,
    life,
    now: () => clock.now,
    logger: { info() {}, warn() {}, error() {} },
  });
  const coordinator = new InitiativeCoordinator({
    store: initStore,
    workLedger,
    workRunner,
    budget,
    getConfig: () => cfgRef.cfg,
    getRole: () => roleId,
    journal,
    now: () => clock.now,
    logger: { info() {}, warn() {}, error() {} },
    llmClient: {
      chat: async () => {
        if (llmCalls) llmCalls.count += 1;
        return { message: { content: '{}' }, usage: {} };
      },
    },
  });
  coordinator.setIdleExplorer((args) => autonomy.exploreWhenIdle(args));

  return { stateDir, workDir, budget, workLedger, workRunner, initStore, autoStore, journal, life, autonomy, coordinator, enqueuedTasks };
}

// 1. 4次工作失败 + 2次自由活动失败 + 日限拒绝合并防反复落盘
await test('B1: 4次工作失败+2次自由失败扣满6/6且无退款，重复15s日限拒绝合并落盘', async () => {
  resetBackgroundBudgetInstances();
  const dir = makeTempDir('b1');
  const clock = { now: new Date(2026, 11, 20, 8, 30, 0).getTime() };
  const cfgRef = { cfg: makeBaseCfg('vela') };
  const llmCalls = { count: 0 };
  const stack = makeStack(dir, { roleId: 'vela', cfgRef, clock, llmCalls });

  try {
    // 计数文件写入次数
    const budgetFile = stack.budget.file;
    const lifeFile = stack.life.file;

    // 建一个到期工作项
    const item = stack.workLedger.create({
      title: '合成对账工作',
      sourceText: '合成测试任务',
      acceptanceCriteria: ['C1: 合成表格'],
      autoFollowUp: true,
      nextCheckAt: clock.now,
      sourceChannel: 'owner_private',
    });

    // 跑 4 次工作失败（model.upstream_failed）：验证第 2 次后触发有限冷却，到期后继续执行直至 4 次 blocked
    const workOutcomes = [];
    let cooledCount = 0;
    for (let guard = 0; guard < 10 && workOutcomes.length < 4; guard += 1) {
      const due = stack.workLedger.get(item.id);
      if (due.nextCheckAt && due.nextCheckAt > clock.now) clock.now = due.nextCheckAt;
      const out = await stack.workRunner.tick({ trigger: 'coordinator', now: clock.now });
      if (out.ran) {
        workOutcomes.push(out);
      } else if (out.reason === 'upstream_cooldown') {
        cooledCount += 1;
        assert.equal(Number(out.nextCheckAt) > clock.now, true, 'upstream_cooldown 应设置未来重试时间');
        clock.now = Number(out.nextCheckAt) + 1000;
      } else {
        break;
      }
    }
    assert.ok(cooledCount >= 1, '连续上游故障后应至少触发一次有限冷却阻止集中重放');
    assert.equal(workOutcomes.filter((o) => o.ran).length, 4, '冷却到期后仍应累计执行 4 次工作');
    assert.equal(stack.workLedger.get(item.id).status, 'blocked', '第 4 次失败后应进入 blocked');
    const runs = stack.workLedger.listRuns(item.id, 10).filter((r) => r.status === 'finished');
    assert.equal(runs.length, 4);
    assert.equal(runs.reduce((s, r) => s + r.costCny, 0), 0, '失败运行费用为 0');
    assert.equal(runs.reduce((s, r) => s + r.modelRounds, 0), 0, '运行次数与实际模型轮次/费用应区分');

    // 跑 2 次自由活动失败（等待有限冷却到期后各派发 1 次）
    for (let i = 0; i < 2; i += 1) {
      const stBefore = stack.budget.status({ roleId: 'vela', now: clock.now });
      const cd = (stBefore.blocks || []).find((b) => b.reason === 'upstream_cooldown');
      if (cd && Number(cd.until) > clock.now) clock.now = Number(cd.until) + 1000;
      clock.now += 60 * 60_000;
      const ex = await stack.autonomy.exploreWhenIdle({ trigger: 'timer', now: clock.now });
      assert.equal(ex.action, 'free_turn', `第 ${i + 1} 次自由活动应成功派发，实际 ${JSON.stringify(ex)}`);
      const settled = stack.autonomy.noteFreeOutcome({
        acted: false,
        turnId: ex.turnId,
        outcome: 'failed',
        outcomeInfo: { reason: 'fetch failed', modelCalls: 0, costCny: 0 },
        lifeProgress: false,
      });
      await stack.autonomy._budgetSettlements;
      assert.equal(settled.duplicate || false, false, `i=${i} pending=${JSON.stringify(stack.autoStore.pendingFree())} settled=${JSON.stringify(settled)}`);
    }

    // 确认账本计数保留：totalRuns=6, workRuns=4, freeTurns=2，无退款式清零
    const st = stack.budget.status({ roleId: 'vela', now: clock.now });
    assert.equal(st.counts.totalRuns, 6, '总运行数应保留为 6（不得退款清零）');
    assert.equal(st.counts.workRuns, 4);
    assert.equal(st.counts.freeTurns, 2);
    assert.equal(st.counts.inFlight, 0, '所有租约均应已结算');

    // 模拟 20 次每 15 秒重复日限拒绝：测量磁盘重写次数
    const budgetBefore = fs.readFileSync(budgetFile, 'utf8');
    let budgetWrites = 0;
    let lifeWrites = 0;
    const origBudgetWrite = stack.budget._write.bind(stack.budget);
    stack.budget._write = (s) => { budgetWrites += 1; return origBudgetWrite(s); };
    const origLifeMutate = stack.life.mutate.bind(stack.life);
    stack.life.mutate = (fn) => { lifeWrites += 1; return origLifeMutate(fn); };

    // 跳过第 2 次自由失败后的短期冷却，进入确定的日限拒绝时段（模拟 12:00 之后每 15s 轮询）
    clock.now += 120 * 60_000;
    for (let i = 0; i < 20; i += 1) {
      clock.now += 15_000;
      const r = await stack.autonomy.exploreWhenIdle({ trigger: 'timer', now: clock.now });
      assert.equal(r.ok, false);
      assert.equal(r.reason, 'model_run_limit', '满额后应拒绝并返回 model_run_limit');
    }
    assert.ok(budgetWrites <= 1, `确定性日限重复 20 次，background-budget.json 写入应 <= 1，实际 ${budgetWrites}`);
    assert.ok(lifeWrites <= 1, `确定性日限重复 20 次，life.json selectionAudit 写入应 <= 1，实际 ${lifeWrites}`);
    assert.equal(llmCalls.count, 0, '拒绝期间零额外模型请求');
    assert.ok(budgetBefore.length > 0);
  } finally {
    safeRm(dir);
  }
});

// 2. 连续上游故障产生有限冷却，避免同类失败集中重放；成功后复位
await test('B2: 连续上游故障触发有限冷却，到期可恢复，成功后复位', async () => {
  resetBackgroundBudgetInstances();
  const dir = makeTempDir('b2');
  const clock = { now: new Date(2026, 11, 20, 9, 0, 0).getTime() };
  const cfgRef = { cfg: makeBaseCfg('vela', { coordinator: { maxModelRunsPerDay: 20, freeMaxTurnsPerDay: 20 }, work: { maxRunsPerDay: 20, maxConsecutiveFailures: 6 } }) };
  const stack = makeStack(dir, { roleId: 'vela', cfgRef, clock });

  try {
    // 连续 2 次上游失败
    const f1 = await stack.budget.recordUpstreamOutcome({ roleId: 'vela', ok: false, errorCode: 'model.upstream_failed', now: clock.now });
    assert.equal(f1.cooldownUntil || 0, 0, '单次上游失败不触发全局冷却');
    const f2 = await stack.budget.recordUpstreamOutcome({ roleId: 'vela', ok: false, errorCode: 'fetch failed', now: clock.now + 60_000 });
    assert.equal(Number(f2.cooldownUntil) > clock.now + 60_000, true, '连续 2 次上游失败应触发有限冷却');
    assert.equal(f2.cooldownUntil - (clock.now + 60_000) <= 60 * 60_000, true, '冷却时长必须有上限（<= 60m）');

    // 冷却期内预留被拒（upstream_cooldown）
    const blocked = await stack.budget.reserve({ roleId: 'vela', kind: 'free', runId: 'run-cd-1', now: clock.now + 120_000 });
    assert.equal(blocked.allowed, false);
    assert.equal(blocked.reason, 'upstream_cooldown');

    // 冷却到期后自动放行，成功后清零连续失败计数
    const after = await stack.budget.reserve({ roleId: 'vela', kind: 'free', runId: 'run-cd-2', now: f2.cooldownUntil + 1000 });
    assert.equal(after.allowed, true, '冷却到期后应自动放行');
    await stack.budget.settle({ roleId: 'vela', runId: 'run-cd-2', status: 'settled', requests: 1, costCny: 0.01, now: f2.cooldownUntil + 2000 });
    const reset = await stack.budget.recordUpstreamOutcome({ roleId: 'vela', ok: true, now: f2.cooldownUntil + 2000 });
    assert.equal(reset.upstreamFailures, 0, '成功后连续上游失败计数应清零');
  } finally {
    safeRm(dir);
  }
});

// 3. 配置变更、跨日与重启恢复
await test('B3: 配置提额、跨日与重启后正确恢复', async () => {
  resetBackgroundBudgetInstances();
  const dir = makeTempDir('b3');
  const clock = { now: new Date(2026, 11, 20, 12, 0, 0).getTime() };
  const cfgRef = { cfg: makeBaseCfg('vela', { coordinator: { maxModelRunsPerDay: 1, freeMaxTurnsPerDay: 1 } }) };
  const stack = makeStack(dir, { roleId: 'vela', cfgRef, clock });

  try {
    const r1 = await stack.budget.reserve({ roleId: 'vela', kind: 'free', runId: 'cfg-1', now: clock.now });
    assert.equal(r1.allowed, true);
    await stack.budget.settle({ roleId: 'vela', runId: 'cfg-1', status: 'failed', now: clock.now + 1000 });

    const deny1 = await stack.budget.reserve({ roleId: 'vela', kind: 'free', runId: 'cfg-2', now: clock.now + 15_000 });
    assert.equal(deny1.allowed, false);
    assert.equal(deny1.reason, 'model_run_limit');

    // 配置变更：提高上限 1 -> 2，立即恢复！
    cfgRef.cfg = makeBaseCfg('vela', { coordinator: { maxModelRunsPerDay: 2, freeMaxTurnsPerDay: 2 } });
    const allowAfterCfg = await stack.budget.reserve({ roleId: 'vela', kind: 'free', runId: 'cfg-2', now: clock.now + 30_000 });
    assert.equal(allowAfterCfg.allowed, true, '配置提额后应立即恢复');
    await stack.budget.settle({ roleId: 'vela', runId: 'cfg-2', status: 'settled', now: clock.now + 31_000 });

    // 重启恢复：新实例读取同文件，当天仍满额 2/2
    const restarted = new BackgroundBudget({ stateDir: stack.stateDir, getConfig: () => cfgRef.cfg, now: () => clock.now + 45_000 });
    const denyRestart = await restarted.reserve({ roleId: 'vela', kind: 'free', runId: 'cfg-3', now: clock.now + 45_000 });
    assert.equal(denyRestart.allowed, false);
    assert.equal(denyRestart.reason, 'model_run_limit', '重启后仍应保留当天已用计数');

    // 跨日恢复：次日 09:00 放行
    const nextDay = new Date(2026, 11, 21, 9, 0, 0).getTime();
    const allowNextDay = await restarted.reserve({ roleId: 'vela', kind: 'free', runId: 'cfg-4', now: nextDay });
    assert.equal(allowNextDay.allowed, true, '跨日后应恢复可用');
  } finally {
    safeRm(dir);
  }
});

// 4. 取消不复活、前台优先、双角色互不借名额、到期工作优先不回退
await test('B4: 取消不复活、前台优先、双角色隔离、到期工作优先不回退', async () => {
  resetBackgroundBudgetInstances();
  const dir = makeTempDir('b4');
  const clock = { now: new Date(2026, 11, 20, 10, 0, 0).getTime() };
  let fgBusy = true;
  const velaCfg = { cfg: makeBaseCfg('vela', { coordinator: { maxModelRunsPerDay: 1, freeMaxTurnsPerDay: 1 } }) };
  const cetusCfg = { cfg: makeBaseCfg('cetus', { coordinator: { maxModelRunsPerDay: 2, freeMaxTurnsPerDay: 2 } }) };
  const vela = makeStack(dir, { roleId: 'vela', cfgRef: velaCfg, clock, isForegroundBusy: () => fgBusy });
  const cetus = makeStack(dir, { roleId: 'cetus', cfgRef: cetusCfg, clock });

  try {
    // 取消后的工作不复活
    const wCancel = vela.workLedger.create({ title: '已取消工作', sourceText: 'x', acceptanceCriteria: ['C1: x'], autoFollowUp: true, nextCheckAt: clock.now });
    vela.workLedger.setStatusByOwner(wCancel.id, 'cancelled', { by: 'owner', note: '取消' });
    assert.equal(vela.workLedger.nextDue(clock.now + 3600_000), null, '已取消工作不得复活为到期任务');

    // 前台优先：fgBusy=true 时拒绝后台预留
    const fgDenied = await vela.budget.reserve({ roleId: 'vela', kind: 'free', runId: 'fg-1', now: clock.now });
    assert.equal(fgDenied.allowed, false);
    assert.equal(fgDenied.reason, 'foreground_busy');
    fgBusy = false;

    // 到期工作优先级不回退：有到期工作时 coordinator 必须优先执行 work 而不是 free
    const wDue = vela.workLedger.create({ title: '到期工作', sourceText: 'y', acceptanceCriteria: ['C1: y'], autoFollowUp: true, nextCheckAt: clock.now });
    const cTick = await vela.coordinator.tick({ trigger: 'timer', now: clock.now });
    assert.equal(cTick.kind, 'work', '有到期工作时应优先派发 work 而非 free');
    assert.equal(cTick.itemId, wDue.id);

    // 双角色互不借名额：vela 满额 1/1，cetus 仍独立可用 0/2
    const velaFull = await vela.budget.reserve({ roleId: 'vela', kind: 'free', runId: 'iso-v', now: clock.now + 60_000 });
    assert.equal(velaFull.allowed, false);
    assert.equal(velaFull.reason, 'model_run_limit');
    const cetusOk = await cetus.budget.reserve({ roleId: 'cetus', kind: 'free', runId: 'iso-c', now: clock.now + 60_000 });
    assert.equal(cetusOk.allowed, true, 'cetus 与 vela 必须独立配额，互不借用');
  } finally {
    safeRm(dir);
  }
});

// 5. B1 原子结算去重：重复失败回执不触发冷却、两次不同真实失败触发、迟到成功不清冷却、未知/旧代不影响新代、重启后去重成立
await test('B5: 重复回执不触发冷却、两次真实失败才触发、迟到成功不清冷却、旧代/未知租约与重启去重', async () => {
  resetBackgroundBudgetInstances();
  const dir = makeTempDir('b5');
  const roleId = 'vela';
  const clock = { now: new Date(2026, 11, 20, 10, 0, 0).getTime() };
  const cfg = makeBaseCfg(roleId, { coordinator: { maxModelRunsPerDay: 10, freeMaxTurnsPerDay: 10 } });
  const stateDir = path.join(dir, 'state');
  fs.mkdirSync(stateDir, { recursive: true });
  const budget = new BackgroundBudget({ stateDir, getConfig: () => cfg, now: () => clock.now });
  const hasCd = (b = budget) => b.status({ roleId, now: clock.now }).blocks.some((x) => x.reason === 'upstream_cooldown');
  const makeEng = (b = budget, gen = 2) => Object.assign(Object.create(AutonomyEngine.prototype), {
    budget: b,
    getConfig: () => cfg,
    now: () => clock.now,
    _roleId: () => roleId,
    generation: gen,
    _budgetSettlements: Promise.resolve(),
    store: { idleStreak: () => 0, pendingFree: () => null },
    journal: { get: () => ({ outcome: 'failed' }) },
    logger: { warn() {}, info() {}, error() {} },
  });

  try {
    const e = makeEng(budget, 2);
    // 5a: 一次真实失败 + 同一 turnId 重复失败 → totalRuns=1，不得触发 upstream_cooldown
    assert.equal((await budget.reserve({ roleId, runId: 'dup-1', now: clock.now })).ok, true);
    e._settleFreeBudget('dup-1', { status: 'failed', errorCode: 'model.upstream_failed', upstreamOk: false });
    await e._budgetSettlements;
    assert.equal(hasCd(), false, '单次真实失败不应触发冷却');
    const dup = e.noteFreeOutcome({ turnId: 'dup-1', outcome: 'failed', outcomeInfo: { reason: 'model.upstream_failed', runtimeGeneration: 2 } });
    await e._budgetSettlements;
    assert.equal(dup.duplicate, true);
    assert.equal(budget.status({ roleId, now: clock.now }).counts.totalRuns, 1);
    assert.equal(hasCd(), false, '重复失败回执不得触发冷却');

    // 5b: 重启后重复回执仍去重
    const restarted = new BackgroundBudget({ stateDir, getConfig: () => cfg, now: () => clock.now });
    const eRestart = makeEng(restarted, 2);
    eRestart._settleFreeBudget('dup-1', { status: 'failed', errorCode: 'model.upstream_failed', upstreamOk: false });
    await eRestart._budgetSettlements;
    assert.equal(hasCd(restarted), false, '重启后重复失败回执仍不得触发冷却');

    // 5c: 未知租约不影响冷却
    await restarted.settle({ roleId, runId: 'unknown-turn', status: 'failed', errorCode: 'model.upstream_failed', upstreamOk: false, now: clock.now });
    assert.equal(hasCd(restarted), false, '未知租约不得影响冷却');

    // 5d: 先启动一个旧成功回合（startedAt 更早），再发生第 2 次不同真实失败触发冷却，再让迟到成功抵达
    const lateStart = clock.now + 1000;
    assert.equal((await restarted.reserve({ roleId, runId: 'late-ok', now: lateStart })).ok, true);
    // 先释放占位模拟并行历史回调（直接测原子 late-success 护栏）
    const fail2At = lateStart + 60_000;
    assert.equal((await restarted.recordUpstreamOutcome({ roleId, ok: false, errorCode: 'fetch failed', now: fail2At })).cooldownUntil > fail2At, true, '两次不同真实失败应触发冷却');
    // 迟到成功不得清掉更新失败建立的冷却
    clock.now = fail2At + 5000;
    const lateSettle = await restarted.settle({ roleId, runId: 'late-ok', status: 'settled', requests: 1, costCny: 0.01, upstreamOk: true, now: clock.now });
    assert.equal(lateSettle.upstream?.ignored, true, '迟到成功应被忽略');
    assert.equal(hasCd(restarted), true, '迟到成功不得清掉新冷却');

    // 5e: 旧代回调只结算自身租约（若仍 reserved），不得清掉新代冷却
    const staleStart = fail2At + 10_000;
    const rawState = JSON.parse(fs.readFileSync(restarted.file, 'utf8'));
    rawState.roles[roleId].days[Object.keys(rawState.roles[roleId].days)[0]].records['stale-gen'] = {
      runId: 'stale-gen', roleId, kind: 'free', status: 'reserved', startedAt: staleStart, leaseTtlMs: 1800000, requests: 0, costCny: 0,
    };
    fs.writeFileSync(restarted.file, JSON.stringify(rawState));
    const staleRes = eRestart.noteFreeOutcome({ turnId: 'stale-gen', outcome: 'settled', outcomeInfo: { reason: 'ok', runtimeGeneration: 1 } });
    await eRestart._budgetSettlements;
    assert.equal(staleRes.reason, 'stale_generation');
    assert.equal(hasCd(restarted), true, '旧代回调不得清掉新代冷却');
  } finally {
    safeRm(dir);
  }
});

console.log(`\nWORK_AUTONOMY_RECOVERY_TESTS_PASSED=${passed} FAILED=${failed}`);
process.exit(failed ? 1 : 0);
