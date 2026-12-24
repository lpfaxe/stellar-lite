import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Readable } from 'node:stream';
import { EventEmitter } from 'node:events';
import { EventBus } from '../triggers/event-bus.js';
import { SessionStore, sanitizeToolCallPairs } from '../core/brain/session-store.js';
import { handleBrainRoutes } from '../console/routes/brain.js';
import { createStellarLiteApp } from '../core/app.js';
let unexpectedFetch=0;
globalThis.fetch=async()=>{unexpectedFetch++;throw Error('offline hardening tests: external requests forbidden')};
const env=fn=>async()=>{const dir=fs.mkdtempSync(path.join(os.tmpdir(),'sl-hardening-'));try{await fn(dir)}finally{fs.rmSync(dir,{recursive:true,force:true,maxRetries:6,retryDelay:35})}};
const hold=()=>{let release;const promise=new Promise(r=>release=r);return {promise,release}};
test('A: 已急停的损坏状态文件不得自动恢复，明确 resume 才可恢复',env(async dir=>{
 const bus=new EventBus({stateDir:dir,agentLoop:{run:async()=>({ok:true})}});
 bus.stop('fixture');fs.writeFileSync(bus.stopFile,'{corrupt');bus._stopCache=null;
 assert.equal(bus.isStopped(),true);assert.equal((await bus.enqueue({sessionKey:'fixture'})).blocked,true);
 bus.resume();assert.equal(bus.isStopped(),false);
}));
test('A: drain 之后拒绝新入队，已经接纳的任务完成，主人优先且全局有界',env(async dir=>{
 const gate=hold(),started=[];
 const bus=new EventBus({stateDir:dir,maxActiveKeys:2,maxPendingTotal:8,agentLoop:{async run(t){started.push(t.sessionKey);await gate.promise;return {ok:true}}}});
 const pending=['bg1','bg2','bg3','bg4','owner:private'].map(k=>bus.enqueue({sessionKey:k,ownerChat:k==='owner:private',isOwner:k==='owner:private',trusted:true}));
 await Promise.resolve();const before=[...started];const drained=bus.drain();
 const late=await Promise.race([bus.enqueue({sessionKey:'late'}),new Promise(r=>setTimeout(()=>r({hang:true}),30))]);gate.release();
 const outcomes=await Promise.all(pending);await drained;
 assert.deepEqual(before,['bg1','bg2']);assert.equal(started[2],'owner:private');
 assert.equal(late.blocked,true);assert.ok(outcomes.every(o=>o.ok));assert.ok(!started.includes('late'));
}));
test('A: 全局待处理上限且主动取消的队列任务不调用模型',env(async dir=>{
 const gate=hold(),started=[];const bus=new EventBus({stateDir:dir,maxActiveKeys:1,maxPendingTotal:2,agentLoop:{async run(t){started.push(t.sessionKey);await gate.promise;return {ok:true}}}});
 const a=bus.enqueue({sessionKey:'a'}),ctrl=new AbortController(),b=bus.enqueue({sessionKey:'b',signal:ctrl.signal}),c=bus.enqueue({sessionKey:'c'});
 const excess=bus.enqueue({sessionKey:'d'});ctrl.abort();gate.release();const rs=await Promise.all([a,b,c,excess]);
 assert.equal(rs[1].ok,false);assert.equal(rs[3].dropped,true);assert.deepEqual(started,['a','c']);
}));
test('A: 旧版合法会话可读，别名不可覆盖，损坏文件不得被当作空白覆盖',env(async dir=>{
 const s=new SessionStore(dir),old=path.join(dir,'owner_private.json');fs.writeFileSync(old,JSON.stringify({sessionKey:'owner:private',messages:[{role:'user',content:'legacy'}]}));
 assert.equal(s.load('owner:private').messages[0].content,'legacy');s.appendMessages('owner_private',[{role:'user',content:'alias'}]);
 assert.equal(s.load('owner:private').messages[0].content,'legacy');assert.deepEqual(s.load('owner_private').messages.map(x=>x.content),['alias']);
 s.reset('owner_private');assert.equal(s.load('owner:private').messages.length,1);fs.writeFileSync(old,'{corrupt');
 assert.throws(()=>s.appendMessages('owner:private',[{role:'user',content:'lost'}]));assert.equal(fs.readFileSync(old,'utf8'),'{corrupt');
}));
function routeResponse(){const res=new EventEmitter();Object.assign(res,{headersSent:false,writableEnded:false,chunks:[],writeHead(code){this.statusCode=code;this.headersSent=true},write(v){this.chunks.push(String(v))},end(v){if(v)this.write(v);this.writableEnded=true;this.emit('close')}});return res}
function routeReq(){const req=Readable.from([Buffer.from(JSON.stringify({sessionKey:'owner:private',message:'fixture'}))]);req.method='POST';return req}
test('A: 控制台普通与 SSE 实际路由同 QQ 使用会话队列；运行中重置拒绝',env(async dir=>{
 const gate=hold(),started=[],rows=[];const agentLoop={async run(t){started.push(t.category);await gate.promise;return {ok:true,replyText:'offline'}}};
 const bus=new EventBus({stateDir:dir,agentLoop});const app={getConfig:()=>({ownerQQ:'fixture',characterId:'vela'}),eventBus:bus,agentLoop,sessionStore:{reset(){throw Error('unexpected reset')}},memoryService:{appendMessage:()=>rows.push('user'),appendSelf:()=>rows.push('self')}};
 const first=bus.enqueue({sessionKey:'owner:private',category:'qq'});let r=routeResponse(),s=routeResponse(),rr=routeResponse();
 const reqs=[handleBrainRoutes({app,auth:{requireLocalOrAllowedWrite:()=>true},req:routeReq(),res:r,url:new URL('http://fixture/api/brain/chat')}),handleBrainRoutes({app,auth:{requireLocalOrAllowedWrite:()=>true},req:routeReq(),res:s,url:new URL('http://fixture/api/brain/chat/stream')})];
 await new Promise(r=>setTimeout(r,20));const pre=[...started];await handleBrainRoutes({app,auth:{requireLocalOrAllowedWrite:()=>true},req:routeReq(),res:rr,url:new URL('http://fixture/api/brain/sessions/reset')}).catch(e=>{rr.error=e});
 gate.release();await Promise.all([first,...reqs]);assert.deepEqual(pre,['qq']);assert.deepEqual(started,['qq','other','other']);assert.equal(rr.statusCode,409);assert.equal(rows.filter(x=>x==='user').length,2);
}));
test('A: QQ 相同消息的重放只进入一次记忆、模型和回执（异主体同编号不误判）',env(async dir=>{
 const app=createStellarLiteApp({dataDir:dir});try{
  const cfg=app.getConfig();Object.assign(cfg,{characterId:'vela',ownerQQ:'98765001',qq:{...cfg.qq,enabled:true,debounceMs:0,allowAllWhenEmpty:true,autoTextHelper:false},snowluma:{enabled:true},subbrains:{enabled:false},work:{...cfg.work,delegation:{enabled:false}}});app.memoryService.syncConfig(cfg);
  let calls=0;app.llmClient.chat=async()=>{calls++;return {model:'offline',attempts:1,usage:{},message:{role:'assistant',content:'fixture'}}};app.onebot.sendPrivateMsg=async()=>({message_id:'fixture-receipt'});
  const mk=user=>JSON.stringify({post_type:'message',message_type:'private',self_id:8880002,user_id:user,message_id:'same-id',sender:{nickname:'fixture'},message:[{type:'text',data:{text:'fixture'}}]});
  await app.qqWs._handleFrame(mk('98765001'));await app.qqWs._handleFrame(mk('98765001'));await app.qqWs._handleFrame(mk('98765002'));
  assert.equal(app.socialStore.get('private:98765001').recentMessages.filter(v=>v.messageId==='same-id').length,1);
  assert.equal(app.socialStore.get('private:98765002').recentMessages.filter(v=>v.messageId==='same-id').length,1);assert.equal(calls,2);
 }finally{app.stop()}
}));

import { LlmClient } from '../core/brain/llm-client.js';
const sseEvent=x=>'data: '+JSON.stringify(x)+'\r\n\r\n';
const chunk=(delta,finish_reason)=>({choices:[{index:0,delta,...(finish_reason?{finish_reason}:{})}]});
const tool=(id,index=0,args='{}')=>({index,id,type:'function',function:{name:'fixture_read',arguments:args}});
const client=()=>new LlmClient({model:{baseUrl:'https://fixture.invalid/v1',apiKey:'fixture-only',model:'fixture'}});
async function fixtureFetch(fn,run){const old=globalThis.fetch;globalThis.fetch=fn;try{return await run()}finally{globalThis.fetch=old}}
const sseResponse=text=>new Response(text,{headers:{'content-type':'text/event-stream'}});
test('B: 无终止的工具流、损坏 JSON、重复工具编号与长度截断都不得作为成功返回',async()=>{
 for(const stream of [
  sseEvent(chunk({tool_calls:[tool('partial')]})),
  'data: {bad}\n\n',
  sseEvent(chunk({tool_calls:[tool('same',0),tool('same',1)]},'tool_calls'))+'data: [DONE]\n\n',
  sseEvent(chunk({tool_calls:[tool('trunc')]},'length'))+'data: [DONE]\n\n',
  sseEvent(chunk({tool_calls:[tool('invalid',0,'{')]},'tool_calls'))+'data: [DONE]\n\n'
 ])await fixtureFetch(async()=>sseResponse(stream),()=>assert.rejects(client().chatStream({retryDelaysMs:[]})));
});
test('B: 多行 SSE 数据、UTF-8 逐字节拆分、工具参数跨片及终止与 usage 兼容',async()=>{
 const doc='data: {"choices":[{"index":0,\r\ndata: "delta":{"content":"中文"}}]}\r\n\r\n'+
   sseEvent(chunk({tool_calls:[tool('unique',0,'{"q":')]}))+sseEvent(chunk({tool_calls:[{index:0,function:{arguments:'"测试"}'}}]},'tool_calls'))+
   sseEvent({choices:[],usage:{prompt_tokens:11}})+'data: [DONE]\r\n\r\n';
 const bytes=new TextEncoder().encode(doc);let i=0;const deltas=[];
 const stream=new ReadableStream({pull(c){if(i<bytes.length)c.enqueue(bytes.slice(i,i+++1));else c.close()}});
 const r=await fixtureFetch(async()=>new Response(stream,{headers:{'content-type':'text/event-stream'}}),()=>client().chatStream({retryDelaysMs:[],onDelta:v=>deltas.push(v)}));
 assert.equal(r.message.content,'中文');assert.equal(r.message.tool_calls[0].function.arguments,'{"q":"测试"}');assert.equal(r.usage.prompt_tokens,11);assert.deepEqual(deltas,['中文']);
});
test('B: 流式和非流式 JSON 兼容响应都拒绝重复工具 ID；prepareAttempt 期间取消不得 fetch',async()=>{
 const msg={role:'assistant',tool_calls:[tool('same'),tool('same')]};
 for(const mode of ['chat','chatStream'])await fixtureFetch(async()=>new Response(JSON.stringify({choices:[{message:msg,finish_reason:'tool_calls'}]}),{headers:{'content-type':'application/json'}}),()=>assert.rejects(client()[mode]({retryDelaysMs:[]})));
 const ctrl=new AbortController();let reached=0;
 await fixtureFetch(async()=>{reached++;return new Response('{}')},()=>assert.rejects(client().chat({signal:ctrl.signal,prepareAttempt:()=>{ctrl.abort();return {}},retryDelaysMs:[]})));
 assert.equal(reached,0);
});
test('B: 成对历史不得保留重复工具回复或相同 ID 的多个 assistant tool_calls',()=>{
 const a={role:'assistant',tool_calls:[{id:'one'},{id:'two'}]},r1={role:'tool',tool_call_id:'one',content:'first'},r2={role:'tool',tool_call_id:'two',content:'second'};
 const result=sanitizeToolCallPairs([a,r1,r1,r2]);assert.deepEqual(result.messages,[a,r1,r2]);
 const dup={role:'assistant',tool_calls:[{id:'one'},{id:'one'}]};assert.deepEqual(sanitizeToolCallPairs([dup,r1]).messages,[]);
});

import zlib from 'node:zlib';
import { extractDocument } from '../tools/media/doc-extract.js';
import { readTabularBuffer } from '../core/work/finance/tabular-reader.js';
import { parseZipBatchMaterial } from '../core/work/finance/zip-adapter.js';
const checksum=b=>{let c=0xffffffff;for(const v of b){c^=v;for(let i=0;i<8;i++)c=(c&1)?(0xedb88320^(c>>>1)):c>>>1}return (c^0xffffffff)>>>0};
function zipFixture(entries){const locals=[],central=[];let offset=0;
 for(const [name,body,opts={}] of entries){const n=Buffer.from(name),v=Buffer.from(body),method=opts.method||0,comp=method===8?zlib.deflateRawSync(v):v,rawSize=opts.rawSize??v.length,crc=opts.crc??checksum(v);
  const l=Buffer.alloc(30),c=Buffer.alloc(46);l.writeUInt32LE(0x04034b50);l.writeUInt16LE(20,4);l.writeUInt16LE(method,8);l.writeUInt32LE(crc,14);l.writeUInt32LE(comp.length,18);l.writeUInt32LE(rawSize,22);l.writeUInt16LE(n.length,26);
  c.writeUInt32LE(0x02014b50);c.writeUInt16LE(20,6);c.writeUInt16LE(method,10);c.writeUInt32LE(crc,16);c.writeUInt32LE(comp.length,20);c.writeUInt32LE(rawSize,24);c.writeUInt16LE(n.length,28);c.writeUInt32LE(offset,42);
  locals.push(l,n,comp);central.push(c,n);offset+=30+n.length+comp.length;
 }const cd=Buffer.concat(central),e=Buffer.alloc(22);e.writeUInt32LE(0x06054b50);e.writeUInt16LE(entries.length,8);e.writeUInt16LE(entries.length,10);e.writeUInt32LE(cd.length,12);e.writeUInt32LE(offset,16);return Buffer.concat([...locals,cd,e])
}
test('C: 普通文档拒绝声明/实际大小不一致、CRC损坏、重复条目、路径跳转；合法 STORED 和 DEFLATE 仍可读',async()=>{
 const word='word/document.xml',text='<w:document><w:p><w:t>fixture</w:t></w:p></w:document>';
 for(const entries of [[[word,text,{rawSize:1}]],[[word,text,{crc:0}]],[[word,text],[word,text]],[[word,text],['../outside.xml','x']]]){
   const r=await extractDocument({buffer:zipFixture(entries),fileName:'fixture.docx'});assert.equal(r.ok,false,JSON.stringify(entries));
 }
 for(const method of [0,8]){const r=await extractDocument({buffer:zipFixture([[word,text,{method}]]),fileName:'fixture.docx'});assert.ok(r.ok&&r.text.includes('fixture'))}
});
test('C: 财务 ZIP 与表格容器拒绝重复物理路径；直接声明错误成员不会计为成功',async()=>{
 const workbook='xl/workbook.xml',xml='<workbook/>';
 assert.throws(()=>readTabularBuffer(zipFixture([[workbook,xml],[workbook,xml]])),e=>/zip_/.test(e.code));
 await assert.rejects(()=>parseZipBatchMaterial(zipFixture([['sample.csv','x'],['sample.csv','y']])),e=>/zip_/.test(e.code));
 const r=await parseZipBatchMaterial(zipFixture([['sample.csv','x,y\n1,2',{rawSize:1}]]));
 // preserve existing archive partial-failure semantics; do not silently count this member as extracted
 assert.ok(r.archiveManifest.failedMembers.length===1);
});

import { estimateMessagesTokens } from '../core/brain/context-assembler.js';
test('D: 压缩最多对每条消息扫描常数次，与旧后缀精确预算和切分边界相同',async()=>{
 let reads=0;const rows=Array.from({length:500},(_,i)=>({role:i%2?'assistant':'user',eventText:'fixture'+i,get content(){reads++;return '合成材料夹具'.repeat(15)}}));
 const fake=Object.create(SessionStore.prototype);fake.load=()=>({messages:rows,summary:'',compactedCount:0});fake.save=(k,s)=>s;
 const before=estimateMessagesTokens(rows),target=24000;let expected=0;
 for(let i=2;i<rows.length;i+=2){if(1000+estimateMessagesTokens(rows.slice(i))<=target){expected=i;break}}
 const expectedTokens=estimateMessagesTokens(rows.slice(expected));reads=0;
 const out=fake.compactForPressure('fixture',{baseTokens:1000,thresholdTokens:40000});
 assert.ok(out.compacted);assert.equal(out.beforeHistoryTokens,before);assert.equal(out.droppedCount,expected);assert.equal(out.afterHistoryTokens,expectedTokens);
 assert.ok(reads<rows.length*6,'repeated suffix scans: '+reads);
});
test('D: 精确后缀预算兼容中文/代理对/数组、图片与工具调用；保留 JSON 估算唯一口径',async()=>{
 const {estimateHistorySuffixTokens}=await import('../core/brain/context-assembler.js');
 const rows=[{role:'user',content:[{type:'text',text:'中文😃'},{type:'image_url',image_url:{url:'data:fake'}}]},{role:'assistant',tool_calls:[{id:'x',function:{arguments:'{}'}}]},{role:'tool',tool_call_id:'x',content:'ok\n你好'},null,{role:'user',content:[{type:'text',text:'混合 English\u0000'}]}];
 const suffix=estimateHistorySuffixTokens(rows);
 for(let i=0;i<=rows.length;i++)assert.equal(suffix[i],estimateMessagesTokens(rows.slice(i)),String(i));
});

import * as biliPool from '../tools/bili/watch-pool.mjs';
import * as qzonePool from '../tools/qzone/seen-pool.mjs';
test('E: 足迹池查询不清理别的日期，过期写入不误删今天，非日期不允许作为路径',env(async dir=>{
 const paths={dataDir:dir,biliDir:path.join(dir,'bili')},today=biliPool.localDay(),older='2000-01-01';
 for(const [pool,item] of [[biliPool,{bvid:'BV1xx411c7mD'}],[qzonePool,{tid:'fixture'}]]){
  pool.writeDay(paths,today,[item]);pool.writeDay(paths,older,[item]);
  assert.equal(pool.listToday(paths,{day:today}).length,1);assert.ok(fs.existsSync(pool.indexPath(paths,older)));
  pool.upsertItem(paths,item,{day:older});assert.ok(fs.existsSync(pool.indexPath(paths,today)));
  assert.throws(()=>pool.writeDay(paths,'../escape',[]));assert.throws(()=>pool.dayDir(paths,'..'));
  pool.prunePool(paths,today);assert.equal(fs.existsSync(pool.indexPath(paths,older)),false);
 }
}));

import { ToolRegistry } from '../tools/registry.js';
test('E: 工具分层参数只按实际执行的合并规则用于读写分类、预算和观察，不读取被覆盖的副本',async()=>{
 const {resolveToolInvocation,isReadOnlyToolCall}=await import('../tools/invocation.js');
 const args={tool:'web',action:'fetch',url:'https://actual.invalid',offset:2,params:{action:'search',url:'https://stale.invalid',offset:1}};
 let executed;
 const r=new ToolRegistry({getConfig:()=>({}),handlers:{web:async a=>(executed=a,{ok:true})}});
 await r.execute('tool_use',args,{});
 assert.deepEqual(resolveToolInvocation('tool_use',args).args,executed);
 assert.equal(executed.url,'https://actual.invalid');
 assert.equal(isReadOnlyToolCall('tool_use',{tool:'memory',action:'claim_save',params:{action:'search'}}),false);
 assert.equal(isReadOnlyToolCall('tool_use',{tool:'memory',action:'',params:{action:'search'}}),false);
});

test('E: QQ wrapper 顶层覆盖参数时，终稿及回执观察必须对应真正送出的文字',env(async dir=>{
 const app=createStellarLiteApp({dataDir:dir});try{
  const owner='98765401',key='private:'+owner,id='current-msg',text='fixture',cfg=app.getConfig();
  Object.assign(cfg,{characterId:'vela',ownerQQ:owner,qq:{...cfg.qq,enabled:true,autoTextHelper:false},snowluma:{enabled:true},subbrains:{enabled:false},work:{...cfg.work,delegation:{enabled:false}}});app.memoryService.syncConfig(cfg);
  const {bindOwnerEvidence}=await import('../core/brain/owner-evidence.js');
  let delivered='',calls=0;app.onebot.sendPrivateMsg=async(id,parts)=>{delivered=Array.isArray(parts)?parts.map(p=>p.data?.text||'').join(''):String(parts);return {message_id:'fixture-sent'}};
  app.llmClient.chat=async()=>{calls++;return calls===1?{model:'fixture',attempts:1,usage:{},message:{role:'assistant',tool_calls:[{id:'reply',type:'function',function:{name:'tool_use',arguments:JSON.stringify({tool:'qq',action:'reply_and_finish',messages:['actual'],token:app.socialStore.get(key).agentToken,params:{action:'reply_and_finish',messages:['overridden']}})}}]}}:{model:'fixture',attempts:1,usage:{},message:{role:'assistant',content:'extra'}}};
  const r=await app.eventBus.enqueue({sessionKey:'owner:private',conversationKey:key,category:'qq',audience:'owner',eventType:'qq:owner',isOwner:true,ownerChat:true,trusted:true,peerId:owner,requestMessageId:id,eventSummary:text,queryText:text,ownerEvidence:bindOwnerEvidence(cfg,{userId:owner,key,messageId:id,ownerRawText:text})});
  assert.equal(delivered,'actual');assert.equal(r.replyText,delivered);assert.equal(calls,1);
 }finally{app.stop()}
}));
