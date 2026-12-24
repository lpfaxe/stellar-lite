import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync,backup} from 'node:sqlite';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {openDb,closeDb,search,append,appendMediaCaption,insertTopic} from '../core/memory/memory-db.js';
import {archiveSearch,archiveBounds,explicitArchiveRequest} from '../core/memory/memory-access.js';
const ddl=fs.readFileSync(new URL('../core/memory/memory-db-schema.sql',import.meta.url),'utf8');
const NOW=Date.now(),O='123456',P='222222',CK='private:'+O;
test('old v9 snapshot restores intact, v10 upgrade preserves original and never forges source',async()=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'memory-integrity-old-'));
 const file=path.join(dir,'legacy.db'),snap=path.join(dir,'snapshot.db'),restore=path.join(dir,'restore.db');
 let migrated=null;
 try{
  const old=new DatabaseSync(file);old.exec(ddl);
  const newCols={cache_msg:['source_message_id','source_role','fact_text','attachment_ids','media_caption'],topic_msg:['source_cache_id','source_message_id','source_role','fact_text','attachment_ids','media_caption'],memory_claim_evidence:['source_message_id','speaker_id','message_at','source_role','cache_msg_id'],topic:['activity_state'],memory_scene:['activity_state']};
  for(const [tbl,cols] of Object.entries(newCols))for(const col of cols)old.exec('ALTER TABLE '+tbl+' DROP COLUMN '+col);
  const text='前缀'.repeat(2500)+'珊瑚天平';
  old.prepare("INSERT INTO topic(id,owner_id,conversation_key,day_key,title,started_at,ended_at,created_at) VALUES('tp_legacy',?,?,?,'旧话题',?,?,?)").run(O,CK,'2026-09-20',NOW-95*864e5,NOW-95*864e5,NOW-95*864e5);
  old.prepare("INSERT INTO topic_msg(topic_id,seq,role,speaker_id,text,at) VALUES('tp_legacy',1,'user',?,?,?)").run(O,text,NOW-95*864e5);
  old.prepare("INSERT INTO search_doc(ref_type,ref_id,owner_id,body,bigrams,at) VALUES('topic','tp_legacy',?,?,?,?)").run(O,text.slice(0,4000),'',NOW-95*864e5);
  old.prepare("INSERT INTO fact(owner_id,kind,label,text,day_key,source,at,updated_at) VALUES(?,'note','旧记录','不可伪造证据','2026-09-20','auto',?,?)").run(O,NOW-95*864e5,NOW-95*864e5);
  await backup(old,snap);old.close();fs.copyFileSync(snap,restore);
  const restored=new DatabaseSync(restore,{readOnly:true});assert.equal(restored.prepare('PRAGMA integrity_check').get().integrity_check,'ok');assert.equal(restored.prepare('SELECT text FROM topic_msg').get().text,text);restored.close();
  migrated=openDb({file});assert.equal(migrated.prepare('PRAGMA integrity_check').get().integrity_check,'ok');
  assert.equal(migrated.prepare('SELECT text FROM topic_msg').get().text,text);
  assert.equal(migrated.prepare('SELECT source_message_id FROM topic_msg').get().source_message_id,'');
  assert.equal(migrated.prepare('SELECT evidence_id FROM memory_claim_revision').get().evidence_id,0);
  assert.ok(migrated.prepare("SELECT COUNT(*) n FROM search_doc WHERE ref_id='tp_legacy'").get().n>1);
  assert.equal(search({db:migrated,ownerId:O,q:'珊瑚天平'}).length,0);
  const day=new Date(NOW-95*864e5).toISOString().slice(0,10);
  const page=archiveSearch(migrated,{ownerId:O,conversationKey:CK,from:new Date(NOW-100*864e5).toISOString().slice(0,10),to:new Date(NOW-90*864e5).toISOString().slice(0,10),query:'珊瑚天平',timezone:'UTC'});
  assert.ok(page.items.some(x=>x.text.includes('珊瑚天平')&&x.legacyUnlinked));
  const docs=migrated.prepare("SELECT COUNT(*) n FROM search_doc WHERE ref_id='tp_legacy'").get().n;closeDb({file});migrated=openDb({file});assert.equal(migrated.prepare("SELECT COUNT(*) n FROM search_doc WHERE ref_id='tp_legacy'").get().n,docs);
 }finally{if(migrated)closeDb({file});fs.rmSync(dir,{recursive:true,force:true});}
});
test('media provenance updates exactly the bound source after segmentation, original bytes stay unchanged',()=>{
 const db=new DatabaseSync(':memory:');db.exec(ddl);
 try{
  const A=append({db,conversationKey:'group:888888',speakerId:O,messageId:'A',roleKey:'r',attachmentIds:['qq:'+O+':A:image:0'],role:'user',text:'[图片] A',at:NOW});
  const A2=append({db,conversationKey:'group:888888',speakerId:O,messageId:'A',roleKey:'r',attachmentIds:['qq:'+O+':A:image:0'],role:'user',text:'重复',at:NOW});
  assert.equal(A.id,A2.id);
  const sameIdOther=append({db,conversationKey:'group:888888',speakerId:P,messageId:'A',roleKey:'r',attachmentIds:['qq:'+P+':A:image:0'],role:'user',text:'另一发言者',at:NOW});assert.notEqual(A.id,sameIdOther.id);
  const reply=append({db,conversationKey:'group:888888',speakerId:'000000',role:'self',text:'响应',at:NOW});
  const rows=db.prepare("SELECT * FROM cache_msg WHERE id<>? ORDER BY id").all(sameIdOther.id);
  insertTopic({db,topic:{id:'tp_a',ownerId:'group:888888',conversationKey:'group:888888',title:'图A'},rows});
  const B=append({db,conversationKey:'group:888888',speakerId:P,messageId:'B',roleKey:'r',attachmentIds:['qq:'+P+':B:image:0'],role:'user',text:'[图片] B',at:NOW+1});
  assert.equal(appendMediaCaption({db,conversationKey:'group:888888',messageId:'A',speakerId:O,sourceRole:'r',attachmentIds:['qq:'+O+':A:image:0'],caption:'A合成量规'}).ok,true);
  assert.equal(db.prepare('SELECT text FROM cache_msg WHERE id=?').get(A.id).text,'[图片] A');
  assert.equal(db.prepare('SELECT media_caption FROM cache_msg WHERE id=?').get(B.id).media_caption,'');
  assert.equal(db.prepare('SELECT media_caption FROM topic_msg WHERE source_cache_id=?').get(A.id).media_caption,'A合成量规');
  assert.equal(appendMediaCaption({db,conversationKey:'group:888888',messageId:'A',speakerId:P,sourceRole:'r',attachmentIds:['qq:'+O+':A:image:0'],caption:'错人'}).ok,false);
 }finally{db.close();}
});
test('archive date zone is exact and passive word history not authorization',()=>{
 const range=archiveBounds('2026-12-24','2026-12-24','Asia/Shanghai');
 assert.equal(range.start,Date.parse('2026-12-24T00:00:00+08:00'));assert.equal(range.end-range.start,86400000);
 assert.equal(explicitArchiveRequest('历史课学什么'),false);
 assert.equal(explicitArchiveRequest('请翻一下三个月前我们的聊天'),true);
});

test('old or explicitly archived turn never replays in next ordinary model context',async()=>{
 const {hotSessionView}=await import('../core/memory/memory-access.js');
 assert.equal(typeof hotSessionView,'function');
 const state={summary:'不能主动输入的旧摘要',summaryFromAt:NOW-40*864e5,messages:[{role:'user',at:NOW-40*864e5,eventText:'旧原话',content:'旧原话'},{role:'assistant',content:'旧答复'},{role:'user',at:NOW-864e5,historyScope:'archive',eventText:'查档',content:'查档'},{role:'tool',content:'真正冷档正文'},{role:'assistant',content:'历史答复'},{role:'user',at:NOW-3600000,eventText:'当前消息',content:'当前消息'},{role:'assistant',content:'当前答复'}]};
 const original=JSON.stringify(state),view=hotSessionView(state,NOW);
 assert.deepEqual(view.messages.map(m=>m.content),['当前消息','当前答复']);assert.equal(view.summary,'');assert.equal(JSON.stringify(state),original);
});

test('QQ images entry carries verified one-image source; fallback/multi-source cannot claim a source',async()=>{
 const {handleQqMediaAction}=await import('../tools/qq/media-actions.js');
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'memory-image-source-'));
 try{
  const img=path.join(dir,'fixture.png');fs.writeFileSync(img,Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a8s0AAAAASUVORK5CYII=','base64'));
  const key='group:888888',cfg={characterId:'fixture'},message={messageId:'mid1',userId:O,isSelf:false,images:[img]};
  const ctx={conversationKey:key};
  const deps={key,st:{recentMessages:[message]},cfg,paths:{mediaDir:dir,filesDir:dir},getConfig:()=>cfg,onebot:{getMsg:async()=>null}};
  const seen=await handleQqMediaAction('images',{messageId:'mid1'},ctx,deps);
  assert.equal(seen.visionAttached,1);
  assert.deepEqual(seen.__visionImages[0].memorySource,{conversationKey:key,messageId:'mid1',speakerId:O,sourceRole:'fixture',attachmentIds:['qq:'+O+':mid1:image:0']});
  const multi=await handleQqMediaAction('images',{messageId:'mid1'},ctx,{...deps,st:{recentMessages:[{...message,images:[img,img]}]}});
  assert.equal(multi.__visionImages?.some(v=>v.memorySource),false);
 }finally{fs.rmSync(dir,{recursive:true,force:true});}
});
test('cold public-view summaries accessible only to explicit owner by zone and time',async()=>{
 const {archiveZone}=await import('../core/memory/memory-access.js');
 const db=new DatabaseSync(':memory:');db.exec(ddl);
 try{
  const stmt=db.prepare("INSERT INTO zone_note(zone,day_key,text,source,at) VALUES('bili','2026-09-20','合成旧见闻','tool',?)");
  stmt.run(Date.parse('2026-09-20T10:00:00Z'));
  const {MemoryService}=await import('../core/memory/service.js');const {createMemoryTool}=await import('../tools/memory/index.js');const svc=Object.create(MemoryService.prototype);svc.db=()=>db;
  const t=createMemoryTool({memoryService:svc,getConfig:()=>({ownerQQ:O})}),args={action:'archive_search',source:'bili',from:'2026-09-20',to:'2026-09-20',timezone:'UTC',query:'合成'};
  assert.equal((await t(args,{isOwner:true,conversationKey:CK})).ok,false);
  assert.equal((await t(args,{isOwner:false,conversationKey:'private:'+P,requestMessageId:'peer',archiveRequest:'请回顾2026年9月20日B站旧见闻'})).ok,false);
  const r=await t(args,{isOwner:true,conversationKey:CK,requestMessageId:'owner',archiveRequest:'请回顾2026年9月20日B站旧见闻'});
  assert.equal(r.items.length,1);assert.equal(r.items[0].isRawMedia,false);
 }finally{db.close();}
});

test('a group-normal scene summary does not cross to a nonparticipant',async()=>{
 const {upsertScene,ensureSubjectForOwner}=await import('../core/memory/memory-db.js');
 const {MemoryService}=await import('../core/memory/service.js');const {createMemoryTool}=await import('../tools/memory/index.js');
 const db=new DatabaseSync(':memory:');db.exec(ddl);
 try{
  const ck='group:888888',subject=ensureSubjectForOwner(ck,{db});
  insertTopic({db,topic:{id:'tp_group_normal',ownerId:ck,conversationKey:ck,title:'特定群内容'},rows:[{id:1,role:'user',speaker_id:O,text:'群内合成内容',at:NOW},{id:2,role:'self',text:'回应',at:NOW}]});
  const sc=upsertScene({db,regionId:subject.region_id,subjectId:subject.id,title:'群内情景',summary:'GROUP_FIXTURE_ONLY',privacy:'normal',sources:['tp_group_normal']});
  assert.equal(sc.ok,true);
  const svc=Object.create(MemoryService.prototype);svc.db=()=>db;const t=createMemoryTool({memoryService:svc,getConfig:()=>({ownerQQ:O})});
  assert.equal((await t({action:'read_scene',id:sc.id},{isOwner:false,conversationKey:'private:'+P})).found,false);
  assert.ok((await t({action:'read_scene',id:sc.id},{isOwner:false,conversationKey:ck})).found);
 }finally{db.close();}
});
