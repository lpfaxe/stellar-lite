import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import {extractFacts} from '../core/memory/memory-facts.js';
import {saveClaim,matchesRetired,suppressInvalidatedRecall} from '../core/memory/memory-claims.js';
import {validity,ensureReview,usableFacts,detectContinuityDirective} from '../core/memory/truth.js';
import {bindOwnerEvidence,trustedOwnerSource,directRawText} from '../core/brain/owner-evidence.js';

const role='vela',owner='111111111',other='222222222',clock=Date.UTC(2026,11,24,13);
const dbFixture=fn=>{const db=new DatabaseSync(':memory:');try{db.exec(fs.readFileSync(new URL('../core/memory/memory-db-schema.sql',import.meta.url),'utf8'));ensureReview(db);return fn(db)}finally{db.close()}};

test('hypotheses, quoted/third-party speech and impossible dates never become personal facts',()=>{
 for(const raw of ['如果我生日是1月20日','他说我喜欢咖啡','“我喜欢咖啡”只是举例','我生日是2月30日','我的生日是2025年2月29日','我不确定，我生日是1月20日','我对花生过敏吗？','我可能喜欢咖啡','小明说，我喜欢咖啡','我喜欢咖啡但现在不喜欢了','我喜欢咖啡，不过现在不喜欢了']){
  assert.deepEqual(extractFacts(raw),[],raw);
 }
 assert.equal(extractFacts('我生日是2月29日')[0]?.kind,'birthday');
 assert.equal(extractFacts('我喜欢咖啡')[0]?.kind,'like');
 const aNeg=extractFacts('我对花生不过敏');assert.ok(!aNeg.some(x=>x.kind==='allergy'&&!x.text.includes('不过敏')));
 const neg=extractFacts('我不喜欢咖啡');assert.ok(neg.some(x=>x.kind==='dislike'));assert.ok(!neg.some(x=>x.kind==='like'));
});

test('retired value cannot suppress a different slot, subject, or occurrence without exact evidence binding',()=>{
 const old=[{ownerId:owner,slotKey:'claim:note:文件容量',kind:'note',label:'文件容量',norm:'256 mb',text:'256 MB',requestId:'m1',roleKey:role,conversationKey:'private:'+owner}];
 assert.equal(matchesRetired('另一个人的内存是256 MB',old),false);
 assert.equal(matchesRetired('256 MB',old,{...old[0]}),true);
 assert.equal(matchesRetired('256 MB',old,{...old[0],requestId:'new-affirmation'}),false);
 assert.equal(matchesRetired('256 MB',old,{...old[0],slotKey:'claim:note:其他',kind:undefined,label:undefined}),false);
 assert.equal(suppressInvalidatedRecall('A 的设备是 256 MB\n当前文件容量已经更正为128 MB',old),'A 的设备是 256 MB\n当前文件容量已经更正为128 MB');
});

test('incomplete durable todo does not disappear simply because its text includes relative time',()=>{
 assert.equal(validity({kind:'note',label:'待办:校验样件',text:'明天校验尺寸',claim_status:'active',updated_at:clock-20*86400000},clock),'current');
});

test('owner claim without genuine raw source id, speaker, message time and scope fails closed',()=>dbFixture(db=>{
 const r=saveClaim({db,ownerId:owner,kind:'note',label:'设备',text:'OLD_FRAGMENT',source:'owner_claim',actor:'owner',evidenceText:'OLD_FRAGMENT'});
 assert.equal(r.ok,false);
 assert.equal(db.prepare('SELECT count(*) n FROM fact').get().n,0);
}));

test('host direct owner provenance carries real message id, speaker, role, conversation and message timestamp',()=>{
 const cfg={ownerQQ:owner,characterId:role};
 const msg={userId:owner,key:'private:'+owner,messageId:'native-44',ownerRawText:'我的文件容量是128 MB'};
 const capability=bindOwnerEvidence(cfg,msg,clock);
 assert.ok(capability);
 const task={isOwner:true,trusted:true,ownerChat:true,audience:'owner',sessionKey:'owner:private',conversationKey:msg.key,category:'qq',peerId:owner,requestMessageId:msg.messageId,eventType:'qq:private-message',ownerEvidence:capability};
 const actual=trustedOwnerSource(cfg,task);
 assert.equal(actual.messageId,msg.messageId);assert.equal(actual.speakerId,owner);assert.equal(actual.messageAt,clock);
 assert.equal(actual.roleKey,role);assert.equal(actual.conversationKey,msg.key);
 assert.equal(trustedOwnerSource(cfg,{...task,requestMessageId:'native-45'}),null);
 assert.equal(directRawText([{type:'text',data:{text:'我喜欢咖啡'}},{type:'reply',data:{id:'m'}}]),'');
});

function putSource(db,id,text,{speaker=owner,conv='private:'+speaker,at=clock,sourceRole=role,attachments=[],raw=text}={}){
 return Number(db.prepare("INSERT INTO cache_msg(conversation_key,owner_id,speaker_id,role,kind,text,source_message_id,source_role,fact_text,attachment_ids,at,day_key) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)").run(conv,conv.startsWith('group:')?conv:speaker,speaker,'user','text',raw,id,sourceRole,text,JSON.stringify(attachments),at,'2026-12-24').lastInsertRowid);
}
function sourced(db,id,text,{speaker=owner,conv='private:'+speaker,at=clock,sourceRole=role,...more}={}){
 const cacheMsgId=putSource(db,id,text,{speaker,conv,at,sourceRole,...more});
 return {db,ownerId:speaker,speakerId:speaker,roleKey:sourceRole,requestId:id,messageAt:at,cacheMsgId,conversationKey:conv,sessionKey:conv.startsWith('group:')?conv:'owner:private',eventType:conv.startsWith('group:')?'qq:group-message':'qq:private-message',sourceExcerpt:text,evidenceText:text,source:'owner_claim',actor:'speaker',requireEvidence:true,now:at};
}

test('real persisted original binds complete positive/negative claim, rejecting fragment, wrong author, id and unsupported value',()=>dbFixture(db=>{
 const ev=sourced(db,'msg-1','我的文件容量是128 MB');
 const c={kind:'note',label:'文件容量',text:'128 MB',relation:'new',...ev};
 for(const patch of [{requestId:'fake-id'},{speakerId:other},{ownerId:other},{messageAt:clock+1},{roleKey:'cetus'},{evidenceText:'128 MB'},{text:'128'}]){
  assert.equal(saveClaim({...c,...patch}).ok,false,JSON.stringify(patch));
 }
 assert.equal(db.prepare('SELECT count(*) n FROM fact').get().n,0);
 const ok=saveClaim(c);assert.equal(ok.ok,true,JSON.stringify(ok));
 const row=db.prepare('SELECT source_message_id,speaker_id,message_at,source_role,cache_msg_id,message_excerpt FROM memory_claim_evidence WHERE id=?').get(ok.evidenceId);
 assert.deepEqual({...row},{source_message_id:'msg-1',speaker_id:owner,message_at:clock,source_role:role,cache_msg_id:ev.cacheMsgId,message_excerpt:'我的文件容量是128 MB'});
 const invalidChinese=sourced(db,'msg-invalid-date','我的生日是二月三十日');
 assert.equal(saveClaim({...invalidChinese,kind:'note',label:'生日',text:'二月三十日'}).ok,false);
 const invalidShort=sourced(db,'msg-invalid-short-date','我的生日是2/30');
 assert.equal(saveClaim({...invalidShort,kind:'note',label:'生日',text:'2/30'}).ok,false);
 const neg=sourced(db,'msg-2','我不喜欢咖啡');
 assert.equal(saveClaim({...neg,kind:'like',label:'喜欢:咖啡',text:'喜欢咖啡'}).ok,false);
 assert.equal(saveClaim({...neg,kind:'dislike',label:'不喜欢:咖啡',text:'不喜欢咖啡'}).ok,true);
 const g=sourced(db,'same-native-id','我喜欢茶',{speaker:other,conv:'group:333333333'});
 assert.equal(saveClaim({...g,ownerId:owner,kind:'like',label:'喜欢:茶',text:'喜欢茶'}).ok,false);
 assert.equal(saveClaim({...g,kind:'like',label:'喜欢:茶',text:'喜欢茶'}).ok,true);
 const media=sourced(db,'msg-file','我喜欢咖啡',{attachments:['qq:'+owner+':msg-file:file:0']});
 assert.equal(saveClaim({...media,kind:'like',label:'喜欢:咖啡',text:'喜欢咖啡'}).ok,false);
}));

test('a legacy unverified same-slot row can be genuinely reaffirmed without rewriting its old revision',()=>dbFixture(db=>{
 const legacy=saveClaim({db,ownerId:owner,actor:'manual',source:'manual',requireEvidence:false,kind:'note',label:'文件容量',text:'128 MB'});
 assert.equal(legacy.ok,true);
 assert.equal(usableFacts(db.prepare('SELECT * FROM fact').all(),db,owner,clock).length,0);
 const ev=sourced(db,'reaffirm-1','我的文件容量是128 MB');
 const next=saveClaim({...ev,kind:'note',label:'文件容量',text:'128 MB'});
 assert.equal(next.ok,true,JSON.stringify(next));
 assert.ok(next.revision>legacy.revision);
 const old=db.prepare('SELECT evidence_id,value_text FROM memory_claim_revision WHERE claim_id=? AND revision_no=1').get(legacy.factId);
 assert.equal(old.evidence_id,0);assert.equal(old.value_text,'128 MB');
 assert.equal(usableFacts(db.prepare('SELECT * FROM fact').all(),db,owner,clock).length,1);
}));

test('completed durable task no longer active, same named new task creates a fresh version after direct owner statement',()=>dbFixture(db=>{
 const old=sourced(db,'task-1','记住待办:校验样件=明天核对尺寸');
 const a=detectContinuityDirective(db,{...old,owner,text:old.sourceExcerpt});assert.equal(a?.ok,true,JSON.stringify(a));
 const done=sourced(db,'task-2','已完成待办:校验样件',{at:clock+1});
 const b=detectContinuityDirective(db,{...done,owner,text:done.sourceExcerpt});assert.equal(b?.ok,true,JSON.stringify(b));
 assert.equal(usableFacts(db.prepare("SELECT * FROM fact WHERE claim_status='active'").all(),db,owner,clock+20*86400000).length,0);
 const newer=sourced(db,'task-3','记住待办:校验样件=下周复核尺寸',{at:clock+2});
 const c=detectContinuityDirective(db,{...newer,owner,text:newer.sourceExcerpt});assert.equal(c?.ok,true,JSON.stringify(c));assert.ok(c.revision>b.revision);
 const active=usableFacts(db.prepare("SELECT * FROM fact WHERE claim_status='active'").all(),db,owner,clock+20*86400000);
 assert.equal(active.length,1);assert.equal(active[0].text,'下周复核尺寸');
 assert.ok(db.prepare('SELECT COUNT(*) n FROM memory_claim_revision WHERE claim_id=?').get(c.factId).n>=3);
}));

test('authenticated panel operation provenance is explicit and does not masquerade as another speaker chat',()=>dbFixture(db=>{
 const ev={db,ownerId:other,actor:'manual',source:'manual',kind:'note',label:'文件容量',text:'128 MB',evidenceText:'128 MB',sourceExcerpt:'128 MB',roleKey:role,speakerId:owner,messageAt:clock,requestId:'panel:op-real-1',eventType:'panel:confirm',conversationKey:'panel:'+role,sessionKey:'panel:'+role,panelConfirmed:true};
 const r=saveClaim(ev);assert.equal(r.ok,true,JSON.stringify(r));
 const e=db.prepare('SELECT owner_id,speaker_id,event_type,source_message_id FROM memory_claim_evidence WHERE id=?').get(r.evidenceId);
 assert.deepEqual({...e},{owner_id:other,speaker_id:owner,event_type:'panel:confirm',source_message_id:'panel:op-real-1'});
 assert.equal(usableFacts(db.prepare('SELECT * FROM fact').all(),db,other,clock).length,1);
}));
