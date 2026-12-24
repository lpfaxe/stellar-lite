import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
test('不同本轮材料引用的工具 schema 保持稳定，动态候选不进入归档历史',environment(async dir=>{
 const app=makeApp(dir);try{
  const c=app.getConfig();c.subbrains={enabled:true,doc:true};
  const {bindOwnerEvidence}=await import('../core/brain/owner-evidence.js');
  const {currentDelegateRefs}=await import('./subbrain-test-refs.mjs');
  const seen=[];
  app.llmClient.chat=async req=>{seen.push({schema:JSON.stringify(req.tools),refs:currentDelegateRefs(req)});return plain('离线回复')};
  for(const i of [1,2]){
   const messageId='r'+i,ref='mat:'+String(i).repeat(16),text='帮我读文档'+i;
   await app.agentLoop.run({sessionKey:'owner:private',conversationKey:conv,category:'qq',eventType:'qq:active-mode',audience:'owner',trusted:true,isOwner:true,ownerChat:true,peerId:owner,requestMessageId:messageId,eventSummary:text,queryText:text,ownerEvidence:bindOwnerEvidence(c,{userId:owner,key:conv,messageId,ownerRawText:text}),subbrainOffer:{id:owner,messageId,allowedKinds:['doc'],candidateRefs:[ref],candidateSummary:[{ref,kind:'doc'}],inspectLive:()=>({action:'ok'}),context:()=>null,start:async()=>({accepted:false})}});
  }
  assert.equal(seen.length,2);assert.equal(seen[0].schema,seen[1].schema);
  assert.deepEqual(seen.map(x=>x.refs),[['mat:'+('1'.repeat(16))],['mat:'+('2'.repeat(16))]]);
  const persisted=JSON.stringify(app.sessionStore.load('owner:private'));assert.ok(!persisted.includes('当前轮宿主副脑候选')&&!persisted.includes('mat:'+('1'.repeat(16))));
 }finally{app.stop()}
}));

import {createStellarLiteApp} from '../core/app.js';
import {MemoryService} from '../core/memory/service.js';
import {SessionStore} from '../core/brain/session-store.js';
import {buildEventUserTurn,inspectContextBreakdown} from '../core/brain/context-assembler.js';
import {upsertFact,insertTopic,saveClaim} from '../core/memory/memory-db.js';
import {directFixture,panelFixture} from './memory-evidence-fixtures.mjs';

globalThis.fetch=async()=>{throw Error('OFFLINE TEST: unexpected network')};
const owner='987654321',other='987654322',conv='private:'+owner,role='vela';
const cfg={characterId:role,ownerQQ:owner,context:{memoryIndexMaxChars:900}};
function environment(run){return async()=>{const dir=fs.mkdtempSync(path.join(os.tmpdir(),'sl-perf-audit-'));try{await run(dir)}finally{fs.rmSync(dir,{recursive:true,force:true})}}}
function newMemory(dir,roleId=role){return new MemoryService({dataDir:dir,charactersDir:path.join(dir,'characters'),stateDir:path.join(dir,'state')},{...cfg,characterId:roleId})}
function panelFact(db,{ownerId,text,...rest}){const r=saveClaim({db,...rest,...panelFixture({ownerId,speakerId:owner,roleKey:role,text}),text});assert.ok(r.ok,JSON.stringify(r));return r;}
const frame=(id,segments,who=owner,groupId='')=>JSON.stringify({post_type:'message',message_type:groupId?'group':'private',...(groupId?{group_id:groupId}:{}),self_id:8880002,user_id:who,message_id:id,sender:{nickname:'fixture'},message:segments});
const txt=s=>[{type:'text',data:{text:s}}];
const meta=()=>({model:'offline',attempts:1,usage:{prompt_tokens:100,prompt_cache_hit_tokens:80,completion_tokens:5}});
const plain=s=>({...meta(),message:{role:'assistant',content:s}});
function tc(name,args,id='c1'){return {id,type:'function',function:{name,arguments:JSON.stringify(args)}}}
function calls(...cs){return {...meta(),message:{role:'assistant',content:null,tool_calls:cs}}}
function makeApp(dir){const app=createStellarLiteApp({dataDir:dir}),c=app.getConfig();Object.assign(c,{characterId:role,ownerQQ:owner,qq:{...c.qq,enabled:true,debounceMs:0,allowAllWhenEmpty:true,autoTextHelper:false},snowluma:{enabled:true},subbrains:{enabled:false},work:{...c.work,delegation:{enabled:false}}});app.memoryService.syncConfig(c);app.onebot.sendPrivateMsg=async()=>({message_id:'offline-receipt'});app.onebot.sendGroupMsg=async()=>({message_id:'offline-group'});app.onebot.getMsg=async()=>({message:txt('转述内容')});return app}
test('真实 QQ WS 默认/活跃入站，保存和自动更正均绑定当前原话',environment(async dir=>{
 const app=makeApp(dir);let n=0;
 try{
  app.llmClient.chat=async ({messages})=>{
   const last=messages.at(-1);
   if(last.role==='tool') return plain('离线回执');
   n++;
   if(n===1) return calls(tc('memory',{action:'claim_save',kind:'note',label:'设计决定',text:'ALPHA_BLUE',evidence:'我的设计决定是ALPHA_BLUE',relation:'new'}));
   return plain('收到');
  };
  await app.qqWs._handleFrame(frame('e1',txt('我的设计决定是ALPHA_BLUE')));
  const f=app.memoryService.listFacts({ownerId:owner}).find(f=>f.label==='设计决定');
  assert.equal(f?.text,'ALPHA_BLUE');
  app.socialStore.setWakeConfig(conv,{mode:'active',infinite:true});
  await app.qqWs._handleFrame(frame('e2',txt('设计决定改成BETA_GREEN')));
  assert.equal(app.memoryService.listFacts({ownerId:owner}).find(f=>f.label==='设计决定').text,'BETA_GREEN');
  const h=app.memoryService.claimHistory({ownerId:owner,claimId:f.id});
  assert.ok(h.revisions.some(r=>r.sourceMessageId==='e2'&&r.speakerId===owner&&r.sourceRole===role));
  await app.qqWs._handleFrame(frame('e3',[{type:'forward',data:{id:'fake-forward'}},...txt('设计决定改成GAMMA_RED')]));
  assert.equal(app.memoryService.listFacts({ownerId:owner}).find(f=>f.label==='设计决定').text,'BETA_GREEN');
 }finally{app.stop()}
}));
test('事实默认按主体，跨主体 private/secret 不入自动索引和显式跨人查找',environment(async dir=>{
 const m=newMemory(dir);try{
  for(const [subject,privacy,val] of [[owner,'private','PREFERENCE_OWN'],[other,'secret','PREFERENCE_WRONG'],[other,'normal','PREFERENCE_PUBLIC']])
    panelFact(m.db(),{ownerId:subject,kind:'like',label:privacy==='normal'?'选择公开':'选择',text:'我的偏好 '+val,privacy});
  for(let i=0;i<5;i++)panelFact(m.db(),{ownerId:owner,kind:'note',label:'背景'+i,text:'其他背景'+i,privacy:'normal'});
  const index=m.buildLightIndex({conversationKey:conv,queryText:'我的偏好 PREFERENCE_WRONG',audience:'owner',maxChars:900});
  assert.ok(index.includes('PREFERENCE_OWN'));assert.ok(!index.includes('PREFERENCE_WRONG')&&!index.includes('PREFERENCE_PUBLIC'));
  const cross=m.search({q:'PREFERENCE_WRONG',ownerId:other,scope:'owner',ownerQQ:owner,limit:6});
  assert.ok(!JSON.stringify(cross).includes('PREFERENCE_WRONG'));
  const allowed=m.search({q:'PREFERENCE_PUBLIC',ownerId:other,scope:'owner',ownerQQ:owner,limit:6});
  assert.ok(allowed.facts.some(f=>f.ownerId===other&&f.text.includes('PREFERENCE_PUBLIC')));
 }finally{m.close()}
}));
test('预览不产生折叠或检索记账；只有真实历史完整锚点允许折叠，裁剪后恢复',environment(async dir=>{
 const m=newMemory(dir);try{
  panelFact(m.db(),{ownerId:owner,kind:'like',label:'颜色',text:'喜欢 SYNTHETIC_COLOR',privacy:'private'});
  const base={cfg,memoryService:m,conversationKey:conv,sessionKey:'owner:private',audience:'owner',queryText:'SYNTHETIC_COLOR' };
  let a=buildEventUserTurn({...base,observeMemory:false});
  let b=buildEventUserTurn({...base,observeMemory:false});
  assert.ok(a.userText.includes('SYNTHETIC_COLOR')&&b.userText.includes('SYNTHETIC_COLOR'));
  const history=[{role:'user',eventText:'SYNTHETIC_COLOR',content:a.userText}];
  b=buildEventUserTurn({...base,historyMessages:history,observeMemory:false});
  assert.ok(b.userText.includes('同本会话前文'));
  const c=buildEventUserTurn({...base,historyMessages:[],observeMemory:false});
  assert.ok(c.userText.includes('SYNTHETIC_COLOR'));
 }finally{m.close()}
}));
test('经过会话压缩、冷龄和重新打开，现行决定与待办索引仍可取证；撤销不复活；跨角色隔离',environment(async dir=>{
 let m=newMemory(dir);const day=86400000,at=Date.now()-95*day;let decision;
 try{
  decision=saveClaim({kind:'note',label:'决定:图纸',text:'BLUE_DIAGRAM_CAP',...directFixture(m.db(),{ownerId:owner,roleKey:role,text:'记住决定:图纸=BLUE_DIAGRAM_CAP',at})});
  assert.ok(saveClaim({kind:'note',label:'待办:校验',text:'VERIFY_AXLE_LABEL',...directFixture(m.db(),{ownerId:owner,roleKey:role,text:'记住待办:校验=VERIFY_AXLE_LABEL',at})}).ok);
  assert.ok(decision.ok);
  const s=new SessionStore(path.join(dir,'sessions'));
  s.appendMessages('owner:private',Array.from({length:70},(_,i)=>[{role:'user',eventText:'背景'+i,content:'模拟背景'.repeat(120)},{role:'assistant',content:'回答'}]).flat());
  assert.equal(s.compactForPressure('owner:private',{baseTokens:10,thresholdTokens:2000}).compacted,true);
 }finally{m.close()}
 m=newMemory(dir);
 try{
 const a=m.buildContinuityIndex({conversationKey:conv,audience:'owner',queryText:'图纸和校验决定'});
 assert.ok(a.includes('BLUE_DIAGRAM_CAP')&&a.includes('VERIFY_AXLE_LABEL'));
 assert.ok(a.includes('#'+decision.factId));
 const b=newMemory(dir,'cetus');try{assert.ok(!b.buildContinuityIndex({conversationKey:conv,audience:'owner',queryText:'图纸'}).includes('BLUE_DIAGRAM_CAP'))}finally{b.close()}
 assert.ok(!m.buildContinuityIndex({conversationKey:conv,audience:'group',queryText:'图纸'}).includes('BLUE_DIAGRAM_CAP'));
 assert.ok(saveClaim({targetId:decision.factId,kind:'note',relation:'cancelled',...directFixture(m.db(),{ownerId:owner,roleKey:role,text:'取消决定:图纸'}),source:'owner_correction'}).ok);
 assert.ok(!m.buildContinuityIndex({conversationKey:conv,audience:'owner',queryText:'图纸'}).includes('BLUE_DIAGRAM_CAP'));
 }finally{m.close()}
}));
test('防抖合并中的旧原话不能用后一条的消息 ID 落链；伪造、群聊、后台均拒绝',environment(async dir=>{
 const app=makeApp(dir);try{
  const c=app.getConfig();c.qq.debounceMs=180;
  let replies=[];
  app.llmClient.chat=async({messages})=>{
    const last=messages.at(-1);
    if(last.role==='tool'){replies.push(String(last.content));return plain('收到')}
    return calls(tc('memory',{action:'claim_save',kind:'note',label:'旧碎句',text:'OLDFRAGMENT',evidence:'我的旧碎句是OLDFRAGMENT',relation:'new'}));
  };
  const p1=app.qqWs._handleFrame(frame('d1',txt('我的旧碎句是OLDFRAGMENT')));
  await new Promise(r=>setTimeout(r,35));
  const p2=app.qqWs._handleFrame(frame('d2',txt('只是测试最后一句')));
  await Promise.all([p1,p2]);
  assert.ok(replies.some(x=>/evidence_not_in_message|evidence_not_complete|unsupported_value|untrusted_source/.test(x)));
  assert.ok(!app.memoryService.listFacts({ownerId:owner}).some(f=>f.label==='旧碎句'));
  const {bindOwnerEvidence,trustedOwnerSource}=await import('../core/brain/owner-evidence.js');
  const raw={ownerId:owner,roleKey:role,messageId:'forge',conversationKey:conv,text:'OLDFRAGMENT'};
  const t={sessionKey:'owner:private',category:'qq',eventType:'qq:owner',audience:'owner',ownerChat:true,conversationKey:conv,peerId:owner,requestMessageId:'forge',isOwner:true,trusted:true};
  assert.equal(trustedOwnerSource(c,{...t,ownerEvidence:raw}),null);
  const evidence=bindOwnerEvidence(c,{key:conv,userId:owner,messageId:'forge',ownerRawText:'OLDFRAGMENT'});
  assert.ok(trustedOwnerSource(c,{...t,ownerEvidence:evidence}));
  for(const extra of [{autonomySelf:true},{inboxTriage:true},{workRunId:'w'},{executionSource:'delegation'},{conversationKey:'group:123'},{requestMessageId:'other-id'},{peerId:other}]){
   assert.equal(trustedOwnerSource(c,{...t,ownerEvidence:evidence,...extra}),null)
  }
  assert.equal(trustedOwnerSource({...c,characterId:'cetus'},{...t,ownerEvidence:evidence}),null);
  const media=bindOwnerEvidence(c,{key:conv,userId:owner,messageId:'f',ownerRawText:'OLDFRAGMENT',forwardIds:['fwd']});assert.equal(media,null);
 }finally{app.stop()}
}));
test('明确记住待办、完成待办通过真实消息链写入及撤销当前投影',environment(async dir=>{
 const app=makeApp(dir);try{
  app.llmClient.chat=async()=>plain('收到');
  await app.qqWs._handleFrame(frame('c1',txt('记住待办:样件校验=VERIFY_FIXTURE')));
  assert.ok(app.memoryService.buildContinuityIndex({conversationKey:conv,audience:'owner',queryText:'样件校验'}).includes('VERIFY_FIXTURE'));
  await app.qqWs._handleFrame(frame('c2',txt('已完成待办:样件校验')));
  assert.ok(!app.memoryService.buildContinuityIndex({conversationKey:conv,audience:'owner',queryText:'样件校验'}).includes('VERIFY_FIXTURE'));
 }finally{app.stop()}
}));
test('非完整回执和多工具回合不提前结束',environment(async dir=>{
 const app=makeApp(dir);try{
  let n=0;
  app.onebot.sendPrivateMsg=async()=>({}); // missing receipt even if transport returned
  app.llmClient.chat=async()=>{n++;return n===1?calls(tc('qq',{action:'reply_and_finish',messages:['不完整'],token:app.socialStore.get(conv).agentToken})):plain('核查回执')};
  await app.qqWs._handleFrame(frame('miss1',txt('试验回执')));
  assert.equal(n,2);assert.notEqual(app.turnTraceStore.list(1)[0].qqTextDelivery.state,'confirmed');
  n=0;app.onebot.sendPrivateMsg=async()=>({message_id:'receipt2'});
  app.llmClient.chat=async()=>{n++;return n===1?calls(tc('qq',{action:'reply_and_finish',messages:['第一项'],token:app.socialStore.get(conv).agentToken}),tc('memory',{action:'facts_list'},'c2')):plain('第二项')};
  await app.qqWs._handleFrame(frame('multi1',txt('两项任务')));
  assert.equal(n,2);
 }finally{app.stop()}
}));
test('精确查证原文的窗口不会被前面的长句截断；高风险当前事实保留版本与完整值',environment(async dir=>{
 const m=newMemory(dir);try{
  const {readTopic}=await import('../core/memory/memory-db.js');
  const now=Date.now(),rows=Array.from({length:30},(_,i)=>({id:i+100,role:i%2?'self':'user',speaker_id:i%2?'fixture-bot':owner,speaker_name:'fixture',at:now-60000+i*1000,text:i===18?'精确校验 ANCHOR_THETA 取值 135.75 mm':('背景无关'+i).repeat(35)}));
  insertTopic({topic:{id:'tp_focus',ownerId:owner,conversationKey:conv,title:'校验记录',summary:'校验',startedAt:now-60000,endedAt:now},rows,db:m.db()});
  const r=readTopic('tp_focus',{query:'ANCHOR_THETA',maxChars:260,db:m.db()});
  assert.ok(r.rows.some(x=>x.text.includes('ANCHOR_THETA')),'窗口必须含真正命中句');
  const a=saveClaim({kind:'note',label:'测量尺寸',text:'校验尺寸为 135.75 mm',...directFixture(m.db(),{ownerId:owner,roleKey:role,text:'我的测量尺寸是校验尺寸为 135.75 mm'})});assert.ok(a.ok,JSON.stringify(a));
  const result=buildEventUserTurn({cfg,memoryService:m,conversationKey:conv,audience:'owner',sessionKey:'owner:private',queryText:'校验尺寸具体数字是多少'});
  assert.ok(result.userText.includes('精确核证')&&result.userText.includes('#'+a.factId)&&result.userText.includes('135.75 mm'));
 }finally{m.close()}
}));
test('已确认单工具 reply_and_finish 结束模型循环，回执完整，trace 有无正文前缀指标',environment(async dir=>{
 const app=makeApp(dir);try{
 let n=0;
 app.llmClient.chat=async req=>{n++;return n===1?calls(tc('qq',{action:'reply_and_finish',messages:['离线答案'],token:app.socialStore.get(conv).agentToken})):plain('多余终稿')};
 await app.qqWs._handleFrame(frame('t1',txt('普通问题')));
 assert.equal(n,1);
 const trace=app.turnTraceStore.list(1)[0];assert.equal(trace.qqTextDelivery.state,'confirmed');assert.equal(trace.rounds.length,1);
 assert.equal(trace.rounds[0].requestMetrics.cacheUsageReported,true);
 assert.match(trace.rounds[0].requestMetrics.systemFingerprint,/^[a-f0-9]{24}$/);
 assert.ok(!JSON.stringify(trace.rounds[0].requestMetrics).includes('普通问题'));
 }finally{app.stop()}
}));

test('QQ 原话 256→128 MB：其他人和群消息不改写；压缩并重启后只凭 owner 更正的证据回答',environment(async dir=>{
 let app=makeApp(dir);
 try{
  app.llmClient.chat=async()=>plain('收到');
  await app.qqWs._handleFrame(frame('quota-old',txt('记住决定:附件上限=256 MB')));
  await app.qqWs._handleFrame(frame('quota-fix',txt('决定:附件上限改成128 MB')));
  await app.qqWs._handleFrame(frame('other-wrong',txt('决定:附件上限改成256 MB'),other));
  await app.qqWs._handleFrame(frame('group-wrong',txt('决定:附件上限改成256 MB'),owner,'54321098'));
  const key='owner:private';
  app.sessionStore.appendMessages(key,Array.from({length:72},(_,i)=>[{role:'user',eventText:'背景'+i,content:'模拟无关对话'.repeat(100)},{role:'assistant',content:'好'}]).flat());
  assert.ok(app.sessionStore.compactForPressure(key,{baseTokens:10,thresholdTokens:1800}).compacted);
  app.stop();app=makeApp(dir);
  const specific=app.memoryService.availableFacts({ownerId:owner,limit:30}).filter(f=>f.label==='决定:附件上限');
  assert.equal(specific.length,1);assert.equal(specific[0].text,'128 MB');
  const hist=app.memoryService.claimHistory({ownerId:owner,claimId:specific[0].id});
  assert.deepEqual(hist.revisions.map(r=>[r.text,r.status]),[['128 MB','active'],['256 MB','superseded']]);
  assert.ok(hist.revisions[0].sourceMessageId==='quota-fix'&&hist.revisions[0].speakerId===owner&&hist.revisions[0].sourceRole===role&&hist.revisions[0].evidenceText.includes('改成128 MB'));
  assert.ok(!JSON.stringify(hist).includes('other-wrong')&&!JSON.stringify(hist).includes('group-wrong'));
  let wire='',seen=0;app.onebot.sendPrivateMsg=async(id,msg)=>{wire=Array.isArray(msg)?msg.map(p=>p.data?.text||'').join(''):String(msg);return {message_id:'offline-quota-reply'}};
  app.llmClient.chat=async req=>{
    const projection=req.messages.map(m=>typeof m.content==='string'?m.content:'').join('\n');
    assert.ok(projection.includes('128 MB'),'verified current revision returns after reopen'); assert.ok(app.memoryService.availableFacts({ownerId:owner}).every(f=>f.label!=='决定:附件上限'||f.text==='128 MB'),'old 256 MB cannot become current; historical original remains available with provenance');
    const v=projection.match(/决定:附件上限[：＝](\d+ MB)/)?.[1];assert.equal(v,'128 MB');
    seen++;return calls(tc('qq',{action:'reply_and_finish',messages:[v],token:app.socialStore.get(conv).agentToken}));
  };
  await app.qqWs._handleFrame(frame('quota-q',txt('附件上限的具体数字是多少？')));
  assert.equal(seen,1);assert.equal(wire,'128 MB');
  const second=newMemory(dir,'cetus');try{assert.ok(!second.buildContinuityIndex({conversationKey:conv,audience:'owner',queryText:'附件上限'}).includes('128 MB'))}finally{second.close()}
 }finally{app.stop()}
}));
test('常规主人查找不夹带其他人的公开事实，显式指定对象才显示公开值',environment(async dir=>{
 const app=makeApp(dir);try{
  for(const [id,s] of [[owner,'own'],[other,'peer']])panelFact(app.memoryService.db(),{ownerId:id,label:'标签',kind:'note',text:'同名夹具 ABC '+s,privacy:'normal'});
  const {createMemoryTool}=await import('../tools/memory/index.js');
  const t=createMemoryTool({memoryService:app.memoryService,getConfig:()=>app.getConfig()});
  const ctx={conversationKey:conv,isOwner:true};
  const own=await t({action:'search',query:'同名夹具 ABC'},ctx);
  assert.deepEqual(own.facts.map(f=>f.ownerId),[owner]);
  const peer=await t({action:'search',query:'同名夹具 ABC',ownerId:other},ctx);
  assert.deepEqual(peer.facts.map(f=>f.ownerId),[other]);
 }finally{app.stop()}
}));
