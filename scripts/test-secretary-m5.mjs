import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { InitiativeStore } from '../core/initiative/store.js';
import { InitiativeCoordinator, buildFriendShareMessage, localDayBounds } from '../core/initiative/coordinator.js';
import { ExecutionGovernor } from '../core/security/execution-governor.js';

const DAY = 24 * 3600 * 1000;
const OWNER = '910002';

function makeUsage() {
  const state = { checks: [] };
  return {
    state,
    checkBudget(category, peerId, opts = {}) { state.checks.push({ category, peerId, ...opts }); return { allowed: true, summary: {} }; },
    record() { throw new Error('friend sharing must not record a model call'); },
    todaySummary() { return { limitedCostCny: 0.1, dailyLimitCny: 1.5 }; },
  };
}

function baseConfig(overrides = {}) {
  const base = {
    ownerQQ: OWNER,
    snowluma: { enabled: true },
    coordinator: {
      enabled: true, dryRun: false, tickIntervalMs: 1000, maxModelRunsPerDay: 6, maxCandidatesPerScreen: 3,
      maxSourceFetchesPerTick: 2, minWorthScore: 0.6, maxAgeHours: 72, pollMinutes: 60,
      maxItemsPerFetch: 20, topics: [], excludeTopics: [], screenBackoffMinutes: [5, 15, 60, 120],
      sourceBackoffMinutes: [5, 15, 60, 180], backoffJitterRatio: 0,
    },
    work: { enabled: false },
    autonomy: { enabled: false, quietHours: ['23:30', '08:30'] },
    governance: { autonomyDailyQQPerPerson: 5, autonomyDailyQQTotal: 5 },
    friend: { enabled: true, maxSharesPerDay: 1, maxTotalProactiveMessagesPerDay: 2, noReplyCooldownHours: 0, failureBackoffMinutes: [30, 120, 360, 720] },
  };
  return {
    ...base, ...overrides,
    snowluma: { ...base.snowluma, ...(overrides.snowluma || {}) },
    coordinator: { ...base.coordinator, ...(overrides.coordinator || {}) },
    work: { ...base.work, ...(overrides.work || {}) },
    autonomy: { ...base.autonomy, ...(overrides.autonomy || {}) },
    governance: { ...base.governance, ...(overrides.governance || {}) },
    friend: { ...base.friend, ...(overrides.friend || {}) },
  };
}

function makeOneBot(handler = null) {
  const calls = [];
  return {
    calls,
    async sendPrivateMsg(target, text) {
      calls.push({ target: String(target), text });
      if (handler) return handler(calls.length, calls[calls.length - 1]);
      return { message_id: 'fake-msg-' + calls.length };
    },
  };
}

function addSource(store, label, now, nextFetchAt = now + DAY) {
  const src = store.addSource({ url: 'https://example.org/m5/feeds/' + label + '.xml', name: 'M5 源 ' + label }, now);
  store.recordSourceSuccess(src.sourceId, { now, nextFetchAt });
  return store.listSources().find((item) => item.sourceId === src.sourceId);
}

function keepCandidate(store, sourceId, label, now, { title = '', angle = '', publishedAt = null } = {}) {
  const text = title || ('M5 候选 ' + label);
  const url = 'https://example.org/m5/posts/' + encodeURIComponent(label);
  const inserted = store.insertCandidate({
    sourceId, title: text, url, canonicalUrl: url, excerpt: '公开短摘要 ' + label,
    excerptHash: 'm5h-' + label, fingerprint: 'm5fp-' + label + '-' + now,
    publishedAt: publishedAt === null ? now - 3600000 : publishedAt, fetchedAt: now, createdAt: now, author: '测试作者',
  }, now);
  assert.equal(inserted.inserted, true, 'fixture candidate must be inserted: ' + label);
  const chosen = store.ownerDecide(inserted.candidateId, 'keep', now + 1);
  assert.equal(chosen.changed, true, 'fixture candidate must become kept');
  if (angle) store.db.prepare('UPDATE candidates SET angle=?, screen_verdict=?, score=? WHERE candidate_id=?').run(angle, 'recommend', 0.9, inserted.candidateId);
  return { candidateId: inserted.candidateId, title: text, url, sourceId, angle };
}

function makeEnv(dir, { now, config = null, onebot = null, governorFactory = null, socialStore = null } = {}) {
  const clock = { now };
  const store = new InitiativeStore({ filePath: path.join(dir, 'initiative.db'), now: () => clock.now });
  const cfg = config || baseConfig();
  const usage = makeUsage();
  const env = {
    dir, clock, store, cfg, usage, stopped: false,
    onebot: onebot || makeOneBot(),
    llm: { calls: 0, async chat() { this.calls += 1; throw new Error('model_should_not_be_called_for_friend_share'); } },
  };
  env.realGovernor = new ExecutionGovernor({ stateDir: path.join(dir, 'state'), getConfig: () => env.cfg, now: () => env.clock.now, stopCheck: () => env.stopped });
  env.governor = governorFactory ? governorFactory(env) : env.realGovernor;
  env.coordinator = new InitiativeCoordinator({
    store: env.store, workLedger: null, workRunner: null, llmClient: env.llm, usageLedger: env.usage,
    governor: env.governor, onebot: env.onebot, socialStore, getConfig: () => env.cfg,
    feedFetcher: async () => { throw new Error('feed_must_not_be_fetched_in_friend_fixture'); },
    now: () => env.clock.now, logger: { warn() {} },
  });
  return env;
}

function governorAuditText(env) {
  const file = path.join(env.dir, 'state', 'governor-audit.jsonl');
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
}

export async function runSecretaryM5Tests({ testCase, app, tmpRoot, srv }) {
  const noon = new Date(2026, 11, 14, 12, 0, 0, 0).getTime();
  const night = new Date(2026, 11, 14, 23, 45, 0, 0).getTime();
  const boundsAt = (t) => localDayBounds(t);

  await testCase('Test 108: M5 朋友投递存储 — 仅 kept、逐日额度、回执确认、暂停/静默持久、崩溃恢复不自动重发、审计脱敏', async () => {
    const dir = fs.mkdtempSync(path.join(tmpRoot, 'm5-108-'));
    let store = new InitiativeStore({ filePath: path.join(dir, 'initiative.db') });
    try {
      const src = addSource(store, 'store', noon);
      const a = keepCandidate(store, src.sourceId, 'store-a', noon);
      const b = keepCandidate(store, src.sourceId, 'store-b', noon);
      assert.equal(store.listFriendReadyCandidates(5).length, 2);
      assert.equal(store.isFriendPaused(), false);

      let bound = boundsAt(noon);
      let r = store.reserveFriendDelivery({ candidateId: a.candidateId, now: noon, dayStart: bound.start, dayEnd: bound.end, maxSharesPerDay: 1, maxTotalProactiveMessagesPerDay: 2 });
      assert.equal(r.ok, true);
      const d1 = r.delivery;
      assert.equal(d1.status, 'reserved');
      assert.equal(d1.candidateTitle, a.title);
      assert.equal(store.todayFriendStats(bound.start, bound.end).used, 1);
      r = store.reserveFriendDelivery({ candidateId: b.candidateId, now: noon, dayStart: bound.start, dayEnd: bound.end, maxSharesPerDay: 1, maxTotalProactiveMessagesPerDay: 2 });
      assert.equal(r.ok, false);
      assert.equal(r.reason, 'friend_daily_limit');
      assert.equal(r.used, 1);

      const tomorrow = noon + DAY;
      bound = boundsAt(tomorrow);
      r = store.reserveFriendDelivery({ candidateId: a.candidateId, now: tomorrow, dayStart: bound.start, dayEnd: bound.end, maxSharesPerDay: 2, maxTotalProactiveMessagesPerDay: 3 });
      assert.equal(r.reason, 'already_attempted');
      assert.equal(store.beginFriendDelivery(d1.deliveryId, noon), true);
      assert.equal(store.beginFriendDelivery(d1.deliveryId, noon), false);
      assert.equal(store.confirmFriendDelivery(d1.deliveryId, { finishedAt: noon, messageId: '   ' }), false);
      assert.equal(store.confirmFriendDelivery(d1.deliveryId, { finishedAt: noon, messageId: ' receipt-1 ' }), true);
      assert.equal(store.confirmFriendDelivery(d1.deliveryId, { finishedAt: noon, messageId: 'receipt-1' }), true);
      assert.equal(store.getFriendDelivery(d1.deliveryId).status, 'confirmed');
      assert.equal(store.getFriendDelivery(d1.deliveryId).messageId, 'receipt-1');
      assert.equal(store.todayFriendStats(boundsAt(noon).start, boundsAt(noon).end).confirmed, 1);

      const c = keepCandidate(store, src.sourceId, 'store-c', noon);
      r = store.reserveFriendDelivery({ candidateId: c.candidateId, now: tomorrow, dayStart: bound.start, dayEnd: bound.end, maxSharesPerDay: 2, maxTotalProactiveMessagesPerDay: 3 });
      assert.equal(r.ok, true);
      const d2 = r.delivery;
      assert.equal(store.beginFriendDelivery(d2.deliveryId, tomorrow), true);
      assert.equal(store.markFriendDeliveryPending(d2.deliveryId, { finishedAt: tomorrow, errorCode: 'receipt_missing' }), true);
      assert.equal(store.markFriendDeliveryPending(d2.deliveryId, { finishedAt: tomorrow, errorCode: 'other' }), true);
      assert.equal(store.getFriendDelivery(d2.deliveryId).status, 'pending');
      assert.equal(store.getFriendDelivery(d2.deliveryId).errorCode, 'receipt_missing');
      assert.equal(store.cancelFriendDelivery(d2.deliveryId, { now: tomorrow + 1, reason: 'must_not_cancel_pending' }), false);
      assert.equal(store.todayFriendStats(bound.start, bound.end).used, 1);

      const e = keepCandidate(store, src.sourceId, 'store-e', noon);
      const day3 = noon + 2 * DAY;
      bound = boundsAt(day3);
      r = store.reserveFriendDelivery({ candidateId: e.candidateId, now: day3, dayStart: bound.start, dayEnd: bound.end, maxSharesPerDay: 2, maxTotalProactiveMessagesPerDay: 3 });
      assert.equal(r.ok, true);
      const paused = store.pauseFriend(day3, 'owner_console');
      assert.equal(paused.paused, true);
      assert.equal(paused.cancelledReserved, 1);
      assert.equal(store.getFriendDelivery(r.delivery.deliveryId).status, 'cancelled');
      assert.equal(store.getFriendDelivery(r.delivery.deliveryId).errorCode, 'friend_paused');
      assert.equal(store.pauseFriend(day3 + 1).cancelledReserved, 0);
      assert.equal(store.isFriendPaused(), true);
      assert.equal(store.resumeFriend(day3 + 2).paused, false);
      assert.equal(store.isFriendPaused(), false);

      // 真正进入 sending 的进程重启后只能保守转 pending，绝不自动重放。
      const f = keepCandidate(store, src.sourceId, 'store-f', noon);
      r = store.reserveFriendDelivery({ candidateId: f.candidateId, now: day3 + 10, dayStart: bound.start, dayEnd: bound.end, maxSharesPerDay: 5, maxTotalProactiveMessagesPerDay: 5 });
      assert.equal(r.ok, true);
      const idSending = r.delivery.deliveryId;
      assert.equal(store.beginFriendDelivery(idSending, day3 + 11), true);
      // reserved 在重启时释放为 cancelled；sending 转 pending。
      const g = keepCandidate(store, src.sourceId, 'store-g', noon);
      r = store.reserveFriendDelivery({ candidateId: g.candidateId, now: day3 + 12, dayStart: bound.start, dayEnd: bound.end, maxSharesPerDay: 5, maxTotalProactiveMessagesPerDay: 5 });
      assert.equal(r.ok, true);
      const idReserved = r.delivery.deliveryId;
      store.close();
      store = new InitiativeStore({ filePath: path.join(dir, 'initiative.db'), now: () => day3 + 1000 });
      assert.equal(store.getFriendDelivery(idSending).status, 'pending');
      assert.equal(store.getFriendDelivery(idSending).errorCode, 'process_interrupted_before_receipt');
      assert.equal(store.getFriendDelivery(idReserved).status, 'cancelled');
      assert.equal(store.getFriendDelivery(idReserved).errorCode, 'process_interrupted_before_send');
      assert.equal(store.todayFriendStats(bound.start, bound.end).pending, 1);
      assert.equal(store.todayFriendStats(bound.start, bound.end).used, 1);
      assert.equal(store.listFriendReadyCandidates(10).some((x) => x.candidateId === f.candidateId || x.candidateId === g.candidateId), false);

      store.pauseFriend(day3 + 2000, 'owner_console');
      store.close();
      store = new InitiativeStore({ filePath: path.join(dir, 'initiative.db'), now: () => day3 + 3000 });
      assert.equal(store.isFriendPaused(), true, 'pause must survive restart');
      store.resumeFriend(day3 + 4000);

      const marker = 'sk-abcdef123456';
      store.addAudit('friend.custom', { reason: marker + ' https://example.org/private?x=1 ' + 'a'.repeat(64), candidateId: a.candidateId, count: 1 }, day3 + 5000);
      const audit = store.recentAudit(300);
      const json = JSON.stringify(audit);
      assert.equal(json.includes(marker), false);
      assert.equal(json.includes('https://example.org/private'), false);
      assert.equal(json.includes('a'.repeat(32)), false);
      assert.equal(json.includes(a.title), false);
      assert.equal(json.includes('公开短摘要'), false);
      assert.ok(audit.some((x) => x.kind === 'friend.delivered'));
      assert.ok(audit.some((x) => x.kind === 'friend.delivery_unknown'));
      assert.ok(audit.some((x) => x.kind === 'friend.pause'));
    } finally {
      try { store.close(); } catch {}
      try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {}
    }
  });

  await testCase('Test 109: M5 受控朋友分享 — 仅主人私聊、keep 后发送、诚实时态与原文链接、回执确认、逐日额度、无模型无 outbox、无正文审计', async () => {
    const dir = fs.mkdtempSync(path.join(tmpRoot, 'm5-109-'));
    const env = makeEnv(dir, { now: noon });
    try {
      const src = addSource(env.store, 'normal', noon);
      const a = keepCandidate(env.store, src.sourceId, 'normal-a', noon, { title: '秘密标题不应进审计：一篇值得看的文章', angle: '可用于解释部署成本 https://tracker.example/hidden 的观察' });
      const b = keepCandidate(env.store, src.sourceId, 'normal-b', noon);
      const first = await env.coordinator.tick({ trigger: 'timer', now: noon });
      assert.equal(first.ok, true);
      assert.equal(first.kind, 'friend_share');
      assert.equal(first.ran, true);
      assert.equal(first.outcome, 'confirmed');
      assert.equal(first.status, 'confirmed');
      assert.equal(first.messageId, 'fake-msg-1');
      assert.equal(env.onebot.calls.length, 1);
      assert.equal(env.onebot.calls[0].target, OWNER);
      assert.notEqual(env.onebot.calls[0].target, 'private:' + OWNER);
      const text = env.onebot.calls[0].text;
      assert.ok(text.includes(a.title));
      assert.ok(text.includes('刚看到一条公开消息'));
      assert.ok(text.includes('仅凭标题和摘要的初步判断'));
      assert.ok(text.includes('还没读全文，也没有独立核实'));
      assert.ok(text.includes(a.url));
      assert.ok(text.includes('来源：M5 源 normal'));
      assert.ok(text.includes('部署成本'));
      assert.equal(text.includes('tracker.example'), false, 'tracking URL in angle must be removed');
      assert.equal(text.includes('http://'), false);
      assert.equal(text.includes('system'), false);
      assert.equal(env.llm.calls, 0);
      assert.equal(env.usage.state.checks.length, 0);

      const deliveries = env.store.listFriendDeliveries(10);
      assert.equal(deliveries.length, 1);
      assert.equal(deliveries[0].status, 'confirmed');
      assert.equal(deliveries[0].messageId, 'fake-msg-1');
      assert.equal(deliveries[0].candidateId, a.candidateId);
      const gst = env.governor.status(noon);
      assert.equal(gst.totals['qq.outbound'], 1);
      assert.equal(gst.counts['qq.outbound|private:' + OWNER], 1);
      const govAudit = governorAuditText(env);
      assert.ok(govAudit.includes('friend_share'));
      assert.equal(govAudit.includes(a.title), false);
      assert.equal(govAudit.includes(a.url), false);
      assert.equal(govAudit.includes('部署成本'), false);
      assert.equal(JSON.stringify(env.store.recentAudit(300)).includes(a.title), false);
      assert.equal(JSON.stringify(env.store.recentAudit(300)).includes(a.url), false);

      let st = env.coordinator.status(noon);
      assert.equal(st.shadowMode, false);
      assert.equal(st.sharingEnabled, true);
      assert.equal(st.friend.enabled, true);
      assert.equal(st.friend.sharingEnabled, true);
      assert.equal(st.today.friendShares, 1);
      assert.equal(st.today.maxFriendSharesPerDay, 1);
      assert.equal(st.friend.today.used, 1);
      assert.equal(st.friend.today.confirmed, 1);
      assert.equal(st.friend.deliveries.length, 1);
      assert.equal(JSON.stringify(st).includes('ownerQQ'), false);
      assert.equal(JSON.stringify(st).includes(OWNER), false, 'status should not echo ownerQQ (target is fixed internally)');

      env.clock.now = noon + 1000;
      const second = await env.coordinator.tick({ trigger: 'timer', now: env.clock.now });
      assert.equal(second.ok, true);
      assert.equal(second.ran, false);
      assert.equal(second.friendDecision?.reason, 'friend_daily_limit');
      assert.equal(env.onebot.calls.length, 1);
      assert.equal(env.llm.calls, 0);

      // 跨日额度重置；来源下次抓取推到未来，因此不会触发网络。
      env.clock.now = noon + DAY;
      env.store.recordSourceSuccess(src.sourceId, { now: env.clock.now, nextFetchAt: env.clock.now + DAY });
      const nextDay = await env.coordinator.tick({ trigger: 'timer', now: env.clock.now });
      assert.equal(nextDay.kind, 'friend_share');
      assert.equal(nextDay.outcome, 'confirmed');
      assert.equal(nextDay.messageId, 'fake-msg-2');
      assert.equal(env.onebot.calls.length, 2);
      assert.equal(env.onebot.calls[1].target, OWNER);
      assert.ok(env.onebot.calls[1].text.includes(b.title));
      assert.equal(env.onebot.calls[1].text.includes(a.title), false);
      assert.equal(env.llm.calls, 0);
      st = env.coordinator.status(env.clock.now);
      assert.equal(st.friend.today.used, 1);
      assert.equal(st.friend.today.confirmed, 1);
      assert.equal(st.friend.deliveries.length, 2);

      // 纯模板函数不会制造“亲历/已读全文/已核实”的假印象，且不把角度里的链接二次注入。
      const built = buildFriendShareMessage({ title: '标题 https://evil.example/a', angle: '我看见 http://bad.example/x 并已读全文', sourceName: '来源', url: 'https://example.org/good' });
      assert.ok(built.includes('仅凭标题和摘要的初步判断'));
      assert.ok(built.includes('还没读全文，也没有独立核实'));
      assert.ok(built.includes('https://example.org/good'));
      assert.equal(built.includes('evil.example'), true, 'title quoted as title, not clickable URL line');
      assert.equal(built.includes('bad.example'), false);
      assert.ok(built.split('\n').filter((line) => /https?:\/\//.test(line)).every((line) => line.startsWith('原文链接：') || line.startsWith('《') || line.startsWith('我留意到的点')));
    } finally {
      try { env.store.close(); } catch {}
      try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {}
    }
  });

  await testCase('Test 110: M5 失败与冷却 — 超时/缺回执只转 pending 不自动重发，失败退避，主人回应前降温，回应后恢复机会', async () => {
    // 子场景 A：超时 → pending、保留额度、失败退避，之后可以尝试另一条但绝不重发旧条。
    {
      const dir = fs.mkdtempSync(path.join(tmpRoot, 'm5-110a-'));
      let clockNow = noon;
      let onebot = makeOneBot((n) => { const err = new Error('socket timed out'); err.name = 'TimeoutError'; throw err; });
      const env = makeEnv(dir, { now: clockNow, config: baseConfig({ friend: { maxSharesPerDay: 3, maxTotalProactiveMessagesPerDay: 3, failureBackoffMinutes: [1, 5] } }), onebot });
      try {
        const src = addSource(env.store, 'timeout', noon);
        const a = keepCandidate(env.store, src.sourceId, 'timeout-a', noon);
        let out = await env.coordinator.tick({ trigger: 'timer', now: noon });
        assert.equal(out.kind, 'friend_share');
        assert.equal(out.outcome, 'pending');
        assert.equal(out.ran, true);
        assert.equal(env.onebot.calls.length, 1);
        let d = env.store.listFriendDeliveries(10)[0];
        assert.equal(d.status, 'pending');
        assert.equal(d.errorCode, 'delivery_timeout');
        assert.equal(env.governor.status(noon).totals['qq.outbound'], 1, 'unknown delivery cannot refund QQ quota');
        assert.ok(governorAuditText(env).includes('pending'));
        assert.ok(env.store.recentAudit(100).some((x) => x.kind === 'friend.delivery_unknown'));

        env.clock.now = noon + 30000;
        out = await env.coordinator.tick({ trigger: 'timer', now: env.clock.now });
        assert.equal(out.ran, false);
        assert.equal(out.friendDecision?.reason, 'friend_backoff');
        assert.equal(out.friendDecision?.nextAt > env.clock.now, true);
        assert.equal(env.onebot.calls.length, 1);

        // 退避结束后，只允许尝试下一条 kept；旧的 pending 候选永远不会被选中。
        env.clock.now = noon + 2 * 60 * 1000;
        const b = keepCandidate(env.store, src.sourceId, 'timeout-b', env.clock.now);
        onebot = env.onebot;
        // 让这一次成功：替换方法行为（同一对象、同一调用计数）。
        let succeed = false;
        env.onebot.sendPrivateMsg = async function (target, text) { this.calls.push({ target: String(target), text }); if (!succeed) { succeed = true; return { message_id: 'after-backoff' }; } return { message_id: 'again' }; };
        env.onebot.calls.length = 0;
        succeed = true;
        out = await env.coordinator.tick({ trigger: 'timer', now: env.clock.now });
        assert.equal(out.kind, 'friend_share');
        assert.equal(out.outcome, 'confirmed');
        assert.equal(out.candidateId, b.candidateId);
        assert.equal(env.onebot.calls.length, 1);
        assert.ok(env.onebot.calls[0].text.includes(b.title));
        assert.equal(env.onebot.calls[0].text.includes(a.title), false);
        d = env.store.getFriendDelivery(d.deliveryId);
        assert.equal(d.status, 'pending');
        assert.equal(d.errorCode, 'delivery_timeout');
        assert.equal(env.store.todayFriendStats(boundsAt(noon).start, boundsAt(noon).end).pending, 1);
        assert.equal(env.governor.status(env.clock.now).totals['qq.outbound'], 2);
      } finally {
        try { env.store.close(); } catch {}
        try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {}
      }
    }

    // 子场景 B：回执缺 message_id → pending；即使跨日额度重置也不重发。
    {
      const dir = fs.mkdtempSync(path.join(tmpRoot, 'm5-110b-'));
      const env = makeEnv(dir, { now: noon, onebot: makeOneBot(() => ({ ok: true })) });
      try {
        const src = addSource(env.store, 'missing', noon);
        const a = keepCandidate(env.store, src.sourceId, 'missing-a', noon);
        let out = await env.coordinator.tick({ trigger: 'timer', now: noon });
        assert.equal(out.kind, 'friend_share');
        assert.equal(out.outcome, 'pending');
        const d = env.store.listFriendDeliveries(10)[0];
        assert.equal(d.errorCode, 'receipt_missing');
        assert.equal(d.messageId, '');
        assert.equal(env.governor.status(noon).totals['qq.outbound'], 1);
        env.clock.now = noon + DAY;
        env.store.recordSourceSuccess(src.sourceId, { now: env.clock.now, nextFetchAt: env.clock.now + DAY });
        out = await env.coordinator.tick({ trigger: 'timer', now: env.clock.now });
        assert.equal(out.friendDecision?.reason, 'no_friend_candidate');
        assert.equal(env.onebot.calls.length, 1);
        assert.equal(env.store.getFriendDelivery(d.deliveryId).status, 'pending');
        assert.equal(env.llm.calls, 0);
      } finally {
        try { env.store.close(); } catch {}
        try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {}
      }
    }

    // 子场景 C：主人未回应则降温不再追加；检测到新的主人来信后解除本次降温。
    {
      const dir = fs.mkdtempSync(path.join(tmpRoot, 'm5-110c-'));
      const socialStore = { data: { conversations: { ['private:' + OWNER]: { lastIncomingAt: 0 } } } };
      const env = makeEnv(dir, { now: noon, config: baseConfig({ friend: { maxSharesPerDay: 2, maxTotalProactiveMessagesPerDay: 2, noReplyCooldownHours: 36 } }), socialStore });
      try {
        const src = addSource(env.store, 'cooldown', noon);
        const a = keepCandidate(env.store, src.sourceId, 'cooldown-a', noon);
        const b = keepCandidate(env.store, src.sourceId, 'cooldown-b', noon);
        let out = await env.coordinator.tick({ trigger: 'timer', now: noon });
        assert.equal(out.outcome, 'confirmed');
        assert.equal(out.candidateId, a.candidateId);
        let st = env.coordinator.status(noon);
        assert.ok(st.friend.noReplyCooldownUntil > noon);
        assert.equal(st.friend.noReplyCooldownUntil, noon + 36 * 3600 * 1000);
        env.clock.now = noon + 2 * 3600 * 1000;
        out = await env.coordinator.tick({ trigger: 'timer', now: env.clock.now });
        assert.equal(out.ran, false);
        assert.equal(out.friendDecision?.reason, 'no_reply_cooldown');
        assert.equal(env.onebot.calls.length, 1);
        // 主人来信时间晚于上一次投递完成时间 → 不再继续降温，可尝试下一条。
        socialStore.data.conversations['private:' + OWNER].lastIncomingAt = env.clock.now + 500;
        env.clock.now += 1000;
        out = await env.coordinator.tick({ trigger: 'timer', now: env.clock.now });
        assert.equal(out.kind, 'friend_share');
        assert.equal(out.outcome, 'confirmed');
        assert.equal(out.candidateId, b.candidateId);
        assert.equal(env.onebot.calls.length, 2);
        assert.equal(env.coordinator.status(env.clock.now).friend.today.used, 2);
      } finally {
        try { env.store.close(); } catch {}
        try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {}
      }
    }
  });

  await testCase('Test 111: M5 静默/治理/急停 — 发送前暂停取消、来源静音、过期跳过、QQ 限次拒绝与急停不发送、恢复后仅新候选可发', async () => {
    // 子场景 A：在 reserve 与真正发送之间被主人暂停 → 取消且不调用 OneBot，额度回滚。
    {
      const dir = fs.mkdtempSync(path.join(tmpRoot, 'm5-111a-'));
      const env = makeEnv(dir, { now: noon, governorFactory: (e) => ({
        assertRunning: () => e.realGovernor.assertRunning(),
        status: (at) => e.realGovernor.status(at),
        runSend: async (ctx, meta, fn) => {
          e.store.pauseFriend(e.clock.now, 'test_race');
          try { return await e.realGovernor.runSend(ctx, meta, fn); } finally { e.store.resumeFriend(e.clock.now); }
        },
      }) });
      try {
        const src = addSource(env.store, 'race', noon);
        const a = keepCandidate(env.store, src.sourceId, 'race-a', noon);
        const out = await env.coordinator.tick({ trigger: 'timer', now: noon });
        assert.equal(out.kind, 'friend_share');
        assert.equal(out.attempted, true);
        assert.equal(out.outcome, 'cancelled');
        assert.equal(out.ran, false);
        assert.equal(out.reason, 'friend_paused');
        assert.equal(env.onebot.calls.length, 0);
        const d = env.store.listFriendDeliveries(10)[0];
        assert.equal(d.candidateId, a.candidateId);
        assert.equal(d.status, 'cancelled');
        assert.equal(d.errorCode, 'friend_paused');
        assert.equal(env.store.todayFriendStats(boundsAt(noon).start, boundsAt(noon).end).used, 0);
        assert.equal(env.governor.status(noon).totals['qq.outbound'] || 0, 0);
        assert.ok(governorAuditText(env).includes('skipped'));
        assert.equal(env.store.isFriendPaused(), false);
      } finally {
        try { env.store.close(); } catch {}
        try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {}
      }
    }

    // 子场景 B：来源被静音后已 kept 的候选不发；静音立即生效。
    {
      const dir = fs.mkdtempSync(path.join(tmpRoot, 'm5-111b-'));
      const env = makeEnv(dir, { now: noon });
      try {
        const src = addSource(env.store, 'muted', noon);
        const a = keepCandidate(env.store, src.sourceId, 'muted-a', noon);
        env.store.muteSource(src.sourceId, noon + 10);
        let out = await env.coordinator.tick({ trigger: 'timer', now: noon + 20 });
        assert.equal(out.friendDecision?.reason, 'no_friend_candidate');
        assert.equal(env.onebot.calls.length, 0);
        assert.equal(env.store.getCandidate(a.candidateId).status, 'kept');
        assert.equal(env.store.listFriendDeliveries(10).length, 0);
        assert.equal(env.store.getSource(src.sourceId).enabled, 0);
      } finally {
        try { env.store.close(); } catch {}
        try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {}
      }
    }

    // 子场景 C：已 kept 但发送前已超过 TTL → 记为 skipped，不占用当日分享额度。
    {
      const dir = fs.mkdtempSync(path.join(tmpRoot, 'm5-111c-'));
      const env = makeEnv(dir, { now: noon });
      try {
        const src = addSource(env.store, 'expired', noon);
        const a = keepCandidate(env.store, src.sourceId, 'expired-a', noon, { publishedAt: noon - 100 * 3600 * 1000 });
        const out = await env.coordinator.tick({ trigger: 'timer', now: noon });
        assert.equal(out.friendDecision?.reason, 'no_friend_candidate');
        assert.equal(env.onebot.calls.length, 0);
        const d = env.store.listFriendDeliveries(10)[0];
        assert.equal(d.status, 'skipped');
        assert.equal(d.errorCode, 'expired_before_share');
        assert.equal(d.candidateId, a.candidateId);
        assert.equal(env.store.todayFriendStats(boundsAt(noon).start, boundsAt(noon).end).used, 0);
      } finally {
        try { env.store.close(); } catch {}
        try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {}
      }
    }

    // 子场景 D：QQ 日限次为 0 → 治理拒绝且发送前取消；急停时零调用；恢复限额并解除急停后新候选可发。
    {
      const dir = fs.mkdtempSync(path.join(tmpRoot, 'm5-111d-'));
      const env = makeEnv(dir, { now: noon, config: baseConfig({ governance: { autonomyDailyQQPerPerson: 0, autonomyDailyQQTotal: 5 } }) });
      try {
        const src = addSource(env.store, 'governor', noon);
        const a = keepCandidate(env.store, src.sourceId, 'governor-a', noon);
        let out = await env.coordinator.tick({ trigger: 'timer', now: noon });
        assert.equal(out.friendDecision?.kind, 'friend_share');
        assert.equal(out.friendDecision?.attempted, false);
        assert.equal(out.friendDecision?.reason, 'governance_denied');
        assert.equal(out.friendDecision?.reason, 'governance_denied');
        assert.equal(env.onebot.calls.length, 0);
        const d = env.store.listFriendDeliveries(10)[0];
        assert.equal(d.candidateId, a.candidateId);
        assert.equal(d.status, 'cancelled');
        assert.equal(d.errorCode, 'governance_denied');
        assert.ok(governorAuditText(env).includes('denied'));
        assert.equal(env.governor.status(noon).totals['qq.outbound'] || 0, 0);

        env.cfg.governance.autonomyDailyQQPerPerson = 5;
        const b = keepCandidate(env.store, src.sourceId, 'governor-b', noon);
        env.stopped = true;
        out = await env.coordinator.tick({ trigger: 'timer', now: noon + 1000 });
        assert.equal(out.stopped, true);
        assert.equal(out.reason, 'governance_stopped');
        assert.equal(env.onebot.calls.length, 0);
        assert.equal(env.store.todayFriendStats(boundsAt(noon).start, boundsAt(noon).end).used, 0);

        env.stopped = false;
        out = await env.coordinator.tick({ trigger: 'timer', now: noon + 2000 });
        assert.equal(out.kind, 'friend_share');
        assert.equal(out.outcome, 'confirmed');
        assert.equal(out.candidateId, b.candidateId);
        assert.equal(env.onebot.calls.length, 1);
        assert.equal(env.governor.status(noon + 2000).totals['qq.outbound'], 1);
        assert.equal(JSON.stringify(env.store.recentAudit(300)).includes('governor-b'), false);
      } finally {
        try { env.store.close(); } catch {}
        try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {}
      }
    }

    // 子场景 E：免打扰时段的自动 tick 不发送、不调模型；主人显式点击仍走同一额度/治理闸（这里验证自动侧被挡）。
    {
      const dir = fs.mkdtempSync(path.join(tmpRoot, 'm5-111e-'));
      const env = makeEnv(dir, { now: night });
      try {
        const src = addSource(env.store, 'quiet', night);
        const a = keepCandidate(env.store, src.sourceId, 'quiet-a', night);
        let out = await env.coordinator.tick({ trigger: 'timer', now: night });
        assert.equal(out.ran, false);
        assert.equal(out.reason, 'quiet_hours');
        assert.equal(env.onebot.calls.length, 0);
        assert.equal(env.llm.calls, 0);
        assert.equal(env.store.listFriendDeliveries(10).length, 0);
        // 同一个时刻，主人从控制台明确触发：绕过免打扰，但仍只能发给固定主人私聊。
        out = await env.coordinator.tick({ trigger: 'owner_console', now: night });
        assert.equal(out.kind, 'friend_share');
        assert.equal(out.outcome, 'confirmed');
        assert.equal(env.onebot.calls.length, 1);
        assert.equal(env.onebot.calls[0].target, OWNER);
        assert.equal(env.llm.calls, 0);
        assert.equal(a.candidateId, out.candidateId);
      } finally {
        try { env.store.close(); } catch {}
        try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {}
      }
    }
  });

  await testCase('Test 112: M5 控制台与装配 — 朋友默认关/影子、鉴权暂停恢复持久、无自由发送端点、页面说明、默认配置与新依赖接线', async () => {
    const base = srv.url;
    const login = await fetch(base + '/api/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: srv.auth.passphrase }) });
    assert.equal(login.status, 200);
    const cookie = String(login.headers.get('set-cookie') || '').split(';')[0];
    assert.ok(cookie);
    const call = async (method, pathname, body, withAuth = true) => {
      const headers = {};
      if (withAuth) headers.cookie = cookie;
      if (body !== undefined) headers['content-type'] = 'application/json';
      return fetch(base + pathname, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    };

    let res = await call('POST', '/api/initiative/friend/pause', {}, false);
    assert.equal(res.status, 401);
    res = await call('GET', '/api/initiative/overview');
    assert.equal(res.status, 200);
    let data = await res.json();
    assert.equal(data.sharingEnabled, false);
    assert.equal(data.shadowMode, true);
    assert.ok(data.friend && typeof data.friend === 'object');
    assert.equal(data.friend.sharingEnabled, false);
    assert.equal(typeof data.friend.paused, 'boolean');

    const wasPaused = data.friend.paused;
    res = await call('POST', '/api/initiative/friend/pause', {});
    assert.equal(res.status, 200);
    data = await res.json();
    assert.equal(data.ok, true);
    assert.equal(data.paused, true);
    assert.equal(app.initiativeStore.isFriendPaused(), true);
    res = await call('GET', '/api/initiative/overview');
    data = await res.json();
    assert.equal(data.friend.paused, true);
    assert.equal(data.sharingEnabled, false);
    res = await call('POST', '/api/initiative/friend/resume', {});
    assert.equal(res.status, 200);
    data = await res.json();
    assert.equal(data.ok, true);
    assert.equal(data.paused, false);
    assert.equal(app.initiativeStore.isFriendPaused(), false);
    if (wasPaused) await call('POST', '/api/initiative/friend/pause', {});

    // 没有任何自由目标/内容编辑/手动发信端点。
    for (const [method, p] of [['POST', '/api/initiative/send'], ['POST', '/api/initiative/friend/send'], ['POST', '/api/initiative/candidates/any/send']]) {
      const r = await call(method, p, { target: 'group:1', text: 'x' });
      assert.ok([404, 405].includes(r.status), 'unexpected send endpoint status ' + r.status + ' for ' + p);
    }
    const page = await call('GET', '/js/pages/initiative.js');
    assert.equal(page.status, 200);
    const pageText = await page.text();
    assert.ok(pageText.includes('/api/initiative/friend/'));
    assert.ok(pageText.includes('data-action="${fr.paused ? \'resume\' : \'pause\'}"'));
    assert.ok(pageText.includes('仅主人私聊'));
    assert.ok(pageText.includes('默认不发送'));
    assert.ok(pageText.includes('影子'));
    const home = await call('GET', '/');
    const homeText = await home.text(); assert.ok(homeText.includes('id="mainNav"'), '壳保留配置生成的导航挂载点');
    const { NAV_GROUPS: FRIEND_NAV } = await import('../console/public/js/navigation.js');
    assert.ok(FRIEND_NAV.some((g) => g.panels.some((p) => p.legacy === 'initiative' && p.page === 'initiative' && !p.dev)), '朋友/自主入口仍在普通导航中');
    assert.ok(pageText.includes('自主总闸'), '页内仍展示自主总闸控制');

    // 默认配置：总闸关闭、影子 dryRun、朋友与旧自主都默认关闭；新依赖在 package optionalDependencies 精确锁定。
    const example = JSON.parse(fs.readFileSync(new URL('../config.example.json', import.meta.url), 'utf8'));
    assert.equal(example.coordinator.enabled, false);
    assert.equal(example.coordinator.dryRun, true);
    assert.equal(example.friend.enabled, false);
    assert.equal(example.friend.maxSharesPerDay, 1);
    assert.equal(example.friend.maxTotalProactiveMessagesPerDay, 2);
    assert.equal(example.autonomy.enabled, false);
    const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    assert.equal(pkg.optionalDependencies.docx, '9.16.2');
    assert.equal(pkg.optionalDependencies.pptxgenjs, '4.0.1');
    assert.equal(pkg.optionalDependencies.exceljs, '4.4.0');
    assert.ok(app.initiativeStore && app.initiativeCoordinator);
    assert.equal(typeof app.initiativeCoordinator._onebot?.sendPrivateMsg, 'function');
    assert.equal(typeof app.initiativeCoordinator.governor?.assertRunning, 'function');
    assert.equal(app.getConfig().friend.enabled, false, 'real app default friend off');
    assert.equal(app.getConfig().coordinator.enabled, false, 'real app default coordinator off');
  });
}
