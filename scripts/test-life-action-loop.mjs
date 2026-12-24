import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LifeActionLoop } from '../core/autonomy/life-action-loop.js';
import { BackgroundBudget,freeBudgetLimits } from '../core/background/budget.js';
import { ExecutionGovernor } from '../core/security/execution-governor.js';

const DAY=86400000,HOUR=3600000;
const at=(day,h=12)=>Date.parse('2026-12-'+String(day).padStart(2,'0')+'T'+String(h).padStart(2,'0')+':00:00+08:00');
const makeConfig=()=>({ownerQQ:'8888000001',timeZone:'Asia/Shanghai',coordinator:{enabled:true,dryRun:false,maxModelRunsPerDay:6},autonomy:{enabled:false,quietHours:['23:30','08:30'],maxTotalPerDay:6},bili:{enabled:true},qzone:{enabled:true},life:{actionLoop:{enabled:true,mode:'active',browseEnabled:true,contactEnabled:true,draftEnabled:true,publishEnabled:false,publicTopics:['物理'],qzoneRight:4}}});
function fixture(root,role,clock,overrides={}){
 const cfg=makeConfig(); const stateDir=path.join(root,role); fs.mkdirSync(stateDir,{recursive:true});
 const seen={browse:0,send:0,publish:0,feedback:[],goals:[],ownerIncoming:0,stopped:false,busy:false};
 const budget=new BackgroundBudget({stateDir,getConfig:()=>cfg,now:()=>clock.at,isStopped:()=>seen.stopped,isForegroundBusy:()=>seen.busy});
 const adapters={
   ownerMeta:()=>({ownerId:cfg.ownerQQ,lastIncomingAt:seen.ownerIncoming,lastAiReplyAt:0,denied:false}),
   goals:()=>seen.goals,
   browse:async()=>{seen.browse++;return {items:[{key:'bili:'+role+':'+seen.browse,title:'物理资料 '+seen.browse,description:'公开简介非观看结果',url:'https://www.bilibili.com/video/BV1aa411c7mD',topicMatch:true}]};},
   assess:async({items})=>({selectedKey:items[0].key,contactText:'发现与物理有关的公开标题（未观看）',draftText:'从公开简介发现一个物理话题，尚未观看。',modelCalls:1,costCny:0.001}),
   sendOwner:async({ownerId})=>{assert.equal(ownerId,cfg.ownerQQ);seen.send++; return {status:'confirmed',receiptId:'synthetic-'+role+'-'+seen.send};},
   publishDraft:async({right,confirmed})=>{assert.equal(right,4);assert.equal(confirmed,true);seen.publish++;return {status:'confirmed',receiptId:'synthetic-qz-'+seen.publish};},
   ...overrides,
 };
 const loop=new LifeActionLoop({stateDir,attentionDir:path.join(root,'attention'),getRole:()=>role,getConfig:()=>cfg,now:()=>clock.at,budget,isStopped:()=>seen.stopped,isBusy:()=>seen.busy,adapters,onFeedback:e=>{seen.feedback.push(e);return {ok:true,applied:true};}});
 return {cfg,loop,budget,seen,stateDir};
}
test('two real background budgets and roles over one week: no research required, only explicit evidence and shared daily attention',async()=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'life-loop-week-'));const clock={at:at(18,10)};
 try{
  const a=fixture(root,'cetus',clock),b=fixture(root,'vela',clock);
  for(let day=18;day<=24;day++){
   clock.at=at(day,10);
   await a.loop.tick({now:clock.at});await b.loop.tick({now:clock.at});
   clock.at=at(day,12);await a.loop.tick({now:clock.at});await b.loop.tick({now:clock.at});
   clock.at=at(day,18);await a.loop.tick({now:clock.at});await b.loop.tick({now:clock.at});
   assert.ok(a.budget.status({roleId:'cetus',now:clock.at}).counts.totalRuns<=6);
   assert.ok(b.budget.status({roleId:'vela',now:clock.at}).counts.totalRuns<=6);
   const aa=a.budget.status({roleId:'cetus',now:clock.at}).counts.outboundConfirmed,bb=b.budget.status({roleId:'vela',now:clock.at}).counts.outboundConfirmed;
   assert.ok(aa+bb<=1,'one shared owner contact seat each day');
   if(day===18){const ids=a.loop.snapshot().notifications.filter(x=>x.status==='confirmed');assert.ok(ids.length||b.loop.snapshot().notifications.some(x=>x.status==='confirmed'));}
   // Genuine owner activity only resets retreat; no unrelated chatter increases positive feedback.
   a.seen.ownerIncoming=clock.at;b.seen.ownerIncoming=clock.at;
  }
  for(const f of [a,b]){assert.ok(f.seen.browse>=3,'no candidate never kills future browsing');assert.equal(f.seen.publish,0);assert.ok(f.loop.snapshot().observations.length);assert.ok(f.loop.snapshot().drafts.length);assert.equal(f.seen.feedback.length,0);assert.ok(f.loop.snapshot().counts.contactConfirmed<=7);}
 }finally{fs.rmSync(root,{recursive:true,force:true});}
});
test('receipt unknown is durable: contact cap and budget pending kept, duplicate source cannot be sent again',async()=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'life-loop-unknown-'));const clock={at:at(18,10)};let sends=0;
 try{const f=fixture(root,'cetus',clock,{sendOwner:async()=>{sends++;return {status:'unknown',code:'receipt_missing'};}});
 f.seen.goals=[{key:'goal:fixture-v1',kind:'goal',title:'等待主人的合成任务',detail:'已有成果待选择',at:clock.at,expiresAt:clock.at+7*DAY,contactText:'上次的任务还需要你决定是否继续。',sourceRef:'work:fixture-v1'}];
 await f.loop.tick({now:clock.at});assert.equal(sends,1);
 assert.equal(f.loop.snapshot().counts.contactUnknown,1);const st=f.budget.status({roleId:'cetus',now:clock.at}).counts;assert.equal(st.contactAttempts,1);assert.equal(st.outboundConfirmed,0);
 clock.at+=2*HOUR;await f.loop.tick({now:clock.at});assert.equal(sends,1);
 f.seen.ownerIncoming=clock.at;clock.at+=2*DAY;
 // Replay same goal after restart or after new owner conversation; it remains deduplicated.
 await f.loop.tick({now:clock.at});assert.equal(sends,1);
 }finally{fs.rmSync(root,{recursive:true,force:true});}
});
test('off, shadow, emergency stop, busy and quiet gates prevent external work; no research fallback required',async()=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'life-loop-gates-'));const clock={at:at(18,10)};
 try{const f=fixture(root,'cetus',clock);
 f.cfg.life.actionLoop.enabled=false;assert.equal((await f.loop.tick()).handled,false);
 f.cfg.life.actionLoop.enabled=true;f.cfg.life.actionLoop.mode='shadow';await f.loop.tick();assert.equal(f.seen.browse,0);
 f.cfg.life.actionLoop.mode='active';f.seen.stopped=true;await f.loop.tick();assert.equal(f.seen.browse,0);
 f.seen.stopped=false;f.seen.busy=true;await f.loop.tick();assert.equal(f.seen.browse,0);
 f.seen.busy=false;clock.at=at(18,2);await f.loop.tick();assert.equal(f.seen.browse,0);
 clock.at=at(18,12);await f.loop.tick();assert.equal(f.seen.browse,1);
 }finally{fs.rmSync(root,{recursive:true,force:true});}
});
test('private draft requires enabled controlled channel, exact user approval, receipt and idempotency',async()=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'life-loop-draft-'));const clock={at:at(18,12)};
 try{const f=fixture(root,'cetus',clock);await f.loop.tick();
 const d=f.loop.snapshot().drafts[0];assert.ok(d);assert.equal(f.seen.publish,0);
 assert.equal((await f.loop.approveDraft({id:d.id,confirmed:true})).ok,false);
 f.cfg.life.actionLoop.publishEnabled=true;
 assert.equal((await f.loop.approveDraft({id:d.id,confirmed:false})).ok,false);
 assert.equal((await f.loop.approveDraft({id:d.id,confirmed:true})).ok,true);assert.equal(f.seen.publish,1);
 assert.equal((await f.loop.approveDraft({id:d.id,confirmed:true})).ok,false);assert.equal(f.seen.publish,1);
 }finally{fs.rmSync(root,{recursive:true,force:true});}
});
test('cold state scoped to role and owner, new identity cannot reuse prior private drafts/notifications',async()=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'life-loop-identity-'));const clock={at:at(18,12)};
 try{const f=fixture(root,'cetus',clock);await f.loop.tick();
 f.cfg.ownerQQ='8888000002';const s=f.loop.snapshot();assert.equal(s.ok,false);assert.equal(s.drafts.length,0);await f.loop.tick();assert.equal(f.seen.browse,1);
 }finally{fs.rmSync(root,{recursive:true,force:true});}
});

test('active life mode legacy free research cannot bypass owner contact or publish/consume unauthorized media',async()=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'life-loop-policy-'));const cfg=makeConfig();let calls=0;
 try{const gov=new ExecutionGovernor({stateDir:root,getConfig:()=>cfg});
 const ctx={autonomySelf:true,sessionKey:'autonomy:free',executionSource:'autonomy'};
 const exec=async(tool,args)=>gov.invoke(tool,args,ctx,async()=>{calls++;return {ok:true}});
 for(const [tool,args] of [['qq',{action:'send'}],['qzone',{action:'post',go:true}],['qzone',{action:'react',go:true}],['bili',{action:'video_clip'}],['bili',{action:'comment_post',go:true}]])await assert.rejects(exec(tool,args));
 assert.equal(calls,0);await exec('bili',{action:'feed'});await exec('web',{action:'search'});assert.equal(calls,2);
 cfg.life.actionLoop.enabled=false;await exec('qzone',{action:'post',go:true});assert.equal(calls,3,'legacy disabled opt-in preserves former behavior');
 }finally{fs.rmSync(root,{recursive:true,force:true});}
});
test('concurrent owner feedback cannot be overwritten by an in-flight autonomous observation',async()=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'life-loop-feedback-race-'));const clock={at:at(18,10)};let release,started;
 const gate=new Promise(r=>release=r),ready=new Promise(r=>started=r);
 try{const f=fixture(root,'vela',clock,{browse:async()=>{started();await gate;return {items:[{key:'bili:x',title:'物理公开简介',description:'仅元数据',url:'https://www.bilibili.com/video/BV1aa411c7mD',topicMatch:true}]};}});
 f.seen.goals=[{key:'goal:one',kind:'goal',title:'合成目标',detail:'已更新详情',at:clock.at,expiresAt:clock.at+7*DAY,contactText:'之前授权关注的事项有更新。',sourceRef:'work:one'}];
 await f.loop.tick();const id=f.loop.snapshot().notifications.find(x=>x.status==='confirmed').id;
 clock.at=at(19,10);const running=f.loop.tick();await ready;
 assert.equal(f.loop.recordExplicitFeedback({id,kind:'positive',confirmed:true}).ok,true);release();await running;
 assert.equal(f.loop.snapshot().counts.positive,1);
 assert.equal(f.loop.recordExplicitFeedback({id,kind:'positive',confirmed:true}).ok,false);assert.equal(f.seen.feedback.length,1);
 }finally{release?.();fs.rmSync(root,{recursive:true,force:true});}
});

test('reserve an existing daily seat for solicited answer/threshold notice; no extra budget or duplicate',async()=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'life-loop-solicited-'));const clock={at:at(18,10)};
 try{const f=fixture(root,'cetus',clock);assert.equal(freeBudgetLimits(f.cfg,clock.at).total,6);assert.equal(freeBudgetLimits(f.cfg,clock.at).free,5);
 f.seen.goals=[{key:'goal:normal',kind:'goal',title:'已授权合成目标',detail:'进度更新',at:clock.at,expiresAt:clock.at+7*DAY,contactText:'先有一条真正有价值的合成联系。',sourceRef:'work:normal'}];
 await f.loop.tick();assert.equal(f.seen.send,1);
 clock.at+=3*HOUR;let confirmed=0;
 f.loop.getAlerts=()=>[{key:'inquiry:reply',kind:'inquiry',title:'主人明确委托的回告',sourceRef:'owner-inquiry:fixture',at:clock.at,expiresAt:clock.at+DAY,contactText:'你明确托我去问的任务已有答案。',claim:async()=>({ok:true}),confirm:async()=>{confirmed++;}}];
 await f.loop.tick();assert.equal(f.seen.send,2,'solicited outcome should not wait 36h for an unrelated social notification');
 assert.equal(confirmed,1);assert.equal(f.budget.status({roleId:'cetus',now:clock.at}).counts.outboundConfirmed,2);
 clock.at+=2*HOUR;await f.loop.tick();assert.equal(f.seen.send,2,'dedupe solicited callback');
 f.cfg.life.actionLoop.enabled=false;assert.equal(freeBudgetLimits(f.cfg,clock.at).free,6);
 }finally{fs.rmSync(root,{recursive:true,force:true});}
});

test('a real solicited result can wake the loop before the next ordinary browse window',async()=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'life-loop-nudge-'));const clock={at:at(18,10)};
 try{const f=fixture(root,'vela',clock);await f.loop.tick();assert.equal(f.seen.browse,1);
 const before=f.loop.snapshot().nextAt;clock.at+=60000;assert.ok(clock.at<before);
 f.loop.getAlerts=()=>[{kind:'inquiry',key:'answer:new',title:'有主人请求的回信',sourceRef:'inquiry:new',at:clock.at,expiresAt:clock.at+DAY,contactText:'对方已经给出对应答复。',claim:async()=>({ok:true})}];
 f.loop.nudge();await f.loop.tick();assert.equal(f.seen.send,1);
 }finally{fs.rmSync(root,{recursive:true,force:true});}
});

test('a solicited answer may retry a confirmed non-send once, never unknown or confirmed receipt',async()=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'life-loop-retry-answer-'));const clock={at:at(18,10)};let sends=0,released=0,confirmed=0;
 try{const f=fixture(root,'cetus',clock,{sendOwner:async()=>{sends++;return sends===1?{status:'failed',code:'delivery_blocked'}:{status:'confirmed',receiptId:'known-delivery-2'};}});
 const initial=clock.at;
 f.loop.getAlerts=()=>[{kind:'inquiry',key:'answer:retry',title:'明确要求的回告',sourceRef:'inquiry:retry',at:initial,expiresAt:initial+6*DAY,contactText:'对方已明确回复你的委托。',claim:async()=>({ok:true}),release:async()=>{released++;},confirm:async()=>{confirmed++;}}];
 await f.loop.tick();assert.equal(sends,1);assert.equal(released,1);
 clock.at+=HOUR;await f.loop.tick();assert.equal(sends,1);
 clock.at+=DAY;await f.loop.tick();assert.equal(sends,2,'definite non-delivery can be retried after backoff');
 assert.equal(confirmed,1);
 clock.at+=DAY;await f.loop.tick();assert.equal(sends,2,'confirmed delivery never retried');
 }finally{fs.rmSync(root,{recursive:true,force:true});}
});

test('confirmed Qzone draft receipts observe real engagement separately, reward only explicit owner comment once',async()=>{
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'life-loop-space-feedback-'));const clock={at:at(18,12)};let rows=[];
 try{const f=fixture(root,'cetus',clock,{spaceEngagement:async()=>rows});await f.loop.tick();
 const d=f.loop.snapshot().drafts[0];f.cfg.life.actionLoop.publishEnabled=true;await f.loop.approveDraft({id:d.id,confirmed:true});
 clock.at+=HOUR;const tid='synthetic-qz-1';
 rows=[
   {tid,kind:'like',at:clock.at},
   {tid,kind:'like',at:clock.at},
   {tid,kind:'comment',commentId:'c1',actorId:f.cfg.ownerQQ,text:'很有用，谢谢',at:clock.at},
   {tid,kind:'comment',commentId:'c1',actorId:f.cfg.ownerQQ,text:'很有用，谢谢',at:clock.at},
   {tid,kind:'comment',commentId:'c2',actorId:'7777777777',text:'很棒',at:clock.at},
   {tid:'unbound',kind:'comment',commentId:'c3',actorId:f.cfg.ownerQQ,text:'很有用',at:clock.at},
   {tid,kind:'comment',commentId:'old',actorId:f.cfg.ownerQQ,text:'很有用',at:clock.at-2*HOUR},
 ];
 await f.loop.tick();const summary=f.loop.snapshot().counts;
 assert.equal(summary.spaceLikedPosts,1);assert.equal(summary.spaceCommentsObserved,2);
 assert.equal(summary.positive,1);assert.equal(f.seen.feedback.length,1);
 clock.at+=2*HOUR;await f.loop.tick();assert.equal(f.loop.snapshot().counts.spaceCommentsObserved,2);
 assert.equal(f.seen.feedback.length,1,'repeat inbox rows cannot reward twice');
 }finally{fs.rmSync(root,{recursive:true,force:true});}
});
