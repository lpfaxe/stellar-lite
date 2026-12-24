// Batch4 focused regression. All entries/backups here are SYNTHETIC fixtures, not production observations.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { buildAutonomyMetrics } from '../core/autonomy/metrics.js';
import { buildAutonomyQuality, noteEvidenceId, topicCooldownState } from '../core/autonomy/activity-quality.js';
import { summarizeResources, clearResourceSummaryCache } from '../core/maintenance/resource-summary.js';
import { buildAutonomySummary } from '../core/autonomy/summary.js';
import { homeViewModel, homeViewHtml } from '../console/public/js/pages/home.js';
import { activityBoardHtml } from '../console/public/js/pages/home-activity.js';
import { AutonomyEngine } from '../core/autonomy/engine.js';
import { normalizeAutonomyConfig } from '../core/autonomy/store.js';
import { readActivityTelemetry, activityTelemetryFile } from '../core/autonomy/activity-telemetry.js';

let passed = 0; const failed = [];
async function test(name, fn) { try { await fn(); passed++; console.log('PASS  ' + name); } catch (err) { failed.push({ name, err }); console.error('FAIL  ' + name + '\n      ' + (err && err.message || err)); } }
const H = 3600_000, D = 24 * H;
const NOW = Date.UTC(2026, 11, 18, 12, 0, 0);
const EV_A = 'ev_' + 'a'.repeat(24), EV_B = 'ev_' + 'b'.repeat(24);
const NOTE_ID = 'cn-20261218-100000-ab12', NOTE_REV = 'c'.repeat(64);
const EV_NOTE = noteEvidenceId(NOTE_ID, NOTE_REV);
// Synthetic journal/life window used only by this regression.
const rows = [
  { at: NOW - 6*D, role:'cetus', turnId:'t1', mode:'free', trigger:'timer', projectId:'p1', decision:'dispatched', outcome:'progress', modelCalls:3, costCny:0.02, durationMs:1000, evidenceRefs:[EV_NOTE] },
  { at: NOW - 5*D, role:'cetus', turnId:'t2', mode:'free', trigger:'timer', projectId:'p1', decision:'dispatched', outcome:'no_action', modelCalls:2, costCny:0.01, durationMs:500, evidenceRefs:[] },
  { at: NOW - 4*D, role:'cetus', turnId:'t3', mode:'free', trigger:'timer', projectId:'p2', decision:'dispatched', outcome:'failed', modelCalls:1, costCny:0.015, durationMs:700, evidenceRefs:[] },
  { at: NOW - 3*D, role:'cetus', turnId:'t4', mode:'free', trigger:'timer', projectId:'p2', decision:'dispatched', outcome:'no_progress', modelCalls:2, costCny:0.005, durationMs:400, evidenceRefs:[] },
  { at: NOW - 2*D, role:'cetus', turnId:'t5', mode:'free', trigger:'timer', projectId:'p1', decision:'dispatched', outcome:'progress', modelCalls:4, costCny:0.025, durationMs:1200, evidenceRefs:[EV_B] },
  { at: NOW - 1*D, role:'cetus', turnId:'t6', mode:'free', trigger:'timer', projectId:'p1', decision:'dispatched', outcome:'no_action', modelCalls:2, costCny:0.005, durationMs:300, evidenceRefs:[EV_A] },
  { at: NOW - 1*H, role:'cetus', turnId:'t7', mode:'free', trigger:'timer', projectId:'p3', decision:'dispatched', outcome:'decision', modelCalls:2, costCny:0.01, durationMs:600, evidenceRefs:[EV_B] },
  { at: NOW - 8*D, role:'cetus', turnId:'old', mode:'free', trigger:'timer', projectId:'p1', decision:'dispatched', outcome:'progress', modelCalls:9, costCny:9, durationMs:1, evidenceRefs:[] },
  { at: NOW - 2*D, role:'vela', turnId:'v1', mode:'free', trigger:'timer', projectId:'vp', decision:'dispatched', outcome:'progress', modelCalls:3, costCny:0.2, durationMs:500, evidenceRefs:[] },
  { at: NOW - 2*D, role:'cetus', turnId:'skipped-shadow', mode:'free', trigger:'timer', decision:'shadow', outcome:'', reason:'would_run' },
];
const life = { data: { interests: [
  { id:'p1', roleId:'cetus', title:'月相观察卡', question:'连续观测月相是否足够？', nextStep:'整理下一晚观测', status:'active', updates:[{at:NOW-2*D,verified:true,text:'新增一条观测记录',evidenceRefs:[EV_B]},{at:NOW-6*D,verified:true,text:'首晚记录',evidenceRefs:[EV_NOTE]}] },
  { id:'p2', roleId:'cetus', title:'天气核对', question:'天气来源是否一致？', nextStep:'冷却后再核对', status:'active', updates:[] },
  { id:'p3', roleId:'cetus', title:'工具小试', question:'这个工具能做什么？', nextStep:'', status:'completed', updates:[] },
 ], turnMarks: [
  { turnId:'t1', at:NOW-6*D, projectId:'p1', outcome:'progress', progress:true, decision:false, evidenceRefs:[EV_NOTE] },
  { turnId:'t5', at:NOW-2*D, projectId:'p1', outcome:'progress', progress:true, decision:false, evidenceRefs:[EV_B], outcomes:['progress','correction'], viewedFragments:[{ref:'fragment:syn-1',label:'《月相观察卡》的来源片段（合成）'}] },
  { turnId:'t6', at:NOW-1*D, projectId:'p1', outcome:'no_action', progress:false, decision:false, evidenceRefs:[EV_A] },
  { turnId:'t7', at:NOW-1*H, projectId:'p3', outcome:'decision', progress:false, decision:true, evidenceRefs:[EV_B] },
 ], turnBindings: [
  { turnId:'t1', roleId:'cetus', selectionId:'s1', projectId:'p1', title:'月相观察卡', at:NOW-6*D+1 },
  { turnId:'t5', roleId:'cetus', selectionId:'s5', projectId:'p1', title:'月相观察卡', at:NOW-2*D+1 },
  { turnId:'t7', roleId:'cetus', selectionId:'s7', projectId:'p3', title:'工具小试', at:NOW-1*H+1 },
 ], selectionAudit: [
  { at:NOW-6*D+1, roleId:'cetus', actualAction:'dispatched', reason:'seed', selectionId:'s1', chosenProjectId:'p1', chosenTitle:'月相观察卡', summary:'合成选题依据：从月相卡开始核验', candidates:[] },
  { at:NOW-2*D+1, roleId:'cetus', actualAction:'dispatched', reason:'project', selectionId:'s5', chosenProjectId:'p1', chosenTitle:'月相观察卡', summary:'合成选题依据：沿上次进展', candidates:[] },
 ] } };
const notes = [{ id:NOTE_ID, title:'月相记录（合成）', hash:NOTE_REV, updatedAt:NOW-6*D }];
const qualityOpts = { now:NOW, windowDays:7, role:'cetus', life, notes, skipCounts:{budgetSkips:4, quietSkips:2} };

await test('anonymous turns never imply a shared project or cooldown', () => {
  const events=['failed','acted','no_action','progress','acted'].map((outcome,i)=>({
    at:NOW-5000+i, turnId:'unknown-'+i, decision:'dispatched', outcome, costCny:0.01,
    projectId:i>=3?'p1':''
  }));
  const q=buildAutonomyQuality(events,{now:NOW});
  assert.equal(q.actualExecutions,5);
  assert.equal(q.unboundTurns,3);
  assert.equal(q.duplicateTopics,1);
  assert.equal(q.failedRetries,0);
  assert.equal(q.repeatedNoResultTurns,1);
  assert.equal(q.noResultCostCny,0.03);
  const board = activityBoardHtml(q, null);
  assert.ok(board.includes('<b>3</b><span>未关联项目</span>'));
  assert.ok(board.includes('<b>1</b><span>重复且无新增</span>'));
  assert.ok(board.includes('<b>¥0.0300</b><span>无新增回合费用</span>'));
  assert.ok(!activityBoardHtml({actualExecutions:1}, null).includes('未关联项目'));
  for (const r of q.records.filter(x=>!x.topicKey)) {
    assert.equal(r.cooldown,null);
    assert.equal(r.topicNoProgressStreak,null);
    assert.equal(r.duplicateTopic,false);
  }
});

await test('A1 synthetic 7-day counts, denominator, costs and zero-sample', () => {
  const q = buildAutonomyQuality(rows, qualityOpts);
  assert.equal(q.syntheticFixture, undefined);
  assert.equal(q.actualExecutions, 7); assert.equal(q.effectiveAttempts, 7);
  assert.equal(q.progressTurns, 2); assert.equal(q.decisionTurns, 1); assert.equal(q.effectiveTurns, 3);
  assert.equal(q.noNewResultTurns, 3); assert.equal(q.failedAttempts, 1); assert.equal(q.failedRetries, 1);
  assert.equal(q.duplicateTopics, 4);
  assert.equal(q.effectiveTurnRate, 0.4286);
  assert.equal(q.budgetSkips, 4); assert.equal(q.quietSkips, 2); assert.equal(q.skipsObserved, true);
  assert.ok(Math.abs(q.costCny - 0.09) < 1e-9); assert.equal(q.modelCalls, 16);
  assert.equal(q.costPerEffectiveTurn, 0.03); assert.equal(q.costPerEffectiveProgress, 0.045);
  const empty = buildAutonomyQuality([], { now:NOW, role:'cetus' });
  assert.equal(empty.actualExecutions, 0); assert.equal(empty.effectiveTurnRate, null); assert.equal(empty.costPerEffectiveTurn, null); assert.equal(empty.costPerEffectiveProgress, null);
  assert.match(empty.sampleNote, /暂无样本/); assert.match(empty.progressSampleNote, /暂无样本/);
  assert.equal(empty.budgetSkips, null); assert.equal(empty.quietSkips, null); assert.equal(empty.skipsObserved, false);
  const oldOnly = buildAutonomyQuality([rows[7]], { now:NOW, role:'cetus' }); assert.equal(oldOnly.actualExecutions, 0, 'entries outside window excluded');
});

await test('A2 per-activity record carries question, basis, prior progress, new evidence, next/stop and role isolation', () => {
  const q = buildAutonomyQuality(rows, qualityOpts);
  assert.equal(q.records.length, 7); assert.ok(q.records.every(r => r.role === 'cetus'));
  assert.ok(!JSON.stringify(q).includes('vp'), 'other role row excluded');
  const latest = q.records.find(r => r.turnId === 't5');
  assert.equal(latest.title, '月相观察卡'); assert.match(latest.question, /连续观测月相/); assert.match(latest.basis.summary, /沿上次进展/);
  assert.equal(latest.previousProgress.at, NOW - 6*D); assert.match(latest.previousProgress.text, /首晚记录/);
  assert.deepEqual(latest.newEvidence.map(e => e.ref), [EV_B]);
  assert.equal(latest.newEvidence[0].note, undefined, 'arbitrary ev_b hash is not mapped to the fixture note');
  const firstActivity = q.records.find(r => r.turnId === 't1'); assert.equal(firstActivity.newEvidence[0].note.id, NOTE_ID); assert.equal(firstActivity.newEvidence[0].note.title, '月相记录（合成）');
  assert.equal(latest.fragmentsRecorded, true); assert.equal(latest.fragments[0].ref, 'fragment:syn-1');
  assert.equal(latest.nextStep, '整理下一晚观测'); assert.equal(latest.correction, true); assert.equal(latest.topicNoProgressStreak, 0);
  assert.ok(latest.nextOrStop.length > 0);
  const t1 = q.records.find(r => r.turnId === 't1'); assert.equal(t1.previousProgress, null); assert.ok(t1.updatedNotes.some(n => n.id === NOTE_ID));
  const t6 = q.records.find(r => r.turnId === 't6'); assert.equal(t6.noNewResult, true); assert.ok(t6.stopReason.includes('冷却')); assert.ok(t6.nextStep);
  const t7 = q.records.find(r => r.turnId === 't7'); assert.ok(t7.stopReason.includes('已完成'));
  const t4 = q.records.find(r => r.turnId === 't4'); assert.equal(t4.failedRetry, true); assert.equal(t4.topicNoProgressStreak, 2); assert.ok(t4.cooldown && t4.cooldown.until > t4.at);
  assert.equal(q.records.filter(r => r.duplicateTopic).length, 4);
  assert.equal(q.reusableEvidence, 2); assert.equal(q.laterCited, 1, 'only EV_B is reused in a later activity (t7)'); assert.equal(q.successfulCorrections, 1);
  assert.ok(Array.isArray(q.trend) && q.trend.length === 7); assert.equal(q.trend.reduce((n,d)=>n+d.actualExecutions,0), 7);
});

await test('A3 metrics integration is additive and reuses the same role-filtered quality', () => {
  const m = buildAutonomyMetrics(rows, { now:NOW, windowDays:7, role:'cetus', life, notes, skipCounts:{budgetSkips:4,quietSkips:2} });
  assert.ok(m.v2 && m.v2.startedFreeTurns !== undefined); assert.ok(m.quality && m.quality.actualExecutions === 7);
  assert.equal(m.quality.costPerEffectiveProgress, 0.045);
  const q = buildAutonomyQuality(rows, qualityOpts); assert.equal(q.noNewResult, q.noNewResultTurns);
});

await test('B cooldown after two same-topic no-progress; new material wakes; existing backoff is not shortened', () => {
  const hist = [{projectId:'p', at: NOW-100*H, outcome:'progress'}, {projectId:'p', at:NOW-2*H, outcome:'no_progress'}, {projectId:'p', at:NOW-1*H, outcome:'no_action'}];
  const opts = { now:NOW, topicKey:'p', backoffMs:30*60000, recoveryMs:24*H, existingNextEligibleAt:NOW+5*H };
  const cooled = topicCooldownState(hist, opts);
  assert.equal(cooled.consecutiveNoProgress, 2); assert.equal(cooled.cooling, true); assert.equal(cooled.state, 'cooldown'); assert.equal(cooled.wake, false);
  assert.equal(cooled.nextEligibleAt, NOW+5*H, 'never shortens existing backoff');
  const woken = topicCooldownState(hist, { ...opts, now:NOW+10*60000, newMaterialAt:NOW+9*60000 });
  assert.equal(woken.state, 'new_material_wake'); assert.equal(woken.cooling, false); assert.equal(woken.wake, true); assert.equal(woken.nextEligibleAt, 0);
  const opened = topicCooldownState(hist.slice(0,2), opts); assert.equal(opened.consecutiveNoProgress, 1); assert.equal(opened.cooling, false);
  const elapsed = topicCooldownState(hist, { ...opts, now:NOW+6*H }); assert.equal(elapsed.cooling, false); assert.equal(elapsed.state, 'eligible');
  const decided = topicCooldownState([...hist, {projectId:'p', at:NOW-30*60000, outcome:'decision', decision:true}], opts); assert.equal(decided.consecutiveNoProgress, 0);
  const derived = topicCooldownState(hist, { ...opts, existingNextEligibleAt:0 }); assert.equal(derived.nextEligibleAt, NOW-1*H + 60*60000);
});

function writeSyntheticBatch(root, role, { id, completedAt, bytes, badChecksum=false, files=1 }) {
  const ms = Date.parse(completedAt); const date = new Date(ms).toISOString().slice(0,10); const rel = 'batches/' + date + '/' + id; const dir = path.join(root, role, rel); fs.mkdirSync(dir, { recursive: true });
  const manifest = { format:'stellar-local-backup', manifestVersion:1, role, batchId:id, createdAt:completedAt, files:[], exclusions:[], totals:{bytes, files} };
  const raw = JSON.stringify(manifest); fs.writeFileSync(path.join(dir,'manifest.json'), raw);
  const sha = crypto.createHash('sha256').update(raw).digest('hex');
  const complete = { format:'stellar-local-backup-complete', version:1, role, batchId:id, completedAt, manifestSha256: badChecksum ? '0'.repeat(64) : sha, manifestBytes: Buffer.byteLength(raw), totalBytes:bytes, fileCount:files };
  fs.writeFileSync(path.join(dir,'COMPLETE.json'), JSON.stringify(complete));
  fs.mkdirSync(path.join(root, role, 'batches', date, id, 'payload'), { recursive: true });
  fs.writeFileSync(path.join(root, role, 'batches', date, id, 'payload', 'opaque.bin'), 'synthetic');
  fs.writeFileSync(path.join(root, role, 'latest.json'), JSON.stringify({format:'stellar-local-backup-latest',version:1,role,batch:rel,batchId:id,completedAt,manifestSha256:sha}));
  return dir;
}
await test('C resource summary is manifest-only, cached, read-only; reports latest, recoverable, free, 7d growth, candidates', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stellar-activity-res-'));
  try {
    writeSyntheticBatch(root,'cetus',{id:'20261213T000000000Z-a1',completedAt:'2026-12-13T00:00:00.000Z',bytes:100});
    writeSyntheticBatch(root,'cetus',{id:'20261216T000000000Z-a2',completedAt:'2026-12-16T00:00:00.000Z',bytes:200});
    writeSyntheticBatch(root,'cetus',{id:'20261218T000000000Z-a3',completedAt:'2026-12-18T00:00:00.000Z',bytes:300});
    writeSyntheticBatch(root,'vela',{id:'20261212T000000000Z-b1',completedAt:'2026-12-12T00:00:00.000Z',bytes:400});
    writeSyntheticBatch(root,'vela',{id:'20261214T000000000Z-b2',completedAt:'2026-12-14T00:00:00.000Z',bytes:500});
    writeSyntheticBatch(root,'vela',{id:'20261217T000000000Z-b3',completedAt:'2026-12-17T00:00:00.000Z',bytes:600});
    writeSyntheticBatch(root,'cetus',{id:'20261218T010000000Z-bad',completedAt:'2026-12-18T01:00:00.000Z',bytes:999,badChecksum:true});
    clearResourceSummaryCache();
    const r = summarizeResources({root, now:NOW, keep:2, windowDays:7, cacheTtlMs:60000});
    assert.equal(r.ok, true); assert.equal(r.available, true); assert.equal(r.readOnly, true); assert.equal(r.deletePerformed, false);
    assert.equal(r.recoverableBatches, 6); assert.equal(r.retentionCandidateBatches, 2);
    assert.equal(r.lastBackupAt, Date.parse('2026-12-18T01:00:00.000Z'));
    assert.equal(r.sevenDayGrowthBytes, 100+200+300+400+500+600, 'invalid checksum batch excluded from growth');
    assert.equal(r.sevenDayGrowthKnown, false, 'invalid batch makes growth incomplete rather than silently undercounted');
    assert.ok(Number.isFinite(r.freeBytes) && r.freeBytes > 0); assert.ok(r.totalBytes >= r.freeBytes);
    assert.equal(r.cached, false);
    writeSyntheticBatch(root,'vela',{id:'20261218T020000000Z-b4',completedAt:'2026-12-18T02:00:00.000Z',bytes:700});
    const hit = summarizeResources({root, now:NOW+30000, keep:2, windowDays:7, cacheTtlMs:60000}); assert.equal(hit.cached, true); assert.equal(hit.recoverableBatches, 6);
    const fresh = summarizeResources({root, now:NOW+60001, keep:2, windowDays:7, cacheTtlMs:60000}); assert.equal(fresh.cached, false); assert.equal(fresh.recoverableBatches, 7); assert.equal(fresh.retentionCandidateBatches, 3);
    assert.ok(fs.existsSync(path.join(root,'cetus','batches','2026-12-13','20261213T000000000Z-a1')), 'read-only snapshot left oldest candidate untouched');
    const missing = summarizeResources({root:path.join(root,'does-not-exist'), now:NOW, cache:false}); assert.equal(missing.available, false); assert.equal(missing.freeBytes, null);
  } finally { clearResourceSummaryCache(); fs.rmSync(root,{recursive:true,force:true}); }
});

await test('D homepage board renders zero-sample, activity trace and resources; old four sections preserved; HTML escaped', () => {
  const q = buildAutonomyQuality(rows, qualityOpts);
  const resources = { ok:true, available:true, lastBackupAt:NOW-1000, recoverableBatches:6, freeBytes:50*1024*1024*1024, totalBytes:295*1024*1024*1024, sevenDayGrowthBytes:1500, sevenDayGrowthKnown:true, retentionCandidateBatches:2, keep:14 };
  const board = activityBoardHtml(q, resources);
  assert.match(board, /data-activity-board/); assert.match(board, /data-activity-record/); assert.match(board, /data-resource-board/);
  for (const word of ['问题','选题依据','上次进度','本轮证据','下一步','实际花费','预算跳过','安静','无新增结果','重复选题','失败后重试','可复用证据','后续被引用','成功纠错','暂无样本','只读候选']) assert.ok(board.includes(word) || board.includes('暂无样本'), 'board missing '+word);
  assert.match(board, /¥0\.0450|¥0\.045/); assert.ok(board.includes('fragment:syn-1') || board.includes('来源片段'));
  assert.ok(board.includes('月相记录（合成）')); assert.ok(board.includes('本轮未记录查看片段'));
  const emptyBoard = activityBoardHtml(buildAutonomyQuality([], {now:NOW, role:'cetus'}), null);
  assert.match(emptyBoard, /暂无样本/); assert.ok(!/NaN|undefined/.test(emptyBoard));
  const evil = buildAutonomyQuality([{ ...rows[0], role:'cetus', turnId:'evil', projectId:'px', outcome:'progress', evidenceRefs:[] }], { now:NOW, role:'cetus', life:{data:{interests:[{id:'px',roleId:'cetus',title:'<img src=x onerror=alert(1)>',question:'<script>bad()</script>',nextStep:'ok'}]}}, notes:[] });
  const safe = activityBoardHtml(evil, null); assert.ok(!safe.includes('<img src=x')); assert.ok(!safe.includes('<script>bad')); assert.ok(safe.includes('&lt;img'));
  const status = { autonomy: { state:'ready', stateLabel:'准备好了', journal:{today:{progress:0},recent:[]}, activity:q, resources } };
  const vm = homeViewModel(status, {}, NOW); const html = homeViewHtml(vm, status, {});
  assert.deepEqual([...html.matchAll(/data-home-section="([^"]+)"/g)].map(m=>m[1]), ['doing','why','next','results']);
  assert.match(html, /data-activity-board/); assert.match(html, /data-resource-board/); assert.match(html, /费用明细/);
  const oldHtml = homeViewHtml(homeViewModel({}, {}, NOW), {}, {}); assert.ok(!oldHtml.includes('data-activity-board'), 'no board injection when status has no quality data');
});

await test('E summary exposes additive activity/resources and remains isolated to current role', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stellar-activity-summary-'));
  try {
    const dataDir = path.join(root,'cetus'); fs.mkdirSync(dataDir,{recursive:true}); const backupRoot = path.join(root,'local-backups'); fs.mkdirSync(path.join(backupRoot,'cetus','batches'),{recursive:true});
    const summaryEntries = rows.filter(r => r.role==='cetus');
    const app = { getConfig:()=>({characterId:'cetus', coordinator:{enabled:true,exploreWhenIdle:'on'}, life:{projectBackoffMinutes:30,projectRecoveryMinutes:1440}}), paths:{dataDir, localBackupRoot:backupRoot},
      autonomyJournal:{ list:({limit=1000}={})=>summaryEntries.slice(-limit), summary:()=>({role:'cetus',metrics:{},today:{dispatched:0,progress:0},recent:[],pending:0}) },
      life:{ data:life.data, snapshot:()=>({drives:[]}), exploreView:()=>null, planTimes:()=>null }, notesStore:{ list:()=>({notes}) }, getRuntimeState:()=>({}), usageLedger:{checkBudget:()=>({allowed:true})} };
    const s = await buildAutonomySummary(app, {now:NOW});
    assert.ok(s.activity && s.activity.actualExecutions === 7); assert.equal(s.activity.budgetSkips, null);
    assert.ok(s.journal.metrics.quality); assert.ok(s.resources && s.resources.available === false);
    assert.ok(!JSON.stringify(s.activity).includes('vp'), 'current role only');
    const prevEnv=process.env.STELLAR_LITE_ACTIVITY_BOARD; process.env.STELLAR_LITE_ACTIVITY_BOARD='0';
    try { const off=await buildAutonomySummary(app,{now:NOW}); assert.equal(off.activity, null); assert.equal(off.resources, null); assert.ok(off.journal && off.state, 'old summary fields stay available when feature is off'); } finally { if(prevEnv===undefined) delete process.env.STELLAR_LITE_ACTIVITY_BOARD; else process.env.STELLAR_LITE_ACTIVITY_BOARD=prevEnv; }
  } finally { fs.rmSync(root,{recursive:true,force:true}); }
});

await test('F live engine persists budget and quiet skip counts per role without a new timer', async () => {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'stellar-activity-skip-')); const stateDir=path.join(root,'vela-state'); fs.mkdirSync(stateDir,{recursive:true});
  let clock=new Date(2026,11,18,23,45,0).getTime();
  const cfg={characterId:'vela',autonomy:{enabled:true,mode:'free',quietHours:['23:30','08:30']},coordinator:{enabled:false}};
  const eventBus={isStopped:()=>false,hasSessionWork:()=>false,status:()=>({activeSessions:[],pendingCount:0})};
  const eng=new AutonomyEngine({paths:{stateDir},getConfig:()=>cfg,now:()=>clock,eventBus,usageLedger:{checkBudget:()=>({allowed:false,reason:'limit'})},journal:{get:()=>null,append:()=>{},list:()=>[],summary:()=>({})}});
  try {
    let r=await eng._tickRaw({force:false,dryRun:true}); assert.equal(r.reason,'quiet_hours');
    let t=readActivityTelemetry({stateDir,role:'vela',now:clock}); assert.ok(t); assert.equal(t.quietSkips,1); assert.equal(t.budgetSkips,0); assert.ok(fs.existsSync(activityTelemetryFile(stateDir)));
    clock=new Date(2026,11,18,12,0,0).getTime();
    r=await eng._tickRaw({force:false,dryRun:true}); assert.equal(r.reason,'budget');
    r=await eng._tickRaw({force:false,dryRun:true}); assert.equal(r.reason,'budget');
    t=readActivityTelemetry({stateDir,role:'vela',now:clock,windowDays:7}); assert.equal(t.budgetSkips,2); assert.equal(t.quietSkips,1); assert.equal(t.turnsObserved,0);
    assert.equal(readActivityTelemetry({stateDir,role:'cetus',now:clock}),null,'role mismatch cannot read another role telemetry');
    const app={getConfig:()=>({characterId:'vela',autonomy:{enabled:true,mode:'free'},coordinator:{enabled:false},life:{}}),paths:{stateDir,dataDir:stateDir},autonomyJournal:{list:()=>[],summary:()=>({role:'vela',metrics:{},today:{},recent:[],pending:0})},getRuntimeState:()=>({}),life:{data:{interests:[],turnMarks:[],turnBindings:[],selectionAudit:[]},snapshot:()=>({drives:[]})},notesStore:{list:()=>({notes:[]})}};
    const s=await buildAutonomySummary(app,{now:clock}); assert.equal(s.activity.budgetSkips,2); assert.equal(s.activity.quietSkips,1); assert.equal(s.activity.skipsObserved,true); assert.equal(s.journal.metrics.quality.budgetSkips,2,'summary consumes persisted telemetry');
  } finally { fs.rmSync(root,{recursive:true,force:true}); }
});

await test('G wrapped life.noteTurn persists sanitized fragments, note revision/hash and correction; aggregator consumes them', async () => {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'stellar-activity-obs-')); const stateDir=path.join(root,'cetus-state'); fs.mkdirSync(stateDir,{recursive:true});
  const interest={id:'p-test',roleId:'cetus',title:'遥测笔记',question:'Q?',nextStep:'继续',status:'active',updates:[],evidenceRefs:[]};
  const fakeLife={data:{interests:[interest],turnMarks:[],turnBindings:[],selectionAudit:[]},calls:0, mutate(fn){fn(this.data);return {ok:true};}, noteTurn(info){
    this.calls+=1; interest.progression={evidenceLedger:{sig:{runId:'turn-test-1',kind:'correction',ref:EV_A,contentDigest:NOTE_REV}}};
    this.data.turnMarks.push({turnId:'turn-test-1',at:NOW,projectId:'p-test',outcome:'progress',progress:true,decision:false,evidenceRefs:[EV_NOTE],outcomes:['progress']});
    return {progress:true,projectId:'p-test',decision:false,evidenceRefs:[EV_NOTE],outcomes:['progress']};
  }};
  const eng=new AutonomyEngine({paths:{stateDir},getConfig:()=>({characterId:'cetus',life:{projectBackoffMinutes:30,projectRecoveryMinutes:1440}}),life:fakeLife,now:()=>NOW});
  try {
    const info={autonomySelf:true,eventType:'autonomy:free',autonomyTurnId:'turn-test-1',toolTrace:[{hostReceipts:[
      {receiptId:'r-doc',resourceKind:'document',persisted:true,status:'ok',resourceId:'notes:'+NOTE_ID,action:'save',afterHash:NOTE_REV,beforeHash:'',tool:'notes',title:'遥测笔记'},
      {receiptId:'r-obs',resourceKind:'observation',persisted:false,status:'ok',tool:'web',action:'fetch',inspection:{sources:['example.test']}},
    ]}]};
    const result=eng.life.noteTurn(info); assert.equal(result.progress,true); assert.equal(fakeLife.calls,1);
    const view=readActivityTelemetry({stateDir,role:'cetus',now:NOW,windowDays:7}); assert.ok(view); assert.ok(fs.existsSync(activityTelemetryFile(stateDir)));
    const d=view.details['turn-test-1']; assert.ok(d); assert.equal(d.projectId,'p-test'); assert.equal(d.correction,true); assert.equal(d.corrections[0].ref,EV_A);
    assert.equal(d.notes[0].id,NOTE_ID); assert.equal(d.notes[0].afterHash,NOTE_REV); assert.equal(d.notes[0].evidenceId,EV_NOTE);
    assert.ok(d.fragments.some(f=>f.ref==='tool:web.fetch')); assert.ok(d.fragments.some(f=>f.ref==='source:example.test'));
    assert.ok(!JSON.stringify(d).includes('afterContent'),'no note body persisted in telemetry');
    const q=buildAutonomyQuality([{at:NOW,role:'cetus',turnId:'turn-test-1',mode:'free',trigger:'timer',projectId:'p-test',decision:'dispatched',outcome:'progress',modelCalls:2,costCny:.01,durationMs:100,evidenceRefs:[EV_NOTE]}],{now:NOW,role:'cetus',life:fakeLife,notes:[{id:NOTE_ID,title:'遥测笔记',hash:NOTE_REV,updatedAt:NOW}],details:view.details});
    const rec=q.records[0]; assert.equal(rec.fragmentsRecorded,true); assert.ok(rec.fragments.some(f=>f.ref==='tool:web.fetch')); assert.equal(rec.correction,true); assert.equal(q.successfulCorrections,1);
    assert.equal(rec.newEvidence[0].note.id,NOTE_ID); assert.equal(rec.newEvidence[0].note.afterHash,NOTE_REV); assert.ok(rec.updatedNotes.some(n=>n.id===NOTE_ID&&n.afterHash===NOTE_REV)); assert.ok(rec.nextStep.includes('继续'));
    const trace=activityBoardHtml(q,null); assert.ok(trace.includes('tool:web.fetch')); assert.ok(trace.includes('修订')); assert.ok(trace.includes(NOTE_REV.slice(0,12)));
    eng.life.noteTurn({ ...info, workRunId:'work-1', autonomyTurnId:'work-other' });
    assert.equal(readActivityTelemetry({stateDir,role:'cetus',now:NOW}).details['work-other'],undefined,'work turns are not free-activity observations');
  } finally { fs.rmSync(root,{recursive:true,force:true}); }
});

await test('H live noteFreeOutcome invokes topicCooldownState, persists 2-streak cooldown and new material wakes through life.mutate', async () => {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'stellar-activity-cool-')); const stateDir=path.join(root,'cetus-state'); fs.mkdirSync(stateDir,{recursive:true});
  let clock=NOW; const lastAt=NOW-30*60000; const pid='p-cd';
  const interest={id:pid,roleId:'cetus',title:'冷却验证',question:'冷却问题',nextStep:'继续追',status:'active',noProgress:2,lastAttemptAt:lastAt,nextEligibleAt:0,updates:[],evidenceRefs:[]};
  const fakeLife={data:{interests:[interest],turnMarks:[
    {turnId:'cd-0',at:NOW-150*60000,projectId:pid,outcome:'progress',progress:true,decision:false},
    {turnId:'cd-1',at:NOW-70*60000,projectId:pid,outcome:'no_action',progress:false,decision:false},
    {turnId:'turn-cd-2',at:lastAt,projectId:pid,outcome:'no_progress',progress:false,decision:false},
  ]},limits:()=>({backoffMs:30*60000,recoveryMs:24*H}),mutate(fn){fn(this.data);return {ok:true};},freeCandidate({now}){
    if(Number(interest.nextEligibleAt||0)>now)return {available:false,reason:'project_cooldown',nextEligibleAt:interest.nextEligibleAt};
    return {available:true,projectId:pid,title:interest.title,question:interest.question,next:interest.nextStep,nextStep:interest.nextStep,reason:'project',score:1};
  }};
  let pending={turnId:'turn-cd-2',at:lastAt}; const appended=[];
  const store={pendingFree:()=>pending,noteFreeResult:()=>{pending=null;return {idleStreak:1};},setNextFreeAt:()=>{},nextFreeAt:()=>0,idleStreak:()=>1,status:()=>({total:0})};
  const saved={turnId:'turn-cd-2',outcome:''}; const journal={get:(id)=>id==='turn-cd-2'?saved:null,list:()=>[],summary:()=>({}),append:(ev)=>{appended.push(ev);if(ev.turnId==='turn-cd-2'&&ev.trigger==='settle')Object.assign(saved,ev);}};
  const cfg={characterId:'cetus',autonomy:{enabled:false,mode:'free',quietHours:['23:30','08:30']},coordinator:{enabled:true,exploreWhenIdle:'on'},life:{projectBackoffMinutes:30,projectRecoveryMinutes:1440}};
  const eventBus={isStopped:()=>false,hasSessionWork:()=>false,status:()=>({activeSessions:[],pendingCount:0})};
  const engine=new AutonomyEngine({paths:{stateDir},getConfig:()=>cfg,life:fakeLife,store,journal,eventBus,usageLedger:{checkBudget:()=>({allowed:true})},now:()=>clock});
  try {
    const out=engine.noteFreeOutcome({turnId:'turn-cd-2',outcomeInfo:{modelCalls:1,costCny:.01,evidenceRefs:[]},lifeProgress:false,acted:false,outcome:'no_progress'});
    assert.ok(out&&!out.duplicate); assert.equal(appended.length,1); assert.equal(appended[0].outcome,'no_action','existing journal vocabulary maps non-progress no-activity to no_action');
    assert.equal(interest.nextEligibleAt,lastAt+60*60000,'helper cooldown persisted from last attempt'); assert.ok(interest.nextEligibleAt>clock);
    const ac=normalizeAutonomyConfig(cfg.autonomy);
    let gate=engine._freeGate({cfg,ac,now:clock,trigger:'timer',force:false,shared:true}); assert.equal(gate.reason,'project_cooldown'); assert.equal(interest.nextEligibleAt,lastAt+60*60000);
    clock=lastAt+2*60*60000; interest.updates.push({at:clock,verified:true,text:'有新材料',evidenceRefs:[EV_B]});
    gate=engine._freeGate({cfg,ac,now:clock,trigger:'timer',force:false,shared:true});
    assert.equal(gate.ok,true); assert.equal(gate.candidate.projectId,pid); assert.equal(interest.nextEligibleAt,0); assert.equal(interest.noProgress,0); assert.equal(interest.blockedReason,''); assert.equal(interest.status,'active');
  } finally { fs.rmSync(root,{recursive:true,force:true}); }
});

if (failed.length) { console.error('\nActivity quality checks: ' + passed + ' passed, ' + failed.length + ' failed.'); for (const f of failed) console.error(f.err && f.err.stack ? f.err.stack : String(f.err)); process.exit(1); }
console.log('\nActivity quality checks: ' + passed + ' passed, 0 failed.');
export {};