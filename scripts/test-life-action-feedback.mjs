
import assert from 'node:assert/strict';
import {test} from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AutonomyJournal } from '../core/autonomy/journal.js';
import { DRIVE_HALF_LIVES_HOURS, createDefaultDriveState, applyDriveEvents, readDrives } from '../core/life/drives.js';
import { LifeService } from '../core/life/service.js';
const now=Date.UTC(2026,11,24,12);
const HOUR=3600000;
const ownerQQ='123456789',role='vela';
const meta={ok:true,isOwner:true,trusted:true,ownerChat:true,sessionKey:'owner:private',conversationKey:'private:'+ownerQQ,peerId:ownerQQ,eventType:'qq:private-message',requestMessageId:'in-001'};
async function fixture(){
  const { classifyActionFeedback, actionOwnerHash }=await import('../core/life/action-feedback.js');
  const notification={id:'notification-1',role,ownerHash:actionOwnerHash(ownerQQ),status:'confirmed',messageId:'sent-1',at:now-HOUR};
  const classify=(patch={},n=notification)=>classifyActionFeedback({...meta,...patch},{notification:n,ownerQQ,role,now});
  return {classify,notification};
}
test('journal preserves absolute nextEligibleAt but keeps durations bounded',()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'life-feedback-journal-'));
 try{
  const j=new AutonomyJournal({stateDir:dir,role,now:()=>now});
  j.append({decision:'wait',reason:'cooldown',nextEligibleAt:now+36*HOUR,durationMs:31*24*HOUR});
  const row=JSON.parse(fs.readFileSync(path.join(dir,'autonomy-decisions.json'),'utf8')).entries[0];
  assert.equal(row.nextEligibleAt,now+36*HOUR);
  assert.equal(row.durationMs,30*24*HOUR);
  const j2=new AutonomyJournal({stateDir:dir,role,now:()=>now});
  j2.append({decision:'wait',reason:'bad',nextEligibleAt:Infinity});
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir,'autonomy-decisions.json'),'utf8')).entries.at(-1).nextEligibleAt,0);
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});
test('social reward half life is twelve hours, baseline untouched',()=>{
 assert.equal(DRIVE_HALF_LIVES_HOURS['社交'],12);
 const st=applyDriveEvents(createDefaultDriveState(now),[{id:'a',type:'recent_explicit_positive_interaction'}],now).state;
 assert.equal(readDrives(st,now+12*HOUR).values['社交'],24);
 assert.equal(readDrives(st,now+365*24*HOUR).values['社交'],20);
});
test('classifier binds explicit replies, positive references, and direct declines',async()=>{
 const {classify}=await fixture();
 const a=classify({replyToMessageId:'sent-1',queryText:'谢谢你！这很有用'});
 assert.equal(a.kind,'positive');assert.equal(a.verified,true);assert.match(a.eventId,/^[a-f0-9]{64}$/);
 assert.equal(classify({queryText:'刚才那条提醒很有用，谢谢！'}).kind,'positive');
 assert.equal(classify({replyToMessageId:'sent-1',queryText:'不用了，谢谢'}).kind,'negative');
 assert.equal(classify({replyToMessageId:'sent-1',queryText:'收到'}).kind,'reply');
 assert.equal(classify({queryText:'谢谢你！'}).kind,'none');
 assert.equal(classify({queryText:'今天太棒了，我过生日'}).kind,'none');
 assert.equal(classify({replyToMessageId:'other',queryText:'刚才那条提醒很有用'}).kind,'none');
 assert.equal(classify({replyToMessageId:'sent-1',queryText:'不太喜欢这个'}).kind,'negative');
 assert.ok(!JSON.stringify(a).includes('谢谢')); assert.ok(!JSON.stringify(a).includes(ownerQQ));
});
test('rejects fake, stale, cross-owner, group, system, and missing-message feedback',async()=>{
 const {classify,notification}=await fixture();
 const pos={replyToMessageId:'sent-1',queryText:'太棒了'};
 for(const patch of [{trusted:false},{isOwner:false},{ownerChat:false},{sessionKey:'group:123'},{conversationKey:'group:123'},{peerId:'999'},{autonomySelf:true},{executionSource:'autonomy'},{workRunId:'j'},{inboxTriage:true},{requestMessageId:''}]){
  assert.equal(classify({...pos,...patch}).kind,'none',JSON.stringify(patch));
 }
 for(const n of [{...notification,status:'pending'},{...notification,role:'cetus'},{...notification,ownerHash:'other'},{...notification,at:now-37*HOUR},{...notification,messageId:''},{...notification,at:now+HOUR}]){
  assert.equal(classify(pos,n).kind,'none');
 }
});
test('service only applies genuine positive feedback once per confirmed delivery; older mode remains compatible',async()=>{
 const {classify}=await fixture();
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'life-feedback-service-'));
 const cfg={role,ownerQQ,life:{enabled:true,actionLoop:{enabled:true}}};
 try{
  const make=()=>new LifeService({paths:{stateDir:dir},getConfig:()=>cfg,now:()=>now});
  let s=make();
  s.notePositiveInteraction({...meta,queryText:'谢谢你'});
  assert.equal(readDrives(s.data.drives,now).values['社交'],20);
  const event=classify({replyToMessageId:'sent-1',queryText:'很喜欢！'});
  assert.equal(s.noteActionFeedback({...event}).applied,false,'cloned caller cannot forge classifier output');
  assert.equal(s.noteActionFeedback(event).applied,true);
  assert.equal(readDrives(s.data.drives,now).values['社交'],28);
  assert.equal(s.noteActionFeedback(event).applied,false);
  const repeated=classify({requestMessageId:'in-002',replyToMessageId:'sent-1',queryText:'做得很好'});
  s=make(); assert.equal(s.noteActionFeedback(repeated).applied,false);
  assert.equal(readDrives(s.data.drives,now).values['社交'],28);
  const negative=classify({requestMessageId:'in-003',replyToMessageId:'sent-1',queryText:'不用再提醒了'});
  assert.equal(s.noteActionFeedback(negative).applied,false);
  assert.equal(readDrives(s.data.drives,now).values['社交'],28);
  cfg.life.actionLoop.enabled=false;
  s.notePositiveInteraction({...meta,queryText:'辛苦了'});
  assert.equal(readDrives(s.data.drives,now).values['社交'],36);
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});


test('authenticated host explicit feedback is idempotent per confirmed notification',async()=>{
 const {notification}=await fixture();
 const {classifyExplicitActionFeedback}=await import('../core/life/action-feedback.js');
 const params={notification,ownerQQ,role,now,kind:'positive'};
 const a=classifyExplicitActionFeedback(params), b=classifyExplicitActionFeedback(params);
 assert.equal(a.kind,'positive');assert.equal(a.eventId,b.eventId);
 assert.equal(classifyExplicitActionFeedback({...params,kind:'negative'}).kind,'negative');
 assert.equal(classifyExplicitActionFeedback({...params,kind:'invalid'}).kind,'none');
 assert.equal(classifyExplicitActionFeedback({...params,notification:{...notification,status:'pending'}}).kind,'none');
});


test('actual owner wake, receive-time ordering, and ambiguous statements cannot fake feedback',async()=>{
 const {classify}=await fixture();
 assert.equal(classify({eventType:'qq:owner',receivedAt:now-1000,replyToMessageId:'sent-1',queryText:'谢谢提醒'}).kind,'positive');
 assert.equal(classify({eventType:'qq:active-mode',replyToMessageId:'sent-1',queryText:'很及时'}).kind,'positive');
 assert.equal(classify({receivedAt:now-2*HOUR,replyToMessageId:'sent-1',queryText:'谢谢提醒'}).kind,'none');
 assert.equal(classify({replyToMessageId:'sent-1',queryText:'not great'}).kind,'negative');
 assert.equal(classify({replyToMessageId:'sent-1',queryText:'如果需要翻译「不用了」'}).kind,'reply');
 assert.equal(classify({replyToMessageId:'sent-1',queryText:'太棒了才怪'}).kind,'reply');
});


test('real QQ ingress isolates simultaneous owner and visitor chats and rewards only authentic receipt-linked feedback', {timeout:15000}, async ()=>{
 const {createStellarLiteApp}=await import('../core/app.js');
 const {actionOwnerHash}=await import('../core/life/action-feedback.js');
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'life-feedback-real-ingress-'));
 const owner='98765001',visitor='98765002',ownerKey='private:'+owner,visitorKey='private:'+visitor;
 const app=createStellarLiteApp({dataDir:dir});
 const pending=[]; let release;
 const gate=new Promise(r=>{release=r;});
 const started=[],callbackInfos=[];
 const previousFetch=globalThis.fetch;
 const waitFor=async predicate=>{
   const deadline=Date.now()+3000;
   while(!predicate() && Date.now()<deadline)await new Promise(r=>setTimeout(r,15));
   assert.ok(predicate(),'timed out waiting for real QQ ingress');
 };
 try{
   const cfg=app.getConfig();
   Object.assign(cfg,{characterId:'vela',ownerQQ:owner,
     qq:{...cfg.qq,enabled:true,allowAllWhenEmpty:true,allowPrivates:[visitor],debounceMs:0,autoTextHelper:false},
     snowluma:{enabled:true},subbrains:{enabled:false},work:{...cfg.work,delegation:{enabled:false}},
     life:{...cfg.life,actionLoop:{enabled:true,mode:'active',contactEnabled:true}}});
   app.memoryService.syncConfig(cfg);
   assert.equal(typeof app.qqWs.onLifeActionFeedback,'function','real ingress must install dedicated verified-feedback callback');
   assert.ok(app.lifeActionLoop,'app must expose integrated action-loop state');
   const receipt='simulated-receipt-1',notificationId='fixture-confirmed-1',sentAt=Date.now()-10000;
   fs.writeFileSync(app.lifeActionLoop.file,JSON.stringify({
     version:1,role:'vela',ownerHash:actionOwnerHash(owner),nextAt:0,lastAction:null,lastBrowseAt:0,
     browseRetryAt:0,observations:[],drafts:[],pendingContacts:[],feedback:[],
     notifications:[{id:notificationId,role:'vela',ownerHash:actionOwnerHash(owner),status:'confirmed',messageId:receipt,at:sentAt,kind:'goal'}]
   }));
   assert.equal(app.lifeActionLoop.snapshot().counts.contactConfirmed,1);
   const original=app.qqWs.onLifeActionFeedback;
   app.qqWs.onLifeActionFeedback=(info)=>{
     callbackInfos.push({peerId:info.peerId,conversationKey:info.conversationKey,sessionKey:info.sessionKey,requestMessageId:info.requestMessageId});
     return original(info);
   };
   // Neither QQ nor LLM nor HTTP uses the real internet: all replies are synthetic, and
   // the fake agent is intentionally held while the ingress callback runs.
   globalThis.fetch=async()=>{throw Error('unexpected external HTTP in offline QQ regression');};
   app.onebot.call=async(action,args)=>{
     assert.equal(action,'get_msg');assert.equal(String(args.message_id),receipt);
     // Quoted body deliberately contains praise to catch any parser that mistakes it
     // for the owner-supplied response.
     return {message:[{type:'text',data:{text:'这条提醒很有用，谢谢你！'}}],sender:{nickname:'fixture-role'}};
   };
   app.onebot.sendPrivateMsg=async()=>{throw Error('must not actually send QQ messages in feedback ingress test');};
   app.llmClient.chat=async()=>{throw Error('must not use model in feedback ingress test');};
   app.eventBus.agentLoop.run=async t=>{
     started.push({sessionKey:t.sessionKey,conversationKey:t.conversationKey,peerId:t.peerId,requestMessageId:t.requestMessageId,queryText:t.queryText,ownerChat:t.ownerChat,trusted:t.trusted});
     await gate;
     return {ok:false,code:'synthetic_model_failure'};
   };
   const frame=(user,msgid,body,reply=false)=>JSON.stringify({post_type:'message',message_type:'private',self_id:8880002,user_id:user,message_id:msgid,sender:{nickname:'fixture'},message:[...(reply?[{type:'reply',data:{id:receipt}}]:[]),{type:'text',data:{text:body}}]});
   // Same incoming QQ message ID from 2 users must not collide. Visitor's forged reference
   // and unrelated owner conversation must both leave social feedback at baseline.
   pending.push(app.qqWs._handleFrame(frame(owner,'shared-id','今天数学课很难')));
   pending.push(app.qqWs._handleFrame(frame(visitor,'shared-id','这条提醒很有用，谢谢你！',true)));
   await waitFor(()=>started.length===2);
   assert.deepEqual(new Set(started.map(t=>t.sessionKey)),new Set(['owner:private','qq:'+visitorKey]));
   assert.equal(app.lifeActionLoop.snapshot().counts.positive,0);
   assert.equal(readDrives(app.life.data.drives,Date.now()).values['社交'],20);
   // Neutral quote: actual user body is "收到", not praise in quoted content.
   pending.push(app.qqWs._handleFrame(frame(owner,'owner-neutral','收到',true)));
   await waitFor(()=>app.lifeActionLoop.snapshot().counts.replies===1);
   assert.equal(app.lifeActionLoop.snapshot().counts.positive,0);
   assert.equal(started.length,2,'same owner queued while separate visitor conversation runs');
   // Third owner turn: real explicitly linked positive feedback enters immediately and
   // must not depend on the fake agent returning success. Replay same messageId.
   pending.push(app.qqWs._handleFrame(frame(owner,'owner-positive','谢谢提醒，这条很有用！',true)));
   await waitFor(()=>app.lifeActionLoop.snapshot().counts.positive===1);
   pending.push(app.qqWs._handleFrame(frame(owner,'owner-positive','谢谢提醒，这条很有用！',true)));
   assert.ok(readDrives(app.life.data.drives,Date.now()).values['社交']>27.99);
   assert.equal(started.length,2);
   release();await Promise.all(pending);
   const ownerTurns=started.filter(t=>t.sessionKey==='owner:private');
   assert.deepEqual(ownerTurns.map(t=>t.requestMessageId),['shared-id','owner-neutral','owner-positive']);
   assert.ok(ownerTurns.every(t=>t.conversationKey===ownerKey&&String(t.peerId)===owner&&t.trusted===true&&t.ownerChat===true));
   const visitorTurns=started.filter(t=>t.sessionKey==='qq:'+visitorKey);
   assert.equal(visitorTurns.length,1);
   assert.ok(visitorTurns.every(t=>String(t.peerId)===visitor&&t.conversationKey===visitorKey&&t.ownerChat===false&&t.trusted===false));
   assert.ok(callbackInfos.length>=2 && callbackInfos.every(t=>String(t.peerId)===owner&&t.conversationKey===ownerKey&&t.sessionKey==='owner:private'),'visitor never enters authenticated feedback lane');
   assert.equal(app.lifeActionLoop.snapshot().counts.positive,1);
   assert.equal(app.lifeActionLoop.snapshot().counts.replies,1);
   assert.equal(app.socialStore.get(ownerKey).recentMessages.filter(v=>v.messageId==='shared-id').length,1);
   assert.equal(app.socialStore.get(visitorKey).recentMessages.filter(v=>v.messageId==='shared-id').length,1);
   assert.equal(app.socialStore.get(ownerKey).recentMessages.filter(v=>v.messageId==='owner-positive').length,1);
   assert.equal(app.socialStore.get(visitorKey).recentMessages.filter(v=>v.messageId==='owner-positive').length,0);
 }finally{
   release(); await Promise.allSettled(pending);
   globalThis.fetch=previousFetch;app.stop();fs.rmSync(dir,{recursive:true,force:true});
 }
});
