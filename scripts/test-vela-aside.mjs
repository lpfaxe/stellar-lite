import assert from 'node:assert/strict';
import {mkdtempSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createStellarLiteApp} from '../core/app.js';
import {isAsideText} from '../triggers/media-aside.js';
import {sanitizeToolCallPairs} from '../core/brain/session-store.js';
globalThis.fetch=async()=>{throw Error('network forbidden')};
const app=createStellarLiteApp({dataDir:mkdtempSync(join(tmpdir(),'vela-aside-'))});
const cfg=app.getConfig(), id='1000000001', key='private:'+id;
Object.assign(cfg,{characterId:'vela',ownerQQ:id,qq:{...cfg.qq,enabled:true,debounceMs:0},snowluma:{enabled:true}});
const msg=(n,plain)=>({key,userId:id,sender:'主人',messageId:'msg-'+n,plain});
for(const p of ['帮我查天气','帮我核对账单','打开这个链接','取消视频','转发给朋友','https://example.invalid','再看一下视频','/reset'])assert.equal(isAsideText(msg(1,p)),false,p);
for(const extra of [{files:[{}]},{images:['x']},{replyToMessageId:'3'},{forwardIds:['x']},{records:[{}]}])assert.equal(isAsideText({...msg(1,'你好'),...extra}),false);
const sent=[], started=Promise.withResolvers(), tool=Promise.withResolvers(), chat=Promise.withResolvers(), resume=Promise.withResolvers();
let calls=0, active=0,peak=0, asideCount=0;
app.onebot.sendPrivateMsg=async (uid,segs)=>{
  assert.equal(String(uid),id);
  sent.push(Array.isArray(segs)?segs.map(s=>s.data?.text).join(''):segs);
  return {message_id:String(sent.length)};
};
const original=app.registry.execute.bind(app.registry);
app.registry.execute=async (name,args,ctx)=>{
  if(name==='bili'){calls++;started.resolve();await tool.promise;return {ok:true,text:'MEDIA_EVIDENCE'};}
  assert.equal(name,'qq');return original(name,args,ctx);
};
const response=message=>({model:'mock',attempts:1,usage:{prompt_tokens:10,completion_tokens:2},message:{role:'assistant',...message}});
const call={id:'clip1',type:'function',function:{name:'bili',arguments:'{"action":"video_clip"}'}};
let main=0;
app.agentLoop.llmClient={async chat({messages,tools}){
  if(!tools.length){
    assert.ok(!JSON.stringify(messages).includes('MEDIA_EVIDENCE'));
    peak=Math.max(peak,++active);asideCount++;
    if(asideCount===2){chat.resolve();await resume.promise;}
    active--;return response({content:'聊天'+asideCount});
  }
  if(!main++)return response({content:'',tool_calls:[call]});
  if(main===2){assert.ok(JSON.stringify(messages).includes('MEDIA_EVIDENCE'));return response({content:'视频结果'})}
  return response({content:'后续普通轮次'});
}};
const inbound=(n,text)=>app.qqWs.ingestEvent(msg(n,text));
const timer=setTimeout(()=>{console.error('timeout',calls,main,asideCount,sent.length);process.exit(1)},12000);
const parent=inbound(1,'帮我看视频');
await started.promise;
const a=await inbound(2,'你还在吗？');
assert.equal(a.qqTextDelivery.duringMedia,true);assert.equal(a.qqTextDelivery.state,'confirmed');assert.deepEqual(sent,['聊天1']);
const b=inbound(3,'今天心情如何？');await chat.promise;
const pending=inbound(4,'帮我查天气');
tool.resolve();await new Promise(r=>setTimeout(r,30));
assert.equal(main,1);assert.equal(sent.length,1);
assert.equal(app.eventBus.status().activeTurns[0].foregroundChat,true);
resume.resolve();await Promise.all([parent,b,pending]);
assert.deepEqual(sent,['聊天1','聊天2','视频结果','后续普通轮次']);
assert.equal(calls,1);assert.equal(peak,1);assert.deepEqual(app.eventBus.status().activeTurns,[]);
const history=app.sessionStore.load('owner:private').messages;
assert.deepEqual(sanitizeToolCallPairs(history).messages,history);
for(const s of sent)assert.equal(history.filter(m=>m.role==='assistant'&&m.content===s).length,1);
// A tool request hallucinated by the chat-only model must not execute or count as delivered.
const barrier=Promise.withResolvers(), running=Promise.withResolvers(), deferred=Promise.withResolvers();
let regular=0, rejected=0;
app.registry.execute=async(name,args,ctx)=>{
  if(name==='bili'){running.resolve();await barrier.promise;return {ok:true}}
  assert.equal(name,'qq');return original(name,args,ctx);
};
app.agentLoop.llmClient={async chat({tools}){
  if(!tools.length){rejected++;deferred.resolve();return response({content:'',tool_calls:[call]})}
  if(!regular++)return response({content:'',tool_calls:[call]});
  return response({content:regular===2?'媒体已结束':'排队处理'});
}};
const lateParent=inbound(5,'第二个视频');
await running.promise;
const rejectedTurn=inbound(6,'这个怎么样？');
await deferred.promise;
const after=inbound(7,'你还好吗？');
await new Promise(r=>setTimeout(r,20));
assert.equal(sent.length,4);assert.equal(rejected,1);
barrier.resolve();await Promise.all([lateParent,rejectedTurn,after]);
assert.deepEqual(sent.slice(4),['媒体已结束','排队处理','排队处理']);
assert.equal(regular,4);
assert.equal(app.eventBus.status().pendingCount,0);
// Uncertain transport must never return the same inbound item to FIFO.
let attempted=0;
const oldSend=app.onebot.sendPrivateMsg;
app.onebot.sendPrivateMsg=async (...args)=>{if(!attempted++)throw new Error('unknown receipt');return oldSend(...args)};
async function scenario(offset,mode) {
  const ready=Promise.withResolvers(),finish=Promise.withResolvers(),entered=Promise.withResolvers();
  let normal=0;
  app.registry.execute=async(name,args,ctx)=>{
    if(name==='bili'){ready.resolve();await finish.promise;return {ok:true}}
    assert.equal(name,'qq');return original(name,args,ctx);
  };
  app.agentLoop.llmClient={async chat({tools,signal}){
    if(tools.length) return normal++===0?response({content:'',tool_calls:[call]}):response({content:'正常完成'});
    entered.resolve();
    if(mode==='stop') {
      await new Promise(r=>signal.addEventListener('abort',r,{once:true}));
      throw Error('cancel');
    }
    if(mode==='timeout'){throw Error('timed out')}
    if(mode==='change')cfg.ownerQQ='55555';
    return response({content:'测试文字'});
  }};
  const base=inbound(offset,'帮我分析视频');await ready.promise;
  const other=inbound(offset+1,'进度怎么样？');await entered.promise;
  if(mode==='stop')app.eventBus.stop('test');
  if(mode==='timeout')finish.resolve();
  const outcome=await other;
  if(mode==='change')cfg.ownerQQ=id;
  finish.resolve();await base;
  if(mode==='stop')app.eventBus.resume();
  assert.equal(app.eventBus.status().pendingCount,0);
  return outcome;
}
const uncertain=await scenario(10,'lost');
assert.equal(uncertain.qqTextDelivery.state,'queued');
assert.equal(attempted,2);
assert.equal(app.outbox.list().length,1);
app.onebot.sendPrivateMsg=oldSend;
const stopped=await scenario(12,'stop');assert.equal(stopped.blocked,true);
const switched=await scenario(14,'change');assert.equal(switched.blocked,true);
const retry=await scenario(16,'timeout');assert.equal(retry.qqTextDelivery.state,'confirmed');
assert.equal(retry.qqTextDelivery.duringMedia,undefined);
assert.equal(sent.filter(s=>s==='测试文字').length,0);
clearTimeout(timer);
console.log('VELA_ASIDE_OK chats=2 media=1 ordered=1 isolated=1 orphan=0 lost=queued stop=blocked switch=blocked timeout=fifo');
process.exit(0);
