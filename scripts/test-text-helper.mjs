import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createStellarLiteApp } from '../core/app.js';
import { createTextHelper } from '../core/brain/text-helper.js';
globalThis.fetch=async()=>{throw Error('no network')};
const app=createStellarLiteApp({dataDir:mkdtempSync(join(tmpdir(),'text-helper-'))});
const cfg=app.getConfig(), id='1000000001', key='private:'+id;
Object.assign(cfg,{characterId:'vela',ownerQQ:id,qq:{...cfg.qq,enabled:true,debounceMs:0},snowluma:{enabled:true}});
const msg=(n,plain)=>({key,userId:id,messageId:'test-'+n,plain,sender:'owner'});
const receive=(n,text)=>app.qqWs.ingestEvent(msg(n,text));
const sent=[], calls=[];let otherSignal;
let gate=Promise.withResolvers(), failReceipt=false;
const wait=async f=>{for(let i=0;i<200;i++){if(f()){await new Promise(resolve=>setImmediate(resolve));return;}await new Promise(r=>setTimeout(r,10))}throw Error('timeout')};
app.onebot.sendPrivateMsg=async(uid,segs)=>{
  assert.equal(String(uid),id);assert.ok(Array.isArray(segs)&&segs.every(x=>x.type==='text'));
  sent.push(segs.map(x=>x.data.text).join(''));return failReceipt?{}:{message_id:sent.length};
};
app.llmClient.chat=async req=>{
  if(req.tools?.length)return {message:{role:'assistant',content:'CHAT_OK'},model:'mock',usage:{}};
  if(req.messages.at(-1).content==='另一个问题'){
    otherSignal=req.signal;
    await gate.promise;
    return {message:{content:'CANCELLED_SECOND'},model:'mock',usage:{}};
  }
  calls.push(req);await gate.promise;
  return {message:{role:'assistant',content:'ANSWER_'+calls.length},model:'mock',usage:{},finishReason:'stop'};
};
// Two independent automatic workers, two FIFO waiters. No slot for a fifth.
{
  const rows=[], deliveries=[], history=[];
  let budget=true;
  const h=createTextHelper({getConfig:()=>cfg,isStopped:()=>false,
    usage:{record:r=>history.push(r),checkBudget:()=>({allowed:budget})},
    send:async(uid,parts)=>{assert.equal(uid,id);deliveries.push(parts[0].data.text);return {message_id:12}},
    client:{chat:async req=>{
      if(req.messages[0].content.includes('复核'))return {message:{content:'{"action":"pass"}'}};
      const gate=Promise.withResolvers();rows.push({req,gate});
      return {message:{content:await gate.promise}};
    }}});
  const start=n=>h.offer(msg(700+n,'仔细分析第'+n+'项任务的利弊')).start();
  for(let i=1;i<=4;i++)assert.equal((await start(i))?.accepted,true);
  assert.equal(rows.length,2);
  assert.equal((await start(5)).accepted,undefined);
  assert.match(deliveries.at(-1),/没有接单/);
  assert.equal(rows.length,2);
  await h.handle(msg(720,'副脑进度'));assert.match(deliveries.at(-1),/#4.*排队/);
  await h.handle(msg(721,'取消副脑'));assert.match(deliveries.at(-1),/编号/);
  rows[1].gate.resolve('RESULT_TWO');await wait(()=>rows.length===3);
  assert.match(rows[2].req.messages.at(-1).content,/第3项/);
  assert.equal(rows[0].req.signal.aborted,false);
  await h.handle(msg(722,'取消副脑 #4'));
  rows[0].gate.resolve('RESULT_ONE');await wait(()=>deliveries.some(x=>x.includes('RESULT_ONE')));
  assert.equal(rows.length,3);
  const named=h.offer(msg(742,'把 #2 改成三天完成'));
  assert.equal(named.context().answer,'RESULT_TWO');
  assert.equal(h.offer(msg(743,'把 #99 改成三天完成')),null);
  assert.equal(h.offer(msg(744,'把 #1 和 #2 合并')),null);
  await h.handle(msg(723,'副脑结果 #2'));assert.match(deliveries.at(-1),/RESULT_TWO/);
  await h.handle(msg(724,'副脑追问 #1 缩短'));
  assert.equal(rows[3].req.messages[2].content,'RESULT_ONE');
  assert.ok(!JSON.stringify(rows[3].req.messages).includes('RESULT_TWO'));
  await h.handle(msg(725,'取消副脑 #3'));
  assert.equal(rows[2].req.signal.aborted,true);
  assert.equal(rows[3].req.signal.aborted,false);
  rows[2].gate.resolve('LATE_THREE');
  rows[3].gate.resolve('DONE');await wait(()=>deliveries.at(-1).includes('DONE'));
  assert.ok(!deliveries.join('').includes('LATE_THREE'));
  await named.start();
  assert.equal(rows.at(-1).req.messages[2].content,'RESULT_TWO');
  rows.at(-1).gate.resolve('SPECIFIC');await wait(()=>deliveries.at(-1).includes('SPECIFIC'));
  rows.pop();
  for(const i of [6,7,8])await start(i);
  budget=false;rows[4].gate.resolve('FALLBACK');await wait(()=>deliveries.some(x=>x.includes('预算')));
  assert.equal(rows.length,6);
  budget=true;await start(9);await start(10);
  h.stop();assert.ok(rows[5].req.signal.aborted&&rows[6].req.signal.aborted);
  rows[5].gate.resolve('STOPPED');rows[6].gate.resolve('STOPPED');
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(rows.length,7);assert.ok(!deliveries.join('').includes('STOPPED'));
  await h.handle(msg(726,'副脑结果 #1'));assert.match(deliveries.at(-1),/没有可取回/);
  console.log('PARALLEL_HELPERS_OK');
}
const first=await receive(1,'副脑 帮我规划复习');
assert.equal(first.handledCommand,'text_helper');
await wait(()=>calls.length===1);
await receive(1,'副脑 帮我规划复习');
await receive(2,'副脑 另一个问题');
await receive(3,'副脑进度');
assert.equal(calls.length,1);assert.match(sent.at(-1),/秒/);
await receive(4,'你在吗');assert.equal(sent.at(-1),'CHAT_OK');
assert.equal(otherSignal.aborted,false);
await receive('cancel2','取消副脑 #2');
assert.equal(otherSignal.aborted,true);
gate.resolve();await wait(()=>sent.at(-1).includes('ANSWER_1'));
assert.ok(!sent.join('').includes('CANCELLED_SECOND'));
assert.equal(sent.filter(x=>x.includes('ANSWER_1')).length,1);
await receive(5,'副脑追问 改成半天');await wait(()=>sent.at(-1).includes('ANSWER_2'));
assert.ok(calls[1].messages.some(x=>x.content==='ANSWER_1'));
assert.ok(!JSON.stringify(calls).includes('CHAT_OK'));
assert.equal(app.sessionStore.load('owner:private').messages.some(x=>String(x.content).includes('ANSWER_')),false);
gate=Promise.withResolvers();await receive(6,'副脑：新任务');await wait(()=>calls.length===3);
assert.equal(calls[2].messages.length,2);
await receive(7,'取消副脑');assert.ok(calls[2].signal.aborted);
gate.resolve();await new Promise(r=>setTimeout(r,20));
assert.ok(!sent.some(x=>x.includes('ANSWER_3')));
await receive(8,'副脑 帮我查账单');assert.equal(calls.length,3);
gate=Promise.withResolvers();await receive(9,'副脑 最后一次');await wait(()=>calls.length===4);
failReceipt=true;gate.resolve();await wait(()=>sent.at(-1).includes('ANSWER_4'));
failReceipt=false;await receive(10,'副脑进度');assert.match(sent.at(-1),/未确认/);
assert.equal(sent.filter(x=>x.includes('ANSWER_4')).length,1);
await receive(11,'副脑结果');assert.ok(sent.at(-1).includes('ANSWER_4'));
gate=Promise.withResolvers();await receive(12,'副脑 测试停止');await wait(()=>calls.length===5);
app.eventBus.stop('test');app.eventBus.resume();gate.resolve();await new Promise(r=>setTimeout(r,20));
assert.ok(!sent.some(x=>x.includes('ANSWER_5')));
const helper=createTextHelper({getConfig:()=>cfg,isStopped:()=>false,send:async()=>{throw Error('forbidden')}});
for(const extra of [{userId:'9'},{key:'group:1234'},{replyToMessageId:'fake'},{files:[{}]},{forwardIds:['x']},{messageId:''}])
 assert.equal(await helper.handle({...msg('x','副脑 任务'),...extra}),null);
const notices=[];
const fakeUsage={checkBudget:()=>({allowed:false}),record:()=>{}};
const mock=createTextHelper({getConfig:()=>cfg,isStopped:()=>false,send:async(uid,parts)=>{notices.push(parts[0].data.text);return {message_id:123}},usage:fakeUsage,client:app.llmClient});
await mock.handle(msg('budget','副脑 测试预算'));assert.match(notices.at(-1),/预算/);
assert.equal(calls.length,5);
fakeUsage.checkBudget=()=>({allowed:true});
gate=Promise.withResolvers();
await mock.handle(msg('switch','副脑 测试身份'));
await wait(()=>calls.length===6);
cfg.ownerQQ='99999';gate.resolve();await new Promise(resolve=>setImmediate(resolve));
cfg.ownerQQ=id;
assert.equal(notices.length,2);
assert.deepEqual(calls[5].tools,[]);assert.deepEqual(calls[5].retryDelaysMs,[]);
await mock.handle(msg('empty','副脑 结果'));assert.match(notices.at(-1),/没有可取回/);
cfg.characterId='cetus';assert.equal(await helper.handle(msg('z','副脑 任务')),null);
cfg.characterId='vela';
const ask='帮我仔细比较两种学习策略，晚点告诉我。';
let reviews=0;
let mainTurns=0, workerTurns=0, offered=false, choose=true, params='{}';
const finish=Promise.withResolvers();
app.llmClient.chat=async req=>{
  const response=message=>({message:{role:'assistant',...message},model:'mock',usage:{}});
  if(!req.tools?.length){
    if(req.messages[0].content.includes('复核')) {
      reviews++;
      return response({content:'{"action":"pass"}'});
    }
    workerTurns++;assert.equal(req.messages.length,2);
    assert.equal(req.messages[1].content,ask);
    await finish.promise;return response({content:'AUTO_RESULT'});
  }
  mainTurns++;
  offered=req.tools.some(t=>t.function.name==='delegate_text');
  if(choose){choose=false;return response({content:'',tool_calls:[{id:'tc'+mainTurns,type:'function',function:{name:'delegate_text',arguments:params}}]})}
  return response({content:'CHAT_ALIVE'});
};
const auto=await receive(20,ask);
assert.equal(offered,true);
assert.equal(mainTurns,1);
assert.equal(workerTurns,1);
assert.equal(auto.qqTextDelivery.state,'confirmed');
await receive(21,'你在吗');assert.equal(sent.at(-1),'CHAT_ALIVE');assert.equal(offered,false);
finish.resolve();await wait(()=>sent.at(-1).includes('AUTO_RESULT'));
assert.equal(reviews,1);
assert.equal(sent.filter(x=>x.includes('AUTO_RESULT')).length,1);
await receive(22,'帮我仔细分析这种学习策略的优缺点');
assert.equal(offered,true);assert.equal(workerTurns,1);
await receive(23,'不要派给副脑，直接说说你的看法');assert.equal(offered,false);
choose=true;params='{"question":"leak","id":"777"}';
await receive(24,ask);assert.equal(workerTurns,1);
assert.equal(app.sessionStore.load('owner:private').messages.some(m=>m.role==='tool'&&m.tool_call_id==='tc1'),true);
for(const x of [{files:[{}]},{images:['x']},{key:'group:12345'},{plain:'请你自己回答'},{plain:'帮我分析账单'}])
  assert.equal(mock.offer({...msg(30,ask),...x}),null);
const firstPart=mock.offer(msg(31,'帮我比较两种学习方法'));
const secondPart=mock.offer(msg(32,'请从记忆效果角度来分析'),firstPart);
assert.equal(secondPart.question,'帮我比较两种学习方法\n请从记忆效果角度来分析');
assert.equal(mock.offer(msg(33,'继续'),null),null);
// Natural follow-up must be scoped to the confirmed result, never persisted as history.
const contextRequests=[],contextTools=[];
app.llmClient.chat=async req=>{
  contextTools.push(req.tools.map(t=>t.function.name));
  contextRequests.push(structuredClone(req.messages));
  const response=message=>({message:{role:'assistant',...message},model:'mock',usage:{}});
  if(contextRequests.length===2)return response({content:'直接解释第二条'});
  if(contextRequests.length===3)return response({content:'',tool_calls:[{id:'again',type:'function',function:{name:'delegate_text',arguments:'{}'}}]});
  if(contextRequests.length===4)return response({content:'THREE_DAY_NEW'});
  if(contextRequests.length===5)return response({content:'{"action":"pass"}'});
  return response({content:'普通回复'});
};
await receive(100,'今天心情怎么样');
assert.ok(!JSON.stringify(contextRequests[0]).includes('AUTO_RESULT'));
await receive(101,'第二条展开讲，直接回答');
assert.ok(JSON.stringify(contextRequests[1]).includes('AUTO_RESULT'));
assert.equal(sent.at(-1),'直接解释第二条');
assert.deepEqual(contextTools[1],[]);
await receive(102,'把刚才那个方案改成三天完成');
await wait(()=>sent.at(-1).includes('THREE_DAY_NEW'));
for(const i of [2,3,4])assert.ok(JSON.stringify(contextRequests[i]).includes('AUTO_RESULT'));
assert.ok(!JSON.stringify(contextRequests[3]).includes('直接解释第二条'));
await receive(103,'第二条再展开讲');
assert.ok(JSON.stringify(contextRequests[5]).includes('THREE_DAY_NEW'));
assert.ok(!JSON.stringify(contextRequests[5]).includes('AUTO_RESULT'));
assert.ok(!JSON.stringify(app.sessionStore.load('owner:private').messages).includes('THREE_DAY_NEW'));
assert.deepEqual(contextTools[2],['delegate_text']);
let delivered=false, generation=0;
const scoped=createTextHelper({getConfig:()=>cfg,isStopped:()=>false,
  usage:{record(){},checkBudget:()=>({allowed:true})},
  send:async()=>delivered?{message_id:42}:{},
  client:{chat:async()=>({message:{content:'VERSION_'+(++generation)}})}});
const followMsg=msg(500,'改成三天完成');
await scoped.handle(msg(501,'副脑 请制定学习计划'));
await wait(()=>generation===1);
assert.equal(scoped.offer(followMsg),null);
delivered=true;await scoped.handle(msg(502,'副脑结果'));
const bound=scoped.offer(followMsg);
assert.equal(bound.context().answer,'VERSION_1');
assert.equal(scoped.offer({...followMsg,key:'group:1'}),null);
assert.equal(scoped.offer({...followMsg,userId:'123'}),null);
await scoped.handle(msg(503,'副脑 另一份计划'));
await wait(()=>generation===2);
assert.equal(bound.context(),null);
assert.equal(await bound.start(),null);
const current=scoped.offer(followMsg);
assert.equal(current.context().answer,'VERSION_2');
cfg.ownerQQ='other';assert.equal(current.context(),null);cfg.ownerQQ=id;
scoped.stop();assert.equal(current.context(),null);
console.log('HELPER_CONTINUITY_OK');
cfg.qq.autoTextHelper=false;
assert.equal(await firstPart.start(),null);
assert.equal(mock.offer(msg(34,ask)),null);
cfg.qq.autoTextHelper=true;
cfg.characterId='cetus';assert.equal(mock.offer(msg(35,ask)),null);
cfg.characterId='vela';
for(const mode of ['edit','ask','bad','cancel','late','budget','disabled','exhausted']) {
  const requests=[],outputs=[],records=[],gate=Promise.withResolvers();
  const h=createTextHelper({
    getConfig:()=>({...cfg,qq:{...cfg.qq,textHelperReview:mode!=='disabled'}}),
    isStopped:()=>false,
    usage:{record:r=>records.push(r),checkBudget:()=>({allowed:mode==='budget'?requests.length===0:mode!=='exhausted'||requests.length<2})},
    send:async(uid,parts)=>{assert.equal(uid,id);outputs.push(parts[0].data.text);return {message_id:1}},
    client:{chat:async req=>{
      requests.push(req);
      let content='DRAFT';
      if(requests.length===2) {
        if(mode==='cancel')await gate.promise;
        content=mode==='edit'?'{"action":"final","text":"EDITED"}':mode==='bad'?'???':'{"action":"ask","text":"补充时间安排"}';
      } else if(requests.length===3) {
        if(mode==='late')await gate.promise;
        content='REVISED';
      }
      return {message:{content},finishReason:'stop',usage:{},model:'mock'};
    }}
  });
  await h.offer(msg(40,ask)).start();
  if(mode==='cancel'||mode==='late'){
    await wait(()=>requests.length===(mode==='cancel'?2:3));
    await h.handle(msg(41,'副脑进度'));
    assert.match(outputs.at(-1),mode==='cancel'?/复核/:/补充/);
    await h.handle(msg(42,'取消副脑'));
    assert.equal(requests.at(-1).signal.aborted,true);
    gate.resolve();await new Promise(resolve=>setImmediate(resolve));
    assert.equal(outputs.length,3);assert.match(outputs.at(-1),/已取消/);
  } else {
    await wait(()=>outputs.length===2);
    assert.match(outputs[1],mode==='edit'?/EDITED/:mode==='ask'?/REVISED/:mode==='disabled'?/DRAFT/:/复核未完成.*[\s\S]*DRAFT/);
    assert.equal(requests.length,mode==='ask'?3:['budget','disabled'].includes(mode)?1:2);
    if(mode==='ask'){
      assert.equal(requests[2].messages[1].content,ask);
      assert.match(requests[2].messages.at(-1).content,/补充时间安排/);
      await h.handle(msg(43,'副脑结果'));assert.match(outputs.at(-1),/REVISED/);
    }
  }
  assert.equal(records.length,requests.length);
  for(const req of requests){assert.deepEqual(req.tools,[]);assert.deepEqual(req.retryDelaysMs,[])}
  h.stop();
}
console.log('AUTONOMOUS_DELEGATION_OK review=8');
console.log('TEXT_HELPER_OK concurrent followup duplicate cancel abort route isolation no-replay');
process.exit(0);
