import assert from 'node:assert/strict';
import {createLifeActionAdapters} from '../core/autonomy/life-action-adapters.js';
const now=1700000000000;
let cfg={ownerQQ:'123456789',snowluma:{enabled:true},qzone:{enabled:true},life:{actionLoop:{enabled:true,mode:'active',contactEnabled:true,browseEnabled:true,draftEnabled:true,publishEnabled:true,qzoneRight:4,publicTopics:['机械']}}};
let calls=[],sends=0,receipt={message_id:123},qzoneReceipt={ok:true,post:{tid:'tid123',sentViaSnowLuma:true}},usage=0;
let model={message:{content:'{"selectedKey":"bili:BV1abcdefghj","contact":true,"draft":true}'},usage:{prompt_tokens:1,completion_tokens:1}};
const a=createLifeActionAdapters({getConfig:()=>cfg,getRole:()=> 'cetus',now:()=>now,
 registry:{execute:async(name,args,ctx)=>{calls.push({name,args,ctx});return name==='qzone'?qzoneReceipt:{picks:[{bvid:'BV1abcdefghj',title:'机械设计入门',desc:'实际简介',url:'https://evil.test'},{bvid:'bad',title:'bad'},{bvid:'BV1abcdefghk',title:'<img src=x> unrelated',desc:'别的主题'}]};}},
 workLedger:{list:()=>[{id:'w1',sourceChannel:'owner_console',title:'工程图',status:'waiting_owner',autoFollowUp:true,nextStep:'需要确认尺寸',updatedAt:now-10},{id:'w2',title:'禁用',status:'waiting_owner',autoFollowUp:false,nextStep:'x',updatedAt:now},{id:'w3',title:'无实质内容',status:'completed',autoFollowUp:true,updatedAt:now}]},
 socialStore:{get:()=>({lastIncomingAt:now-30,lastAiReplyAt:now-20})},
 governor:{runSend:async(ctx,meta,cb)=>{assert.equal(ctx.autonomySelf,true);assert.equal(meta.target,'private:123456789');return await cb();}},
 onebot:{sendPrivateMsg:async(owner,text)=>{assert.equal(owner,'123456789');sends++;return receipt;}},
 llmClient:{chat:async({messages,maxTokens})=>{assert.ok(maxTokens<=300);assert.doesNotMatch(JSON.stringify(messages),/123456789|工程图/);return model;}},
 usageLedger:{record:()=>{usage++;return {costCny:0.001};}}
});
assert.equal(a.ownerMeta().ownerId,'123456789');
const goals=await a.goals({now});assert.equal(goals.length,1);assert.match(goals[0].contactText,/需要确认尺寸/);
const browse=await a.browse({topic:'私人目标：工程图',now});assert.equal(calls.at(-1).args.action,'feed');assert.equal(browse.items.length,2);assert.equal(browse.items[0].url,'https://www.bilibili.com/video/BV1abcdefghj');assert.equal(browse.items[0].topicMatch,true);
await a.browse({topic:'机械',now});assert.equal(calls.at(-1).args.action,'search');
const decision=await a.assess({items:browse.items,now});assert.equal(decision.selectedKey,'bili:BV1abcdefghj');assert.match(decision.contactText,/未观看/);assert.match(decision.draftText,/未观看/);assert.equal(decision.costCny,0.001);assert.equal(usage,1);
model={message:{content:'{"selectedKey":"invented","contact":true}'}};assert.equal((await a.assess({items:browse.items,now})).contactText,undefined);
model={message:{content:'{"selectedKey":"bili:BV1abcdefghk","contact":true}'}};assert.equal((await a.assess({items:browse.items,now})).contactText,undefined);
cfg.life.actionLoop.publicTopics=[];model={message:{content:'{"selectedKey":"bili:BV1abcdefghk","contact":true,"draft":true}'}};const curiosity=await a.assess({items:browse.items,now});assert.equal(curiosity.contactText,undefined);assert.match(curiosity.draftText,/未观看/);cfg.life.actionLoop.publicTopics=['机械'];
assert.equal((await a.sendOwner({ownerId:'999999999',text:'测试',now})).status,'failed');assert.equal(sends,0); assert.equal((await a.sendOwner({ownerId:'123456789',text:'[CQ:at,qq=all]',now})).status,'failed');assert.equal(sends,0);
assert.equal((await a.sendOwner({ownerId:'123456789',text:'测试',now})).status,'confirmed');
receipt={simulated:true,message_id:12};assert.notEqual((await a.sendOwner({ownerId:'123456789',text:'测试',now})).status,'confirmed');
receipt={};assert.equal((await a.sendOwner({ownerId:'123456789',text:'测试',now})).status,'unknown');
assert.equal((await a.publishDraft({ownerId:'123456789',text:'草稿',right:4,now})).status,'failed');
assert.equal((await a.publishDraft({ownerId:'123456789',text:'草稿',right:1,confirmed:true,now})).status,'failed');
assert.equal((await a.publishDraft({ownerId:'123456789',text:'草稿',right:4,confirmed:true,now})).status,'confirmed');
qzoneReceipt={ok:true,post:{tid:'fake',sentViaSnowLuma:false}};assert.notEqual((await a.publishDraft({ownerId:'123456789',text:'草稿',right:4,confirmed:true,now})).status,'confirmed');
cfg.qq={denyUsers:['123456789']};
assert.equal(a.ownerMeta().denied,true);assert.equal((await a.sendOwner({ownerId:'123456789',text:'测试',now})).status,'failed');assert.deepEqual(await a.goals({now}),[]);
const quiet=createLifeActionAdapters({getConfig:()=>({ownerQQ:'123456789'}),socialStore:{data:{conversations:{}},get:()=>{throw Error('must not create absent conversation');}}});
assert.equal(quiet.ownerMeta().lastIncomingAt,0);
const sendsBefore=sends;cfg.qq={enabled:false};assert.equal((await a.sendOwner({ownerId:'123456789',text:'测试',now})).status,'failed');assert.equal(sends,sendsBefore);
console.log('life action adapters: all checks passed');





// Real scheduler -> role-local inbox -> existing life adapter, isolated remote fixture.
const fs=await import('node:fs'),os=await import('node:os'),path=await import('node:path');
const {LiteScheduler}=await import('../triggers/scheduler.js'),{InboxStore}=await import('../core/inbox/store.js');
const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'life-qzone-engagement-'));
try{
 cfg.snowluma.targetUin='333333333';cfg.inbox={enabled:true};cfg.qq={enabled:true};
 const store=new InboxStore({inboxDir:path.join(tmp,'inbox')});
 const scheduler=new LiteScheduler({paths:{stateDir:tmp},getConfig:()=>cfg,inboxStore:store});
 await scheduler.pollQzoneWatch({now:now-1000,fetchMine:async()=>({msglist:[{tid:'tid123',like_count:0,comment_num:0}]})});
 await scheduler.pollQzoneWatch({now,fetchMine:async()=>({msglist:[{tid:'tid123',like_count:2,comment_num:3},{tid:'wrong-post',like_count:4,comment_num:0}]}),fetchDetail:async()=>({comments:[
  {id:'c-owner',user:{uin:'123456789'},content:'很有用，谢谢'},
  {id:'c-other',user:{uin:'234567890'},content:'无关私人内容'},
  {id:'c-self',user:{uin:'333333333'},content:'自己留言'},
 ]})});
 const adapter=createLifeActionAdapters({getConfig:()=>cfg,inboxStore:store});
 const received=adapter.spaceEngagement({receipts:['tid123'],now:now+10});
 assert.equal(received.filter(r=>r.kind==='like').length,1);
 assert.equal(received.filter(r=>r.kind==='comment').length,2);
 assert.ok(received.some(r=>r.actorId===cfg.ownerQQ&&r.text==='很有用，谢谢'));
 assert.doesNotMatch(JSON.stringify(received),/无关私人内容|自己留言|wrong-post/);
 cfg.inbox.enabled=false;assert.deepEqual(adapter.spaceEngagement({receipts:['tid123'],now:now+10}),[]);
 console.log('real Qzone scheduler / inbox / exact published receipt engagement adapter: pass');
}finally{fs.rmSync(tmp,{recursive:true,force:true});}
