import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { WorkLedger, WorkError } from '../core/work/ledger.js';
import { WorkRunner, normalizeWorkReport, buildWorkPrompt } from '../core/work/runner.js';
import { createWorkTool } from '../tools/work/index.js';
import { ArtifactStore } from '../core/artifacts/store.js';
import { createOfficeTool } from '../tools/office/index.js';
import { ExecutionGovernor } from '../core/security/execution-governor.js';
import { AgentLoop } from '../core/brain/agent-loop.js';

async function rejectsWithCode(fn, code) {
  let caught = null;
  try { await fn(); } catch (err) { caught = err; }
  assert.ok(caught, '预期被拒绝但没有抛错：' + code);
  if (code) assert.equal(caught.code, code, '错误码不符：' + (caught.stack || caught.message || caught));
  return caught;
}
function simpleSpec(title) {
  return {
    template: 'comparison_matrix', templateVersion: 1, title,
    columns: [{ key: 'name', label: '名称' }, { key: 'score', label: '评分' }],
    rows: [{ name: '甲', score: 12.5 }, { name: '乙', score: 8 }],
    summary: ['仅整理输入，不代表独立核实。'], sources: ['https://example.org/m3-test'],
  };
}
function cfgWith(work = {}) {
  return { work: { enabled: true, tickIntervalMs: 1000, maxRunsPerDay: 50, maxConsecutiveFailures: 4, backoffMinutes: [1, 5, 15, 60], backoffJitterRatio: 0.2, progressDelayMinutes: 5, ...work } };
}
function deferred() {
  let resolve; let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}
function ownerCtx() { return { isOwner: true, trusted: true, peerId: '910001', sessionKey: 'owner:console' }; }

export async function runSecretaryM3Tests({ testCase, app, tmpRoot, srv }) {
  const noon = new Date(2026, 11, 14, 12, 0, 0, 0).getTime();
  const evidenceSpec = [
    { title: '整理两项调研结果的对照表', sourceText: '请帮我整理成 Excel 对照表，保留来源。', acceptanceCriteria: ['给出经宿主回读校验的 Excel 对照表', '表中列出名称与评分'], autoFollowUp: true, nextCheckAt: new Date(noon).toISOString(), maxRoundsPerRun: 2, timeBudgetMs: 60000, maxCostPerRunCny: 0.08 },
  ];

  await testCase('Test 99: M3 工作台账 — 独立 SQLite、主人委托与草稿授权、状态机、回执权限、重启中断不重跑', async () => {
    const dir = fs.mkdtempSync(path.join(tmpRoot, 'm3-99-'));
    let now = noon;
    const dbFile = path.join(dir, 'work', 'work-ledger.db');
    let ledger = new WorkLedger({ filePath: dbFile, now: () => now });
    try {
      assert.equal(fs.existsSync(path.join(dir, 'work')), true);
      const draft = ledger.create({ title: '默认草稿', sourceText: '请先记录，未同意跟进前不要自动执行。', acceptanceCriteria: ['原话与标准都保存'] });
      assert.equal(draft.status, 'waiting_owner');
      assert.equal(draft.autoFollowUp, false);
      assert.equal(draft.nextCheckAt, null);
      assert.equal(draft.sourceChannel, 'owner_console');
      assert.deepEqual(draft.acceptanceCriteria, [{ id: 'C1', text: '原话与标准都保存' }]);
      assert.equal(ledger.nextDue(now), null, '未授权草稿不得进入到期队列');
      const stillDraft = ledger.updateItem(draft.id, { nextCheckAt: new Date(now - 1000).toISOString(), nextStep: '等主人确认' });
      assert.equal(stillDraft.status, 'waiting_owner');
      assert.equal(ledger.nextDue(now), null);
      await rejectsWithCode(() => ledger.create({ title: '', sourceText: 'x', acceptanceCriteria: ['y'] }), 'work_invalid_input');
      await rejectsWithCode(() => ledger.create({ title: 't', sourceText: 'x', acceptanceCriteria: [] }), 'work_invalid_input');
      await rejectsWithCode(() => ledger.create({ title: 't', sourceText: 'x', acceptanceCriteria: ['y'], maxRoundsPerRun: 9 }), 'work_invalid_input');
      await rejectsWithCode(() => ledger.updateItem(draft.id, { maxRoundsPerRun: 99 }), 'work_invalid_input');

      const authorized = ledger.updateItem(draft.id, { autoFollowUp: true });
      assert.equal(authorized.status, 'open');
      assert.equal(authorized.autoFollowUp, true);
      assert.ok(authorized.nextCheckAt <= now, '授权跟进时必须排期');
      assert.equal(ledger.nextDue(now).id, draft.id);
      assert.equal(ledger.setStatusByOwner(draft.id, 'paused', { by: 'owner_console', note: '先停一下' }).status, 'paused');
      assert.equal(ledger.nextDue(now), null);
      assert.equal(ledger.setStatusByOwner(draft.id, 'open', { by: 'owner_console' }).status, 'open');
      assert.equal(ledger.nextDue(now).id, draft.id);
      assert.equal(ledger.setStatusByOwner(draft.id, 'cancelled', { by: 'owner_console' }).status, 'cancelled');
      assert.equal(ledger.nextDue(now), null);
      await rejectsWithCode(() => ledger.setStatusByOwner(draft.id, 'done', { by: 'owner_console' }), 'work_invalid_state');
      await rejectsWithCode(() => ledger.setStatusByOwner(draft.id, 'open', { by: 'owner_console' }), 'work_invalid_state');

      // 回执必须属于真实运行；下面用一次真实的认领来检验确认权限。
      const due = ledger.create({ title: '回执权限样本', sourceText: '原话', acceptanceCriteria: ['有回执'], autoFollowUp: true, nextCheckAt: new Date(now).toISOString() });
      const claimed = ledger.claimNextDue(now, 'test');
      assert.equal(claimed.item.id, due.id);
      const started = ledger.beginExecution(claimed.run.runId, now);
      assert.equal(started.counted, true);
      const r = ledger.issueReceipt({ itemId: due.id, runId: claimed.run.runId, kind: 'host_check', summary: '宿主核对记录' });
      assert.equal(r.confirmed, false);
      await rejectsWithCode(() => ledger.confirmReceipt(r.receiptId, { by: 'model' }), 'work_receipt_forbidden');
      const confirmed = ledger.confirmReceipt(r.receiptId, { by: 'host' });
      assert.equal(confirmed.confirmed, true);
      assert.equal(ledger.confirmReceipt(r.receiptId, { by: 'host' }).receiptId, r.receiptId, '宿主确认回执幂等');
      const stillRunning = ledger.finalizeRun(claimed.run.runId, { outcome: 'progress', itemStatus: 'waiting_owner', summary: '待主人核对', consecutiveFailures: 0 });
      assert.equal(stillRunning.item.status, 'waiting_owner');
      const accepted = ledger.setStatusByOwner(due.id, 'done', { by: 'owner_console', note: '我确认验收' });
      assert.equal(accepted.status, 'done');
      assert.equal(accepted.evidence.at(-1).kind, 'owner_acceptance');
      assert.equal(accepted.evidence.at(-1).by, 'owner_console');
      await rejectsWithCode(() => ledger.updateItem(due.id, { nextStep: '改已验收项' }), 'work_invalid_state');

      // 工具层：模型不是主人；不能建项/修改/验收，report 需要当前运行绑定。
      const tool = createWorkTool({ ledger, runner: new WorkRunner({ ledger, getConfig: () => cfgWith(), now: () => now }), getConfig: () => cfgWith(), now: () => now });
      const badCtx = { isOwner: false, trusted: false, autonomySelf: true, workItemId: due.id, workRunId: claimed.run.runId };
      await rejectsWithCode(() => tool({ action: 'create', title: '模型自派任务', sourceText: 'x', acceptanceCriteria: ['x'] }, badCtx), 'work_owner_only');
      await rejectsWithCode(() => tool({ action: 'update', id: draft.id, nextStep: '偷改' }, badCtx), 'work_owner_only');
      await rejectsWithCode(() => tool({ action: 'pause', id: draft.id }, badCtx), 'work_owner_only');
      await rejectsWithCode(() => tool({ action: 'accept', id: due.id }, ownerCtx()), 'work_owner_console_required');
      await rejectsWithCode(() => tool({ action: 'report', status: 'completed_candidate', summary: '我说完成了', evidence: [] }, badCtx), 'work_report_forbidden');
      await rejectsWithCode(() => tool({ action: 'report', status: 'progress', summary: '主人直接调用也不行' }, ownerCtx()), 'work_report_forbidden');
      const ownerStatus = await tool({ action: 'status' }, ownerCtx());
      assert.equal(ownerStatus.ok, true);
      assert.equal(ownerStatus.enabled, true);
      const ownerList = await tool({ action: 'list' }, ownerCtx());
      assert.ok(ownerList.items.some((x) => x.id === draft.id));
      const ownerCreated = await tool({ action: 'create', title: '主人通过工具委托', sourceText: '原始委托', acceptanceCriteria: ['产物可下载'] }, ownerCtx());
      assert.equal(ownerCreated.item.status, 'waiting_owner');
      assert.equal(ownerCreated.item.autoFollowUp, false);

      // 留一个真实在途运行，随后模拟进程重启。
      const blockedItem = ledger.create({ title: '重启时正在运行', sourceText: '原话', acceptanceCriteria: ['验证'], autoFollowUp: true, nextCheckAt: new Date(now).toISOString() });
      assert.equal(ledger.nextDue(now).id, blockedItem.id);
      assert.equal(fs.existsSync(path.join(dir, 'memory.db')), false, '工作库应独立，不创建 memory.db');
      assert.equal(fs.existsSync(path.join(dir, 'memory.sqlite')), false);
      assert.equal(fs.existsSync(dbFile), true);
      ledger.close();

      // 还原到同一文件：运行中/已认领未开始都只能转待主人核对，不得自动再跑。
      ledger = new WorkLedger({ filePath: dbFile, now: () => now + 5000 });
      assert.equal(ledger.getRun(claimed.run.runId).status, 'finished');
      assert.equal(ledger.get(due.id).status, 'done', '人工验收过的 done 不得被中断恢复覆盖');
      const c2 = ledger.claimNextDue(now + 5000, 'test');
      ledger.beginExecution(c2.run.runId, now + 5000);
      ledger.close();
      ledger = new WorkLedger({ filePath: dbFile, now: () => now + 10000 });
      const interrupted = ledger.get(blockedItem.id);
      assert.equal(interrupted.status, 'waiting_owner');
      assert.equal(interrupted.nextCheckAt, null);
      assert.equal(interrupted.lastError, 'process_interrupted');
      const intrRun = ledger.getRun(c2.run.runId);
      assert.equal(intrRun.status, 'interrupted');
      assert.equal(intrRun.outcome, 'interrupted');
      assert.equal(ledger.nextDue(now + 10000), null, '重启后不自动重放中断运行');
      assert.ok(ledger.auditTrail(blockedItem.id).some((a) => a.event === 'interrupted'));
    } finally { ledger.close(); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
  });

  await testCase('Test 100: M3 证据闭环 — 真产物与回执才作数，错项/跨轮/篡改/未确认均拒绝完成，人工验收留痕', async () => {
    const dir = fs.mkdtempSync(path.join(tmpRoot, 'm3-100-'));
    let now = noon;
    const ledger = new WorkLedger({ filePath: path.join(dir, 'work.db'), now: () => now });
    const artifacts = new ArtifactStore({ root: path.join(dir, 'artifacts') });
    let office = null;
    const runner = new WorkRunner({ ledger, artifacts, getConfig: () => cfgWith(), now: () => now });
    try {
      const cfg = cfgWith({ maxRunsPerDay: 50 });
      const getConfig = () => cfg;
      office = createOfficeTool({ artifacts });
      const modes = new Map();
      const seen = new Map();
      let reused = null;
      const executor = async (item, run) => {
        const mode = modes.get(item.id);
        const ctx = { workItemId: item.id, workRunId: run.runId };
        if (mode === 'good') {
          const made = await office({ action: 'create', spec: simpleSpec('宿主验收对照表') }, ctx);
          assert.equal(made.ok, true);
          const rep = runner.reportFromTool(ctx, { status: 'completed_candidate', summary: '生成对照表并完成结构回读。', evidence: [{ kind: 'artifact', artifactId: made.artifactId, version: 1, covers: ['C1', 'C2'] }] });
          assert.equal(rep.accepted, true);
          assert.equal(rep.status, 'completed_candidate');
          return { ok: true, costCny: 0.012, toolCalls: 2 };
        }
        if (mode === 'foreign') {
          runner.reportFromTool(ctx, { status: 'completed_candidate', summary: '借用别的任务的产物。', evidence: [{ kind: 'artifact', artifactId: foreign.artifactId, version: foreign.version, covers: ['C1', 'C2'] }] });
          return { ok: true };
        }
        if (mode === 'progress_reuse') {
          const n = (seen.get(item.id) || 0) + 1; seen.set(item.id, n);
          if (n === 1) {
            const made = await office({ action: 'create', spec: simpleSpec('第一轮中间产物') }, ctx);
            reused = { artifactId: made.artifactId, version: 1 };
            runner.reportFromTool(ctx, { status: 'progress', nextStep: '继续核对并与上一轮结果对照', summary: '第一轮产物已登记，仍需进一步核对。', evidence: [{ kind: 'artifact', artifactId: made.artifactId, version: 1, covers: ['C1'] }] });
            return { ok: true };
          }
          runner.reportFromTool(ctx, { status: 'completed_candidate', summary: '复用上一轮产物宣称完成。', evidence: [{ kind: 'artifact', artifactId: reused.artifactId, version: reused.version, covers: ['C1', 'C2'] }] });
          return { ok: true };
        }
        if (mode === 'tamper') {
          const made = await office({ action: 'create', spec: simpleSpec('生成后被改动') }, ctx);
          const file = path.join(artifacts.root, 'objects', made.artifactId, 'v1', made.filename);
          const orig = fs.readFileSync(file);
          const bad = Buffer.from(orig); bad[bad.length - 1] ^= 0xff; fs.writeFileSync(file, bad);
          runner.reportFromTool(ctx, { status: 'completed_candidate', summary: '磁盘产物被改动。', evidence: [{ kind: 'artifact', artifactId: made.artifactId, version: 1, covers: ['C1', 'C2'] }] });
          return { ok: true };
        }
        if (mode === 'receipt_unconfirmed' || mode === 'receipt_confirmed') {
          const rec = ledger.issueReceipt({ itemId: item.id, runId: run.runId, kind: 'host_check', summary: '宿主核对了一项只读记录' });
          if (mode === 'receipt_confirmed') ledger.confirmReceipt(rec.receiptId, { by: 'host' });
          runner.reportFromTool(ctx, { status: 'completed_candidate', summary: '凭回执报告完成。', evidence: [{ kind: 'receipt', receiptId: rec.receiptId, covers: ['C1', 'C2'] }] });
          return { ok: true };
        }
        if (mode === 'noreport') return { ok: true, replyText: '我在心里已经做完了。' };
        throw new Error('unknown fixture mode: ' + String(mode));
      };
      runner.getAgentLoop = undefined;
      const r2 = new WorkRunner({ ledger, artifacts, getConfig, now: () => now, executor });
      const fresh = (title, criteria = ['给出经宿主回读校验的 Excel 对照表', '表中列出名称与评分']) => ledger.create({ title, sourceText: '主人明确委托，并约定验收标准。', acceptanceCriteria: criteria, autoFollowUp: true, nextCheckAt: new Date(now).toISOString() });
      const advance = () => { now += 1000; };
      // 预置另一个工作项的合法产物，用于伪证归属检查。
      const foreign = await office({ action: 'create', spec: simpleSpec('属于另一个任务') }, { workItemId: 'wi_someone_else', workRunId: 'wr_someone_else' });
      assert.equal(foreign.ok, true);

      const good = fresh('正常完成样本');
      modes.set(good.id, 'good');
      let out = await r2.tick({ now });
      assert.equal(out.outcome, 'done');
      assert.equal(out.itemStatus, 'done');
      let saved = ledger.get(good.id);
      assert.equal(saved.status, 'done');
      assert.equal(saved.evidence.length, 1);
      assert.equal(saved.evidence[0].kind, 'artifact');
      assert.equal(saved.evidence[0].verifiedBy, 'host');
      assert.deepEqual(saved.evidence[0].covers, ['C1', 'C2']);
      assert.ok(saved.artifactIds.includes(saved.evidence[0].artifactId));
      assert.equal(saved.resultSummary, '生成对照表并完成结构回读。');
      let runs = ledger.listRuns(good.id);
      assert.equal(runs[0].status, 'finished');
      assert.equal(runs[0].outcome, 'done');
      assert.equal(runs[0].modelRounds, 1);
      assert.equal(runs[0].costCny, 0.012);
      const stored = await artifacts.get(saved.artifactIds[0]);
      assert.equal(stored.artifact.work_item_id, good.id);
      assert.equal(stored.artifact.run_id, runs[0].runId);
      advance();

      const foreignItem = fresh('借用他人产物的伪证');
      modes.set(foreignItem.id, 'foreign');
      out = await r2.tick({ now });
      assert.equal(out.outcome, 'evidence_rejected');
      assert.equal(out.itemStatus, 'waiting_owner');
      saved = ledger.get(foreignItem.id);
      assert.equal(saved.status, 'waiting_owner');
      assert.equal(saved.evidence.length, 0);
      assert.ok(saved.lastError.includes('evidence_artifact_wrong_item'), saved.lastError);
      advance();

      const reuseItem = fresh('跨运行重复用旧产物');
      modes.set(reuseItem.id, 'progress_reuse');
      out = await r2.tick({ now });
      assert.equal(out.outcome, 'progress');
      assert.equal(out.itemStatus, 'open');
      saved = ledger.get(reuseItem.id);
      assert.equal(saved.evidence.length, 1);
      assert.equal(saved.status, 'open');
      assert.ok(saved.nextCheckAt >= now + 4 * 60000, 'progress 后按有界延迟排期');
      assert.equal(ledger.getRun(out.runId).verification.length, 1);
      now = saved.nextCheckAt;
      out = await r2.tick({ now });
      assert.equal(out.outcome, 'evidence_rejected');
      assert.equal(out.itemStatus, 'waiting_owner');
      saved = ledger.get(reuseItem.id);
      assert.ok(saved.lastError.includes('evidence_artifact_wrong_run'), saved.lastError);
      assert.equal(saved.evidence.length, 1, '拒绝的新证据不得合并，旧的有效记录可保留');
      advance();

      const tampered = fresh('完整性被破坏的产物');
      modes.set(tampered.id, 'tamper');
      out = await r2.tick({ now });
      assert.equal(out.outcome, 'evidence_rejected');
      saved = ledger.get(tampered.id);
      assert.equal(saved.status, 'waiting_owner');
      assert.equal(saved.evidence.length, 0);
      assert.ok(saved.lastError.includes('artifact_integrity'), saved.lastError);
      advance();

      const unconfirmed = fresh('未确认的宿主回执');
      modes.set(unconfirmed.id, 'receipt_unconfirmed');
      out = await r2.tick({ now });
      assert.equal(out.outcome, 'evidence_rejected');
      saved = ledger.get(unconfirmed.id);
      assert.ok(saved.lastError.includes('evidence_receipt_unconfirmed'), saved.lastError);
      assert.equal(saved.evidence.length, 0);
      advance();

      const confirmed = fresh('真实且已确认的宿主回执');
      modes.set(confirmed.id, 'receipt_confirmed');
      out = await r2.tick({ now });
      assert.equal(out.outcome, 'done');
      assert.equal(out.itemStatus, 'done');
      saved = ledger.get(confirmed.id);
      assert.equal(saved.status, 'done');
      assert.equal(saved.evidence.length, 1);
      assert.equal(saved.evidence[0].kind, 'host_receipt');
      assert.equal(saved.evidence[0].verifiedBy, 'host');
      advance();

      const noReport = fresh('只声称做完却无任何报告');
      modes.set(noReport.id, 'noreport');
      out = await r2.tick({ now });
      assert.equal(out.outcome, 'waiting_owner'); assert.equal(out.errorCode, 'report_missing');
      assert.equal(out.errorCode, 'report_missing');
      assert.equal(out.itemStatus, 'waiting_owner');
      saved = ledger.get(noReport.id);
      assert.equal(saved.evidence.length, 0);
      assert.equal(saved.status, 'waiting_owner');
      assert.throws(() => normalizeWorkReport({ status: 'completed_candidate', summary: '只说不给凭据', evidence: [] }, good), (err) => err.code === 'work_report_evidence_required');
      assert.throws(() => normalizeWorkReport({ status: 'completed_candidate', summary: '覆盖不全', evidence: [{ kind: 'artifact', artifactId: 'a', version: 1, covers: ['C1'] }] }, good), (err) => err.code === 'work_report_coverage_incomplete');
      assert.throws(() => normalizeWorkReport({ status: 'completed_candidate', summary: '编造事实', evidence: [{ kind: 'fact', text: '我做过' }] }, good), (err) => err.code === 'work_report_invalid');

      // 真正经过控制台（宿主）验收路径才可把无自动证据的等待项标为完成，并记录是谁验收。
      const accepted = ledger.setStatusByOwner(noReport.id, 'done', { by: 'owner_console', note: '我人工检查过' });
      assert.equal(accepted.status, 'done');
      assert.equal(accepted.evidence.at(-1).kind, 'owner_acceptance');
      assert.equal(accepted.evidence.at(-1).by, 'owner_console');
      runs = ledger.listRuns(noReport.id);
      assert.ok(runs.length >= 1);
    } finally { ledger.close(); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
  });

  await testCase('Test 101: M3 调度护栏 — 禁用/无到期零执行、单实例不堆积、失败退避、日限与预算、运行中暂停/取消、急停不记失败', async () => {
    const dir = fs.mkdtempSync(path.join(tmpRoot, 'm3-101-'));
    const ledgers = [];
    const openLedger = (name, clock) => { const led = new WorkLedger({ filePath: path.join(dir, name + '.db'), now: () => clock.now }); ledgers.push(led); return led; };
    const dueItem = (led, clock, title) => led.create({ title, sourceText: '请跟进并交付可核验的结果', acceptanceCriteria: ['有宿主核验的证据'], autoFollowUp: true, nextCheckAt: new Date(clock.now).toISOString(), maxRoundsPerRun: 2 });
    try {
      // 禁用与无到期：既不调用模型执行器，也不碰台账。
      {
        const clock = { now: noon }; const led = openLedger('disabled', clock); let rc = cfgWith({ enabled: false }); let calls = 0;
        const runner = new WorkRunner({ ledger: led, getConfig: () => rc, now: () => clock.now, executor: async () => { calls++; return { ok: true }; } });
        const item = dueItem(led, clock, '禁用时不应执行');
        let out = await runner.tick({ now: clock.now });
        assert.equal(out.disabled, true); assert.equal(out.ran, false); assert.equal(calls, 0); assert.equal(led.get(item.id).status, 'open');
        led.setStatusByOwner(item.id, 'cancelled', { by: 'test' }); rc = cfgWith({ maxRunsPerDay: 50 }); out = await runner.tick({ now: clock.now });
        assert.equal(out.reason, 'no_due'); assert.equal(out.ran, false); assert.equal(calls, 0);
      }
      // 同一 key 正在执行：第二次立即 busy，不产生第二个运行；失败进入退避且下一次成功进展归零失败数。
      {
        const clock = { now: noon }; const led = openLedger('singleflight', clock); let calls = 0; let behavior = 'gate'; const gate = deferred(); let startedResolve;
        const started = new Promise((r) => { startedResolve = r; });
        const runner = new WorkRunner({ ledger: led, getConfig: () => cfgWith({ backoffMinutes: [1], backoffJitterRatio: 0.2, progressDelayMinutes: 5 }), now: () => clock.now, executor: async (item, run, rr) => {
          calls++;
          if (behavior === 'gate') { startedResolve(); return gate.promise; }
          if (behavior === 'progress') { const res = rr.reportFromTool({ workItemId: item.id, workRunId: run.runId }, { status: 'progress', summary: '第一轮有进展', nextStep: '继续核对数据' }); assert.equal(res.accepted, true); return { ok: true, costCny: 0.002, toolCalls: 1 }; }
          throw new Error('unexpected behavior');
        } });
        const item = dueItem(led, clock, '并发与退避样本');
        const first = runner.tick({ now: clock.now });
        const second = await runner.tick({ now: clock.now });
        assert.equal(second.ok, true); assert.equal(second.ran, false); assert.equal(second.reason, 'already_running'); assert.equal(second.busy, true);
        await started; assert.equal(calls, 1, '重复 tick 不能启动第二个执行'); assert.equal(led.listRuns(item.id).length, 1);
        gate.resolve({ ok: false, code: 'temporary_network', error: '临时网络不可用', retryable: true });
        let out = await first;
        assert.equal(out.outcome, 'retry_wait'); assert.equal(out.itemStatus, 'retry_wait'); assert.equal(out.runId !== undefined, true); assert.equal(calls, 1);
        let saved = led.get(item.id); assert.equal(saved.status, 'retry_wait'); assert.equal(saved.consecutiveFailures, 1); assert.equal(saved.attempts, 1);
        assert.ok(saved.nextCheckAt >= clock.now + 0.8 * 60000 && saved.nextCheckAt <= clock.now + 1.2 * 60000, '首次失败约 1 分钟后重试，带有限抖动');
        out = await runner.tick({ now: saved.nextCheckAt - 1 }); assert.equal(out.reason, 'no_due'); assert.equal(out.ran, false); assert.equal(calls, 1);
        behavior = 'progress'; clock.now = saved.nextCheckAt; out = await runner.tick({ now: clock.now });
        assert.equal(out.outcome, 'progress'); assert.equal(out.itemStatus, 'open'); assert.equal(calls, 2);
        saved = led.get(item.id); assert.equal(saved.status, 'open'); assert.equal(saved.consecutiveFailures, 0, '有进展后失败计数归零'); assert.equal(saved.nextCheckAt, clock.now + 5 * 60000);
        const runs = led.listRuns(item.id); assert.equal(runs.length, 2); assert.equal(runs[0].attemptNo, 2); assert.equal(runs[0].counted, true); assert.equal(runs[0].outcome, 'progress');
      }
      // 连续失败到阈值转 blocked，不会无限重试。
      {
        const clock = { now: noon }; const led = openLedger('exhaust', clock); let calls = 0;
        const runner = new WorkRunner({ ledger: led, getConfig: () => cfgWith({ maxRunsPerDay: 50, maxConsecutiveFailures: 2, backoffMinutes: [1], backoffJitterRatio: 0 }), now: () => clock.now, executor: async () => { calls++; return { ok: false, code: 'temporary_network', error: '上游暂时离线', retryable: true }; } });
        const item = dueItem(led, clock, '连续失败样本');
        let out = await runner.tick({ now: clock.now }); assert.equal(out.outcome, 'retry_wait');
        let saved = led.get(item.id); assert.equal(saved.consecutiveFailures, 1); clock.now = saved.nextCheckAt;
        out = await runner.tick({ now: clock.now }); assert.equal(out.outcome, 'failed'); assert.equal(out.itemStatus, 'blocked'); assert.equal(calls, 2);
        saved = led.get(item.id); assert.equal(saved.status, 'blocked'); assert.equal(saved.consecutiveFailures, 2); assert.equal(led.nextDue(clock.now + 365 * 86400000), null, '阻断后必须由主人处理，不允许自动无限重试');
        assert.equal((await runner.tick({ now: clock.now })).reason, 'no_due');
      }
      // 每日运行上限与全局受限预算：到期项延后，不调用执行器也不丢项。
      {
        const clock = { now: noon }; const led = openLedger('daily', clock); let calls = 0;
        const runner = new WorkRunner({ ledger: led, getConfig: () => cfgWith({ maxRunsPerDay: 1, progressDelayMinutes: 5 }), now: () => clock.now, executor: async (item, run, rr) => { calls++; rr.reportFromTool({ workItemId: item.id, workRunId: run.runId }, { status: 'progress', summary: '已执行首个到期项', nextStep: '稍后继续' }); return { ok: true }; } });
        const a = dueItem(led, clock, '当日第一个'); await runner.tick({ now: clock.now }); assert.equal(calls, 1); clock.now += 1000;
        const b = dueItem(led, clock, '超过每日运行上限'); const beforeB = led.get(b.id).nextCheckAt;
        const out = await runner.tick({ now: clock.now }); assert.equal(out.ran, false); assert.equal(out.reason, 'daily_run_limit'); assert.equal(calls, 1);
        const sb = led.get(b.id); assert.equal(sb.status, 'open'); assert.ok(sb.nextCheckAt >= clock.now + 3600000, '应延期到当地日界之后'); assert.ok(sb.nextCheckAt > beforeB); assert.ok(String(sb.lastError).includes('daily_run_limit'));
        led.setStatusByOwner(a.id, 'cancelled', { by: 'test' }); assert.equal((await runner.tick({ now: sb.nextCheckAt - 1000 })).reason, 'no_due');
        assert.equal(led.countModelRuns(0, clock.now + 1000), 1);
      }
      {
        const clock = { now: noon }; const led = openLedger('budget', clock); let calls = 0; const budgetCalls = [];
        const usage = { checkBudget(category, peerId, options) { budgetCalls.push({ category, peerId, options }); return { allowed: false, reason: '测试：全局受限预算已用尽' }; }, record() { throw new Error('预算不足时不应记账'); } };
        const runner = new WorkRunner({ ledger: led, usageLedger: usage, getConfig: () => cfgWith(), now: () => clock.now, executor: async () => { calls++; return { ok: true }; } });
        const item = dueItem(led, clock, '全局预算不足'); const out = await runner.tick({ now: clock.now });
        assert.equal(out.ran, false); assert.equal(out.reason, 'budget_wait'); assert.equal(calls, 0); assert.equal(budgetCalls.length, 1);
        assert.equal(budgetCalls[0].category, 'other'); assert.deepEqual(budgetCalls[0].options, { ownerChat: false }); assert.equal(budgetCalls[0].peerId, '');
        const saved = led.get(item.id); assert.equal(saved.status, 'open'); assert.ok(saved.nextCheckAt >= clock.now + 3600000); assert.ok(String(saved.lastError).includes('budget_wait'));
      }
      // 运行中主人暂停/取消：执行结算不能把主人状态覆盖回 open/done。
      {
        const clock = { now: noon }; const led = openLedger('owner-control', clock); let calls = 0;
        const runner = new WorkRunner({ ledger: led, getConfig: () => cfgWith({ maxRunsPerDay: 50 }), now: () => clock.now, executor: async (item) => {
          calls++;
          if (calls === 1) { led.setStatusByOwner(item.id, 'paused', { by: 'owner_console', note: '先暂停' }); return { ok: true }; }
          if (calls === 2) { led.setStatusByOwner(item.id, 'cancelled', { by: 'owner_console', note: '不要做了' }); return { ok: true }; }
          return { ok: true };
        } });
        const item = dueItem(led, clock, '运行中主人暂停'); let out = await runner.tick({ now: clock.now }); assert.equal(calls, 1); assert.equal(out.outcome, 'waiting_owner'); assert.equal(out.errorCode, 'report_missing');
        let saved = led.get(item.id); assert.equal(saved.status, 'paused', '结算不得覆盖主人刚点的暂停'); assert.equal((await runner.tick({ now: clock.now })).reason, 'no_due');
        assert.equal(led.setStatusByOwner(item.id, 'open', { by: 'owner_console' }).status, 'open'); led.updateItem(item.id, { nextCheckAt: new Date(clock.now).toISOString() });
        clock.now += 1000; out = await runner.tick({ now: clock.now }); assert.equal(calls, 2); saved = led.get(item.id);
        assert.equal(saved.status, 'cancelled', '结算不得覆盖取消'); assert.equal(led.nextDue(clock.now + 86400000), null); assert.equal(led.listRuns(item.id).length, 2);
      }
      // 急停：正在执行的结果按 stopped 记，不增加失败；急停中不再认领；解除后按排期继续。
      {
        const clock = { now: noon }; const led = openLedger('stop', clock); let calls = 0; let emergency = false;
        const governor = new ExecutionGovernor({ stateDir: path.join(dir, 'stop-governor'), getConfig: () => cfgWith(), stopCheck: () => emergency });
        const runner = new WorkRunner({ ledger: led, governor, getConfig: () => cfgWith(), now: () => clock.now, executor: async () => {
          calls++;
          if (calls === 1) { emergency = true; return { ok: false, blocked: true, reason: '系统处于紧急停止状态，已中止本轮' }; }
          return { ok: true, replyText: '恢复执行了，但还没提交宿主证据。' };
        } });
        const item = dueItem(led, clock, '急停中止样本'); let out = await runner.tick({ now: clock.now });
        assert.equal(out.outcome, 'stopped'); assert.equal(out.errorCode, 'stopped'); assert.equal(out.itemStatus, 'open'); assert.equal(calls, 1);
        let saved = led.get(item.id); assert.equal(saved.status, 'open'); assert.equal(saved.consecutiveFailures, 0, '急停不算执行失败'); assert.equal(saved.nextCheckAt, clock.now + 60000);
        let blockedTick; try { blockedTick = await runner.tick({ now: clock.now + 61000 }); } catch (err) { blockedTick = { threw: err }; }
        assert.equal(calls, 1, '急停期间绝不再认领执行'); assert.ok(blockedTick.threw || blockedTick.ran === false || blockedTick.stopped === true, '急停中 tick 应拒绝或短路');
        emergency = false; clock.now = saved.nextCheckAt; out = await runner.tick({ now: clock.now }); assert.equal(calls, 2); assert.equal(out.outcome, 'waiting_owner'); assert.equal(out.errorCode, 'report_missing'); assert.equal(led.get(item.id).status, 'waiting_owner');
      }
    } finally { for (const l of ledgers) { try { l.close(); } catch {} } fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
  });

  await testCase('Test 102: M3 执行边界 — 工作运行不能外发/越权，AgentLoop 每轮与工具前受时限、费用、取消、急停约束，触顶归预算等待', async () => {
    const dir = fs.mkdtempSync(path.join(tmpRoot, 'm3-102-'));
    const ledgers = [];
    try {
      const baseCfg = { autonomy: { maxPerPersonPerDay: 5, maxTotalPerDay: 5 }, governance: {}, office: { autonomyDailyCreates: 1 }, qzone: {}, bili: {}, town: {}, tools: {} };
      const gov = new ExecutionGovernor({ stateDir: path.join(dir, 'gov-normal'), getConfig: () => baseCfg });
      let captured = null; let sent = 0;
      for (let i = 0; i < 2; i++) {
        try {
          await gov.invoke('office', { action: 'create', force: true, spec: { x: 1 } }, { autonomySelf: true, executionSource: 'autonomy', isOwner: true, trusted: true, peerId: '910001' }, async (args, ctx) => { captured = { args, ctx }; return { ok: true, artifactId: 'a' + i, version: 1 }; });
        } catch (err) { assert.equal(err.code, 'governance_denied'); assert.ok(String(err.message).includes('今日 1/1'), err.message); }
      }
      assert.equal(sent, 0); assert.ok(captured); assert.equal('force' in captured.args, false, '自主路径不能靠 force 扩额'); assert.equal(captured.ctx.isOwner, false); assert.equal(captured.ctx.trusted, false); assert.equal(captured.ctx.autonomySelf, true); assert.equal(captured.ctx.executionPrincipal, 'autonomy');

      const wrCtx = { autonomySelf: true, executionSource: 'autonomy', isOwner: false, trusted: false, workItemId: 'wi_m3', workRunId: 'wr_m3', sessionKey: 'work:wi_m3:wr_m3', conversationKey: '', peerId: '' };
      let wrCallback = 0;
      const rep = await gov.invoke('work', { action: 'report', force: true, status: 'progress', summary: '已记录主张', nextStep: '等待宿主验证' }, wrCtx, async (args, ctx) => { wrCallback++; assert.equal('force' in args, false); assert.equal(ctx.isOwner, false); assert.equal(ctx.trusted, false); assert.equal(ctx.executionPrincipal, 'autonomy'); return { ok: true, accepted: true }; });
      assert.equal(rep.accepted, true); assert.equal(wrCallback, 1, '报告本身不耗外发额度');
      await rejectsWithCode(() => gov.invoke('qq', { action: 'send', key: 'private:910001', text: 'SECRET_BODY_M3_SHOULD_NOT_BE_AUDITED' }, wrCtx, async () => { sent++; return { ok: true }; }), 'governance_denied');
      await rejectsWithCode(() => gov.runSend(wrCtx, { kind: 'message', target: 'private:910001' }, async () => { sent++; return { ok: true }; }), 'governance_denied');
      await rejectsWithCode(() => gov.invoke('qzone', { action: 'post', text: 'SECRET_OTHER_BODY' }, wrCtx, async () => { sent++; return { ok: true }; }), 'governance_denied');
      await rejectsWithCode(() => gov.invoke('work', { action: 'list' }, wrCtx, async () => { wrCallback++; return { ok: true }; }), 'governance_denied');
      assert.equal(sent, 0, '工作运行没有任何外发回调'); assert.equal(wrCallback, 1);
      const auditFile = path.join(dir, 'gov-normal', 'governor-audit.jsonl');
      const auditText = fs.readFileSync(auditFile, 'utf8');
      assert.ok(auditText.includes('work_run_outward_action_disabled'), '应说明工作运行禁止外发');
      assert.ok(!auditText.includes('SECRET_BODY_M3_SHOULD_NOT_BE_AUDITED')); assert.ok(!auditText.includes('SECRET_OTHER_BODY'));

      let stop = false;
      const stopGov = new ExecutionGovernor({ stateDir: path.join(dir, 'gov-stop'), getConfig: () => baseCfg, stopCheck: () => stop });
      stop = true; let stopCallback = 0;
      await rejectsWithCode(() => stopGov.invoke('memory', { action: 'search', query: 'x' }, { isOwner: true, trusted: true }, async () => { stopCallback++; return { ok: true }; }), 'governance_stopped');
      await rejectsWithCode(() => stopGov.runSend({}, { kind: 'message', target: 'private:910001' }, async () => { stopCallback++; }), 'governance_stopped');
      assert.equal(stopCallback, 0, '急停连主人/调度器的模型工具也不放行'); stop = false;

      // 独立的预算与工作限制：工作运行中仍允许生成受管产物，但每次同样受限并且不能外发。
      const workCfg = { autonomy: { maxPerPersonPerDay: 5, maxTotalPerDay: 5 }, governance: {}, office: { autonomyDailyCreates: 1 } };
      const g2 = new ExecutionGovernor({ stateDir: path.join(dir, 'gov-work'), getConfig: () => workCfg });
      const firstArt = await g2.invoke('office', { action: 'create', force: true, spec: {} }, wrCtx, async () => ({ ok: true, artifactId: 'x', version: 1 }));
      assert.equal(firstArt.ok, true);
      await rejectsWithCode(() => g2.invoke('office', { action: 'create', spec: {} }, wrCtx, async () => ({ ok: true })), 'governance_denied');

      // AgentLoop：注入纯内存模拟模型/注册表，不联网、不发送、不写真实用户数据。
      const loopDir = path.join(dir, 'loop-state'); fs.mkdirSync(loopDir, { recursive: true });
      let seq = 0;
      const tc = (id, name, args) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } });
      const replyWith = (calls) => ({ model: 'mock-model', usage: { prompt_tokens: 12, completion_tokens: 3 }, message: { role: 'assistant', content: '', tool_calls: calls } });
      const finalReply = (text) => ({ model: 'mock-model', usage: { prompt_tokens: 12, completion_tokens: 3 }, message: { role: 'assistant', content: text } });
      const makeHarness = ({ handler, allowed = true, cost = 0.01, stopped = () => false, registry = null, hook = null }) => {
        const usage = { allowed, checks: 0, recorded: 0, cost, checkBudget() { this.checks++; return this.allowed ? { allowed: true } : { allowed: false, reason: '模拟预算不足' }; }, record() { this.recorded++; return { costCny: this.cost, buckets: { cacheHit: 0, cacheMiss: 10, cacheWrite: 0, output: 2 } }; } };
        const llm = { calls: 0, lastTools: null, async chat(req) { this.calls++; this.lastTools = req.tools; return handler(req, this.calls, usage); } };
        const reg = registry || { calls: 0, contexts: [], overviewText: () => '测试工具概览', openAiTools: () => [], firstUseNotice: () => '', async execute(name, args, ctx) { this.calls++; this.contexts.push({ name, args, ctx }); return { ok: true, note: '本地模拟工具已执行' }; } };
        const loop = new AgentLoop({ paths: { ...app.paths, stateDir: loopDir }, getConfig: () => cfgWith(), memoryService: app.memoryService, socialStore: app.socialStore, sessionStore: app.sessionStore, usageLedger: usage, turnTraceStore: { record: () => {} }, registry: reg, llmClient: llm, logger: null, isStopped: stopped });
        if (hook) loop.onTurnEnd = hook; seq++;
        const args = { sessionKey: 'work:m3loop:' + seq + ':' + Date.now(), conversationKey: '', category: 'other', audience: 'owner', isOwner: false, trusted: false, peerId: '', ownerChat: false, eventType: 'work:run', eventSummary: '测试受托任务，仅使用本地模拟。', queryText: '', autonomySelf: true, executionSource: 'autonomy', workItemId: 'wi_loop_' + seq, workRunId: 'wr_loop_' + seq, toolsEnabled: true, maxRounds: 3, deadlineAt: 0, maxCostCny: 0, abortCheck: null };
        return { loop, llm, reg, usage, args };
      };

      // 入口预算不足：0 次模型调用。
      { const h = makeHarness({ allowed: false, handler: () => { throw new Error('不该调用模型'); } }); const res = await h.loop.run(h.args); assert.equal(res.blocked, true); assert.equal(res.reason, '模拟预算不足'); assert.equal(h.llm.calls, 0); assert.equal(h.usage.checks, 1); }
      // 入口急停/已过期任务/取消信号：在调用模型前就拒绝。
      { const h = makeHarness({ stopped: () => true, handler: () => { throw new Error('不该调用模型'); } }); const res = await h.loop.run(h.args); assert.equal(res.blocked, true); assert.ok(res.reason.includes('紧急停止')); assert.equal(h.llm.calls, 0); }
      { const h = makeHarness({ handler: () => { throw new Error('不该调用模型'); } }); const res = await h.loop.run({ ...h.args, deadlineAt: Date.now() - 10 }); assert.equal(res.code, 'work_deadline_exceeded'); assert.equal(res.workNotStarted, true); assert.equal(h.llm.calls, 0); }
      { const h = makeHarness({ handler: () => { throw new Error('不该调用模型'); } }); const res = await h.loop.run({ ...h.args, abortCheck: () => true }); assert.equal(res.code, 'work_aborted'); assert.equal(res.workNotStarted, true); assert.equal(h.llm.calls, 0); }

      // 费用触顶：模型返回工具调用并记账后、真正执行工具前停止，工具与钩子都未运行。
      {
        let hooks = 0;
        const h = makeHarness({ cost: 0.02, handler: () => replyWith([tc('c-cost', 'qq', { action: 'send', key: 'private:910001', text: '不会发出' })]) });
        h.loop.onTurnEnd = () => { hooks++; };
        const res = await h.loop.run({ ...h.args, maxCostCny: 0.01 });
        assert.equal(res.blocked, true); assert.equal(res.code, 'work_cost_cap_exceeded'); assert.equal(res.costExceeded, true); assert.equal(h.llm.calls, 1); assert.equal(h.usage.recorded, 1); assert.equal(h.reg.calls, 0); assert.equal(hooks, 0);
      }
      // 模型调用期间宿主取消：返回工具调用后不执行工具。
      { let abort = false; const h = makeHarness({ handler: () => { abort = true; return replyWith([tc('c-abort', 'qq', { action: 'send', key: 'private:910001', text: '不会发出' })]); } }); const res = await h.loop.run({ ...h.args, abortCheck: () => abort }); assert.equal(res.code, 'work_aborted'); assert.equal(h.reg.calls, 0); assert.equal(h.llm.calls, 1); }
      // 模型调用期间超过单次时长：即使有工具请求也拒绝执行。
      {
        const realNow = Date.now; let fakeNow = 100000;
        try { Date.now = () => fakeNow; const h = makeHarness({ handler: () => { fakeNow = 200000; return replyWith([tc('c-deadline', 'qq', { action: 'send', key: 'private:910001', text: '不会发出' })]); } }); const res = await h.loop.run({ ...h.args, deadlineAt: 150000 }); assert.equal(res.code, 'work_deadline_exceeded'); assert.equal(res.deadlineExceeded, true); assert.equal(h.reg.calls, 0); assert.equal(h.llm.calls, 1); }
        finally { Date.now = realNow; }
      }
      // 模型调用期间写入急停：工具执行前检查，失败调用不为0次真实工具/下一次模型。
      { let stopped = false; const h = makeHarness({ stopped: () => stopped, handler: () => { stopped = true; return replyWith([tc('c-stop', 'qq', { action: 'send', key: 'private:910001', text: '不会发出' })]); } }); const res = await h.loop.run(h.args); assert.equal(res.blocked, true); assert.ok(res.reason.includes('紧急停止')); assert.equal(h.reg.calls, 0); assert.equal(h.llm.calls, 1); }
      // 两个顺序工具调用：第一个工具内触发急停，第二个工具不再执行，且下一模型轮不发生。
      {
        let stopped = false; let count = 0;
        const customReg = { overviewText: () => '测试工具概览', openAiTools: () => [], firstUseNotice: () => '', async execute() { count++; stopped = true; return { ok: true }; } };
        const h = makeHarness({ registry: customReg, stopped: () => stopped, handler: () => replyWith([tc('c-1', 'qq', { action: 'send', key: 'private:910001', text: '第一项' }), tc('c-2', 'qq', { action: 'send', key: 'private:910001', text: '第二项' })]) });
        const res = await h.loop.run(h.args); assert.equal(res.blocked, true); assert.ok(res.reason.includes('紧急停止')); assert.equal(count, 1); assert.equal(h.llm.calls, 1);
      }
      // 中间轮预算用尽：本轮工具完成后，下一轮模型调用前被挡下，记录 budgetExceededInLoop。
      { const h = makeHarness({ handler: (req, n, usage) => { usage.allowed = false; return replyWith([tc('c-budget', 'qq', { action: 'send', key: 'private:910001', text: '仅模拟' })]); } }); const res = await h.loop.run(h.args); assert.equal(res.blocked, true); assert.equal(res.budgetExceededInLoop, true); assert.equal(h.reg.calls, 1); assert.equal(h.llm.calls, 1); assert.equal(h.usage.recorded, 1); }
      // 最大模型轮次上限：无限要求调用工具也只能走到配置值。
      { const h = makeHarness({ handler: (req, n) => replyWith([tc('c-round-' + n, 'qq', { action: 'send', key: 'private:910001', text: '仅模拟第' + n + '轮' })]) }); const res = await h.loop.run({ ...h.args, maxRounds: 2 }); assert.equal(h.reg.calls, 2); assert.equal(h.llm.calls, 2, '达到最大轮次后不多调一轮模型'); assert.equal(h.usage.recorded, 2); assert.ok(res.rounds <= 2); }
      // 正常收尾仍经 onTurnEnd 带上 workRunId；上下文是受限自主身份而不是主人。
      { const hooks = []; const h = makeHarness({ handler: () => finalReply('模拟工作完成。'), hook: (x) => hooks.push(x) }); const res = await h.loop.run(h.args); assert.equal(res.ok, true); assert.equal(h.llm.calls, 1); assert.equal(h.reg.calls, 0); assert.equal(hooks.length, 1); assert.equal(hooks[0].ok, true); assert.equal(hooks[0].workRunId, h.args.workRunId); assert.equal(hooks[0].autonomySelf, true); }

      // 默认执行器把宿主钉死的权限/预算/时限传给 AgentLoop；单次费用触顶被归为预算等待，不计失败、不自动立即烧钱重试。
      {
        const led = new WorkLedger({ filePath: path.join(dir, 'default-exec.db'), now: () => noon }); ledgers.push(led);
        let task = null;
        const runner = new WorkRunner({ ledger: led, governor: new ExecutionGovernor({ stateDir: path.join(dir, 'gov-default'), getConfig: () => cfgWith() }), usageLedger: { checkBudget: () => ({ allowed: true }), record: () => { throw new Error('不应记账'); } }, getConfig: () => cfgWith(), now: () => noon, getAgentLoop: () => ({ run: async (t) => { task = t; return { ok: false, blocked: true, costExceeded: true, code: 'work_cost_cap_exceeded', reason: '工作运行已达到单次费用预算', costCny: 0.05, toolCalls: 1, rounds: 1 }; } }) });
        const item = led.create({ title: '默认执行器参数样本', sourceText: '请核实一个事实并给出证据', acceptanceCriteria: ['有验证证据'], autoFollowUp: true, nextCheckAt: new Date(noon).toISOString(), maxRoundsPerRun: 2, timeBudgetMs: 60000, maxCostPerRunCny: 0.04 });
        const out = await runner.tick({ now: noon });
        assert.ok(task); assert.equal(out.outcome, 'budget_wait'); assert.equal(out.errorCode, 'budget_wait'); assert.equal(out.itemStatus, 'retry_wait');
        assert.equal(task.isOwner, false); assert.equal(task.trusted, false); assert.equal(task.autonomySelf, true); assert.equal(task.executionSource, 'autonomy'); assert.equal(task.ownerChat, false); assert.equal(task.category, 'other'); assert.equal(task.peerId, ''); assert.equal(task.maxRounds, 2); assert.equal(task.toolCalls, undefined);
        assert.equal(task.workItemId, item.id); assert.equal(task.workRunId, out.runId); assert.equal(task.maxCostCny, 0.04); assert.equal(task.deadlineAt, noon + 60000); assert.ok(task.eventSummary.includes(item.title)); assert.equal(task.sessionKey, 'work:' + item.id + ':' + out.runId); assert.equal(task.toolsEnabled, true);
        const saved = led.get(item.id); assert.equal(saved.status, 'retry_wait'); assert.equal(saved.consecutiveFailures, 0); assert.ok(saved.nextCheckAt >= noon + 3600000); assert.equal(led.getRun(out.runId).costCny, 0.05);
      }
    } finally { for (const l of ledgers) { try { l.close(); } catch {} } fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
  });

  await testCase('Test 103: M3 控制台 — 登录鉴权、真实 HTTP 委托/授权/暂停/恢复/取消/主人验收留痕、只读视图与页面接线', async () => {
    const base = srv.url;
    const login = await fetch(base + '/api/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: srv.auth.passphrase }) });
    assert.equal(login.ok, true, '测试控制台应能登录');
    const cookie = String(login.headers.get('set-cookie') || '').split(';')[0];
    assert.ok(cookie);
    const call = async (method, p, body) => {
      const headers = {}; if (cookie) headers.cookie = cookie; if (body !== undefined) headers['content-type'] = 'application/json';
      const r = await fetch(base + p, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
      let j = null; try { j = await r.json(); } catch {}
      return { status: r.status, body: j };
    };
    const anonList = await fetch(base + '/api/work'); assert.ok([401, 403].includes(anonList.status), '未登录不能读工作台账');
    const anonWrite = await fetch(base + '/api/work', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ title: '未登录写入', sourceText: 'x', acceptanceCriteria: ['x'] }) });
    assert.ok([401, 403].includes(anonWrite.status), '未登录不能创建或执行控制台操作');
    let ls = await call('GET', '/api/work'); assert.equal(ls.status, 200); assert.equal(ls.body.ok, true); assert.ok(Array.isArray(ls.body.items)); assert.equal(ls.body.enabled, app.getConfig()?.work?.enabled === true);
    const st = await call('GET', '/api/work/status'); assert.equal(st.status, 200); assert.equal(st.body.ok, true); assert.equal(st.body.enabled, app.getConfig()?.work?.enabled === true); assert.equal(Number.isInteger(st.body.limits.maxRunsPerDay), true);

    let r = await call('POST', '/api/work', { title: '控制台 HTTP 委托样本', sourceText: '请整理一份保留来源的对照表；这是主人明确提交的原始要求。', acceptanceCriteria: ['产物可追溯来源', '必须经过宿主验证'], nextStep: '先检查输入需求' });
    assert.equal(r.status, 201); assert.equal(r.body.ok, true); const item = r.body.item;
    assert.equal(item.status, 'waiting_owner'); assert.equal(item.autoFollowUp, false); assert.equal(item.sourceChannel, 'owner_console'); assert.equal(item.acceptanceCriteria.length, 2); assert.equal(item.attempts, 0);
    ls = await call('GET', '/api/work?status=waiting_owner'); assert.equal(ls.status, 200); assert.ok(ls.body.items.some((x) => x.id === item.id && x.title === '控制台 HTTP 委托样本'));
    let detail = await call('GET', '/api/work/' + encodeURIComponent(item.id)); assert.equal(detail.status, 200); assert.equal(detail.body.item.id, item.id); assert.deepEqual(detail.body.runs, []); assert.ok(detail.body.audit.length >= 1); assert.ok(detail.body.audit.every((a) => !JSON.stringify(a).includes('fixture-secret-token-never-used')));

    r = await call('POST', '/api/work', { title: '', sourceText: 'x', acceptanceCriteria: ['x'] }); assert.equal(r.status, 400); assert.equal(r.body.ok, false); assert.equal(r.body.code, 'work_invalid_input');
    r = await call('GET', '/api/work/wi_does_not_exist_m3'); assert.equal(r.status, 404); assert.equal(r.body.ok, false);
    r = await call('POST', '/api/work', { title: '无效字段样本', sourceText: '原话', acceptanceCriteria: ['应被校验'], maxRoundsPerRun: 999 }); assert.equal(r.status, 400); assert.equal(r.body.code, 'work_invalid_input');

    // 草稿授权明确跟进后才排队。
    r = await call('POST', '/api/work/' + item.id + '/update', { autoFollowUp: true, nextCheckAt: new Date().toISOString(), nextStep: '等待到期后受限执行' });
    assert.equal(r.status, 200); assert.equal(r.body.item.status, 'open'); assert.equal(r.body.item.autoFollowUp, true); assert.ok(r.body.item.nextCheckAt <= Date.now());
    assert.equal(app.getConfig()?.work?.enabled === true, false, '测试夹具默认不得开启后台自动执行');
    r = await call('POST', '/api/work/tick', {}); assert.equal(r.status, 200); assert.equal(r.body.ok, true); assert.equal(r.body.summary.disabled, true); assert.equal(r.body.summary.ran, false); assert.equal(app.workLedger.get(item.id).status, 'open', '手动触发也只读状态，禁用时不得执行');
    r = await call('POST', '/api/work/' + item.id + '/pause', { note: '主人先暂停' }); assert.equal(r.status, 200); assert.equal(r.body.item.status, 'paused');
    r = await call('POST', '/api/work/' + item.id + '/resume', {}); assert.equal(r.status, 200); assert.equal(r.body.item.status, 'open');
    r = await call('POST', '/api/work/' + item.id + '/cancel', { note: '主人取消样本' }); assert.equal(r.status, 200); assert.equal(r.body.item.status, 'cancelled');
    r = await call('POST', '/api/work/' + item.id + '/resume', {}); assert.equal(r.status, 409); assert.equal(r.body.code, 'work_invalid_state');
    detail = await call('GET', '/api/work/' + item.id); assert.equal(detail.status, 200); assert.ok(detail.body.audit.length >= 4, '主人动作应有审计轨迹');

    // 等待主人处理的项只能经控制台 accept 标 done；模型/通用 update 不能偷偷改状态或伪造验收。
    r = await call('POST', '/api/work', { title: '等待主人人工验收', sourceText: '请为我把关结论；无宿主可验证产物时不得自称完成。', acceptanceCriteria: ['主人看过最终答案'] }); assert.equal(r.status, 201); const human = r.body.item; assert.equal(human.status, 'waiting_owner');
    r = await call('POST', '/api/work/' + human.id + '/update', { status: 'done', evidence: [{ kind: 'owner_acceptance', by: 'model' }] });
    assert.equal(r.status, 400); assert.equal(r.body.ok, false); assert.equal(r.body.code, 'work_invalid_input', '通用 update 的字段白名单不能写 status/evidence');
    { const after = await call('GET', '/api/work/' + human.id); assert.equal(after.status, 200); assert.equal(after.body.item.status, 'waiting_owner'); assert.equal(after.body.item.evidence.length, 0); }
    r = await call('POST', '/api/work/' + human.id + '/accept', { note: '主人核对原话后亲自验收' }); assert.equal(r.status, 200); assert.equal(r.body.item.status, 'done'); assert.equal(r.body.item.evidence.at(-1).kind, 'owner_acceptance'); assert.equal(r.body.item.evidence.at(-1).by, 'owner_console'); assert.equal(r.body.item.evidence.at(-1).note, '主人核对原话后亲自验收'); assert.equal(r.body.item.evidence.at(-1).verifiedBy, 'owner');
    r = await call('POST', '/api/work/' + human.id + '/accept', {}); assert.equal(r.status, 200); assert.equal(r.body.item.status, 'done'); assert.equal(r.body.item.evidence.filter((x) => x.kind === 'owner_acceptance').length, 1, '重复验收幂等，不追加第二份主人背书');
    r = await call('GET', '/api/work?status=done'); assert.equal(r.status, 200); assert.ok(r.body.items.some((x) => x.id === human.id && x.status === 'done'));

    // 控制台静态入口与页面确已接线，工作视图不再是孤立文件。
    const root = process.cwd();
    const indexHtml = fs.readFileSync(path.join(root, 'console', 'public', 'index.html'), 'utf8');
    const appJs = fs.readFileSync(path.join(root, 'console', 'public', 'js', 'app.js'), 'utf8');
    const pageJs = fs.readFileSync(path.join(root, 'console', 'public', 'js', 'pages', 'work.js'), 'utf8');
    const { NAV_GROUPS: WORK_NAV } = await import('../console/public/js/navigation.js');
    assert.ok(indexHtml.includes('id="mainNav"'), '导航由唯一配置生成');
    assert.ok(WORK_NAV.some((g) => g.panels.some((p) => p.legacy === 'work' && p.page === 'work' && !p.dev)));
    assert.ok(appJs.includes("from './pages/work.js'")); assert.ok(appJs.includes('renderWork')); assert.ok(pageJs.includes('/api/work/tick')); assert.ok(pageJs.includes('data-action="accept"'));
    const served = await call('GET', '/js/pages/work.js'); assert.equal(served.status, 200);
    const servedRaw = await (await fetch(base + '/js/pages/work.js', { headers: { cookie } })).text(); assert.ok(servedRaw.includes('renderWork'));
  });
}




