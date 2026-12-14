import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ExecutionGovernor } from '../core/security/execution-governor.js';
import { ToolRegistry } from '../tools/registry.js';
import { createQqTool } from '../tools/qq/index.js';
import { OutboxQueue } from '../triggers/outbox.js';
import { AgentLoop } from '../core/brain/agent-loop.js';
import { UsageLedger, localDayKey } from '../core/brain/usage-ledger.js';
import { EventBus } from '../triggers/event-bus.js';
import { LiteScheduler } from '../triggers/scheduler.js';
import { AutonomyStore } from '../core/autonomy/store.js';
import { AutonomyEngine } from '../core/autonomy/engine.js';

function readAudit(governor) {
  if (!fs.existsSync(governor.auditFile)) return [];
  return fs.readFileSync(governor.auditFile, 'utf8').split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));
}

function governanceCfg(app) {
  const base = app.getConfig();
  return {
    ...base,
    ownerQQ: '910001',
    selfName: 'Cetus',
    tools: { ...(base.tools || {}), enabled: { ...(base.tools?.enabled || {}), town: true } },
    snowluma: { ...(base.snowluma || {}), enabled: true },
    autonomy: {
      ...(base.autonomy || {}),
      enabled: true,
      mode: 'free',
      dryRun: false,
      tickMinutes: 15,
      maxIdleTickMinutes: 120,
      maxPerPersonPerDay: 2,
      maxTotalPerDay: 3,
      quietHours: ['23:30', '08:30'],
    },
    governance: {
      ...(base.governance || {}),
      autonomyDailyQzonePosts: 1,
      autonomyDailyQzoneComments: 1,
      autonomyDailyQzoneLikes: 1,
      autonomyDailyBiliComments: 2,
      autonomyDailyBiliDynamics: 1,
      autonomyDailyBiliTriples: 1,
      autonomyDailyTownWrites: 1,
      autonomyDailyQQPerPerson: 2,
      autonomyDailyQQTotal: 3,
    },
    // 旧工具级数字故意放宽：必须由统一治理层兜底，不能依赖内层 guard 的 force 例外。
    qzone: { ...(base.qzone || {}), autonomyDailyPosts: 99, autonomyDailyComments: 99, autonomyDailyLikes: 99 },
    bili: { ...(base.bili || {}), autonomyDailyComments: 99, autonomyDailyDynamics: 99, autonomyDailyTriples: 99, autonomyDailyPosts: 99 },
    town: { ...(base.town || {}), enabled: true, autonomyDailyWrites: 99 },
    qq: { ...(base.qq || {}), allowPrivates: ['920002', '920003', '920004'], allowGroups: ['930001', '930002'] },
  };
}

export async function runAutonomyGovernanceTests({ testCase, app, tmpRoot }) {
  const noon = new Date(2026, 11, 14, 12, 0, 0, 0).getTime();

  await testCase('Test 87: P0 执行治理 — 自主声明 isOwner/force 不可提权，空间/B站/小镇写动作限次、主人豁免与持久审计', async () => {
    const dir = fs.mkdtempSync(path.join(tmpRoot, 'gov-87-'));
    try {
      const stateDir = path.join(dir, 'state');
      const cfg = governanceCfg(app);
      const g = new ExecutionGovernor({ stateDir, getConfig: () => cfg, logger: app.logger, now: () => noon });
      const seen = [];
      const handlers = {};
      for (const name of ['qzone', 'bili', 'town']) {
        handlers[name] = async (args, ctx) => {
          seen.push({ name, args, ctx });
          return { ok: true, action: args.action };
        };
      }
      const reg = new ToolRegistry({ getConfig: () => cfg, governor: g, handlers });
      const secret = 'SECRET_BODY_87_不应进入治理审计';
      const auto = { autonomySelf: true, isOwner: true, trusted: true, peerId: '920002', sessionKey: 'autonomy:gov87', conversationKey: '' };
      const owner = { isOwner: true, trusted: true, peerId: '910001', sessionKey: 'owner:private', conversationKey: 'private:910001' };
      assert.equal(g.principalOf(auto), 'autonomy');

      const expectedDeny = async (fn, code, pattern) => {
        let got = null;
        try { await fn(); } catch (err) { got = err; }
        assert.ok(got, '应被统一执行治理拒绝');
        assert.equal(got.code, code);
        if (pattern) assert.match(got.message, pattern);
      };

      // 模型能填的 force / isOwner 都是数据，不是权限来源。
      await reg.execute('qzone', { action: 'post', text: secret, force: true, go: true }, auto);
      let last = seen.at(-1);
      assert.equal(last.args.force, undefined);
      assert.equal(last.args.go, true, '只移除 force，不应破坏其它参数');
      assert.equal(last.ctx.isOwner, false);
      assert.equal(last.ctx.trusted, false);
      assert.equal(last.ctx.autonomySelf, true);
      assert.equal(last.ctx.executionPrincipal, 'autonomy');
      assert.equal(g.principalOf(last.ctx), 'autonomy');
      await expectedDeny(() => reg.execute('qzone', { action: 'post', text: secret, force: true, go: true }, auto), 'governance_denied', /target_daily_cap/);
      assert.equal(seen.length, 1, '超额的自主调用不应进入工具 handler');

      await reg.execute('qzone', { action: 'post', text: secret, force: true, go: true }, owner);
      last = seen.at(-1);
      assert.equal(last.args.force, true, '主人原行为保留');
      assert.equal(last.ctx.isOwner, true);
      assert.equal(g.status(noon).totals['qzone.post'], 1, '主人的调用不增加自主额度计数');

      await expectedDeny(() => reg.execute('qzone', { action: 'delete', id: 'x', force: true, go: true }, auto), 'governance_denied', /qzone_delete_owner_only/);
      assert.equal(seen.length, 2);
      await reg.execute('qzone', { action: 'delete', id: 'x', force: true, go: true }, owner);
      assert.equal(seen.at(-1).args.force, true);

      await reg.execute('bili', { action: 'dynamic_post', text: secret, force: true, go: true }, auto);
      last = seen.at(-1);
      assert.equal(last.args.force, undefined);
      assert.equal(last.ctx.isOwner, false);
      assert.equal(g.status(noon).totals['bili.dynamic'], 1);
      await expectedDeny(() => reg.execute('bili', { action: 'dynamic_post', text: secret, force: true, go: true }, auto), 'governance_denied', /target_daily_cap/);
      await reg.execute('bili', { action: 'dynamic_post', text: secret, force: true, go: true }, owner);
      assert.equal(seen.at(-1).args.force, true);
      assert.equal(g.status(noon).totals['bili.dynamic'], 1);
      await expectedDeny(() => reg.execute('bili', { action: 'comment_del', id: 'x', force: true, go: true }, auto), 'governance_denied', /bili_delete_owner_only/);
      await reg.execute('bili', { action: 'comment_del', id: 'x', force: true, go: true }, owner);
      assert.equal(seen.at(-1).args.force, true);

      await reg.execute('town', { action: 'social_do', force: true }, auto);
      last = seen.at(-1);
      assert.equal(last.args.force, undefined);
      assert.equal(last.ctx.isOwner, false);
      assert.equal(g.status(noon).totals['town.write'], 1);
      await expectedDeny(() => reg.execute('town', { action: 'social_do', force: true }, auto), 'governance_denied', /target_daily_cap/);
      await reg.execute('town', { action: 'social_do', force: true }, owner);
      assert.equal(seen.at(-1).args.force, true);
      assert.equal(g.status(noon).totals['town.write'], 1);
      const beforeRead = seen.length;
      await reg.execute('town', { action: 'look', force: true }, auto);
      assert.equal(seen.length, beforeRead + 1);
      assert.equal(seen.at(-1).args.force, undefined, '读动作不禁，但同样不能带 force 提权');
      assert.equal(g.status(noon).totals['town.write'], 1);

      const audit = readAudit(g);
      assert.ok(audit.some((e) => e.verdict === 'denied' && e.reason === 'qzone_delete_owner_only' && e.principal === 'autonomy'));
      assert.ok(audit.some((e) => e.verdict === 'allowed' && e.principal === 'autonomy' && e.tool === 'town' && e.bucket === 'town.write' && e.count === 1));
      assert.equal(JSON.stringify(audit).includes(secret), false, '审计不能含调用正文');
      assert.equal(fs.readFileSync(g.stateFile, 'utf8').includes(secret), false, '持久计数状态不能含调用正文');

      const reloaded = new ExecutionGovernor({ stateDir, getConfig: () => cfg, now: () => noon });
      assert.deepEqual(reloaded.status(noon).counts, g.status(noon).counts);
      assert.deepEqual(reloaded.status(noon).totals, g.status(noon).totals);
      assert.deepEqual(reloaded.status(noon + 86_400_000).counts, {});
      assert.deepEqual(reloaded.status(noon + 86_400_000).totals, {});
    } finally {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  await testCase('Test 88: P0 执行治理 — 无效结果回滚、QQ 实际发送统一限次、旧 outbox 不绕过与急停不补发', async () => {
    const dir = fs.mkdtempSync(path.join(tmpRoot, 'gov-88-'));
    try {
      const cfg = governanceCfg(app);
      const auto = { autonomySelf: true, isOwner: true, trusted: true, peerId: '920002', sessionKey: 'autonomy:gov88', conversationKey: '' };

      // 只有有效动作占额度；失败/跳过要回滚，并保留上游错误码。
      const gRollback = new ExecutionGovernor({ stateDir: path.join(dir, 'rollback'), getConfig: () => cfg, now: () => noon });
      let mode = 'fail';
      const regRollback = new ToolRegistry({
        getConfig: () => cfg,
        governor: gRollback,
        handlers: { bili: async () => {
          if (mode === 'fail') return { ok: false, error: '上游拒绝' };
          if (mode === 'throw') { const e = new Error('模拟上游失败'); e.code = 'upstream_error'; throw e; }
          return { ok: true };
        } },
      });
      const failed = await regRollback.execute('bili', { action: 'comment_post', text: 'x', force: true }, auto);
      assert.equal(failed.ok, false);
      assert.equal(gRollback.status(noon).totals['bili.comment'] || 0, 0);
      assert.deepEqual(gRollback.status(noon).counts, {});
      mode = 'ok';
      await regRollback.execute('bili', { action: 'comment_post', text: 'x' }, auto);
      assert.equal(gRollback.status(noon).totals['bili.comment'], 1);
      mode = 'throw';
      let thrown = null;
      try { await regRollback.execute('bili', { action: 'comment_post', text: 'x' }, auto); } catch (err) { thrown = err; }
      assert.equal(thrown?.code, 'upstream_error');
      assert.equal(gRollback.status(noon).totals['bili.comment'], 1, '异常不应永久吃掉额度');
      const rbAudit = readAudit(gRollback);
      assert.ok(rbAudit.some((e) => e.verdict === 'skipped' && e.reason === 'no_effective_action'));
      assert.ok(rbAudit.some((e) => e.verdict === 'failed' && e.reason === 'upstream_error'));

      // QQ 真实 createQqTool 出口：send / poke / sticker 等共用同一按目标、按总预算计数器。
      const stateQQ = path.join(dir, 'qq-state');
      const gq = new ExecutionGovernor({ stateDir: stateQQ, getConfig: () => cfg, logger: app.logger, now: () => noon });
      const received = [];
      let seq = 0;
      const onebot = {
        async sendPrivateMsg(target, segs) { received.push({ kind: 'message', target: String(target), segs }); return { message_id: 'm88-' + (++seq) }; },
        async sendGroupMsg(target, segs) { received.push({ kind: 'message', target: String(target), segs }); return { message_id: 'm88-' + (++seq) }; },
        async sendPoke(target, groupId) { received.push({ kind: 'poke', target: String(target), groupId }); return {}; },
      };
      const outboxPushes = [];
      const qq = createQqTool({
        paths: app.paths, getConfig: () => cfg, socialStore: app.socialStore, waitQueue: app.waitQueue,
        stickers: app.stickers, slang: app.slang, memoryService: app.memoryService, onebot,
        outboxPush: (entry) => outboxPushes.push(entry), spillStore: app.spillStore, inboxStore: app.inboxStore,
        getEventBus: () => null, autonomyStore: null, governor: gq,
      });
      const body = 'SECRET_QQ_BODY_88_不应进入治理审计';
      const first = await qq({ action: 'send', key: 'private:920002', text: body, force: true }, auto);
      assert.equal(first.ok, true);
      assert.equal(first.sent, 1);
      await qq({ action: 'poke', key: 'private:920002', targetUserId: '920002' }, auto);
      assert.equal(received.length, 2);
      assert.equal(received[1].kind, 'poke');
      const sid = app.stickers.list()[0]?.id;
      assert.ok(sid, '需要已准备的测试收藏表情');
      let denied = null;
      try { await qq({ action: 'sticker_send', key: 'private:920002', stickerId: sid }, auto); } catch (err) { denied = err; }
      assert.equal(denied?.code, 'governance_denied');
      assert.match(denied.message, /target_daily_cap/);
      assert.equal(received.length, 2, '被拒绝的表情发送不应抵达 OneBot');
      await qq({ action: 'send', key: 'private:920003', text: body }, auto);
      assert.equal(received.length, 3);
      denied = null;
      try { await qq({ action: 'send', key: 'private:920004', text: body }, auto); } catch (err) { denied = err; }
      assert.equal(denied?.code, 'governance_denied');
      assert.match(denied.message, /total_daily_cap/);
      assert.equal(received.length, 3);
      assert.equal(outboxPushes.length, 0, '额度拒绝不能进 outbox 重试绕过');
      const ownerCtx = { isOwner: true, trusted: true, peerId: '910001', sessionKey: 'owner:private', conversationKey: 'private:910001' };
      const ownerSent = await qq({ action: 'send', key: 'private:920002', text: '主人正常发送', force: true }, ownerCtx);
      assert.equal(ownerSent.ok, true);
      assert.equal(received.length, 4);
      assert.equal(gq.status(noon).totals['qq.outbound'], 3);
      assert.equal(gq.status(noon).counts['qq.outbound|private:920002'], 2);
      assert.equal(gq.status(noon).counts['qq.outbound|private:920003'], 1);
      const qqAudit = readAudit(gq);
      assert.ok(qqAudit.some((e) => e.tool === 'qq' && e.action === 'poke' && e.verdict === 'allowed' && e.principal === 'autonomy'));
      assert.ok(qqAudit.some((e) => e.tool === 'qq' && e.action === 'message' && e.verdict === 'denied' && e.reason === 'total_daily_cap'));
      assert.equal(JSON.stringify(qqAudit).includes(body), false);

      // 旧版持久 outbox（无 executionPrincipal）按自主额度处理；额度拒绝死信，急停保留原条目且不计重试。
      const stateOut = path.join(dir, 'out-state');
      const cfgOut = {
        ...cfg,
        autonomy: { ...cfg.autonomy, maxPerPersonPerDay: 1, maxTotalPerDay: 1 },
        governance: { ...cfg.governance, autonomyDailyQQPerPerson: 1, autonomyDailyQQTotal: 1 },
      };
      const gOut = new ExecutionGovernor({ stateDir: stateOut, getConfig: () => cfgOut, logger: app.logger, now: () => noon });
      const q = new OutboxQueue(stateOut, app.logger);
      fs.writeFileSync(q.file, JSON.stringify({ items: [{ id: 'legacy-88', key: 'private:920002', text: '旧版持久队列', attempts: 0, nextRetryAt: 0 }] }));
      const outReceived = [];
      const outOnebot = { async sendPrivateMsg(target, segs) { outReceived.push({ target: String(target), segs }); return { message_id: 'out88-1' }; }, async sendGroupMsg() { return {}; } };
      const r1 = await q.flush({ onebot: outOnebot, getConfig: () => cfgOut, governor: gOut, force: true });
      assert.equal(r1.sent, 1);
      assert.equal(outReceived.length, 1);
      assert.equal(gOut.status(noon).totals['qq.outbound'], 1);
      assert.ok(readAudit(gOut).some((e) => e.action === 'outbox' && e.principal === 'autonomy' && e.verdict === 'allowed'));
      q.push({ id: 'auto-88', key: 'private:920002', text: '自主队列超额', executionPrincipal: 'autonomy' });
      const r2 = await q.flush({ onebot: outOnebot, getConfig: () => cfgOut, governor: gOut, force: true });
      assert.equal(r2.sent, 0);
      assert.equal(outReceived.length, 1);
      assert.equal(q.list().length, 0);
      assert.equal(q.status().deadCount, 1, '额度拒绝进入死信而不是定时重试');
      assert.ok(readAudit(gOut).some((e) => e.action === 'outbox' && e.verdict === 'denied' && e.reason === 'target_daily_cap'));

      const stateStop = path.join(dir, 'out-stop');
      fs.mkdirSync(stateStop, { recursive: true });
      const gStop = new ExecutionGovernor({ stateDir: stateStop, getConfig: () => cfgOut, logger: app.logger, now: () => noon, stopCheck: () => true });
      const qStop = new OutboxQueue(stateStop, app.logger);
      qStop.push({ id: 'stop-88', key: 'private:920002', text: '急停时留在队列', executionPrincipal: 'autonomy' });
      let stopCalls = 0;
      const stopOnebot = { async sendPrivateMsg() { stopCalls += 1; return { message_id: 'should-not-send' }; } };
      const rStop = await qStop.flush({ onebot: stopOnebot, getConfig: () => cfgOut, governor: gStop, force: true });
      assert.equal(rStop.sent, 0);
      assert.equal(stopCalls, 0);
      assert.equal(qStop.list().length, 1);
      assert.equal(qStop.status().deadCount, 0);
      assert.equal(qStop.list()[0].attempts, 0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  await testCase('Test 89: P0 AgentLoop 急停 — 入口不唤醒模型、同轮后续工具不再执行、失败回调带出自主标记', async () => {
    const dir = fs.mkdtempSync(path.join(tmpRoot, 'gov-89-'));
    try {
      const usageLedger = new UsageLedger(path.join(dir, 'ledger'), app.getConfig());
      const base = {
        paths: app.paths,
        getConfig: app.getConfig,
        memoryService: app.memoryService,
        socialStore: app.socialStore,
        sessionStore: app.sessionStore,
        usageLedger,
        turnTraceStore: app.turnTraceStore,
        logger: app.logger,
      };
      const taskBase = {
        conversationKey: '', category: 'other', audience: 'owner', isOwner: false, trusted: false,
        autonomySelf: true, executionSource: 'autonomy', peerId: '', eventType: 'autonomy:free',
        eventSummary: '急停回归测试', queryText: '急停回归测试', maxRounds: 4,
      };
      let stopped = false;
      let llmCalls = 0;
      let executed = 0;
      const contexts = [];
      const registry = {
        overviewText: () => '', openAiTools: () => [], firstUseNotice: () => '',
        async execute(name, args, ctx) {
          executed += 1;
          contexts.push(ctx);
          if (args.markStop === true) stopped = true;
          return { ok: true, text: 'TOOL_OK' };
        },
      };
      const loop = new AgentLoop({
        ...base,
        registry,
        isStopped: () => stopped,
        getBiliSelf: () => null,
        getQqSelf: () => null,
        outboxPush: () => {},
        llmClient: {
          async chat() {
            llmCalls += 1;
            return {
              model: 'mock', attempts: 1, usage: { prompt_tokens: 1, completion_tokens: 1 },
              message: {
                role: 'assistant', content: '',
                tool_calls: [
                  { id: 'stop-call-1', type: 'function', function: { name: 'fake_write', arguments: JSON.stringify({ markStop: true }) } },
                  { id: 'stop-call-2', type: 'function', function: { name: 'fake_write', arguments: JSON.stringify({ markStop: false }) } },
                ],
              },
            };
          },
        },
      });
      const res = await loop.run({ ...taskBase, sessionKey: 'autonomy:test-stop-89', toolsEnabled: true });
      assert.equal(res.ok, false);
      assert.equal(res.blocked, true);
      assert.match(res.reason, /紧急停止/);
      assert.equal(executed, 1, '同轮第二个工具在本轮中段急停后也不能执行');
      assert.equal(llmCalls, 1, '停后不应进入下一轮模型调用');
      assert.equal(contexts[0].executionSource, 'autonomy');

      stopped = true;
      const beforeLlm = llmCalls;
      const beforeExec = executed;
      const resEntry = await loop.run({ ...taskBase, sessionKey: 'autonomy:test-stop-entry-89', toolsEnabled: false, maxRounds: 1 });
      assert.equal(resEntry.ok, false);
      assert.equal(resEntry.blocked, true);
      assert.match(resEntry.reason, /拒绝唤醒大模型/);
      assert.equal(llmCalls, beforeLlm, '入口急停时不能发起 LLM 请求');
      assert.equal(executed, beforeExec);

      let hookInfo = null;
      const pushed = [];
      const failLoop = new AgentLoop({
        ...base,
        registry,
        outboxPush: (entry) => pushed.push(entry),
        llmClient: { async chat() { const e = new Error('模拟模型断流'); e.code = 'model.mock_down'; throw e; } },
      });
      failLoop.onTurnEnd = (info) => { hookInfo = info; };
      const fres = await failLoop.run({
        ...taskBase, sessionKey: 'autonomy:test-fail-89', conversationKey: 'private:920099', category: 'qq',
        audience: 'group', peerId: '920099', toolsEnabled: false, maxRounds: 1,
      });
      assert.equal(fres.ok, false);
      assert.ok(hookInfo, '失败回合也必须回调 onTurnEnd，供自主引擎退避');
      assert.equal(hookInfo.ok, false);
      assert.equal(hookInfo.autonomySelf, true);
      assert.equal(pushed.length, 1);
      assert.equal(pushed[0].key, 'private:920099');
      assert.equal(pushed[0].executionPrincipal, 'autonomy');
      assert.ok(fres.error);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  await testCase('Test 90: P0 自主空白回合 — 在途去重、队列拒绝后退避、联系任务降权与真实 EventBus 在途查询', async () => {
    const dir = fs.mkdtempSync(path.join(tmpRoot, 'gov-90-'));
    let engine = null;
    try {
      const cfg = governanceCfg(app);
      const store = new AutonomyStore({ stateDir: dir });
      let holdResolve = null;
      let enqCalls = 0;
      let activeFree = false;
      const tasks = [];
      const bus = {
        isStopped: () => false,
        hasSessionWork: (key) => key === 'autonomy:free' && activeFree,
        enqueue: (task) => {
          enqCalls += 1;
          tasks.push(task);
          activeFree = true;
          return new Promise((resolve) => { holdResolve = resolve; });
        },
      };
      engine = new AutonomyEngine({
        paths: { stateDir: dir }, getConfig: () => cfg, logger: app.logger,
        memoryService: null, notesStore: null, socialStore: null, eventBus: bus, llmClient: null,
        usageLedger: { checkBudget: () => ({ allowed: true }) }, mind: null, now: () => noon, store,
      });
      const r1 = await engine.tick({ force: true });
      assert.equal(r1.ok, true);
      assert.equal(r1.action, 'free_turn');
      assert.equal(enqCalls, 1);
      assert.equal(tasks.length, 1);
      assert.equal(tasks[0].sessionKey, 'autonomy:free');
      assert.equal(tasks[0].autonomySelf, true);
      assert.equal(tasks[0].isOwner, false);
      assert.equal(tasks[0].trusted, false);
      assert.equal(tasks[0].executionSource, 'autonomy');
      assert.equal(tasks[0].maxRounds, 8);
      assert.equal(tasks[0].toolsEnabled, true);
      assert.equal(engine.freeInFlight, true);

      const r2 = await engine.tick({ force: true });
      assert.equal(r2.ok, false);
      assert.equal(r2.reason, 'free_in_flight');
      assert.equal(enqCalls, 1, '在途期间不能重复入队空白回合');
      assert.equal(tasks.length, 1);

      activeFree = false;
      assert.equal(typeof holdResolve, 'function');
      holdResolve({ ok: true });
      await new Promise((r) => setImmediate(r));
      assert.equal(engine.freeInFlight, false);

      // 队列拒绝不是成功：必须清除在途标记，并计一次无行动以退避下一 tick。
      engine.start();
      bus.enqueue = (task) => {
        enqCalls += 1;
        tasks.push(task);
        return Promise.reject(new Error('模拟队列拒绝'));
      };
      const r3 = await engine.tick({ force: true });
      assert.equal(r3.ok, true);
      assert.equal(r3.action, 'free_turn');
      await new Promise((r) => setImmediate(r));
      assert.equal(engine.freeInFlight, false);
      assert.equal(store.idleStreak(), 1);
      assert.equal(engine.lastPlan?.streak, 1);
      assert.equal(engine.lastPlan?.minutes, 30, '失败后退避应把 15 分钟加倍为 30 分钟');
      engine.stop();
      engine = null;

      // 联系任务即使目标是主人，也必须继承自主降权与独立执行来源。
      const contact = new AutonomyEngine({
        paths: { stateDir: dir }, getConfig: () => cfg, logger: app.logger,
        memoryService: null, notesStore: null, socialStore: null, eventBus: bus, llmClient: null,
        usageLedger: { checkBudget: () => ({ allowed: true }) }, mind: null, now: () => noon, store,
      });
      const built = contact._buildTask(
        { kind: 'private', isOwner: true, id: '910001', key: 'private:910001', label: '主人' },
        { thought: '想问候主人', seed: '想起一件小事', intent: 'check_in' },
      );
      assert.equal(built.sessionKey, 'owner:private');
      assert.equal(built.isOwner, false);
      assert.equal(built.trusted, false);
      assert.equal(built.autonomySelf, true);
      assert.equal(built.executionSource, 'autonomy');
      assert.equal(built.ownerChat, true);

      // 真实 EventBus：排队/运行中的 autonomy:free 必须可见，结束后释放。
      const realState = path.join(dir, 'bus');
      fs.mkdirSync(realState, { recursive: true });
      let releaseRun;
      let markStarted;
      const gate = new Promise((resolve) => { releaseRun = resolve; });
      const started = new Promise((resolve) => { markStarted = resolve; });
      const realBus = new EventBus({
        stateDir: realState,
        agentLoop: { run: async () => { markStarted(); await gate; return { ok: true }; } },
        logger: { info() {}, warn() {}, error() {} },
        maxPendingPerKey: 2,
      });
      assert.equal(realBus.hasSessionWork('autonomy:free'), false);
      const pending = realBus.enqueue({ sessionKey: 'autonomy:free', eventType: 'test' });
      await started;
      assert.equal(realBus.hasSessionWork('autonomy:free'), true);
      releaseRun();
      await pending;
      assert.equal(realBus.hasSessionWork('autonomy:free'), false);
    } finally {
      if (engine) engine.stop();
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  await testCase('Test 91: P0 定时主动面 — 每日三连经同一治理审计且急停优先于 outbox 补发', async () => {
    const dir = fs.mkdtempSync(path.join(tmpRoot, 'gov-91-'));
    try {
      const stateDir = path.join(dir, 'state');
      const biliDir = path.join(dir, 'bili');
      fs.mkdirSync(stateDir, { recursive: true });
      fs.mkdirSync(biliDir, { recursive: true });
      const cfg = {
        ownerQQ: '10001', proactive: { enabled: true }, capabilities: { todo: false }, memory: { worker: false },
        inbox: { enabled: false }, snowluma: { enabled: true }, qq: {}, autonomy: { enabled: false },
        governance: { autonomyDailyBiliTriples: 0 },
        bili: { enabled: true, night: { enabled: false }, commentWatch: { enabled: false }, triple: { enabled: true, time: '12:00' } },
      };
      fs.writeFileSync(path.join(biliDir, 'scores.json'), JSON.stringify({ days: { [localDayKey(noon)]: [{ bvid: 'BVgovtest', score: 9 }] } }));
      let schedStopped = false;
      let flushCalls = 0;
      let lastFlush = null;
      const biliCalls = [];
      const outbox = { flush: async (opts) => { flushCalls += 1; lastFlush = opts; return { ok: true }; } };
      const bus = { isStopped: () => schedStopped, enqueue: () => { throw new Error('本测试不应入队'); } };
      const biliTool = async (args, ctx) => { biliCalls.push({ args, ctx }); return { ok: true, done: true }; };
      const governor = new ExecutionGovernor({ stateDir, getConfig: () => cfg, logger: app.logger, now: () => noon });
      const scheduler = new LiteScheduler({
        paths: { stateDir, biliDir }, getConfig: () => cfg, eventBus: bus, outbox, onebot: {},
        memoryService: null, inboxStore: null, biliTool, rssStore: null, askDream: null, logger: app.logger, governor,
      });
      const r = await scheduler.tick(noon);
      assert.equal(r.ok, true);
      assert.equal(r.stopped, undefined);
      assert.equal(flushCalls, 1);
      assert.equal(lastFlush.governor, governor);
      assert.equal(biliCalls.length, 1);
      assert.deepEqual(biliCalls[0].args, { action: 'triple', bvid: 'BVgovtest', go: true });
      assert.equal(biliCalls[0].ctx.isOwner, true);
      assert.equal(biliCalls[0].ctx.executionSource, 'scheduled');
      assert.equal(biliCalls[0].ctx.executionPrincipal, 'scheduled');
      assert.equal(scheduler.lastErrors.triple, undefined);
      assert.equal(governor.status(noon).totals['bili.triple'] || 0, 0, '定时任务只审计，不占自主额度');
      const audit = readAudit(governor);
      assert.ok(audit.some((e) => e.principal === 'scheduled' && e.tool === 'bili' && e.action === 'triple' && e.verdict === 'allowed'));

      schedStopped = true;
      const rStop = await scheduler.tick(noon + 1000);
      assert.equal(rStop.ok, true);
      assert.equal(rStop.stopped, true);
      assert.equal(flushCalls, 1, '急停后不能先补发旧 outbox');
      assert.equal(biliCalls.length, 1, '急停后不能再触发定时主动动作');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });
}
