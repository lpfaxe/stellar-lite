import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {openDb,append,insertTopic,getScene,upsertScene,linkTopicScene,refreshSceneQuotes,upsertSceneEdge} from '../core/memory/memory-db.js';
import {windowDays,dreamCandidates,runConsolidate,purgeSceneTombstones,extractFactsFromRows,syncVerifiedTaskActivity,runSceneMaintenance} from '../core/memory/memory-worker.js';
import {saveClaim} from '../core/memory/memory-claims.js';
import {InboxStore} from '../core/inbox/store.js';
import {LiteScheduler} from '../triggers/scheduler.js';
const now=Date.parse('2026-12-24T12:00:00+08:00'),d=86400000;
function day(age){return new Date(now-age*d+8*3600000).toISOString().slice(0,10);}
async function withDb(fn){const temp=fs.mkdtempSync(path.join(os.tmpdir(),'stellar-worker-integrity-'));const db=openDb({file:path.join(temp,'memory.db')});try{await fn(db,temp);}finally{db.close();fs.rmSync(temp,{recursive:true,force:true});}}
function seed(db,id,age,owner='11111',text='我确定周末阅读旧书。',conversationKey='private:'+owner){
 const at=now-age*d;insertTopic({db,topic:{id,ownerId:owner,conversationKey,dayKey:day(age),title:'原题 '+id,summary:'原始概要',startedAt:at-1000,endedAt:at,importance:20,tier:'daily',scope:'direct'},rows:[{id:id+'-u',role:'user',speaker_name:'匿名用户',text,at:at-1000},{id:id+'-s',role:'self',speaker_name:'角色',text:'知道了。',at}]});
 return db.prepare('SELECT * FROM topic WHERE id=?').get(id);
}
const one=(id,summary)=>({id,title:'已核对',summary,keywords:[]});
const state=(db,id)=>db.prepare('SELECT summary,dreamed_at FROM topic WHERE id=?').get(id);

test('14-day default; explicit bounded backlog oldest first, future/suppressed excluded',()=>withDb(async db=>{
  assert.equal(windowDays(),14);assert.equal(windowDays({days:90}),90);
  seed(db,'tp_ancient',70);seed(db,'tp_old',20);seed(db,'tp_two',12);seed(db,'tp_new',1);seed(db,'tp_hidden',13);db.prepare('UPDATE topic SET suppressed=1 WHERE id=?').run('tp_hidden');
  assert.deepEqual(dreamCandidates({now,db,days:14,maxTopics:2}).topics.map(t=>t.id),['tp_two','tp_new']);
  assert.deepEqual(dreamCandidates({now,db,days:90,maxTopics:2}).topics.map(t=>t.id),['tp_old','tp_two']);
  assert.deepEqual(dreamCandidates({now,db,days:90,maxTopics:2,allowColdBackfill:true}).topics.map(t=>t.id),['tp_ancient','tp_old']);
}));
test('incomplete payload and invalid quality do not mark or write; valid sibling is completed',()=>withDb(async db=>{
  seed(db,'tp_good',3);seed(db,'tp_bad',2,'11111','取消了12月28日的活动。');seed(db,'tp_missing',1);
  const result=await runConsolidate({now,db,force:true,ask:async()=>JSON.stringify({topics:[one('tp_good','周末阅读旧书。'),one('tp_bad','活动已经确定举行。')],scenes:[],facts:[],fragments:[]})});
  assert.equal(state(db,'tp_good').dreamed_at,now);
  assert.equal(state(db,'tp_bad').dreamed_at,0);assert.equal(state(db,'tp_bad').summary,'原始概要');
  assert.equal(state(db,'tp_missing').dreamed_at,0);assert.equal(result.ok,false);
  assert.ok(Array.isArray(result.candidateResults));assert.equal(result.candidateResults.length,3);
}));
test('unsupported hard fact cannot be attributed to another user or persisted',()=>withDb(async db=>{
  seed(db,'tp_good',3);
  const result=await runConsolidate({now,db,force:true,ask:async()=>JSON.stringify({topics:[one('tp_good','周末阅读旧书。')],facts:[{ownerId:'99999',kind:'note',label:'虚构',text:'编造的事实',topicId:'tp_good'}],scenes:[],fragments:[]})});
  assert.equal(db.prepare('SELECT COUNT(*) n FROM fact WHERE owner_id=?').get('99999').n,0);assert.equal(state(db,'tp_good').dreamed_at,0);assert.equal(result.ok,false);
}));
test('same-title distinct events remain distinct; reprocessing and rename preserve identity; sources append',()=>withDb(async db=>{
  const a=seed(db,'tp_a',3),b=seed(db,'tp_b',2),c=seed(db,'tp_c',1),foreign=seed(db,'tp_x',1,'22222');
  const core={db,regionId:a.region_id,subjectId:a.subject_id,kind:'episode',title:'同名事件',source:'dream',updatedBy:'dream',status:'active'};
  const s1=upsertScene({...core,sources:[a.id]});const s2=upsertScene({...core,sources:[b.id]});
  assert(s1.ok&&s2.ok);assert.notEqual(s1.id,s2.id);
  const update=upsertScene({...core,sceneId:s1.id,title:'更新后的描述',sources:[a.id,c.id],replaceSources:true});
  assert.equal(update.id,s1.id);assert.deepEqual(new Set(getScene(s1.id,{db}).topic_ids),new Set([a.id,c.id]));assert.equal(getScene(s1.id,{db}).privacy,'private');
  assert.equal(linkTopicScene({db,topicId:foreign.id,sceneId:s1.id}).ok,false);
  const other=upsertScene({...core,subjectId:foreign.subject_id,sources:[foreign.id]});assert.equal(upsertSceneEdge({db,fromSceneId:s1.id,toSceneId:other.id,evidenceTopicIds:[foreign.id]}).ok,false);
}));
test('inbox archive retains complete existing day records, not truncated faux chats; cannot access unauthorized',()=>withDb(async(_db,tmp)=>{
 const dir=path.join(tmp,'inbox'),store=new InboxStore({inboxDir:dir,retentionDays:3});
 for(let i=0;i<45;i++)store.ingest({source:'bili',channelKey:'bili:fixture',kind:'reply',dedupKey:'fixture:'+i,summary:'summary '+i,detail:'detail '+i,audience:i%2?'public':'owner',ts:now-45*d});
 const f=path.join(dir,day(45)+'.jsonl'),before=fs.readFileSync(f);let writes=0;
 const result=await store.archiveDayToMemory({day:day(45),memoryService:{appendMessage:()=>{writes++;return {ok:true}}}});
 assert.equal(result.ok,true);assert.equal(result.rawItemCount,45);assert.equal(result.importedCount,0);assert.equal(writes,0);
 store.pruneOldFiles({now,keepDays:3});assert.deepEqual(fs.readFileSync(f),before);
 assert.equal(store.readArchiveDay({day:day(45)}).ok,false);
 const page=store.readArchiveDay({day:day(45),ownerAuthorized:true,audience:'owner',limit:50});assert.equal(page.items.length,45);assert.equal(page.mode,'original-inbox-fields');
}));
test('automatic facts require exact persisted original sender, empty attachments and deduplicate verified claims',()=>withDb(async db=>{
  const ck='private:11111',factText='我生日是6月29日。';
  const a=append({db,conversationKey:ck,ownerId:'11111',speakerId:'11111',role:'user',messageId:'fixture-one',roleKey:'cetus',text:factText,factText,attachmentIds:[],at:now-d});
  const b=append({db,conversationKey:ck,ownerId:'11111',speakerId:'11111',role:'user',text:'我对花生过敏。',at:now-d+1});
  const c=append({db,conversationKey:ck,ownerId:'11111',speakerId:'11111',role:'user',messageId:'fixture-media',roleKey:'cetus',text:'我对花生过敏。',factText:'我对花生过敏。',attachmentIds:['fixture.png'],at:now-d+2});
  const rows=db.prepare('SELECT * FROM cache_msg WHERE id IN (?,?,?)').all(a.id,b.id,c.id);
  const result=extractFactsFromRows(rows,{db});
  assert.equal(result.written,1,JSON.stringify(result));assert.equal(db.prepare('SELECT COUNT(*) n FROM fact').get().n,1);
  const again=extractFactsFromRows(rows,{db});assert.equal(again.written,0);assert.equal(again.skipped,1);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM memory_claim_evidence WHERE source_message_id='fixture-one' AND speaker_id='11111'").get().n,1);
}));
test('scheduler forwards fourteen-day default and explicit window; tombstones remain byte-for-byte',()=>withDb(async(db,tmp)=>{
  const windows=[];
  const cfg={memory:{worker:true,model:true,window:{hour:6,minute:0}},inbox:{enabled:false},proactive:{enabled:false}};
  const scheduler=new LiteScheduler({paths:{stateDir:tmp},getConfig:()=>cfg,eventBus:{isStopped:()=>false,enqueue:()=>{}},outbox:{flush:async()=>({})},memoryService:{runMaintenance:async a=>{windows.push(a.window);return {ok:true}}},askDream:async()=>{throw Error('no model')}});
  await scheduler.tick(now);assert.equal(windows[0].days,14);
  cfg.memory.window.days=90;await scheduler.tick(now+16*60000);assert.equal(windows[1].days,90);
  const a=seed(db,'tp_tomb',1),scene=upsertScene({db,regionId:a.region_id,subjectId:a.subject_id,title:'历史事件',sources:[a.id]});
  db.prepare("UPDATE memory_scene SET forget_level=4,status='archived',forgotten_at=? WHERE id=?").run(now-100*d,scene.id);
  const before=db.prepare('SELECT * FROM memory_scene WHERE id=?').get(scene.id);
  const purged=purgeSceneTombstones({db,now,olderThanDays:90});assert.equal(purged.purged,0);assert.deepEqual(db.prepare('SELECT * FROM memory_scene WHERE id=?').get(scene.id),before);
}));
test('only verified current task evidence opens its linked topic/scene; real cancellation closes both',()=>withDb(async db=>{
  const ownerId='11111',conversationKey='private:'+ownerId,roleKey='cetus';
  function source(text,at,mid){const r=append({db,ownerId,conversationKey,speakerId:ownerId,messageId:mid,roleKey,factText:text,text,role:'user',attachmentIds:[],at});
    return {row:db.prepare('SELECT * FROM cache_msg WHERE id=?').get(r.id),provenance:{db,ownerId,speakerId:ownerId,conversationKey,roleKey,requestId:mid,messageAt:at,cacheMsgId:r.id,sourceExcerpt:text,evidenceText:text,eventType:'qq:private-message',sessionKey:'owner:private',actor:'owner',source:'owner_claim',now:at,requireEvidence:true}}}
  const start=source('记住:待办:阅读=完成章节',now-d,'fixture-task');
  const task=saveClaim({...start.provenance,kind:'note',label:'待办:阅读',text:'完成章节',privacy:'private',relation:'new'});
  assert.equal(task.ok,true,JSON.stringify(task));
  const assistant=append({db,ownerId,conversationKey,speakerId:'self',text:'合成确认',role:'self',at:now-d+1000});
  const inserted=insertTopic({db,topic:{id:'tp_task',ownerId,conversationKey,dayKey:day(1),title:'阅读待办',summary:'阅读待办',startedAt:now-d,endedAt:now-d+1000,importance:10,tier:'daily'},rows:[start.row,db.prepare('SELECT * FROM cache_msg WHERE id=?').get(assistant.id)]});
  assert.equal(inserted.ok,true,JSON.stringify(inserted));
  const t=db.prepare("SELECT * FROM topic WHERE id='tp_task'").get();
  const scene=upsertScene({db,regionId:t.region_id,subjectId:t.subject_id,title:'阅读任务',sources:['tp_task']});assert.equal(scene.ok,true);
  syncVerifiedTaskActivity({db,claimId:task.factId,now});
  assert.equal(db.prepare("SELECT activity_state FROM topic WHERE id='tp_task'").get().activity_state,'open');
  assert.equal(db.prepare("SELECT activity_state FROM memory_scene WHERE id=?").get(scene.id).activity_state,'open');
  const end=source('已完成待办:阅读',now,'fixture-task-done'),cancel=saveClaim({...end.provenance,kind:'note',label:'待办:阅读',relation:'cancelled',targetId:task.factId});
  assert.equal(cancel.ok,true,JSON.stringify(cancel));syncVerifiedTaskActivity({db,claimId:task.factId,now});
  assert.equal(db.prepare("SELECT activity_state FROM topic WHERE id='tp_task'").get().activity_state,'closed');
  assert.equal(db.prepare("SELECT activity_state FROM memory_scene WHERE id=?").get(scene.id).activity_state,'closed');
}));
test('decay changes ranking, not thirty-day recall cutoff; unverified importance alone cannot keep old heat',()=>withDb(async db=>{
  seed(db,'tp_recent',15);seed(db,'tp_cold',45);seed(db,'tp_open',45);
  db.prepare("UPDATE topic SET activation=.01,importance=80 WHERE id='tp_cold'").run();
  db.prepare("UPDATE topic SET activity_state='open',importance=80 WHERE id='tp_open'").run();
  runSceneMaintenance({db,now,force:true,elapsedDays:100});
  assert.notEqual(db.prepare("SELECT life_state FROM topic WHERE id='tp_recent'").get().life_state,'cold');
  assert.equal(db.prepare("SELECT life_state FROM topic WHERE id='tp_cold'").get().life_state,'cold');
  assert.notEqual(db.prepare("SELECT life_state FROM topic WHERE id='tp_open'").get().life_state,'cold');
}));
