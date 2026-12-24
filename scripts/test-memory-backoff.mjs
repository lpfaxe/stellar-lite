/**
 * A: 记忆维护退避与整合状态隔离专项测试（全模拟时钟 + 隔离临时 SQLite）
 * 验证项：
 * 1) 30 分钟退避期间第 15 分钟 lightweight 维护继续运行，但 dream/consolidate 不得越过退避期限；
 * 2) dream 与 profile 各自独立退避，成功一方不清空另一方的失败状态；
 * 3) maintenance_running 返回时不得误标当天完成或清零退避；
 * 4) 实时整合在 consolidate 退避期间不得绕过退避，且同批输入不重复处理；
 * 5) 错误分类区分 non_json / truncated / schema_mismatch / upstream_error / unknown；
 *    记录阶段/条数/输出长度/调用次数/退避期限，不记录模型原文；失败不推进 cursor/dreamed_at/day_key；
 * 6) 重启恢复：新 Scheduler 从 job_state 恢复退避期限与完成日，不重复轰炸上游；
 * 7) 跨日恢复：退避到期后正常执行一次且不永久跳过；
 * 8) 显式 force: true 保留主人手动操作语义，可绕过退避与 done-today。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LiteScheduler } from '../triggers/scheduler.js';
import { openDb, insertTopic, jobState, saveJobState } from '../core/memory/memory-db.js';
import { runConsolidate, runProfiles } from '../core/memory/memory-worker.js';
import { MemoryService } from '../core/memory/service.js';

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
  return fs.mkdtempSync(path.join(os.tmpdir(), `stellar-mem-backoff-${tag}-`));
}

function makePaths(dir) {
  const stateDir = path.join(dir, 'state');
  const memoryDir = path.join(dir, 'memory');
  const biliDir = path.join(dir, 'bili');
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(memoryDir, { recursive: true });
  fs.mkdirSync(biliDir, { recursive: true });
  const dbFile = path.join(memoryDir, 'memory.db');
  return { dataDir: dir, stateDir, memoryDir, biliDir, charactersDir: path.join(dir, 'characters'), dbFile };
}

function seedTopic(db, { id = 'tp_a1', ownerId = '10001', dayKey = '2026-12-20', at = Date.now(), text = '讨论一下明天的读书笔记计划' } = {}) {
  const res = insertTopic({
    topic: {
      id,
      ownerId,
      conversationKey: `private:${ownerId}`,
      dayKey,
      title: '读书计划',
      summary: text,
      startedAt: at - 60_000,
      endedAt: at,
      importance: 20,
      tier: 'daily',
      scope: 'direct',
    },
    rows: [
      { id: `m_${id}_${Math.random().toString(36).slice(2, 7)}_1`, role: 'user', speaker_name: '主人', text, at: at - 30_000 },
      { id: `m_${id}_${Math.random().toString(36).slice(2, 7)}_2`, role: 'self', speaker_name: 'Vela', text: '好的，我记下来了。', at },
    ],
    db,
  });
  return res?.id || id;
}

function baseSchedulerCfg(overrides = {}) {
  return {
    proactive: { enabled: false },
    inbox: { enabled: false },
    memory: {
      worker: true,
      model: true,
      window: { hour: 6, minute: 35, days: 3 },
      profile: { hour: 7, minute: 0 },
      realtimeConsolidate: { enabled: true, minPendingTopics: 2, idleMinutes: 5 },
      ...(overrides.memory || {}),
    },
    mind: { autoReflect: false },
  };
}

function makeScheduler({ paths, memoryService, cfg, askDream = async () => '{}' }) {
  return new LiteScheduler({
    paths,
    getConfig: () => cfg,
    eventBus: { isStopped: () => false, enqueue: async () => ({ ok: true }) },
    outbox: { flush: async () => {} },
    onebot: {},
    memoryService,
    inboxStore: null,
    biliTool: null,
    rssStore: null,
    askDream,
    logger: { info() {}, warn() {}, error() {} },
  });
}

// 1. 30 分钟退避期间第 15 分钟：轻量维护继续，dream 不得越过退避期限，到期只执行一次，成功后复位
await test('A1: 30m 退避期间第 15m 轻量维护继续，但 dream/consolidate 不得越过退避期限', async () => {
  const dir = makeTempDir('a1');
  const paths = makePaths(dir);
  const calls = [];
  let shouldFail = true;
  const fakeMemory = {
    async runMaintenance(args) {
      calls.push({ at: args.now, dream: Boolean(args.runDreamJob), review: Boolean(args.runReviewJob), profile: Boolean(args.runProfileJob) });
      return {
        ok: true,
        dream: args.runDreamJob ? (shouldFail ? { ok: false, error: 'non_json' } : { ok: true }) : null,
        profile: args.runProfileJob ? { ok: true } : null,
      };
    },
    shouldRealtimeConsolidate() { return { due: false, pending: 0 }; },
    async runRealtimeConsolidate() { return { ok: true }; },
  };

  try {
    const sched = makeScheduler({ paths, memoryService: fakeMemory, cfg: baseSchedulerCfg() });
    const t0 = new Date(2026, 11, 20, 8, 0, 0).getTime();

    // 推到 30 分钟退避档位：2m -> 4m -> 8m -> 16m -> 30m
    await sched.tick(t0);
    await sched.tick(t0 + 2 * 60_000 + 1000);
    await sched.tick(t0 + 6 * 60_000 + 2000);
    await sched.tick(t0 + 14 * 60_000 + 3000);
    await sched.tick(t0 + 30 * 60_000 + 4000);
    const failCount = calls.filter((c) => c.dream).length;
    assert.equal(failCount, 5, `应该失败 5 次进入 30m 退避，实际 ${failCount}`);
    const tFail = t0 + 30 * 60_000 + 4000;
    assert.equal(sched.dreamBackoffMs || sched.maintBackoffMs, 30 * 60_000, '应达到 30 分钟退避上限');
    const retryAt = sched.dreamNextRetryAt || sched.maintNextRetryAt;
    assert.equal(retryAt, tFail + 30 * 60_000);

    // 退避第 15 分钟：超过 15m 常规周期，轻量维护必须运行，但 dream 绝不能触发！
    const before15 = calls.length;
    await sched.tick(tFail + 15 * 60_000 + 1000);
    assert.equal(calls.length, before15 + 1, '轻量维护周期仍应执行一次');
    assert.equal(calls[calls.length - 1].dream, false, '退避期第 15 分钟不得越过 retryAt 触发 dream/consolidate');
    assert.equal(calls[calls.length - 1].review, false, '退避期第 15 分钟不得触发 review');

    // 退避第 29 分钟：仍不能触发 dream
    await sched.tick(tFail + 29 * 60_000);
    assert.equal(calls.filter((c) => c.dream).length, failCount, '退避到期前不得再次触发 dream');

    // 到期后：只执行一次，成功后复位
    shouldFail = false;
    await sched.tick(retryAt + 1000);
    assert.equal(calls.filter((c) => c.dream).length, failCount + 1, '退避到期后应触发一次 dream');
    assert.equal(sched.pendingDream, false, '成功后应清除 pendingDream');
    assert.equal(sched.dreamNextRetryAt ?? sched.maintNextRetryAt, 0, '成功后应复位重试时间');

    // 成功后再过 16 分钟：轻量维护继续，但当天 dream 不重复执行
    const dreamAfterDone = calls.filter((c) => c.dream).length;
    await sched.tick(retryAt + 16 * 60_000 + 2000);
    assert.equal(calls.filter((c) => c.dream).length, dreamAfterDone, '当天已成功后不应重复执行 dream');
  } finally {
    safeRm(dir);
  }
});

// 2. dream 与 profile 独立退避，互不阻塞也不互相清零
await test('A2: dream 失败不阻塞正常 profile，profile 失败也不被 dream 成功清空', async () => {
  const dir = makeTempDir('a2');
  const paths = makePaths(dir);
  const events = [];
  let dreamFail = true;
  let profileFail = false;
  const fakeMemory = {
    async runMaintenance(args) {
      events.push({ at: args.now, dream: Boolean(args.runDreamJob), profile: Boolean(args.runProfileJob) });
      return {
        ok: true,
        dream: args.runDreamJob ? (dreamFail ? { ok: false, error: 'non_json' } : { ok: true }) : null,
        profile: args.runProfileJob ? (profileFail ? { ok: false, error: 'upstream_error' } : { ok: true }) : null,
      };
    },
    shouldRealtimeConsolidate() { return { due: false, pending: 0 }; },
  };

  try {
    const sched = makeScheduler({ paths, memoryService: fakeMemory, cfg: baseSchedulerCfg({ memory: { window: { hour: 6, minute: 35 }, profile: { hour: 8, minute: 0 } } }) });
    // 07:00：dream 失败进入 2m 退避；此时 profile 还没到 08:00
    const t0 = new Date(2026, 11, 20, 7, 0, 0).getTime();
    await sched.tick(t0);
    assert.equal(sched.pendingDream, true);
    assert.equal(sched.pendingProfile, false);

    // 推高 dream 退避到 30m：最后一次失败在 07:50，dreamNextRetryAt = 08:20
    const tLastDreamFail = new Date(2026, 11, 20, 7, 50, 0).getTime();
    sched.dreamBackoffMs = 30 * 60_000;
    sched.dreamNextRetryAt = tLastDreamFail + 30 * 60_000;
    sched.maintBackoffMs = 30 * 60_000;
    sched.maintNextRetryAt = tLastDreamFail + 30 * 60_000;
    sched.lastMaintAt = tLastDreamFail;

    // 08:00：profile 到了窗口期，尽管 dream 仍在 08:20 退避中，正常 profile 必须独立执行！
    const tProf = new Date(2026, 11, 20, 8, 0, 0).getTime();
    await sched.tick(tProf);
    const profEvt = events[events.length - 1];
    assert.equal(profEvt.profile, true, 'dream 退避不得阻塞正常 profile');
    assert.equal(profEvt.dream, false, 'dream 仍在退避期内不得一起执行');
    assert.equal(sched.pendingDream, true, 'profile 成功不得清空 dream 的失败状态');
    assert.equal(sched.pendingProfile, false);

    // 反过来：第二天 profile 失败，dream 成功也不得清空 profile 的失败状态
    dreamFail = false;
    profileFail = true;
    const d2 = new Date(2026, 11, 21, 8, 0, 0).getTime();
    await sched.tick(d2);
    assert.equal(sched.pendingDream, false);
    assert.equal(sched.pendingProfile, true, 'dream 成功不得清空 profile 的失败状态');
  } finally {
    safeRm(dir);
  }
});

// 3. maintenance_running 不得误标完成或清零退避
await test('A3: maintenance_running 返回时不得误标 dream 完成或清除退避', async () => {
  const dir = makeTempDir('a3');
  const paths = makePaths(dir);
  let busy = true;
  const fakeMemory = {
    async runMaintenance() {
      if (busy) return { ok: false, reason: 'maintenance_running' };
      return { ok: true, dream: { ok: true }, profile: { ok: true } };
    },
    shouldRealtimeConsolidate() { return { due: false, pending: 0 }; },
  };
  try {
    const sched = makeScheduler({ paths, memoryService: fakeMemory, cfg: baseSchedulerCfg() });
    const t0 = new Date(2026, 11, 20, 8, 0, 0).getTime();
    await sched.tick(t0);
    assert.equal(sched.lastDreamDay, '', 'maintenance_running 不得误标 lastDreamDay');
    assert.equal(sched.lastProfileDay, '', 'maintenance_running 不得误标 lastProfileDay');
    busy = false;
    await sched.tick(t0 + 60_000);
    assert.equal(sched.lastDreamDay, '2026-12-20', '锁释放后应能正常执行并标记完成');
  } finally {
    safeRm(dir);
  }
});

// 4. realtime consolidate 在 consolidate 退避期不得绕过退避，且同批输入不重复处理
await test('A4: consolidate 退避期间 realtimeConsolidate 不得绕过退避，且失败后同批不立即重跑', async () => {
  const dir = makeTempDir('a4');
  const paths = makePaths(dir);
  let rtCalls = 0;
  let dreamCalls = 0;
  const fakeMemory = {
    async runMaintenance(args) {
      if (args.runDreamJob) {
        dreamCalls += 1;
        return { ok: false, dream: { ok: false, error: 'non_json' }, profile: null };
      }
      return { ok: true, dream: null, profile: null };
    },
    shouldRealtimeConsolidate() { return { due: true, pending: 5 }; },
    async runRealtimeConsolidate() {
      rtCalls += 1;
      return { ok: false, error: 'non_json' };
    },
  };
  try {
    const sched = makeScheduler({ paths, memoryService: fakeMemory, cfg: baseSchedulerCfg() });
    const t0 = new Date(2026, 11, 20, 8, 0, 0).getTime();
    await sched.tick(t0);
    assert.equal(dreamCalls, 1);
    assert.equal(sched.pendingDream, true);
    // 模拟已进入 30m 退避
    sched.dreamBackoffMs = 30 * 60_000;
    sched.dreamNextRetryAt = t0 + 30 * 60_000;
    sched.maintBackoffMs = 30 * 60_000;
    sched.maintNextRetryAt = t0 + 30 * 60_000;
    await sched.tick(t0 + 16 * 60_000);
    assert.equal(dreamCalls, 1, '退避期间 dreamCalls 不得再增加');
    assert.equal(rtCalls, 0, 'consolidate 退避期间不得触发 realtimeConsolidate 绕过退避');
  } finally {
    safeRm(dir);
  }
});

// 5. 错误分类、零原文泄漏、失败不推进 cursor/dreamed_at/day_key
await test('A5: runConsolidate 区分 non_json/truncated/schema_mismatch/upstream_error/unknown 且不泄漏原文/不推进游标', async () => {
  const dir = makeTempDir('a5');
  const dbFile = path.join(dir, 'memory.db');
  const db = openDb({ file: dbFile });
  const t0 = new Date(2026, 11, 20, 10, 0, 0).getTime();
  const tpId = seedTopic(db, { id: 'tp_cls_1', at: t0, text: '私人敏感原话SECRET_SENTINEL_123' });
  saveJobState('consolidate', { dayKey: '2026-12-19', cursor: '2026-12-16', state: 'done', lastRunAt: t0 - 86400_000, lastError: '' }, { db });

  const cases = [
    { name: 'non_json', ask: async () => '抱歉我无法输出 SECRET_RAW_BODY_AAA', expectClass: 'non_json' },
    { name: 'truncated', ask: async () => '{"topics":[{"id":"tp_cls_1","title":"截断SECRET_RAW_BODY_BBB', expectClass: 'truncated' },
    { name: 'schema_mismatch', ask: async () => '{"topics":"not-an-array","reason":"SECRET_RAW_BODY_CCC"}', expectClass: 'schema_mismatch' },
    { name: 'upstream_error', ask: async () => { throw new Error('fetch failed ECONNRESET'); }, expectClass: 'upstream_error' },
    { name: 'unknown', ask: async () => '', expectClass: 'unknown' },
  ];

  try {
    for (let i = 0; i < cases.length; i += 1) {
      const c = cases[i];
      let askCount = 0;
      const res = await runConsolidate({
        now: t0 + i * 3600_000,
        db,
        ask: async (p) => { askCount += 1; return c.ask(p); },
        force: true,
      });
      assert.equal(res.ok, false, `${c.name} 应返回 ok:false`);
      assert.equal(res.errorClass, c.expectClass, `${c.name} errorClass 应为 ${c.expectClass}，实际 ${res.errorClass}`);
      assert.equal(res.modelCalls, askCount, `${c.name} 应返回真实调用次数`);
      assert.equal(Number.isFinite(res.outputLength), true, `${c.name} 应记录 outputLength`);
      const st = jobState('consolidate', { db });
      const stats = JSON.parse(st.stats || '{}');
      assert.equal(st.cursor, '2026-12-16', `${c.name} 失败不得推进 cursor`);
      assert.equal(st.day_key, '2026-12-19', `${c.name} 失败不得覆盖成功 day_key`);
      assert.equal(stats.errorClass, c.expectClass, `${c.name} job_state.stats 应包含 errorClass`);
      assert.equal(stats.stage, 'consolidate');
      assert.equal(st.last_error.includes('SECRET_RAW_BODY'), false, `${c.name} 错误信息不得记录模型原文`);
      assert.equal(st.stats.includes('SECRET_RAW_BODY'), false, `${c.name} stats 不得记录模型原文`);
      const topicRow = db.prepare('SELECT dreamed_at FROM topic WHERE id = ?').get(tpId);
      assert.equal(Number(topicRow?.dreamed_at || 0), 0, `${c.name} 失败不得标记 dreamed_at`);
    }

    // runProfiles 也不得在错误信息里包含模型原文
    const profRes = await runProfiles({
      now: t0 + 9 * 3600_000,
      db,
      ask: async () => '我拒绝输出 PROFILE_RAW_SECRET_XYZ',
    });
    assert.equal(profRes.ok, false);
    assert.equal(JSON.stringify(profRes).includes('PROFILE_RAW_SECRET_XYZ'), false, 'profile 失败不得泄漏模型原文');
    const pst = jobState('profile', { db });
    assert.equal(String(pst?.last_error || '').includes('PROFILE_RAW_SECRET_XYZ'), false, 'profile job_state 不得记录模型原文');
  } finally {
    try { db.close(); } catch {}
    safeRm(dir);
  }
});

// 6. 重启恢复 + 跨日恢复 + 显式 force: true 保留语义
await test('A6: 重启后从 job_state 恢复退避期限；跨日到期正常执行；force:true 绕过退避', async () => {
  const dir = makeTempDir('a6');
  const paths = makePaths(dir);
  const cfg = { characterId: 'test', memory: { worker: true, model: true, dbFile: paths.dbFile, preserveTimeline: true, consolidateV2: true, realtimeConsolidate: { enabled: true, minPendingTopics: 2, idleMinutes: 5 } } };
  const svc = new MemoryService(paths, cfg, { info() {}, warn() {}, error() {} });
  const db = svc.db();
  const t0 = new Date(2026, 11, 20, 23, 59, 0).getTime();
  seedTopic(db, { id: 'tp_rst_1', dayKey: '2026-12-20', at: t0 - 10 * 60_000 });
  seedTopic(db, { id: 'tp_rst_2', dayKey: '2026-12-20', at: t0 - 9 * 60_000 });

  let calls = 0;
  try {
    // 第一次失败，写入 job_state 退避期限
    const r1 = await runConsolidate({
      now: t0,
      db,
      ask: async () => { calls += 1; return 'not json'; },
    });
    assert.equal(r1.ok, false);
    assert.equal(Number(r1.nextRetryAt) > t0, true, '失败应返回并持久化 nextRetryAt');

    // 模拟进程重启：新建 MemoryService + LiteScheduler
    const svc2 = new MemoryService(paths, cfg, { info() {}, warn() {}, error() {} });
    let schedAskCalls = 0;
    const sched2 = makeScheduler({
      paths,
      memoryService: svc2,
      cfg: baseSchedulerCfg(),
      askDream: async () => { schedAskCalls += 1; return JSON.stringify({ topics: ['tp_rst_1','tp_rst_2'].map(id=>({id,status:'unchanged'})), scenes: [], facts: [], fragments: [], reason: '核验完成' }); },
    });

    // 重启后仍在退避期内（跨日 00:00:30）：不得立即重试
    const tCross = new Date(2026, 11, 21, 0, 0, 30).getTime();
    assert.equal(tCross < r1.nextRetryAt, true, '确保模拟时间仍在退避窗口内');
    await sched2.tick(tCross);
    assert.equal(schedAskCalls, 0, '重启后退避窗口内不得立即重新调用模型');

    // 退避到期后（跨日后）：应自动重试一次并成功，不永久跳过
    await sched2.tick(r1.nextRetryAt + 1000);
    assert.equal(schedAskCalls >= 1, true, '退避到期后应自动恢复执行一次');

    // 显式 force: true 仍绕过 done-today 与退避（构造新待整理话题 + 活跃退避期）
    seedTopic(svc2.db(), { id: 'tp_force_1', dayKey: '2026-12-21', at: r1.nextRetryAt + 1500 });
    let forceCalls = 0;
    const rfFail = await runConsolidate({
      now: r1.nextRetryAt + 2000,
      db: svc2.db(),
      ask: async () => 'bad non json',
      force: true,
    });
    assert.equal(rfFail.ok, false);
    const rf = await runConsolidate({
      now: r1.nextRetryAt + 2500,
      db: svc2.db(),
      ask: async () => { forceCalls += 1; return JSON.stringify({ topics: [{id:'tp_force_1',status:'unchanged'}], scenes: [], facts: [], fragments: [], reason: 'manual' }); },
      force: true,
    });
    assert.equal(rf.ok, true);
    assert.equal(forceCalls, 1, 'force:true 应保留主人手动立即整理语义（可绕过退避与 done-today）');

    // 实时整合不重复处理同批输入
    seedTopic(svc2.db(), { id: 'tp_rt_1', dayKey: '2026-12-21', at: tCross - 20 * 60_000 });
    seedTopic(svc2.db(), { id: 'tp_rt_2', dayKey: '2026-12-21', at: tCross - 19 * 60_000 });
    let rtModelCalls = 0;
    const rt1 = await svc2.runRealtimeConsolidate({
      now: tCross + 30 * 60_000,
      ask: async () => { rtModelCalls += 1; return 'bad non json'; },
    });
    assert.equal(rt1.ok, false);
    const rt1Calls = rtModelCalls;
    const rt2 = await svc2.runRealtimeConsolidate({
      now: tCross + 31 * 60_000,
      ask: async () => { rtModelCalls += 1; return 'bad non json'; },
    });
    assert.equal(rt2.ok, false);
    assert.equal(rt2.skipped, 'backoff', '同批实时整合失败退避期不得重跑');
    assert.equal(rtModelCalls, rt1Calls, '退避期零模型调用');
  } finally {
    safeRm(dir);
  }
});

// 7. A1 原子回滚：两话题首成次败、dreamed_at 标记本身失败、故障解除后重试恰好一次、兼容嵌套事务
await test('A7: runConsolidate 写入失败整批回滚（含首成次败、标记失败、恢复后重试一次、嵌套事务）', async () => {
  const dir = makeTempDir('a7');
  const dbFile = path.join(dir, 'memory.db');
  const db = openDb({ file: dbFile });
  const t0 = new Date(2026, 11, 20, 11, 0, 0).getTime();
  try {
    seedTopic(db, { id: 'tp_tx_1', dayKey: '2026-12-20', at: t0 - 2000, text: '第一条话题' });
    seedTopic(db, { id: 'tp_tx_2', dayKey: '2026-12-20', at: t0 - 1000, text: '第二条话题' });

    // 7a: 第二条 importance 写入触发失败 → 第一条标题也必须回滚，两条 dreamed_at 均为 0
    db.exec("CREATE TRIGGER fail_tx2_imp BEFORE UPDATE OF importance ON topic WHEN NEW.id = 'tp_tx_2' BEGIN SELECT RAISE(ABORT,'synthetic second write failure'); END");
    const r1 = await runConsolidate({
      now: t0,
      db,
      force: true,
      ask: async () => JSON.stringify({
        topics: [
          { id: 'tp_tx_1', title: '第一条标题', summary: '第一条话题', importance: 50 },
          { id: 'tp_tx_2', title: '第二条标题', summary: '第二条话题', importance: 80 },
        ],
      }),
    });
    assert.equal(r1.ok, false);
    assert.equal(r1.errorClass, 'write_failed');
    assert.equal(jobState('consolidate', { db })?.state, 'failed');
    const row1AfterFail = db.prepare('SELECT title, dreamed_at FROM topic WHERE id = ?').get('tp_tx_1');
    const row2AfterFail = db.prepare('SELECT title, importance, dreamed_at FROM topic WHERE id = ?').get('tp_tx_2');
    assert.equal(row1AfterFail.title, '读书计划', '第一条标题写入应随 SAVEPOINT 整批回滚');
    assert.equal(Number(row1AfterFail.dreamed_at || 0), 0, '第一条不得标记 dreamed_at');
    assert.equal(Number(row2AfterFail.dreamed_at || 0), 0, '第二条不得标记 dreamed_at');
    assert.equal(Number(row2AfterFail.importance), 20, '第二条重要度不得改动');
    db.exec('DROP TRIGGER fail_tx2_imp');

    // 7b: dreamed_at 标记本身失败 → 业务写入也必须整批回滚
    db.exec("CREATE TRIGGER fail_mark BEFORE UPDATE OF dreamed_at ON topic BEGIN SELECT RAISE(ABORT,'synthetic mark failure'); END");
    const r2 = await runConsolidate({
      now: t0 + 1000,
      db,
      force: true,
      ask: async () => JSON.stringify({
        topics: [{ id: 'tp_tx_1', title: '标记失败应回滚', summary: '第一条话题', importance: 50 }],
      }),
    });
    assert.equal(r2.ok, false);
    assert.equal(r2.errorClass, 'write_failed');
    const row1AfterMarkFail = db.prepare('SELECT title, dreamed_at FROM topic WHERE id = ?').get('tp_tx_1');
    assert.equal(row1AfterMarkFail.title, '读书计划', 'dreamed_at 标记失败应回滚标题写入');
    assert.equal(Number(row1AfterMarkFail.dreamed_at || 0), 0);
    db.exec('DROP TRIGGER fail_mark');

    // 7c: 故障解除后重试恰好一次（兼容外层嵌套事务）
    let retryCalls = 0;
    db.exec('BEGIN');
    const r3 = await runConsolidate({
      now: t0 + 2000,
      db,
      force: true,
      ask: async () => {
        retryCalls += 1;
        return JSON.stringify({
          topics: [
            { id: 'tp_tx_1', title: '第一条恢复标题', summary: '第一条话题', importance: 55 },
            { id: 'tp_tx_2', title: '第二条恢复标题', summary: '第二条话题', importance: 65 },
          ],
        });
      },
    });
    db.exec('COMMIT');
    assert.equal(r3.ok, true);
    assert.equal(retryCalls, 1);
    assert.equal(jobState('consolidate', { db })?.state, 'done');
    const final1 = db.prepare('SELECT title, dreamed_at FROM topic WHERE id = ?').get('tp_tx_1');
    const final2 = db.prepare('SELECT title, dreamed_at FROM topic WHERE id = ?').get('tp_tx_2');
    assert.equal(final1.title, '第一条恢复标题');
    assert.equal(final2.title, '第二条恢复标题');
    assert.ok(Number(final1.dreamed_at) > 0 && Number(final2.dreamed_at) > 0);
  } finally {
    try { db.close(); } catch {}
    safeRm(dir);
  }
});

// 8. A2 严格元素校验：null / 混合无效 / 错误 ID 拒绝且零写入；合法空变更通过；敏感词不入日志
await test('A8: runConsolidate 拒绝 null/混合无效/未知话题 ID，需逐候选明确核验；不泄漏敏感文本', async () => {
  const dir = makeTempDir('a8');
  const dbFile = path.join(dir, 'memory.db');
  const db = openDb({ file: dbFile });
  const t0 = new Date(2026, 11, 20, 12, 0, 0).getTime();
  try {
    seedTopic(db, { id: 'tp_val_1', dayKey: '2026-12-20', at: t0, text: '测试元素校验' });
    const badPayloads = [
      { label: 'null_element', body: { topics: [null], reason: 'SECRET_BAD_NULL' } },
      { label: 'mixed_valid_invalid', body: { topics: [{ id: 'tp_val_1', title: '不应写入' }, null], reason: 'SECRET_BAD_MIX' } },
      { label: 'unknown_topic_id', body: { topics: [{ id: 'tp_not_in_cand', title: '越界' }], reason: 'SECRET_BAD_ID' } },
      { label: 'scene_bad_topic', body: { scenes: [{ title: '坏情景', topicIds: ['tp_wrong'] }], reason: 'SECRET_BAD_SC' } },
    ];
    for (let i = 0; i < badPayloads.length; i += 1) {
      const p = badPayloads[i];
      const res = await runConsolidate({
        now: t0 + i * 1000,
        db,
        force: true,
        ask: async () => JSON.stringify(p.body),
      });
      assert.equal(res.ok, false, `${p.label} 必须失败`);
      assert.equal(res.errorClass, 'schema_mismatch', `${p.label} errorClass 应为 schema_mismatch`);
      const st = jobState('consolidate', { db });
      assert.equal(st?.state, 'failed', `${p.label} job_state 应为 failed`);
      assert.equal(String(st?.last_error || '').includes('SECRET_BAD'), false, `${p.label} 不得记录敏感内容`);
      assert.equal(String(st?.stats || '').includes('SECRET_BAD'), false, `${p.label} stats 不得记录敏感内容`);
      const row = db.prepare('SELECT title, dreamed_at FROM topic WHERE id = ?').get('tp_val_1');
      assert.equal(row.title, '读书计划', `${p.label} 不得写入部分数据`);
      assert.equal(Number(row.dreamed_at || 0), 0, `${p.label} 不得标记 dreamed_at`);
    }

    // 空回包不能伪装同批每条均已核验；随后返回明确 unchanged。
    const okEmpty = await runConsolidate({
      now: t0 + 10_000,
      db,
      force: true,
      ask: async () => JSON.stringify({ topics: [], scenes: [], facts: [], fragments: [], reason: '无需变更' }),
    });
    assert.equal(okEmpty.ok, false);
    assert.equal(okEmpty.errorClass,'candidate_incomplete');
    assert.equal(db.prepare("SELECT dreamed_at FROM topic WHERE id='tp_val_1'").get().dreamed_at,0);
    const verified=await runConsolidate({now:t0+11000,db,force:true,ask:async()=>JSON.stringify({topics:[{id:'tp_val_1',status:'unchanged'}]})});
    assert.equal(verified.ok,true);
    assert.equal(jobState('consolidate',{db})?.state,'done');
  } finally {
    try { db.close(); } catch {}
    safeRm(dir);
  }
});

console.log(`\nMEMORY_BACKOFF_TESTS_PASSED=${passed} FAILED=${failed}`);
process.exit(failed ? 1 : 0);
