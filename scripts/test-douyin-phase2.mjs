import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createTimeline, timelineAssetDir, timelineFilePath, summarizeTimeline } from '../core/video/timeline.js';
import { VideoAttachmentRegistry, videoAttachmentRegistry, isVideoAttachmentName, isVideoAttachmentRef } from '../core/qq/video-attachments.js';
import { shareCardRoleKey } from '../core/qq/share-card-registry.js';
import { pendingVisionAckCount, acknowledgeVisionAck, clearVisionAcks, registerVisionAck } from '../core/video/vision-acks.js';
import { DouyinSourceStore } from '../tools/media/douyin/source.js';
import { DouyinService } from '../tools/media/douyin/service.js';
import { createDouyinSourceProvider } from '../tools/media/douyin/provider.js';
import { canonicalVideoUrl } from '../tools/media/douyin/parse.js';
import { createMediaTool } from '../tools/media/index.js';
import { createStellarLiteApp } from '../core/app.js';
import { QqWsTrigger, parseOneBotMessage } from '../triggers/qq-ws.js';
let passed=0; const failures=[];
async function check(name,fn){try{await fn();passed++;console.log('ok - '+name);}catch(e){failures.push(name);console.error('FAIL - '+name+'\n'+String(e&&e.stack||e).slice(0,3500));}}
const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'stellar-dy-p2-'));
const ID='7685680181588391615';
const ctxA={isOwner:true,trusted:true,audience:'owner',conversationKey:'private:10001',sessionKey:'private:10001',requestMessageId:'msg-1'};
const ctxB={...ctxA,conversationKey:'private:10002',sessionKey:'private:10002',requestMessageId:'msg-2'};
function makePaths(n){const d=path.join(tmp,n); fs.mkdirSync(path.join(d,'media'),{recursive:true}); fs.mkdirSync(path.join(d,'files'),{recursive:true}); fs.mkdirSync(path.join(d,'state'),{recursive:true}); return {dataDir:d,mediaDir:path.join(d,'media'),filesDir:path.join(d,'files'),stateDir:path.join(d,'state')};}
function tlFor(contentId,partId,extra={}){const t=createTimeline({contentId,partId,durationSec:25,title:'附件测试'}); t.speech=[{id:'s1',kind:'speech',origin:'asr',startSec:11.8,endSec:12.6,text:'价格是99元',available:true}]; t.ocr=[{id:'o1',kind:'ocr',origin:'ocr',startSec:12,endSec:12,timeSec:12,text:'价格89元'}]; t.processing={speech:{status:'ready'},ocr:{status:'ready'}}; if(extra.key){t.localAvailable.keyframes=[{id:'k1',timeSec:12,file:'k1.jpg',reason:'test',bytes:4}];} return t;}
await check('QQ 视频附件注册表：owner/角色/会话/消息/过期隔离与撤销',async()=>{
  const P=makePaths('reg'); const rk=shareCardRoleKey(P,{characterId:'cetus'}); let now=1000000; const reg=new VideoAttachmentRegistry({ttlMs:1000,now:()=>now});
  const files=[{name:'clip.MP4',size:12,fileId:'f1',fileHash:'h',resolveUrl:async()=>'https://cdn.example/a.mp4'}];
  const out=reg.register({roleKey:rk,sessionKey:ctxA.conversationKey,messageId:ctxA.requestMessageId,files});
  assert.equal(out.length,1); assert.match(out[0].ref,/^vfile:[0-9a-f]{36}$/); assert.equal(out[0].name,'clip.MP4'); assert.equal(isVideoAttachmentName('a.mp4'),true); assert.equal(isVideoAttachmentName('a.txt'),false); assert.equal(isVideoAttachmentRef(out[0].ref),true);
  const ok=reg.resolve(out[0].ref,{roleKey:rk,context:ctxA}); assert.equal(ok.ok,true); assert.equal(ok.file.name,'clip.MP4'); assert.equal(typeof ok.resolveUrl,'function');
  assert.equal(reg.resolve(out[0].ref,{roleKey:rk,context:{...ctxA,conversationKey:ctxB.conversationKey}}).code,'attachment_ref_invalid');
  assert.equal(reg.resolve(out[0].ref,{roleKey:rk,context:{...ctxA,requestMessageId:'msg-other'}}).code,'attachment_ref_invalid');
  assert.equal(reg.resolve(out[0].ref,{roleKey:rk,context:{...ctxA,isOwner:false}}).code,'attachment_owner_only');
  assert.equal(reg.resolve(out[0].ref,{roleKey:shareCardRoleKey(makePaths('reg-other'),{}),context:ctxA}).code,'attachment_ref_invalid');
  const same=reg.register({roleKey:rk,sessionKey:ctxA.conversationKey,messageId:ctxA.requestMessageId,files}); assert.equal(same[0].ref,out[0].ref);
  now+=1001; assert.equal(reg.resolve(out[0].ref,{roleKey:rk,context:ctxA}).code,'attachment_ref_invalid');
  const o2=reg.register({roleKey:rk,sessionKey:ctxA.conversationKey,messageId:'msg-3',files}); assert.equal(reg.revoke(o2[0].ref),true); assert.equal(reg.resolve(o2[0].ref,{roleKey:rk,context:{...ctxA,requestMessageId:'msg-3'}}).ok,false);
});
await check('saveBuffer 原片字节：哈希私有落盘/cached复用/无视频轨拒绝且清理',async()=>{
  const root=path.join(tmp,'savebuf'); const data=Buffer.from('this-is-a-fake-video-bytes-payload'); const hh=crypto.createHash('sha256').update(data).digest('hex');
  let haveVideo=true; const store=new DouyinSourceStore({rootDir:root,roleId:'role-a',probeMediaFn:async()=>({available:true,hasVideo:haveVideo,hasAudio:false,durationSec:12.5,width:180,height:320}),ensurePrivateTreeImpl:async(d)=>{await fs.promises.mkdir(d,{recursive:true});}});
  const a=await store.saveBuffer({buffer:data,fileName:'my.MP4'}); assert.equal(a.hash,hh); assert.equal(a.cached,false); assert.equal(a.width,180); assert.equal(fs.readFileSync(a.file).toString(),data.toString()); assert.ok(a.file.includes('attachments'));
  const b=await store.saveBuffer({buffer:data}); assert.equal(b.cached,true); assert.equal(b.file,a.file);
  const badRoot=path.join(root,'bad'); haveVideo=false; const bad=new DouyinSourceStore({rootDir:badRoot,roleId:'role-a',probeMediaFn:async()=>({available:true,hasVideo:false,hasAudio:false,durationSec:1}),ensurePrivateTreeImpl:async(d)=>{await fs.promises.mkdir(d,{recursive:true});}});
  await assert.rejects(()=>bad.saveBuffer({buffer:data}),e=>e.code==='attachment.no_video');
  const parts=[]; (function walk(d){if(!fs.existsSync(d))return;for(const e of fs.readdirSync(d,{withFileTypes:true})){const f=path.join(d,e.name); if(e.isDirectory())walk(f); else if(e.name.endsWith('.part'))parts.push(f);}})(badRoot); assert.equal(parts.length,0);
  const ac=new AbortController(); ac.abort(); await assert.rejects(()=>store.saveBuffer({buffer:data,signal:ac.signal}),e=>e.code==='douyin.cancelled');
});
await check('attachmentRef：QQ文件→保存/分析→无音轨降级→watchRef追问→视觉ack，不伪造作品ID',async()=>{
  videoAttachmentRegistry.reset(); clearVisionAcks(); const P=makePaths('svc-att'); const cfg={characterId:'cetus',ownerQQ:'10001'}; const rk=shareCardRoleKey(P,cfg);
  const data=Buffer.from('fake-mp4-for-attachment-unit'); const hash=crypto.createHash('sha256').update(data).digest('hex'); const srcFile=path.join(P.dataDir,'saved-att.mp4'); fs.writeFileSync(srcFile,data);
  const bucket='https://cdn.example/qq/'+hash+'.mp4'; let fetchedUrl=''; const reg=videoAttachmentRegistry.register({roleKey:rk,sessionKey:ctxA.conversationKey,messageId:ctxA.requestMessageId,files:[{name:'我的视频.mp4',size:data.length,fileId:'x',fileHash:'h',resolveUrl:async()=>bucket}]});
  const base=path.join(P.dataDir,'timelines'); const partId='attachment-'+hash.slice(0,16); const at=timelineAssetDir(base,partId); fs.mkdirSync(at,{recursive:true}); fs.writeFileSync(path.join(at,'k1.jpg'),Buffer.from([0xff,0xd8,0xff,0xd9]));
  const timeline=tlFor('attachment:'+hash.slice(0,16),partId,{key:true}); const timelineFile=timelineFilePath(base,timeline.partId); let flowInput=null;
  const store={saveBuffer:async()=>({file:srcFile,hash,rootDir:P.dataDir,roleId:'cetus',durationSec:25,width:180,height:320,hasAudio:false,sizeBytes:data.length,cached:false,refreshed:false})};
  const svc=new DouyinService({paths:P,getConfig:()=>cfg,sourceStore:store,safeFetchResourceImpl:async(u)=>{fetchedUrl=u;return{statusCode:200,headers:{'content-type':'video/mp4'},buffer:data};},watchFlowFn:async(input)=>{flowInput=input;return{ok:true,status:'ready',detailLevel:'detailed',timelineFile,timeline,partId:input.partId,localAsr:{status:'unavailable',available:false},localOcr:{status:'ready',ok:true},cached:false,code:''};},probeMediaFn:async()=>({available:true,hasVideo:true,hasAudio:false,durationSec:25,width:180,height:320})});
  const r=await svc.watch({attachmentRef:reg[0].ref,detailLevel:'detailed'},ctxA);
  assert.equal(r.ok,true); assert.equal(r.sourceKind,'user_file'); assert.equal(r.platform,'local_video'); assert.equal(r.title,'我的视频.mp4'); assert.equal(r.videoId,undefined); assert.equal(r.url,undefined); assert.ok(r.watchRef); assert.equal(fetchedUrl,bucket);
  assert.equal(flowInput.contentId,'attachment:'+hash.slice(0,16)); assert.equal(flowInput.partId,partId); assert.equal('cid' in flowInput,false); assert.equal(flowInput.shortForm,true); assert.equal(flowInput.expectedHash,hash);
  assert.ok(r.warnings.some(w=>w.code==='video.no_audio')); assert.ok(Array.isArray(r.__visionImages)&&r.__visionImages.length>=1); assert.ok(Array.isArray(r.__visionAckIds)&&r.__visionAckIds.length>=1); assert.ok(r.visualSelection.imageCount>=1);
  const pendingBefore=pendingVisionAckCount(); assert.ok(pendingBefore>=1); const beforeSeen=timeline.modelSeen.length; for(const tok of r.__visionAckIds) assert.equal(acknowledgeVisionAck(tok),true); assert.equal(timeline.modelSeen.length,beforeSeen+1); assert.equal(acknowledgeVisionAck(r.__visionAckIds[0]),false); const summary=summarizeTimeline(timeline); assert.ok(summary.modelSeen.acks>=1);
  const q=await svc.query({watchRef:r.watchRef,atSec:12},ctxA); assert.equal(q.ok,true); assert.equal(q.sourceKind,'user_file'); assert.equal(q.videoId,undefined); assert.equal(q.url,undefined); assert.equal(q.conflicts.count,1); assert.ok(q.hits.some(h=>h.axis==='speech')&&q.hits.some(h=>h.axis==='ocr'));
  const qNull=await svc.query({watchRef:r.watchRef,atSec:null},ctxA); assert.equal(qNull.ok,true); assert.equal(qNull.hits.length,0);
  const qNeg=await svc.query({watchRef:r.watchRef,atSec:-1},ctxA); assert.equal(qNeg.code,'douyin.at_sec_invalid'); assert.equal(qNeg.platform,'local_video'); assert.equal(/抖音|作品/.test(qNeg.error),false);
  const qOut=await svc.query({watchRef:r.watchRef,atSec:999},ctxA); assert.equal(qOut.code,'douyin.at_sec_invalid'); assert.equal(qOut.platform,'local_video'); assert.equal(/抖音|作品/.test(qOut.error),false);
  const q0=await svc.query({watchRef:r.watchRef,atSec:0},ctxA); assert.equal(q0.ok,true);
  const bad=await svc.query({watchRef:r.watchRef,atSec:12},ctxB); assert.equal(bad.code,'douyin.watch_ref_invalid'); assert.equal(bad.platform,'local_video'); assert.equal(/抖音|作品/.test(bad.error),false);
  const denyQ=await svc.query({watchRef:r.watchRef,atSec:12},{...ctxA,isOwner:false}); assert.equal(denyQ.code,'douyin.owner_only'); assert.equal(denyQ.platform,'local_video'); assert.equal(/抖音|作品/.test(denyQ.error),false);
  const denied=await svc.watch({attachmentRef:reg[0].ref,detailLevel:'detailed'},{...ctxA,isOwner:false}); assert.equal(denied.code,'douyin.owner_only'); assert.equal(denied.platform,'local_video'); assert.equal(/抖音|作品/.test(denied.error),false);
  const wrongCtx=await svc.watch({attachmentRef:reg[0].ref,detailLevel:'detailed'},{...ctxA,conversationKey:ctxB.conversationKey,sessionKey:ctxB.sessionKey,requestMessageId:'msg-z'}); assert.equal(wrongCtx.code,'douyin.attachment_ref_invalid'); assert.equal(wrongCtx.platform,'local_video'); assert.equal(/抖音|作品/.test(wrongCtx.error),false);
  assert.equal(videoAttachmentRegistry.isActive(reg[0].ref),true); videoAttachmentRegistry.revoke(reg[0].ref); assert.equal(videoAttachmentRegistry.isActive(reg[0].ref),false);
  const revoked=await svc.query({watchRef:r.watchRef,atSec:12},ctxA); assert.equal(revoked.code,'douyin.attachment_ref_invalid'); assert.equal(revoked.platform,'local_video'); assert.equal(/抖音|作品/.test(revoked.error),false);
});
await check('正式工厂与 ToolRegistry：核心 app 把 douyinProvider 注入 media；两角色分别获取自身结果',async()=>{
  const seen=[]; const results=[];
  for(const role of ['cetus','vela']){ const dir=fs.mkdtempSync(path.join(tmp,role+'-')); const provider={kind:'test-ready',async status(){return 'ready';},async resolve(req){seen.push([role,req.videoId]); return {kind:'metadata',videoId:req.videoId,meta:{videoId:req.videoId,desc:'provider '+role,title:'provider '+role,author:{nickname:'作者'+role},durationSec:1,width:1,height:1},reason:''};}};
    const app=createStellarLiteApp({dataDir:dir,douyinProvider:provider}); const c=app.getConfig(); c.ownerQQ='10001'; c.characterId=role; c.console={...(c.console||{}),instanceId:role};
    const ctx={isOwner:true,trusted:true,audience:'owner',conversationKey:'private:10001',sessionKey:'private:10001',requestMessageId:'msg-f-'+role};
    const w=await app.registry.execute('tool_use',{tool:'media',action:'douyin_watch',params:{url:'https://www.douyin.com/video/'+ID,detailLevel:'fast'}},ctx);
    assert.ok(w); results.push(w);
    try{app.stop?.();}catch{}
  }
  const dp=createDouyinSourceProvider(); assert.equal(await dp.status(),'disabled'); assert.equal((await dp.resolve({videoId:ID})).kind,'unavailable');
  assert.equal(seen.length,2);
  for(const rr of results){assert.equal(rr.title?.startsWith('provider '),true); assert.equal(rr.metadataSource,'provider-metadata');}
});
await check('QQ 入站：file/video段→owner私聊视频附件引用→onebot文件URL解析',async()=>{
  videoAttachmentRegistry.reset(); const P=makePaths('qq-ingest'); const cfg={ownerQQ:'10001',characterId:'cetus',selfName:'Cetus',qq:{debounceMs:0,allowPrivates:['10001']},snowluma:{enabled:true}};
  const parsed=parseOneBotMessage([{type:'file',data:{name:'clip.mp4',file_size:12,file_id:'fid-1',file_hash:'hash1',url:'https://cdn.example/qqfile/clip.mp4'}},{type:'video',data:{file:'vid-2',file_size:22,file_id:'vid-id',url:'https://cdn.example/qqfile/vid2.mp4'}}]);
  assert.equal(parsed.files.length,2); assert.equal(parsed.files[1].name,'vid-2.mp4'); assert.equal(parsed.files[1].fromVideo,true); assert.ok(parsed.plain.includes('[文件: clip.mp4]')&&parsed.plain.includes('[视频]'));
  parsed.files[0].url=''; let captured=null; let getUrlCalls=0;
  const socialStore={appendInbound:(key,msg)=>{captured={key,msg}; const item={seq:1,at:Date.now(),isSelf:false,userId:msg.userId,messageId:msg.messageId,plain:msg.plain,text:msg.text||'',files:msg.files,videoAttachmentRefs:msg.videoAttachmentRefs,hasMedia:msg.hasMedia,images:msg.images||[],records:[],cards:[]}; return {st:{unread:[item],recentMessages:[item],readThroughSeq:0,wakeConfig:{}},item};}};
  const q=new QqWsTrigger({getConfig:()=>cfg,socialStore,waitQueue:{notifyInbound(){},resetTurn(){}},memoryService:{appendMessage(){}},inboxStore:null,eventBus:{isStopped:()=>true},logger:{warn(){},info(){}},onOwnerCommand:async()=>({handled:true}),mind:null,onebot:{getPrivateFileUrl:async(u,f,h)=>{getUrlCalls++;return{url:'https://cdn.example/qqresolved/'+f+'.mp4'};},getGroupFileUrl:async()=>({})},reminderService:null,paths:P});
  const res=await q.ingestEvent({key:'private:10001',userId:'10001',sender:'主人',messageId:'msg-ing-1',plain:parsed.plain,text:parsed.plain,files:parsed.files,images:[],records:[],isPoke:false}); assert.equal(res.handledCommand,'owner_command');
  assert.ok(captured&&captured.msg.videoAttachmentRefs.length===2); assert.equal(captured.msg.hasMedia,true); const r1=captured.msg.videoAttachmentRefs[0].ref; assert.ok(videoAttachmentRegistry.isActive(r1));
  const ctx1={...ctxA,conversationKey:'private:10001',sessionKey:'private:10001',requestMessageId:'msg-ing-1'}; const got=videoAttachmentRegistry.resolve(r1,{roleKey:shareCardRoleKey(P,cfg),context:ctx1}); assert.equal(got.ok,true); assert.equal(await got.resolveUrl(),'https://cdn.example/qqresolved/fid-1.mp4'); assert.equal(getUrlCalls,1);
  assert.equal(videoAttachmentRegistry.resolve(r1,{roleKey:shareCardRoleKey(P,cfg),context:{...ctx1,isOwner:false}}).code,'attachment_owner_only');
});
await check('AgentLoop 视觉边界：成功请求含图片才回执；超过4张/无效图/部分图丢失/模型fallback不误确认；回执异常安全',async()=>{
  clearVisionAcks(); const {AgentLoop}=await import('../core/brain/agent-loop.js'); const {SessionStore}=await import('../core/brain/session-store.js');
  const app=createStellarLiteApp({dataDir:fs.mkdtempSync(path.join(tmp,'loop-'))}); const store=new SessionStore(path.join(tmp,'sess-'+Date.now()));
  let cb=0,mode='ok',step=0,imgs=[],acks=[]; const reqs=[];
  const registry={overviewText:()=> 'tools',openAiTools:()=>[],firstUseNotice:()=>'',async execute(){return {ok:true,__visionImages:imgs,__visionAckIds:acks};}};
  const tc={role:'assistant',content:'',tool_calls:[{id:'tc-v',type:'function',function:{name:'web',arguments:'{"action":"search","query":"x"}'}}]};
  const llm={async chat({messages}){reqs.push(JSON.parse(JSON.stringify(messages)));const last=messages[messages.length-1];const hasImg=Array.isArray(last?.content)&&last.content.some(p=>p.type==='image_url');if(step===0){step=1;return{model:'fake',attempts:1,usage:{prompt_tokens:100,completion_tokens:5},message:tc};}if(mode==='fallback'&&hasImg&&step===1){step=2;throw new Error('模型接口不支持 image_url');}return{model:'fake',attempts:1,usage:{prompt_tokens:100,completion_tokens:5},message:{role:'assistant',content:'完成'}};}};
  const usageLedger={checkBudget:()=>({allowed:true}),record:()=>({costCny:0,buckets:{cacheMiss:10,cacheHit:0,cacheWrite:0,output:5}})};
  const loop=new AgentLoop({paths:app.paths,getConfig:app.getConfig,sessionStore:store,usageLedger,registry,llmClient:llm,logger:{info(){},warn(){},error(){},debug(){}}});
  const run=async(key)=>{step=0; reqs.length=0; return await loop.run({sessionKey:key,conversationKey:'private:10001',category:'other',audience:'owner',isOwner:true,trusted:true,eventType:'chat',eventSummary:'视觉边界',maxRounds:2,toolsEnabled:true});};
  const img={mime:'image/png',base64:'iVBORw0KGgo=',label:'ok'};
  const tok1=registerVisionAck(()=>{cb++;}); imgs=[img];acks=[tok1];let r=await run('test:vision-ok');assert.equal(r.ok,true);assert.equal(cb,1);assert.equal(acknowledgeVisionAck(tok1),false);assert.equal(JSON.stringify(reqs).includes(tok1),false);
  const okReq=reqs[1]; const okMsg=okReq?.[okReq.length-1]; assert.equal(okMsg?.role,'user'); assert.ok(Array.isArray(okMsg?.content)); const seen=okMsg.content.filter(p=>p?.type==='image_url'); assert.equal(seen.length,1); assert.equal(seen[0].image_url?.url,'data:image/png;base64,'+img.base64); assert.equal(JSON.stringify(reqs).includes('__visionImages'),false); assert.equal(JSON.stringify(reqs).includes('__visionAckIds'),false);
  const tok2=registerVisionAck(()=>{cb++;});imgs=[{mime:'image/png',base64:'',label:'bad'}];acks=[tok2];r=await run('test:vision-invalid');assert.equal(r.ok,true);assert.equal(cb,1);assert.equal(acknowledgeVisionAck(tok2),true);assert.equal(cb,2);
  const tok2b=registerVisionAck(()=>{cb++;});imgs=[img,{mime:'image/png',base64:'',label:'partial-bad'}];acks=[tok2b];r=await run('test:vision-partial-loss');assert.equal(r.ok,true);assert.equal(cb,2);assert.equal(acknowledgeVisionAck(tok2b),true);assert.equal(cb,3);
  const partialReq=reqs[1];const partialMsg=partialReq?.[partialReq.length-1];assert.equal(partialMsg?.content?.filter(p=>p?.type==='image_url').length,1);
  const tok3=registerVisionAck(()=>{cb++;});imgs=[img,img,img,img,img];acks=[tok3];r=await run('test:vision-5');assert.equal(r.ok,true);assert.equal(cb,3);assert.equal(acknowledgeVisionAck(tok3),true);assert.equal(cb,4);
  const tok4=registerVisionAck(()=>{cb++;});imgs=[img];acks=[tok4];mode='fallback';r=await run('test:vision-fallback');assert.equal(r.ok,true);assert.equal(cb,4);assert.equal(acknowledgeVisionAck(tok4),true);assert.equal(cb,5);assert.ok(reqs.some(rq=>JSON.stringify(rq).includes('不支持直接查看图片')));mode='ok';
  const tok5=registerVisionAck(()=>{throw new Error('boom');});let threw=false;let ret;try{ret=acknowledgeVisionAck(tok5);}catch{threw=true;}assert.equal(threw,false);assert.equal(typeof ret,'boolean');
  const tok6=registerVisionAck(()=>{throw new Error('boom-in-loop');});imgs=[img];acks=[tok6];r=await run('test:vision-ack-throws');assert.equal(r.ok,true);assert.equal(cb,5);assert.equal(acknowledgeVisionAck(tok6),false);
  clearVisionAcks();
});
await check('provider grantId 撤销后旧 watchRef 失效',async()=>{
  const P=makePaths('grant');const cfg={characterId:'cetus',ownerQQ:'10001'};const dir=P.dataDir;const file=path.join(dir,'grant.mp4');const data=Buffer.from('grant-test-bytes');fs.writeFileSync(file,data);const hash=crypto.createHash('sha256').update(data).digest('hex');let valid=true;
  const provider={kind:'test',async status(){return valid?'ready':'expired';},async resolve(){return valid?{kind:'media',videoId:ID,meta:{videoId:ID,title:'授权来源',desc:'授权来源',durationSec:20,width:360,height:640,author:{nickname:'作者'},videoUrls:['https://v11-weba.douyinvod.com/f.mp4'],hasVideo:true},grantId:'grant-1'}:{kind:'unavailable',reason:'revoked'};},async isGrantValid(){return valid;}};
  const sourceStore={acquire:async()=>({file,hash,rootDir:dir,roleId:'cetus',durationSec:20,width:360,height:640,hasAudio:true,sizeBytes:data.length,cached:false,refreshed:true})};
  const base=path.join(dir,'timelines');const partId='grant-part';const timeline=tlFor('douyin:'+ID,partId);let flowInput=null;
  const svc=new DouyinService({paths:P,getConfig:()=>cfg,sourceProvider:provider,sourceStore,safeFetchResourceImpl:async()=>{throw new Error('network must not be called');},watchFlowFn:async(input)=>{flowInput=input;return{ok:true,status:'ready',detailLevel:'detailed',timelineFile:timelineFilePath(base,input.partId),timeline,partId:input.partId,localAsr:{status:'ok',ok:true},localOcr:{status:'ok',ok:true},cached:false,code:''};}});
  const r=await svc.watch({url:canonicalVideoUrl(ID),detailLevel:'detailed'},ctxA);assert.equal(r.ok,true);assert.equal(r.metadataSource,'authorized-provider');assert.equal(r.grantId,undefined);assert.equal(flowInput.expectedHash,hash);
  const q1=await svc.query({watchRef:r.watchRef,atSec:12},ctxA);assert.equal(q1.ok,true);valid=false;const q2=await svc.query({watchRef:r.watchRef,atSec:12},ctxA);assert.equal(q2.ok,false);assert.equal(q2.code,'douyin.watch_ref_invalid');
  const w2=await svc.watch({url:canonicalVideoUrl(ID),detailLevel:'fast'},ctxA);assert.equal(w2.ok,false);assert.equal(w2.code,'douyin.metadata_unavailable');
});
console.log('DOUYIN_PHASE2_TESTS_PASSED='+passed+' FAILED='+failures.length);
if(failures.length){console.error('FAILED: '+failures.join(' | '));process.exitCode=1;}
try{fs.rmSync(tmp,{recursive:true,force:true,maxRetries:4,retryDelay:50});}catch{}
