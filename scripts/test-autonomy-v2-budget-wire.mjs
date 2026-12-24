// 自主性二期 A · 真实联系发送与角色级 BackgroundBudget 接线定向测试。
// 仅使用临时目录、真实 InitiativeStore/BackgroundBudget、假时钟与假 OneBot/治理器；不访问网络/QQ 或运行期数据。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BackgroundBudget } from '../core/background/budget.js';
import { InitiativeCoordinator, localDayBounds } from '../core/initiative/coordinator.js';
import { InitiativeStore } from '../core/initiative/store.js';

const NOW = new Date(2026, 11, 17, 12, 0, 0, 0).getTime();
let tmpRoot = '';

function baseConfig(overrides = {}) {
  const cfg = {
    characterId: 'cetus', selfName: 'Cetus', ownerQQ: '910001',
    snowluma: { enabled: true },
    reminders: { timeZone: 'Asia/Shanghai' },
    friend: { enabled: true, maxSharesPerDay: 10, maxTotalProactiveMessagesPerDay: 10, noReplyCooldownHours: 0, failureBackoffMinutes: [1, 1, 1, 1] },
    coordinator: { enabled: true, maxModelRunsPerDay: 10, workReserveRuns: 0, freeMaxTurnsPerDay: 10, maxNoProjectExplorationsPerDay: 10 },
    autonomy: { enabled: false, maxTotalPerDay: 10, maxPerPersonPerDay: 10, quietHours: ['23:30', '08:30'] },
    work: { maxRunsPerDay: 10 },
    governance: {},
  };
  for (const key of ['snowluma', 'reminders', 'friend', 'coordinator', 'autonomy', 'work', 'governance']) {
    if (overrides[key] && typeof overrides[key] === 'object') Object.assign(cfg[key], overrides[key]);
  }
  return cfg;
}

function makeWorld(opts = {}) {
  const dir = fs.mkdtempSync(path.join(tmpRoot, 'wire-'));
  const stateDir = path.join(dir, 'state'); fs.mkdirSync(stateDir, { recursive: true });
  const clock = { now: opts.now ?? NOW };
  const cfg = baseConfig(opts.cfg || {});
  const store = new InitiativeStore({ filePath: path.join(dir, 'initiative.db'), now: () => clock.now });
  const budget = opts.noBudget ? null : new BackgroundBudget({
    stateDir, getConfig: () => cfg, now: () => clock.now,
    isForegroundBusy: () => Boolean(opts.foregroundBusy), isStopped: () => false, leaseTtlMs: 30 * 60_000, logger: null,
  });
  const onebot = {
    calls: [],
    async sendPrivateMsg(qq, message) {
      this.calls.push({ qq, message });
      if (opts.sendMode === 'throw') throw new Error('socket timeout');
      if (opts.sendMode === 'missing') return {};
      return { message_id: opts.messageId || 'mid-1001' };
    },
  };
  const governorCalls = [];
  const governor = {
    assertRunning() {},
    async runSend(ctx, meta, fn) {
      governorCalls.push({ ctx, meta });
      if (opts.governorMode === 'throw') throw new Error('governor_denied');
      if (opts.governorMode === 'no_callback') return { ok: true, skipped: true, reason: 'governor_noop' };
      if (opts.governorMode === 'pause_before_callback') store.pauseFriend(clock.now, 'probe_pause');
      return await fn();
    },
  };
  const coordinator = new InitiativeCoordinator({
    store, budget, governor, onebot, getConfig: () => cfg, getRole: () => 'cetus', now: () => clock.now, logger: null,
  });
  return { dir, cfg, store, budget, onebot, governorCalls, coordinator, clock, counter: 0, sourceId: '' };
}

function cleanupWorld(w) { try { w.store.close(); } catch {} try { fs.rmSync(w.dir, { recursive: true, force: true }); } catch {} }

function seedCandidate(w, label = 'A') {
  const now = w.clock.now;
  if (!w.sourceId) w.sourceId = w.store.addSource({ url: 'https://example.com/feed.xml', name: '示例公开来源' }, now).sourceId;
  const n = ++w.counter;
  const slug = String(label).toLowerCase().replace(/[^a-z0-9-]/g, '') + '-' + n;
  const url = 'https://example.com/articles/' + slug;
  const inserted = w.store.insertCandidate({
    sourceId: w.sourceId, title: '公开资料 ' + label + ' ' + n, url, canonicalUrl: url, fingerprint: 'fp-' + slug,
    publishedAt: now - 60_000, fetchedAt: now, excerpt: '一条用于预算接线定向测试的公开摘要',
  }, now);
  w.store.ownerDecide(inserted.candidateId, 'keep', now);
  return { candidateId: inserted.candidateId, sourceId: w.sourceId };
}

function instrumentBudget(budget) {
  const calls = { reserve: [], note: [], confirm: [], settle: [] };
  for (const [name, key] of [['reserve', 'reserve'], ['noteContactAttempt', 'note'], ['confirmOutbound', 'confirm'], ['settle', 'settle']]) {
    const original = budget[name].bind(budget);
    budget[name] = async (...args) => { calls[key].push(args[0]); return await original(...args); };
  }
  return calls;
}

function budgetRecords(w) {
  if (!w.budget || !fs.existsSync(w.budget.file)) return [];
  const raw = JSON.parse(fs.readFileSync(w.budget.file, 'utf8'));
  const out = [];
  for (const role of Object.values(raw.roles || {})) for (const day of Object.values(role.days || {})) for (const [id, rec] of Object.entries(day.records || {})) out.push({ id, ...rec });
  return out;
}
function budgetRecord(w, id) { return budgetRecords(w).find((r) => r.id === id) || null; }

function failBudgetWritesFrom(budget, failAt) {
  const original = budget._write.bind(budget);
  let writes = 0;
  budget._write = function (state) {
    writes += 1;
    if (writes >= failAt) {
      budget.fatalError = 'budget_state_write_failed'; budget.lastError = 'budget_state_write_failed';
      const err = new Error('disk full'); err.code = 'budget_state_write_failed'; throw err;
    }
    return original(state);
  };
  return () => writes;
}

let standalonePassed = 0;
let standaloneFailed = 0;
async function standaloneCase(name, fn) {
  const started = Date.now();
  try { await fn(); standalonePassed += 1; console.log('PASS ' + name + ' (' + (Date.now() - started) + 'ms)'); }
  catch (error) { standaloneFailed += 1; console.error('FAIL ' + name + '\n' + (error.stack || error)); }
}

export async function runAutonomyV2BudgetWireTests({ testCase } = {}) {
  const run = typeof testCase === 'function' ? testCase : standaloneCase;
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'stellar-autonomy-budget-wire-'));
  try {
    await run('BudgetWire B1: 满额工作/筛选/free/contact 对 contact 一致拒绝 model_run_limit，0发送且取消店铺占位', async () => {
      for (const kind of ['work', 'screen', 'free', 'contact']) {
        const w = makeWorld({ cfg: { coordinator: { maxModelRunsPerDay: 1, workReserveRuns: 0, freeMaxTurnsPerDay: 1, maxNoProjectExplorationsPerDay: 10 } } });
        try {
          const pre = await w.budget.reserve({ roleId: 'cetus', kind, runId: 'used-' + kind, now: NOW, meta: { roleId: 'cetus', projectId: kind === 'free' ? 'project-used' : '' } });
          assert.equal(pre.allowed, true, '预置已用席位应允许: ' + kind + ' ' + JSON.stringify(pre));
          const settled = await w.budget.settle({ roleId: 'cetus', runId: 'used-' + kind, status: 'settled', requests: 1, costCny: 0.001, now: NOW });
          assert.equal(settled.ok, true);
          seedCandidate(w, 'full-' + kind);
          const calls = instrumentBudget(w.budget);
          const res = await w.coordinator._shareFriend({ now: NOW, cfg: w.cfg, trigger: 'timer' });
          assert.equal(res.attempted, false, kind + ' 满额不得进入发送');
          assert.equal(res.ok, true, '普通额度拒绝仍是已有 off 语义');
          assert.equal(res.reason, 'model_run_limit', kind + ' 满额应同因');
          assert.equal(res.budgetDenied, true);
          assert.equal(res.budgetReason, 'model_run_limit');
          assert.equal(w.governorCalls.length, 0, kind + ' 不应进入治理器/发送函数');
          assert.equal(w.onebot.calls.length, 0, kind + ' 不应调用 sendPrivateMsg');
          assert.equal(calls.reserve.length, 1);
          assert.equal(calls.reserve[0].kind, 'contact');
          assert.equal(calls.reserve[0].roleId, 'cetus');
          assert.equal(calls.note.length, 0); assert.equal(calls.confirm.length, 0); assert.equal(calls.settle.length, 0);
          const deliveries = w.store.listFriendDeliveries(10);
          assert.equal(deliveries.length, 1);
          assert.equal(deliveries[0].status, 'cancelled', '预算拒绝后应安全取消店铺预约');
          assert.equal(deliveries[0].reason || deliveries[0].errorCode || '', 'model_run_limit');
          const bounds = localDayBounds(NOW);
          const stats = w.store.todayFriendStats(bounds.start, bounds.end);
          assert.equal(stats.used, 0, '已取消的店铺预约不得算已用');
          assert.equal(stats.reserved, 0);
          const st = w.budget.status({ roleId: 'cetus', now: NOW });
          assert.equal(st.paused, false);
          assert.equal(st.counts.totalRuns, 1, '拒绝不得偷加预算用量');
          assert.deepEqual(budgetRecords(w).map((rec) => rec.runId), ['used-' + kind]);
        } finally { cleanupWorld(w); }
      }
    });

    await run('BudgetWire B2: contact 独立每日上限拒绝第二次且0发送，先前已确认席次保留', async () => {
      const w = makeWorld({ cfg: { coordinator: { maxModelRunsPerDay: 10 }, autonomy: { maxTotalPerDay: 1, maxPerPersonPerDay: 10 }, friend: { maxSharesPerDay: 10, maxTotalProactiveMessagesPerDay: 10 } } });
      try {
        seedCandidate(w, 'A'); seedCandidate(w, 'B');
        const calls = instrumentBudget(w.budget);
        const first = await w.coordinator._shareFriend({ now: NOW, cfg: w.cfg, trigger: 'timer' });
        assert.equal(first.ok, true); assert.equal(first.outcome, 'confirmed');
        assert.equal(first.budgetOutcome, 'settled'); assert.equal(first.budgetSettled, true);
        assert.equal(w.onebot.calls.length, 1);
        const second = await w.coordinator._shareFriend({ now: NOW, cfg: w.cfg, trigger: 'timer' });
        assert.equal(second.attempted, false);
        assert.equal(second.reason, 'contact_daily_limit');
        assert.equal(second.budgetDenied, true);
        assert.equal(second.budgetReason, 'contact_daily_limit');
        assert.equal(w.onebot.calls.length, 1, '独立联系日限必须阻止第二次 sendPrivateMsg');
        assert.equal(w.governorCalls.length, 1, '预算拒绝不得进入治理器/发送函数');
        assert.equal(calls.reserve.length, 2);
        assert.equal(calls.note.length, 1); assert.equal(calls.confirm.length, 1); assert.equal(calls.settle.length, 1);
        assert.equal(calls.settle[0].status, 'settled');
        const deliveries = w.store.listFriendDeliveries(10);
        assert.equal(deliveries.length, 2);
        assert.deepEqual(deliveries.map((d) => d.status).sort(), ['cancelled', 'confirmed']);
        const cancelled = deliveries.find((d) => d.status === 'cancelled');
        assert.equal(cancelled.reason || cancelled.errorCode || '', 'contact_daily_limit');
        const stats = w.store.todayFriendStats(localDayBounds(NOW).start, localDayBounds(NOW).end);
        assert.equal(stats.used, 1);
        const st = w.budget.status({ roleId: 'cetus', now: NOW });
        assert.equal(st.counts.totalRuns, 1);
        assert.equal(st.counts.contactAttempts, 1);
        assert.equal(st.counts.outboundConfirmed, 1);
        assert.deepEqual(budgetRecords(w).map((rec) => rec.id), [first.deliveryId]);
        assert.equal(budgetRecord(w, first.deliveryId).status, 'settled');
      } finally { cleanupWorld(w); }
    });

    await run('BudgetWire B3: 成功发送一次—note一次、真实 messageId/store 确认后 confirm 一次并 settle(settled,0,0)；尝试/确认幂等', async () => {
      const w = makeWorld({ messageId: 'mid-success-001' });
      try {
        seedCandidate(w, 'success');
        const calls = instrumentBudget(w.budget);
        const res = await w.coordinator._shareFriend({ now: NOW, cfg: w.cfg, trigger: 'timer' });
        assert.equal(res.ok, true); assert.equal(res.attempted, true); assert.equal(res.ran !== false, true);
        assert.equal(res.kind, 'friend_share'); assert.equal(res.outcome, 'confirmed'); assert.equal(res.status, 'confirmed');
        assert.equal(res.reason, ''); assert.equal(res.messageId, 'mid-success-001');
        assert.equal(res.budgetOutcome, 'settled'); assert.equal(res.budgetSettled, true);
        assert.equal(w.onebot.calls.length, 1); assert.equal(w.onebot.calls[0].qq, '910001');
        assert.match(w.onebot.calls[0].message, /公开资料/);
        assert.equal(w.governorCalls.length, 1);
        assert.deepEqual(w.governorCalls[0].meta, { kind: 'friend_share', target: 'private:910001' });
        assert.equal(calls.reserve.length, 1);
        assert.deepEqual({ roleId: calls.reserve[0].roleId, kind: calls.reserve[0].kind, runId: calls.reserve[0].runId, now: calls.reserve[0].now }, { roleId: 'cetus', kind: 'contact', runId: res.deliveryId, now: NOW });
        assert.deepEqual(calls.reserve[0].meta, { targetKey: '910001', trigger: 'timer', roleId: 'cetus' });
        assert.equal(calls.note.length, 1);
        assert.deepEqual(calls.note[0], { roleId: 'cetus', runId: res.deliveryId, now: NOW, targetKey: '910001' });
        assert.equal(calls.confirm.length, 1);
        assert.deepEqual(calls.confirm[0], { roleId: 'cetus', runId: res.deliveryId, now: NOW, receiptId: 'mid-success-001' });
        assert.equal(calls.settle.length, 1);
        assert.deepEqual(calls.settle[0], { roleId: 'cetus', runId: res.deliveryId, status: 'settled', requests: 0, costCny: 0, now: NOW, errorCode: '' });
        const rec = budgetRecord(w, res.deliveryId);
        assert.equal(rec.status, 'settled'); assert.equal(rec.requests, 0); assert.equal(rec.costCny, 0); assert.equal(rec.errorCode, '');
        assert.equal(rec.contactAttempted, true); assert.equal(rec.receiptId, 'mid-success-001');
        const delivery = w.store.getFriendDelivery(res.deliveryId);
        assert.equal(delivery.status, 'confirmed'); assert.equal(delivery.messageId, 'mid-success-001');
        let st = w.budget.status({ roleId: 'cetus', now: NOW });
        assert.equal(st.paused, false);
        assert.equal(st.counts.totalRuns, 1); assert.equal(st.counts.contactAttempts, 1); assert.equal(st.counts.outboundConfirmed, 1); assert.equal(st.counts.inFlight, 0);
        const againNote = await w.budget.noteContactAttempt({ roleId: 'cetus', runId: res.deliveryId, now: NOW, targetKey: '910001' });
        const againConfirm = await w.budget.confirmOutbound({ roleId: 'cetus', runId: res.deliveryId, now: NOW, receiptId: 'mid-success-001' });
        assert.equal(againNote.duplicate, true, '同联系尝试重复记不得双计');
        assert.equal(againConfirm.duplicate, true, '同回执确认重复记不得双计');
        st = w.budget.status({ roleId: 'cetus', now: NOW });
        assert.equal(st.counts.contactAttempts, 1); assert.equal(st.counts.outboundConfirmed, 1); assert.equal(st.counts.totalRuns, 1);
        assert.equal(budgetRecord(w, res.deliveryId).status, 'settled');
      } finally { cleanupWorld(w); }
    });

    await run('BudgetWire B4: sendPrivateMsg 抛错→店铺保持 pending、预算 unknown 不确认且不再发', async () => {
      const w = makeWorld({ sendMode: 'throw' });
      try {
        seedCandidate(w, 'throw');
        const calls = instrumentBudget(w.budget);
        const res = await w.coordinator._shareFriend({ now: NOW, cfg: w.cfg, trigger: 'timer' });
        assert.equal(res.attempted, true); assert.equal(res.outcome, 'pending'); assert.equal(res.status, 'pending');
        assert.equal(res.reason, 'delivery_unknown_network'); assert.equal(res.messageId, '');
        assert.equal(res.budgetOutcome, 'unknown'); assert.equal(res.budgetSettled, true);
        assert.equal(w.onebot.calls.length, 1); assert.equal(w.governorCalls.length, 1);
        assert.equal(calls.note.length, 1); assert.equal(calls.confirm.length, 0); assert.equal(calls.settle.length, 1);
        assert.equal(calls.settle[0].status, 'unknown'); assert.equal(calls.settle[0].errorCode, 'delivery_unknown_network');
        assert.equal(calls.settle[0].requests, 0); assert.equal(calls.settle[0].costCny, 0);
        const rec = budgetRecord(w, res.deliveryId);
        assert.equal(rec.status, 'unknown'); assert.equal(rec.errorCode, 'delivery_unknown_network'); assert.equal(rec.outboundConfirmedAt, undefined);
        const delivery = w.store.getFriendDelivery(res.deliveryId);
        assert.equal(delivery.status, 'pending'); assert.equal(delivery.errorCode, 'delivery_unknown_network'); assert.equal(delivery.messageId, '');
        const st = w.budget.status({ roleId: 'cetus', now: NOW });
        assert.equal(st.counts.totalRuns, 1); assert.equal(st.counts.contactAttempts, 1); assert.equal(st.counts.outboundConfirmed, 0);
        const again = await w.coordinator._shareFriend({ now: NOW, cfg: w.cfg, trigger: 'timer' });
        assert.notEqual(again.attempted, true, 'pending 未知投递不得自动重发');
        assert.equal(w.onebot.calls.length, 1); assert.equal(w.governorCalls.length, 1);
        assert.equal(budgetRecord(w, res.deliveryId).status, 'unknown');
      } finally { cleanupWorld(w); }
    });

    await run('BudgetWire B5: 返回缺真实 messageId→pending+unknown，不调用 confirmOutbound', async () => {
      const w = makeWorld({ sendMode: 'missing' });
      try {
        seedCandidate(w, 'missing');
        const calls = instrumentBudget(w.budget);
        const res = await w.coordinator._shareFriend({ now: NOW, cfg: w.cfg, trigger: 'timer' });
        assert.equal(res.outcome, 'pending'); assert.equal(res.reason, 'receipt_missing'); assert.equal(res.messageId, '');
        assert.equal(res.budgetOutcome, 'unknown'); assert.equal(res.budgetSettled, true);
        assert.equal(calls.confirm.length, 0); assert.equal(calls.note.length, 1); assert.equal(w.onebot.calls.length, 1);
        assert.equal(w.store.getFriendDelivery(res.deliveryId).status, 'pending');
        assert.equal(budgetRecord(w, res.deliveryId).status, 'unknown');
        assert.equal(w.budget.status({ roleId: 'cetus', now: NOW }).counts.outboundConfirmed, 0);
      } finally { cleanupWorld(w); }
    });

    await run('BudgetWire B6: store.confirmFriendDelivery 非真不发预算确认，预算 unknown 且店铺 pending', async () => {
      const w = makeWorld({ messageId: 'mid-not-persisted' });
      try {
        seedCandidate(w, 'notpersisted');
        const calls = instrumentBudget(w.budget);
        w.store.confirmFriendDelivery = () => false;
        const res = await w.coordinator._shareFriend({ now: NOW, cfg: w.cfg, trigger: 'timer' });
        assert.equal(res.outcome, 'pending'); assert.equal(res.reason, 'receipt_not_persisted');
        assert.equal(res.budgetOutcome, 'unknown'); assert.equal(res.budgetSettled, true);
        assert.equal(calls.note.length, 1); assert.equal(calls.confirm.length, 0); assert.equal(w.onebot.calls.length, 1);
        assert.equal(w.store.getFriendDelivery(res.deliveryId).status, 'pending');
        assert.equal(budgetRecord(w, res.deliveryId).status, 'unknown');
        assert.equal(w.budget.status({ roleId: 'cetus', now: NOW }).counts.outboundConfirmed, 0);
      } finally { cleanupWorld(w); }
    });

    await run('BudgetWire B7: store 已确认但 budget.confirmOutbound 失败→ok:false 可见，不假成功，席位保留 unknown', async () => {
      const w = makeWorld({ messageId: 'mid-budget-confirm-fail' });
      try {
        seedCandidate(w, 'budgetconfirmfail');
        let budgetConfirmAttempts = 0;
        w.budget.confirmOutbound = async () => { budgetConfirmAttempts += 1; return { ok: false, error: 'outbound_reconcile_required' }; };
        const res = await w.coordinator._shareFriend({ now: NOW, cfg: w.cfg, trigger: 'timer' });
        assert.equal(res.attempted, true); assert.equal(res.outcome, 'confirmed'); assert.equal(res.messageId, 'mid-budget-confirm-fail');
        assert.equal(res.ok, false, '预算确认未成功必须可见失败');
        assert.equal(res.reason, 'outbound_reconcile_required'); assert.equal(res.budgetError, 'outbound_reconcile_required');
        assert.equal(res.budgetPhase, 'outbound_confirm'); assert.equal(res.budgetOutcome, 'unknown'); assert.equal(res.budgetSettled, true);
        assert.equal(budgetConfirmAttempts, 1); assert.equal(w.onebot.calls.length, 1);
        assert.equal(w.store.getFriendDelivery(res.deliveryId).status, 'confirmed');
        const rec = budgetRecord(w, res.deliveryId);
        assert.equal(rec.status, 'unknown'); assert.equal(rec.errorCode, 'outbound_reconcile_required');
        const st = w.budget.status({ roleId: 'cetus', now: NOW });
        assert.equal(st.counts.outboundConfirmed, 0); assert.equal(st.counts.totalRuns, 1); assert.equal(st.counts.contactAttempts, 1);
      } finally { cleanupWorld(w); }
    });

    await run('BudgetWire B8: 治理器拒绝/回调前暂停/治理器未进回调均不发送，店铺取消且预算 released 不留占位', async () => {
      for (const mode of ['throw', 'pause_before_callback', 'no_callback']) {
        const w = makeWorld({ governorMode: mode });
        try {
          seedCandidate(w, 'cancel-' + mode);
          const calls = instrumentBudget(w.budget);
          const res = await w.coordinator._shareFriend({ now: NOW, cfg: w.cfg, trigger: 'timer' });
          assert.equal(res.outcome, 'cancelled', mode + ' 应为 cancelled，实得 ' + JSON.stringify(res));
          assert.equal(res.budgetOutcome, 'released', mode + ' 未尝试必须 released');
          assert.equal(res.budgetSettled, true, mode + ' 结算应成功');
          assert.equal(w.onebot.calls.length, 0, mode + ' 不得发消息');
          assert.equal(calls.reserve.length, 1); assert.equal(calls.note.length, 0); assert.equal(calls.confirm.length, 0); assert.equal(calls.settle.length, 1);
          assert.deepEqual({ status: calls.settle[0].status, requests: calls.settle[0].requests, costCny: calls.settle[0].costCny }, { status: 'released', requests: 0, costCny: 0 });
          assert.equal(w.store.listFriendDeliveries(10)[0].status, 'cancelled');
          const rec = budgetRecord(w, res.deliveryId);
          assert.equal(rec.status, 'released', mode + ' 预算席位应 released');
          const stats = w.store.todayFriendStats(localDayBounds(NOW).start, localDayBounds(NOW).end);
          assert.equal(stats.used, 0);
          const st = w.budget.status({ roleId: 'cetus', now: NOW });
          assert.equal(st.counts.totalRuns, 0, mode + ' released 不应占总额'); assert.equal(st.counts.inFlight, 0); assert.equal(st.counts.contactAttempts, 0); assert.equal(st.counts.outboundConfirmed, 0);
        } finally { cleanupWorld(w); }
      }
    });

    await run('BudgetWire B9a: reserve 预算写失败→ok:false 可见、店铺取消、0发送/0治理器', async () => {
      const w = makeWorld();
      try {
        seedCandidate(w, 'reservewritefail');
        const calls = instrumentBudget(w.budget);
        failBudgetWritesFrom(w.budget, 1);
        const res = await w.coordinator._shareFriend({ now: NOW, cfg: w.cfg, trigger: 'timer' });
        assert.equal(res.ok, false); assert.equal(res.attempted, false);
        assert.equal(res.reason, 'budget_state_write_failed'); assert.equal(res.budgetError, 'budget_state_write_failed');
        assert.equal(res.budgetDenied, true);
        assert.equal(w.governorCalls.length, 0); assert.equal(w.onebot.calls.length, 0);
        assert.equal(calls.reserve.length, 1); assert.equal(calls.note.length, 0); assert.equal(calls.confirm.length, 0); assert.equal(calls.settle.length, 0);
        const delivery = w.store.listFriendDeliveries(10)[0];
        assert.equal(delivery.status, 'cancelled');
        assert.equal(w.store.todayFriendStats(localDayBounds(NOW).start, localDayBounds(NOW).end).used, 0);
        const st = w.budget.status({ roleId: 'cetus', now: NOW });
        assert.equal(st.ok, false); assert.equal(st.paused, true); assert.equal(st.lastError, 'budget_state_write_failed');
        assert.deepEqual(budgetRecords(w), []);
      } finally { cleanupWorld(w); }
    });

    await run('BudgetWire B9b: noteContactAttempt 写失败→不调用 sendPrivateMsg，ok:false 可见，店铺明确 failed 防重发，结算失败可见', async () => {
      const w = makeWorld();
      try {
        seedCandidate(w, 'notewritefail');
        const calls = instrumentBudget(w.budget);
        const writes = failBudgetWritesFrom(w.budget, 2);
        const res = await w.coordinator._shareFriend({ now: NOW, cfg: w.cfg, trigger: 'timer' });
        assert.equal(res.attempted, true); assert.equal(res.outcome, 'failed');
        assert.equal(res.ok, false); assert.equal(res.reason, 'budget_state_write_failed');
        assert.equal(res.budgetError, 'budget_state_write_failed'); assert.equal(res.budgetPhase, 'contact_attempt');
        assert.equal(res.budgetOutcome, 'released'); assert.equal(res.budgetSettled, false);
        assert.equal(w.governorCalls.length, 1); assert.equal(w.onebot.calls.length, 0, '尝试记账未成功绝不能发消息');
        assert.equal(calls.note.length, 1); assert.equal(calls.confirm.length, 0); assert.equal(calls.settle.length, 1);
        assert.equal(calls.settle[0].status, 'released');
        const delivery = w.store.getFriendDelivery(res.deliveryId);
        assert.equal(delivery.status, 'failed'); assert.equal(delivery.errorCode, 'budget_contact_attempt_failed'); assert.equal(delivery.messageId, '');
        const rec = budgetRecord(w, res.deliveryId);
        assert.equal(rec.status, 'reserved', '写失败未推进到尝试，磁盘仍是预留，但预算已暂停');
        const st = w.budget.status({ roleId: 'cetus', now: NOW });
        assert.equal(st.paused, true); assert.equal(st.lastError, 'budget_state_write_failed');
        assert.ok(writes() >= 2);
      } finally { cleanupWorld(w); }
    });

    await run('BudgetWire B9c: send 后 confirmOutbound 写失败→实际已发送但 ok:false 可见不假成功，席位保留 unknown，不重发', async () => {
      const w = makeWorld({ messageId: 'mid-confirm-write-fail' });
      try {
        seedCandidate(w, 'confirmwritefail');
        const calls = instrumentBudget(w.budget);
        const writes = failBudgetWritesFrom(w.budget, 3);
        const res = await w.coordinator._shareFriend({ now: NOW, cfg: w.cfg, trigger: 'timer' });
        assert.equal(res.attempted, true); assert.equal(res.outcome, 'confirmed'); assert.equal(res.messageId, 'mid-confirm-write-fail');
        assert.equal(res.ok, false); assert.equal(res.reason, 'budget_state_write_failed'); assert.equal(res.budgetError, 'budget_state_write_failed');
        assert.equal(res.budgetPhase, 'outbound_confirm'); assert.equal(res.budgetOutcome, 'unknown'); assert.equal(res.budgetSettled, false);
        assert.equal(w.onebot.calls.length, 1, '真实发送已发生，不能伪称未发送');
        assert.equal(calls.note.length, 1); assert.equal(calls.confirm.length, 1); assert.equal(calls.settle.length, 1);
        const delivery = w.store.getFriendDelivery(res.deliveryId);
        assert.equal(delivery.status, 'confirmed'); assert.equal(delivery.messageId, 'mid-confirm-write-fail');
        const rec = budgetRecord(w, res.deliveryId);
        assert.equal(rec.status, 'reserved'); assert.equal(rec.outboundConfirmedAt, undefined);
        const st = w.budget.status({ roleId: 'cetus', now: NOW });
        assert.equal(st.paused, true); assert.equal(st.lastError, 'budget_state_write_failed');
        assert.ok(writes() >= 3);
      } finally { cleanupWorld(w); }
    });

    await run('BudgetWire B9d: 成功后 settle 写失败→ok:false/budgetSettled:false 可见，预算预留仍占位，不能假称已结算', async () => {
      const w = makeWorld({ messageId: 'mid-settle-write-fail' });
      try {
        seedCandidate(w, 'settlewritefail');
        const calls = instrumentBudget(w.budget);
        const writes = failBudgetWritesFrom(w.budget, 4);
        const res = await w.coordinator._shareFriend({ now: NOW, cfg: w.cfg, trigger: 'timer' });
        assert.equal(res.attempted, true); assert.equal(res.outcome, 'confirmed'); assert.equal(res.messageId, 'mid-settle-write-fail');
        assert.equal(res.ok, false); assert.equal(res.reason, 'budget_state_write_failed'); assert.equal(res.budgetError, 'budget_state_write_failed');
        assert.equal(res.budgetPhase, 'settle'); assert.equal(res.budgetOutcome, 'settled'); assert.equal(res.budgetSettled, false);
        assert.equal(w.onebot.calls.length, 1);
        assert.equal(calls.note.length, 1); assert.equal(calls.confirm.length, 1); assert.equal(calls.settle.length, 1); assert.equal(calls.settle[0].status, 'settled');
        assert.equal(w.store.getFriendDelivery(res.deliveryId).status, 'confirmed');
        const rec = budgetRecord(w, res.deliveryId);
        assert.equal(rec.status, 'reserved'); assert.equal(rec.receiptId, 'mid-settle-write-fail');
        const st = w.budget.status({ roleId: 'cetus', now: NOW });
        assert.equal(st.paused, true); assert.equal(st.lastError, 'budget_state_write_failed');
        assert.ok(writes() >= 4);
      } finally { cleanupWorld(w); }
    });

    await run('BudgetWire B10: 无 budget 的旧调用方保持原成功路径，不产生预算字段或额外限制', async () => {
      const w = makeWorld({ noBudget: true, messageId: 'mid-legacy-001' });
      try {
        seedCandidate(w, 'legacy');
        const res = await w.coordinator._shareFriend({ now: NOW, cfg: w.cfg, trigger: 'timer' });
        assert.equal(res.ok, true); assert.equal(res.attempted, true); assert.equal(res.outcome, 'confirmed'); assert.equal(res.messageId, 'mid-legacy-001');
        assert.equal(Object.hasOwn(res, 'budgetOutcome'), false); assert.equal(Object.hasOwn(res, 'budgetSettled'), false);
        assert.equal(w.onebot.calls.length, 1); assert.equal(w.governorCalls.length, 1);
        assert.equal(w.store.getFriendDelivery(res.deliveryId).status, 'confirmed');
      } finally { cleanupWorld(w); }
    });
  } finally {
    try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch {}
  }
}

const isDirectRun = Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  await runAutonomyV2BudgetWireTests();
  console.log('autonomy-v2 budget-wire: ' + standalonePassed + ' passed, ' + standaloneFailed + ' failed');
  if (standaloneFailed > 0) process.exitCode = 1;
}
