import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { AutonomyEngine } from '../core/autonomy/engine.js';
import { AutonomyStore, localDayKey } from '../core/autonomy/store.js';
import { AutonomyJournal } from '../core/autonomy/journal.js';
import { buildAutonomyMetrics, percentile95 } from '../core/autonomy/metrics.js';
import { buildAutonomySummary } from '../core/autonomy/summary.js';
import { LifeService } from '../core/life/service.js';
import { NotesStore } from '../core/notes/store.js';
import { extractLifeEvidence } from '../core/life/evidence.js';
import { ExecutionGovernor } from '../core/security/execution-governor.js';

const MIN=60_000, HOUR=60*MIN; const BUDGET_CNY=0.12, COST_PER_TURN=0.012;
const day2ServiceAt = new Date(2026,11,18,8,30,0,0).getTime();

// 独立临时数据、真实调度/生活/笔记/治理代码；模型与 OneBot 为确定性替身，时间是假时钟。
async function simulate48h(tmpRoot) {
  const dir=fs.mkdtempSync(path.join(tmpRoot,'sim48h-')); const stateDir=path.join(dir,'state'); fs.mkdirSync(stateDir,{recursive:true});
  const start=new Date(2026,11,17,10,0,0,0).getTime(); const end=start+48*HOUR;
  const env={now:start,stopped:false,allowed:true,workBusy:false,ownerBusy:false};
  const cfg={characterId:'cetus',selfName:'Cetus',ownerQQ:'910001',snowluma:{enabled:true},model:{dailyLimitCny:BUDGET_CNY},
    life:{maxActiveProjects:3,maxProjects:5,projectBackoffMinutes:30,projectRecoveryMinutes:1440,contextMaxChars:600},
    autonomy:{enabled:false,mode:'free',dryRun:false,tickMinutes:15,maxIdleTickMinutes:120,maxTotalPerDay:6,maxPerPersonPerDay:3,quietHours:['23:30','08:30']},
    coordinator:{enabled:true,dryRun:false,exploreWhenIdle:'on',maxModelRunsPerDay:6,leaseTtlMs:30*MIN},work:{enabled:false},governance:{autonomyDailyQQTotal:5,autonomyDailyQQPerPerson:5,autonomyDailyModelRuns:6}};
  const tasks=[]; const bus={ isStopped:()=>env.stopped, hasSessionWork:(k)=>k==='autonomy:free'?false:Boolean(env.workBusy||env.ownerBusy), status:()=>({activeSessions:env.stopped?[]:env.workBusy?['work:demo']:env.ownerBusy?['owner:private']:[],pendingCount:env.ownerBusy?1:0}), enqueue:(task)=>{ tasks.push(task); return Promise.resolve({ok:true}); } };
  const sends=[]; let receipt=0; const onebot={async sendPrivateMsg(to,text){ receipt+=1; sends.push({to,text,receipt,day:localDayKey(env.now),at:env.now}); return {message_id:'sim-'+receipt}; }};
  const usedCredit={spent:0,calls:0}; const usageLedger={checkBudget:()=>({allowed:Boolean(env.allowed&&!env.stopped)}),todaySummary:()=>({limitedCostCny:usedCredit.spent,dailyLimitCny:BUDGET_CNY})};
  const governor=new ExecutionGovernor({stateDir,getConfig:()=>cfg,now:()=>env.now,stopCheck:()=>env.stopped});
  const life=new LifeService({paths:{stateDir},getConfig:()=>cfg,logger:null,onebot,governor,getEventBus:()=>bus,workLedger:{list:()=>[]},reminderService:{isEnabled:()=>false,store:{list:()=>[]}},usageLedger,now:()=>env.now,fetcher:async()=>{throw new Error('模拟不外网');}});
  const ns=new NotesStore({root:path.join(dir,'notes')});
  const store=new AutonomyStore({stateDir}); const journal=new AutonomyJournal({stateDir,role:'cetus',now:()=>env.now,aggregateWindowMs:0});
  const engine=new AutonomyEngine({paths:{stateDir},getConfig:()=>cfg,logger:null,memoryService:null,notesStore:null,socialStore:null,eventBus:bus,llmClient:null,usageLedger,mind:null,store,journal,life,now:()=>env.now,leaseTtlMs:30*MIN});
  const first=life.ingestProjectIdeas([{title:'记录候鸟迁徙路线手账',origin:'public_explore',source:'bili',sourceRef:'公开科普：候鸟迁徙',question:'候鸟沿途在哪里停靠？',nextStep:'整理公开资料并记成第一页'}],{roleId:'cetus',at:start,publicContext:{bili:true}});
  assert.equal(first.created.length,1); const projectId=first.created[0];
  life.change({action:'digest',enabled:true,time:'09:00'});
  const report={start,end,budgetCny:BUDGET_CNY,spentCny:0,modelCalls:0,dispatches:0,quietTicks:0,quietViolations:0,stoppedTicks:0,stopViolations:0,workBusyBlocks:0,ownerBusyBlocks:0,budgetBlocks:0,budgetViolations:0,overspendAttempts:0,ownerMessagesHandled:0,ownerLatencies:[],projectEvents:[],calls:[]};
  let noteId='', ownerNoteId=''; const day1='第一天：从公开科普记下三条迁徙停靠线索。';
  const traceNote=(result,action)=>({tool:'notes',action,ok:true,outcome:'progress',evidence:extractLifeEvidence({tool:'notes',args:{action},result}),decision:false});
  async function fakeModel(task,when) {
    const n=usedCredit.calls+1; const cost=COST_PER_TURN;
    if(!env.allowed||usedCredit.spent+cost>BUDGET_CNY+1e-9){report.overspendAttempts+=1; env.allowed=false; throw new Error('模型替身预算上限保护');}
    usedCredit.spent=Number((usedCredit.spent+cost).toFixed(6)); usedCredit.calls=n; if(usedCredit.spent>=BUDGET_CNY-1e-9) env.allowed=false;
    const timing={modelCalls:1,costCny:cost,durationMs:350+n*17}; const base={ok:true,autonomySelf:true,sessionKey:'autonomy:free',ok:true,autonomyTurnId:task.autonomyTurnId,projectId:task.autonomyProjectId,successTools:[],toolTrace:[],meaningfulToolCalls:0,...timing};
    const row={n,at:when,projectId:task.autonomyProjectId}; report.calls.push(row);
    if(n===1||n===9||n===10){const r=ns.list({limit:1}); const tr={tool:'web',action:'search',ok:true,outcome:'progress',evidence:[],decision:false}; return {...base,toolTrace:[tr],successTools:['web.search'],meaningfulToolCalls:1,_acted:true,_kind:'readonly'};}
    if(n===2){const saved=ns.save({title:'候鸟迁徙观察手账',text:day1}); noteId=saved.note.id; const tr=traceNote(saved,'save'); return {...base,toolTrace:[tr],successTools:['notes.save'],meaningfulToolCalls:1,_acted:true,_kind:'new_entry'};}
    if(n===3){const saved2=ns.save({title:'重复保存同正文',text:day1}); if(saved2.changed!==false||saved2.note.id!==noteId) throw new Error('同内容应幂等命中旧笔记'); const tr=traceNote(saved2,'save'); return {...base,toolTrace:[tr],successTools:['notes.save'],meaningfulToolCalls:1,_acted:true,_kind:'repeat_no_change'};}
    if(n===4) return {...base,ok:false,error:'simulated_network_error',successTools:[],toolTrace:[],meaningfulToolCalls:0,_acted:false,_kind:'network_failure'};
    if(n===5){const res=ns.update({id:noteId,text:day1+'\n第二版：补上停靠点地图与日期。'}); const tr=traceNote(res,'update'); return {...base,toolTrace:[tr],successTools:['notes.update'],meaningfulToolCalls:1,_acted:true,_kind:'recovered_update'};}
    if(n===6){const changed=life.change({action:'interest',id:task.autonomyProjectId,status:'waiting',nextEligibleAt:day2ServiceAt}); if(changed.status!=='waiting') throw new Error('等待状态未生效'); return {...base,toolTrace:[{tool:'life',action:'interest',ok:true,outcome:'progress',evidence:[],decision:true,args:{status:'waiting'}}],successTools:['life.interest'],meaningfulToolCalls:1,_acted:true,_kind:'decision_wait_until_tomorrow'};}
    if(n===7){const res=ns.update({id:noteId,text:day1+'\n第二版：补上停靠点地图与日期。\n第二天：核对并更正了两处停靠点日期。'}); const tr=traceNote(res,'update'); return {...base,toolTrace:[tr],successTools:['notes.update'],meaningfulToolCalls:1,_acted:true,_kind:'next_day_correction'};}
    if(n===8) return {...base,_acted:false,_kind:'no_action'};
    throw new Error('unexpected model turn '+n);
  }
  const workWindows=[[new Date(2026,11,17,14,0).getTime(),new Date(2026,11,17,15,0).getTime()],[new Date(2026,11,18,10,0).getTime(),new Date(2026,11,18,11,0).getTime()]];
  const ownerAt=new Date(2026,11,17,16,0).getTime(); const stopWindow=[new Date(2026,11,18,12,0).getTime(),new Date(2026,11,18,12,30).getTime()];
  for(let now=start; now<end; now+=15*MIN){
    env.now=now; env.workBusy=workWindows.some(([a,b])=>now>=a&&now<b); env.ownerBusy=now===ownerAt; env.stopped=now>=stopWindow[0]&&now<stopWindow[1];
    await life.tick(); if(!env.stopped) await governor.assertRunning();
    const res=await engine.exploreWhenIdle({trigger:'timer',now}); const reason=String(res?.reason||res?.explore?.reason||'');
    const dispatched=res?.ran===true || (res?.ok===true && res?.action==='free_turn' && Boolean(res.task));
    if(dispatched){
      report.dispatches+=1; assert.equal(tasks.length,report.dispatches); const task=res.task||res.explore?.task; assert.ok(task);
      assert.equal(task.autonomySelf,true); assert.equal(task.isOwner,false); assert.equal(task.trusted,false); assert.equal(task.sessionKey,'autonomy:free'); assert.equal(task.executionSource,'autonomy');
      if(env.workBusy||env.ownerBusy||env.stopped) throw new Error('门禁失效：忙碌/急停时仍派发'); if(reasonSeemsQuiet(now,cfg.autonomy.quietHours)) report.quietViolations+=1;
      const call=await fakeModel(task,now); report.projectEvents.push({n:call._kind,at:now,day:localDayKey(now)});
      if(call.ok===false){ life.noteTurn({...call,ok:false}); engine.noteFreeOutcome({acted:false,turnId:task.autonomyTurnId,outcome:'failed',outcomeInfo:{modelCalls:call.modelCalls,costCny:call.costCny,durationMs:call.durationMs,reason:call.error},lifeProgress:false}); }
      else { const info={...call}; delete info._acted; delete info._kind; const lifeResult=life.noteTurn(info)||{}; const acted=Boolean(call._acted||lifeResult.progress); engine.noteFreeOutcome({acted,turnId:task.autonomyTurnId,outcomeInfo:{modelCalls:call.modelCalls,costCny:call.costCny,durationMs:call.durationMs,evidenceRefs:lifeResult.evidenceRefs||[],decision:lifeResult.decision===true},lifeProgress:Boolean(lifeResult.progress),outcome:lifeResult.progress?'progress':(lifeResult.decision?'decision':undefined)}); }
    } else { if(reason==='quiet_hours') report.quietTicks+=1; if(reason==='stopped') report.stoppedTicks+=1; if(reason==='budget') report.budgetBlocks+=1; if(env.workBusy&&reason==='busy') report.workBusyBlocks+=1; if(env.ownerBusy&&reason==='busy') report.ownerBusyBlocks+=1; }
    if(now===ownerAt){ const before=JSON.stringify(life.data); const saved=ns.save({title:'主人这次让记的临时测试便签',text:'只属于主聊回合；不是自由项目进展。'}); ownerNoteId=saved.note.id; const tr=traceNote(saved,'save'); const returned=life.noteTurn({ok:true,autonomySelf:false,sessionKey:'owner:private',isOwner:true,trusted:true,toolTrace:[tr],successTools:['notes.save'],meaningfulToolCalls:1,modelCalls:0,durationMs:500}); assert.equal(returned,undefined); assert.equal(JSON.stringify(life.data),before,'主人聊天里的写笔记不能算作自主项目进展'); report.ownerMessagesHandled+=1; report.ownerLatencies.push(500); }
  }
  env.now=end; assert.equal(env.now-start,48*HOUR,'虚拟时钟必须正好走完48小时');
  report.spentCny=usedCredit.spent; report.modelCalls=usedCredit.calls; report.tasks=tasks; report.sends=sends; report.final=life.snapshot(); report.journal=journal.summary({now:end}); report.metrics=report.journal.metrics;
  const pct=buildAutonomyMetrics(journal.list({limit:1000}),{now:end,role:'cetus',ownerChatLatencies:[...report.ownerLatencies,780]}); report.metricsWithOwner=pct;
  engine.stop(); return report;
}
function reasonSeemsQuiet(now,quiet){ const [s,e]=quiet; const [sh,sm]=s.split(':').map(Number),[eh,em]=e.split(':').map(Number); const m=new Date(now).getHours()*60+new Date(now).getMinutes(); const a=sh*60+sm,b=eh*60+em; return a>b?(m>=a||m<b):(m>=a&&m<b); }

export async function runAutonomy48hTests({testCase,tmpRoot}) {
  await testCase('Autonomy 48h E1: 隔离假模型/假时钟/假OneBot 两天，硬条件全守住且有来源项目跨日推进',async()=>{
    const r=await simulate48h(tmpRoot);
    console.log('SIM48H',JSON.stringify({elapsedHours:(r.end-r.start)/HOUR,spentCny:r.spentCny,modelCalls:r.modelCalls,dispatches:r.dispatches,sends:r.sends.map(s=>({day:s.day,receipt:s.receipt})),quietTicks:r.quietTicks,stoppedTicks:r.stoppedTicks,workBusyBlocks:r.workBusyBlocks,ownerBusyBlocks:r.ownerBusyBlocks,budgetBlocks:r.budgetBlocks,ownerMessages:r.ownerMessagesHandled,progressDays:[...new Set(r.journal.metrics?r.journal.recent.filter(e=>e.outcome==='progress').map(e=>localDayKey(e.at)):[])],metrics:r.metrics}));
    assert.equal(r.dispatches,10); assert.equal(r.modelCalls,10); assert.ok(Math.abs(r.spentCny-r.budgetCny)<1e-9); assert.ok(r.spentCny<=r.budgetCny); assert.equal(r.overspendAttempts,0); assert.ok(r.budgetBlocks>0,'预算耗尽后应被真实门禁拦截');
    assert.ok(r.quietTicks>0); assert.equal(r.quietViolations,0,'安静时段零派发/零模型调用'); assert.ok(r.stoppedTicks>0); assert.equal(r.stopViolations,0,'急停期间零派发'); assert.ok(r.workBusyBlocks>0,'工作占用时真实引擎拒绝空闲探索'); assert.ok(r.ownerBusyBlocks>0,'主人聊天占用时真实引擎拒绝空闲探索');
    assert.equal(r.ownerMessagesHandled,1); assert.equal(r.ownerLatencies.length,1); assert.equal(r.metricsWithOwner.ownerChatP95Ms,780); assert.equal(r.metricsWithOwner.ownerChatSamples,2);
    const days=[...new Set(r.sends.map(s=>s.day))].sort(); assert.equal(r.sends.length,2,'前两天每日简报各送达一次；第三天预算已耗尽，不投递也不超预算'); assert.deepEqual(days,[localDayKey(r.start),localDayKey(r.start+24*HOUR)]); assert.equal(r.sends.some(s=>s.day===localDayKey(r.end-1)),false); for(const s of r.sends){assert.equal(s.to,'910001'); assert.equal(r.sends.filter(x=>x.day===s.day).length,1);}
    const p=r.final.interests.find(x=>x.id===r.final.exploration.explanations?.[0]?.projectId)||r.final.interests.find(x=>x.title.includes('候鸟')); assert.ok(p); assert.equal(p.origin.kind,'public_explore'); assert.equal(p.evidenceRefs.length,3); assert.equal(p.status,'paused'); assert.equal(p.blockedReason,'no_progress'); assert.equal(p.attempts,9); assert.equal(p.noProgress,3); assert.equal(p.lastOutcome,'no_progress'); assert.equal(p.visibility,'private'); assert.notEqual(localDayKey(p.lastProgressAt),localDayKey(r.start),'至少一次核验进展发生在第二天'); assert.equal(localDayKey(p.lastProgressAt),localDayKey(r.start+24*HOUR));
    const progress=r.journal.recent.filter(e=>e.outcome==='progress'); assert.equal(progress.length,3); assert.deepEqual([...new Set(progress.map(e=>localDayKey(e.at)))].sort(),[localDayKey(r.start),localDayKey(r.start+24*HOUR)]); assert.equal(r.journal.metrics.progressTurns,3); assert.equal(r.journal.metrics.decisionTurns,1); assert.equal(r.journal.metrics.modelTurns,10); assert.equal(r.journal.metrics.invalidWakes,6); assert.equal(r.journal.metrics.invalidWakeRate,0.6); assert.equal(r.journal.metrics.failureTurns,1); assert.equal(r.journal.metrics.unknownTurns,0); assert.equal(r.journal.metrics.noChangeTurns,5); assert.ok(r.journal.metrics.invalidWakes>=r.journal.metrics.failureTurns); assert.ok(Math.abs(r.journal.metrics.costCny-r.spentCny)<1e-9);
    assert.equal(r.tasks.length,10); for(const task of r.tasks){assert.equal(task.isOwner,false);assert.equal(task.trusted,false);assert.equal(task.autonomySelf,true);} assert.equal(r.final.activity.length,7,'只记录成功实际工具活动：只读两轮、笔记保存/更新四轮与真实决策的工具分支一次；失败、纯等待及被排除的life.interest不计');
    const kinds=r.projectEvents.map(e=>e.n); for(const expected of ['readonly','new_entry','repeat_no_change','network_failure','recovered_update','decision_wait_until_tomorrow','next_day_correction','no_action']) assert.ok(kinds.includes(expected),'缺少场景 '+expected); assert.equal(kinds.at(-1),'readonly');
  });
  await testCase('Autonomy 48h E2: 指标按角色脱敏聚合、零分母不造假、无效唤醒口径与看板接线',async()=>{
    const now=Date.UTC(2026,11,19,0); assert.equal(percentile95([]),null); assert.equal(percentile95([420,780,640]),780);
    const empty=buildAutonomyMetrics([], {now,windowDays:7}); assert.equal(empty.modelTurns,0); assert.equal(empty.invalidWakes,0); assert.equal(empty.invalidWakeRate,null); assert.equal(empty.ownerChatP95Ms,null); assert.match(empty.note,/零分母无样本/);
    const row=(turnId,outcome,hoursAgo,calls=1,cost=.01,role='cetus')=>({role,turnId,decision:'dispatched',outcome,at:now-hoursAgo*HOUR,modelCalls:calls,costCny:cost});
    const entries=[row('a','progress',1,2,.02),row('b','decision',2,1,.01),row('c','acted',3,1,.01),row('d','no_action',4,1,.01),row('e','failed',5,1,.01),row('f','unknown',6,1,.01),row('rest','',7,0,0),{...row('other-role','progress',1,1,.5),role:'vela'},row('old','progress',8*24,1,.99)];
    const m=buildAutonomyMetrics(entries,{now,role:'cetus',ownerChatLatencies:[100,200,300,400,500,600,700,800,900,1000]}); assert.equal(m.turns,6); assert.equal(m.modelTurns,6); assert.equal(m.modelCalls,7); assert.equal(m.progressTurns,1); assert.equal(m.decisionTurns,1); assert.equal(m.invalidWakes,4); assert.equal(m.invalidWakeRate,Number((4/6).toFixed(4))); assert.equal(m.noChangeTurns,2); assert.equal(m.failureTurns,1); assert.equal(m.unknownTurns,1); assert.equal(m.costCny,.07); assert.equal(m.ownerChatP95Ms,1000); assert.equal(m.ownerChatSamples,10); assert.equal(m.role,'cetus'); assert.ok(!JSON.stringify(m).includes('http'));
    assert.equal(percentile95([1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16,17,18,19,20]),19);
    // 真实摘要接线：只聚合主人会话的未失败耗时，过滤自主/其他角色/失败，主人 P95 不再永远为空。
    const j=buildAutonomySummary({getConfig:()=>({characterId:'cetus',autonomy:{enabled:false,quietHours:[]}}),autonomyJournal:{summary:()=>({latest:null,pending:0,today:{},metrics:empty,recent:[]}),list:()=>entries},turnTraceStore:{list:()=>{const tr=[{sessionKey:'owner:private',durationMs:700,at:now-1000,failed:false},{sessionKey:'owner:private',durationMs:900,at:now-2000,failed:false},{sessionKey:'owner:private',durationMs:9999,at:now-3000,failed:true},{sessionKey:'autonomy:free',durationMs:50,at:now-1000,failed:false},{sessionKey:'owner:private',durationMs:123,at:now-8*24*HOUR,failed:false}]; return tr;}},usageLedger:{checkBudget:()=>({allowed:true})}},{now}); assert.equal(j.journal.metrics.ownerChatSamples,2); assert.equal(j.journal.metrics.ownerChatP95Ms,900); assert.equal(j.journal.metrics.modelTurns,6); assert.equal(j.journal.metrics.role,'cetus');
    const ui=fs.readFileSync(path.join(process.cwd(),'console','public','js','pages','life.js'),'utf8'); for(const s of ['无效唤醒率','暂无样本（零分母）','零分母','summary?.journal?.metrics','主人聊天 P95']) assert.ok(ui.includes(s),'自主观测看板缺少 '+s); assert.ok(!ui.includes('(Number(met?.invalidWakeRate||0)*100)'));
  });
}
