import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { append,insertTopic, readTopic, formatTopicForModel, search, appendMediaCaption, ensureSubjectForOwner, upsertScene, upsertSceneEdge, upsertFact } from '../core/memory/memory-db.js';
import { ensureReview, usableFacts } from '../core/memory/truth.js';
import { runSplit } from '../core/memory/memory-worker.js';
import { extractTimeWindow, dualTrackRetrieve } from '../core/memory/retrieval-v2.js';
import { MemoryService } from '../core/memory/service.js';
import { createMemoryTool } from '../tools/memory/index.js';
import { saveClaim } from '../core/memory/memory-claims.js';
const DAY=86400000, NOW=Date.parse('2026-12-24T12:00:00+08:00'), O='123456', P='222222', CK='private:'+O;
const make=()=>{const db=new DatabaseSync(':memory:');db.exec(readFileSync(new URL('../core/memory/memory-db-schema.sql',import.meta.url),'utf8'));ensureReview(db);return db;};
function fixture(db,{id='tp_fixture',at=NOW,text='珊瑚天平',who=O,ck='private:'+who,rows}={}) {
 return insertTopic({db,topic:{id,ownerId:who,conversationKey:ck,title:'合成话题',startedAt:at,endedAt:at},rows:rows||[{id:1,role:'user',speaker_id:who,text,at},{id:2,role:'self',text:'合成响应',at}]});
}
function service(db){const s=Object.create(MemoryService.prototype);s.db=()=>db;s.cfg={ownerQQ:O,characterId:'fixture'};s.sceneCache=new Map();s.turnRecalled=new Map();return s;}
test('31-95 day passive history not ordinarily retrieved, 29 days still eligible',()=>{const db=make();try{
 for(const d of [29,31,95])fixture(db,{id:'tp_'+d,at:NOW-d*DAY,text:'珊瑚天平'});
 const ids=dualTrackRetrieve({db,ownerId:O,ownerQQ:O,audience:'owner',query:'珊瑚天平',now:NOW,scenePayload:{scenes:[],edges:[]}}).topics.map(t=>t.id);
 assert.deepEqual(ids,['tp_29']);
}finally{db.close()}});
test('absolute dates and explicit relative windows are exact',()=>{
 assert.equal(extractTimeWindow('2025年12月5日',NOW).startDay,'2025-12-05');
 assert.equal(extractTimeWindow('14天前',NOW).startDay,'2026-12-10');
 assert.equal(extractTimeWindow('21天前',NOW).startDay,'2026-12-03');
 assert.equal(extractTimeWindow('30天前',NOW).startDay,'2026-11-24');
 assert.equal(extractTimeWindow('90天前',NOW).startDay,'2026-09-25');
 assert.deepEqual([extractTimeWindow('2026-10-05 到 2026-11-03',NOW).startDay,extractTimeWindow('2026-10-05 到 2026-11-03',NOW).endDay],['2026-10-05','2026-11-03']);
});
test('known long topic with few messages shows matched evidence first',()=>{const db=make();try{
 fixture(db,{rows:[{id:1,role:'user',speaker_id:O,text:'前缀'.repeat(1000),at:NOW},{id:2,role:'self',text:'很长的回应'.repeat(300),at:NOW},{id:3,role:'user',speaker_id:O,text:'目标记忆是珊瑚天平',at:NOW}]});
 const data=readTopic('tp_fixture',{db,query:'珊瑚天平',maxChars:600});
 assert.match(formatTopicForModel(data,{maxChars:600}),/目标记忆是珊瑚天平/);
}finally{db.close()}});
test('full text search indexes tail past 4000 chars',()=>{const db=make();try{
 fixture(db,{text:'前缀'.repeat(2300)+'尾部独有珊瑚天平'});
 assert.ok(search({db,ownerId:O,scope:'current',q:'珊瑚天平'}).some(r=>r.ref_id==='tp_fixture'));
}finally{db.close()}});
test('failed topic indexing leaves source pending; retry builds exactly one topic+index',()=>{const db=make();try{
 const st=db.prepare("insert into cache_msg(id,conversation_key,owner_id,role,text,at,day_key) values(1,?,?,'user','紫铜温度计',?,'2026-12-24'),(2,?,?,'self','测试回应',?,'2026-12-24')");
 st.run(CK,O,NOW,CK,O,NOW);
 db.exec("CREATE TRIGGER synthetic_index_failure BEFORE INSERT ON search_doc WHEN NEW.ref_type='topic' BEGIN SELECT RAISE(ABORT,'synthetic outage'); END");
 assert.ok(runSplit({db,now:NOW}).errors.length);
 assert.equal(db.prepare("SELECT COUNT(*) n FROM cache_msg WHERE process_state='new'").get().n,2);
 assert.equal(db.prepare("SELECT COUNT(*) n FROM topic").get().n,0);
 db.exec('DROP TRIGGER synthetic_index_failure');assert.equal(runSplit({db,now:NOW}).topics.length,1);
 assert.equal(db.prepare("SELECT COUNT(*) n FROM topic").get().n,1);
 assert.ok(db.prepare("SELECT COUNT(*) n FROM search_doc WHERE ref_type='topic'").get().n>=1);
}finally{db.close()}});
test('cold archive may only be opened by host-bound explicit retrieval request and pages preserve scope',async()=>{const db=make();try{
 fixture(db,{id:'tp_old1',at:NOW-95*DAY,text:'珊瑚天平一号'});
 fixture(db,{id:'tp_old2',at:NOW-94*DAY,text:'珊瑚天平二号'});
 fixture(db,{id:'tp_other',at:NOW-95*DAY,text:'他人的原话',who:P});
 const t=createMemoryTool({memoryService:service(db),getConfig:()=>({ownerQQ:O,characterId:'fixture'})});const ctx={isOwner:true,conversationKey:CK,requestMessageId:'fixture-msg'};
 const no=await t({action:'archive_search',from:'2026-09-01',to:'2026-10-01',query:'珊瑚天平'},ctx);
 assert.equal(no.ok,false);
 const yes={...ctx,archiveRequest:'请回顾九月份聊过的珊瑚天平'};
 const page=await t({action:'archive_search',from:'2026-09-01',to:'2026-10-01',query:'珊瑚天平',limit:1,timezone:'Asia/Shanghai'},yes);
 assert.ok(page.ok);assert.equal(page.items.length,1);assert.ok(page.nextCursor);
 const next=await t({action:'archive_search',from:'2026-09-01',to:'2026-10-01',query:'珊瑚天平',limit:1,cursor:page.nextCursor,timezone:'Asia/Shanghai'},yes);
 assert.notEqual(page.items[0].topicId,next.items[0].topicId);
 assert.equal((await t({action:'read_topic',topicId:'tp_old1'},ctx)).found,false);
}finally{db.close()}});
test('invalid old candidates cannot occupy all valid fact result slots',()=>{const db=make();try{
 const base={db,ownerId:O,kind:'note',relation:'new',privacy:'normal',requireEvidence:false};
 const direct='精确样件数据:珊瑚天平宽度18mm';
 const stored=append({db,conversationKey:CK,speakerId:O,role:'user',text:direct,factText:direct,messageId:'e-1',roleKey:'fixture',at:NOW});
 const valid=saveClaim({...base,actor:'owner',source:'owner_claim',label:'精确样件数据',text:'珊瑚天平宽度18mm',weight:2,evidenceText:direct,sourceExcerpt:direct,requestId:'e-1',roleKey:'fixture',conversationKey:CK,sessionKey:'owner:private',eventType:'owner_direct',speakerId:O,messageAt:NOW,cacheMsgId:stored.id});
 assert.equal(valid.ok,true);
 for(let i=0;i<8;i++){const migrated=saveClaim({...base,actor:'manual',source:'consolidate',label:'旧草稿'+i,text:'珊瑚天平宽度'+(99+i)+'mm',weight:5});assert.equal(migrated.ok,true);}
 const hits=service(db).search({ownerId:O,q:'珊瑚天平宽度',scope:'owner',ownerQQ:O,limit:6}).facts;
 assert.ok(hits.some(x=>x.text==='珊瑚天平宽度18mm'));
}finally{db.close()}});
test('denied scene read never mutates usage; private edge/quotes never become public',async()=>{const db=make();try{
 const sub=ensureSubjectForOwner(O,{db}),group=ensureSubjectForOwner('group:888888',{db});
 fixture(db,{id:'tp_private',text:'模拟私聊秘密 ZZZPRIVATE999'});
 const sec=upsertScene({db,subjectId:sub.id,regionId:'region_01',title:'私聊情景',privacy:'private',summary:'私聊秘密',sources:['tp_private']});
 const pub=upsertScene({db,subjectId:group.id,regionId:'region_01',title:'公开情景',privacy:'normal',summary:'公开'});
 // Simulate legacy inconsistent links that a forward migration must fail closed on.
 db.prepare("INSERT INTO memory_scene_quote(scene_id,topic_id,seq,role,speaker,text,score,created_at) VALUES (?,?,1,'user','合成','ZZZPRIVATE999',1,?)").run(pub.id,'tp_private',NOW);
 db.prepare("INSERT INTO memory_scene_edge(id,from_scene_id,to_scene_id,kind,note,created_at,updated_at) VALUES ('edge',?,?,'same_cue','ZZZEDGE999',?,?)").run(pub.id,sec.id,NOW,NOW);
 const t=createMemoryTool({memoryService:service(db),getConfig:()=>({ownerQQ:O})});const ctx={isOwner:false,conversationKey:'private:'+P};
 const result=await t({action:'read_scene',id:pub.id},ctx);assert.doesNotMatch(JSON.stringify(result),/ZZZPRIVATE999|ZZZEDGE999/);
 const before=db.prepare('SELECT hit_count FROM memory_scene WHERE id=?').get(sec.id).hit_count;
 try {await t({action:'read_scene',id:sec.id},ctx)}catch{}
 assert.equal(db.prepare('SELECT hit_count FROM memory_scene WHERE id=?').get(sec.id).hit_count,before);
}finally{db.close()}});
test('late vision must not annotate latest unrelated image',()=>{const db=make();try{
 const ck='group:888888';const ins=db.prepare("insert into cache_msg(id,conversation_key,owner_id,speaker_id,role,kind,text,at,day_key) values(?,?,?,?,?,?,?,?,?)");
 ins.run(1,ck,ck,O,'user','image','[图片] A',NOW-30000,'2026-12-24');ins.run(2,ck,ck,'000000','self','text','响应',NOW-20000,'2026-12-24');
 const rows=db.prepare('select id,speaker_id,role,text,at from cache_msg order by id').all();fixture(db,{id:'tp_a',who:ck,ck,rows});
 ins.run(3,ck,ck,P,'user','image','[图片] B',NOW-1000,'2026-12-24');
 appendMediaCaption({db,conversationKey:ck,caption:'A的合成海蓝量规',now:NOW});
 assert.equal(db.prepare("select instr(text,'合成海蓝量规') n from cache_msg where id=3").get().n,0);
}finally{db.close()}});
