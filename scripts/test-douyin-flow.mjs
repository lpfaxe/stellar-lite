import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createTimeline } from '../core/video/timeline.js';
import { scanOptionsFromInput } from '../core/video/watch-flow.js';
import { safeFetchResource } from '../core/security/safe-fetch.js';
import { DouyinError, parseDouyinInput, parseDouyinUrl, canonicalVideoUrl } from '../tools/media/douyin/parse.js';
import { DouyinSourceStore, sha256File, DOUYIN_SOURCE_TTL_MS } from '../tools/media/douyin/source.js';
import { DouyinService, douyinPagePolicy, normalizeDouyinDetail, detailApiUrl } from '../tools/media/douyin/service.js';
import { createMediaTool } from '../tools/media/index.js';
import { ToolRegistry } from '../tools/registry.js';
import { getHelpText } from '../tools/help.js';

let passed=0; const failures=[];
async function check(name,fn){try{await fn();passed++;console.log('ok - '+name);}catch(e){failures.push(name);console.error('FAIL - '+name+'\n'+String(e&&e.stack||e).slice(0,3500));}}
const ID='7685680181588391615';
const tmpRoot=fs.mkdtempSync(path.join(os.tmpdir(),'stellar-douyin-'));
const mkPaths=(n)=>{const d=path.join(tmpRoot,n); fs.mkdirSync(path.join(d,'media'),{recursive:true}); fs.mkdirSync(path.join(d,'files'),{recursive:true}); return {dataDir:d,mediaDir:path.join(d,'media'),filesDir:path.join(d,'files'),stateDir:path.join(d,'state'),logsDir:path.join(d,'logs')};};
const ctxA={isOwner:true,trusted:true,conversationKey:'private:owner:1',sessionKey:'session-a',requestMessageId:'req-1'};
const ctxB={...ctxA,conversationKey:'private:owner:2',sessionKey:'session-b'};

await check('输入解析：混合文案/中文标点/严格 host/大整数 ID/多作品歧义',async()=>{
  let t=parseDouyinInput({text:'8.77 复制打开抖音 https://v.douyin.com/AbC_123/，看看这个作品。'});
  assert.equal(t.kind,'short'); assert.equal(t.code,'AbC_123'); assert.equal(t.inputUrl,'https://v.douyin.com/AbC_123/');
  t=parseDouyinInput({url:'https://www.douyin.com/video/'+ID+'?utm_source=x#frag'});
  assert.equal(t.kind,'video'); assert.equal(t.videoId,ID); assert.equal(typeof t.videoId,'string'); assert.notEqual(String(Number(ID)),ID,'19位作品ID不能经过 Number');
  assert.equal(parseDouyinUrl('https://www.iesdouyin.com/share/video/'+ID+'/').videoId,ID);
  assert.equal(parseDouyinUrl('https://www.douyin.com/note/'+ID).kind,'note');
  assert.equal(parseDouyinUrl('https://live.douyin.com/123').kind,'live');
  assert.throws(()=>parseDouyinUrl('https://douyin.com.evil.example/video/'+ID),e=>e.code==='douyin.host_not_allowed');
  assert.throws(()=>parseDouyinInput({text:'https://www.douyin.com/video/12345678901 和 https://www.douyin.com/video/98765432109'}),e=>e.code==='douyin.multiple_targets'&&e.candidates.length===2);
  assert.throws(()=>parseDouyinInput({text:'没有链接'}),e=>e.code==='douyin.no_link');
  assert.equal(canonicalVideoUrl(ID),'https://www.douyin.com/video/'+ID);
});

await check('safe-fetch 逐跳策略与抖音域名白名单（策略拒绝时不发请求）',async()=>{
  let seen=null; let err=null;
  try{await safeFetchResource('https://www.douyin.com/',{maxBytes:100,timeoutMs:5000,urlPolicy:(u,meta)=>{seen={host:u.hostname,phase:meta.phase,hop:meta.hop};return false;}});}catch(e){err=e;}
  assert.ok(err); assert.equal(err.code,'url_policy_denied'); assert.deepEqual(seen,{host:'www.douyin.com',phase:'initial',hop:0});
  assert.equal(douyinPagePolicy(new URL('https://v.douyin.com/abc/')),true);
  assert.throws(()=>douyinPagePolicy(new URL('https://douyin.com.evil.example/x')),e=>e.code==='douyin.redirect_not_allowed');
  assert.throws(()=>douyinPagePolicy(new URL('https://haohuo.jinritemai.com/x')),e=>e.code==='douyin.redirect_not_allowed');
});

await check('shortForm 仅抖音：9:16/中部字幕区/10秒起/更多关键帧；默认B站不变',async()=>{
  const a=scanOptionsFromInput({detailLevel:'detailed',shortForm:true},25);
  assert.equal(a.params.subtitleHints,true); assert.equal(a.params.width,36); assert.equal(a.params.height,64); assert.deepEqual(a.params.subtitleRegion,{top:0.30,bottom:0.80}); assert.ok(a.maxKeyframes>=12&&a.maxKeyframes<=24); assert.equal(a.params.adaptiveFrames,true);
  const b=scanOptionsFromInput({detailLevel:'detailed'},25); assert.equal(b.params.subtitleHints,undefined); assert.equal(b.maxKeyframes,6);
  const c=scanOptionsFromInput({detailLevel:'detailed'},75); assert.equal(c.params.subtitleHints,true); assert.equal(c.params.width,128); assert.equal(c.params.height,72); assert.equal(c.params.shortForm,undefined);
  const d=scanOptionsFromInput({detailLevel:'detailed',shortForm:true},5); assert.equal(d.params.subtitleHints,undefined);
});

function fakeRangeFetch(data, extra={}){
  let calls=0;
  const fn=async(url,opt)=>{calls++; const m=/bytes=(\d+)-(\d+)/.exec(opt.headers.range||''); const start=Number(m[1]); const reqEnd=Number(m[2]); const end=Math.min(reqEnd,data.length-1); if(extra.html) return {statusCode:200,headers:{'content-type':'text/html'},buffer:Buffer.from('<html>not video</html>')}; return {statusCode:206,headers:{'content-type':'video/mp4','content-range':'bytes '+start+'-'+end+'/'+data.length},buffer:data.subarray(start,end+1)};};
  return {fn,get calls(){return calls;}};
}
async function mkStore(name, data, probe, extra={}){const root=path.join(tmpRoot,name); const st=new DouyinSourceStore({rootDir:root,roleId:'role-a',now:extra.now||(()=>Date.now()),safeFetchResourceImpl:fakeRangeFetch(data,extra).fn,probeMediaFn:probe,ensurePrivateTreeImpl:async(d)=>{await fs.promises.mkdir(d,{recursive:true});},maxSourceBytes:extra.maxSourceBytes}); if(extra.tamper) st._freeBytes=extra.tamper; return st;}
const bytes=Buffer.alloc(200000); for(let i=0;i<bytes.length;i++) bytes[i]=(i*31)&255;
const goodProbe=async(file,o)=>({available:true,hasVideo:true,hasAudio:true,durationSec:25.0,width:1080,height:1920});
const url='https://v11-weba.douyinvod.com/';

await check('私有源下载：Range 流式/哈希/缓存/刷新/篡改重下/并发去重',async()=>{
  let fetcher=fakeRangeFetch(bytes); const root=path.join(tmpRoot,'src-ok'); const st=new DouyinSourceStore({rootDir:root,roleId:'role-a',safeFetchResourceImpl:fetcher.fn,probeMediaFn:goodProbe,ensurePrivateTreeImpl:async(d)=>{await fs.promises.mkdir(d,{recursive:true});}});
  const a=await st.acquire({videoId:ID,urls:[url+'fake.mp4'],meta:{durationSec:25}});
  assert.equal(a.cached,false); assert.equal(a.sizeBytes,bytes.length); assert.equal(a.hash,crypto.createHash('sha256').update(bytes).digest('hex')); assert.equal(await sha256File(a.file),a.hash); assert.equal(fetcher.calls,1);
  const b=await st.acquire({videoId:ID,urls:[url+'fake.mp4'],meta:{durationSec:25}}); assert.equal(b.cached,true); assert.equal(fetcher.calls,1);
  const c=await st.acquire({videoId:ID,urls:[url+'fake.mp4'],meta:{durationSec:25},refresh:true}); assert.equal(c.cached,false); assert.equal(fetcher.calls,2);
  fs.appendFileSync(c.file,Buffer.from('x')); const d=await st.acquire({videoId:ID,urls:[url+'fake.mp4'],meta:{durationSec:25}}); assert.equal(d.cached,false); assert.equal(d.sizeBytes,bytes.length); assert.equal(fetcher.calls,3);
  let f2=fakeRangeFetch(bytes); const st2=new DouyinSourceStore({rootDir:path.join(tmpRoot,'src-conc'),roleId:'role-b',safeFetchResourceImpl:f2.fn,probeMediaFn:goodProbe,ensurePrivateTreeImpl:async(d)=>{await fs.promises.mkdir(d,{recursive:true});}});
  const [x,y]=await Promise.all([st2.acquire({videoId:ID,urls:[url+'fake.mp4'],meta:{durationSec:25}}),st2.acquire({videoId:ID,urls:[url+'fake.mp4'],meta:{durationSec:25}})]); assert.equal(x.hash,y.hash); assert.equal(f2.calls,1);
});

await check('私有源校验：HTML/无视频/时长不符/低磁盘/超限/取消都不留半成品',async()=>{
  const root=path.join(tmpRoot,'src-bad'); let n=0;
  const mk=(over={})=>{n++; const x=Object.assign({rootDir:path.join(root,'s'+n),roleId:'r',probeMediaFn:goodProbe,ensurePrivateTreeImpl:async(d)=>{await fs.promises.mkdir(d,{recursive:true});},safeFetchResourceImpl:fakeRangeFetch(bytes).fn},over); return new DouyinSourceStore(x);};
  await assert.rejects(()=>mk({safeFetchResourceImpl:fakeRangeFetch(bytes,{html:true}).fn}).acquire({videoId:ID,urls:[url+'bad.mp4'],meta:{durationSec:25}}),e=>e.code==='douyin.media_not_video');
  await assert.rejects(()=>mk({probeMediaFn:async()=>({available:true,hasVideo:false,hasAudio:false,durationSec:0,code:'video.no_stream'})}).acquire({videoId:ID,urls:[url+'bad.mp4'],meta:{durationSec:25}}),e=>e.code==='douyin.media_no_video');
  await assert.rejects(()=>mk({probeMediaFn:async()=>({available:true,hasVideo:true,hasAudio:true,durationSec:10,width:1080,height:1920})}).acquire({videoId:ID,urls:[url+'bad.mp4'],meta:{durationSec:25}}),e=>e.code==='douyin.media_mismatch');
  const low=mk({}); low._freeBytes=()=>1; await assert.rejects(()=>low.acquire({videoId:ID,urls:[url+'bad.mp4'],meta:{durationSec:25}}),e=>e.code==='douyin.low_disk');
  await assert.rejects(()=>mk({maxSourceBytes:100000}).acquire({videoId:ID,urls:[url+'bad.mp4'],meta:{durationSec:25}}),e=>e.code==='douyin.source_too_large');
  const ac=new AbortController(); ac.abort(); await assert.rejects(()=>mk({}).acquire({videoId:ID,urls:[url+'bad.mp4'],meta:{durationSec:25},signal:ac.signal}),e=>e.code==='douyin.cancelled');
  const dirs=await fs.promises.readdir(root,{recursive:true}); assert.equal(dirs.filter(x=>x.includes('.part')).length,0);
});

function makeTl(){const tl=createTimeline({contentId:'douyin:'+ID,partId:'douyin-'+ID+'-abcdef012345',cid:'douyin:'+ID,durationSec:25.25,title:'测试抖音'}); tl.speech=[{id:'s1',kind:'speech',origin:'asr',startSec:11.8,endSec:12.6,text:'价格是99元',available:true}]; tl.ocr=[{id:'o1',kind:'ocr',origin:'ocr',startSec:12,endSec:12,timeSec:12,text:'画面上写价格89元'}]; tl.processing={speech:{status:'ready'},ocr:{status:'ready'}}; tl.recognitionDegraded=false; return tl;}

await check('DouyinService：授权详情→detailed 本地分析→安全返回→同会话追问/隔离/过期/改源',async()=>{
  const P=mkPaths('svc-a'); const file=path.join(P.dataDir,'fake-source.mp4'); fs.writeFileSync(file,Buffer.from('fake-video-bytes'));
  const hash=crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'); let now=1700000000000;
  const fetched=[]; let acquireCalls=0, flowCalls=0; const seenFlow=[];
  const metaBody=JSON.stringify({status_code:0,aweme_detail:{aweme_id:ID,desc:'测试抖音\n第二行',author:{nickname:'作者甲',unique_id:'jia'},statistics:{digg_count:3,comment_count:1},video:{duration:25249,width:1080,height:1920,play_addr:{url_list:['https://v11-weba.douyinvod.com/secret-signed-token.mp4']}}}});
  const fakeFetch=async(u,stopts)=>{fetched.push({u,headers:stopts.headers}); if(u===detailApiUrl(ID)) return {statusCode:200,headers:{'content-type':'application/json'},buffer:Buffer.from(metaBody)}; return {statusCode:200,headers:{'content-type':'text/html'},buffer:Buffer.from('<html><title>fallback</title></html>')};};
  const src={acquire:async(o)=>{acquireCalls++; return {file,hash,rootDir:P.dataDir,roleId:'cetus',videoId:o.videoId,durationSec:25.249,width:1080,height:1920,hasAudio:true,sizeBytes:16,cached:false,refreshed:true};}};
  const fakeFlow=async(input)=>{flowCalls++; seenFlow.push(input); return {ok:true,status:'ready',detailLevel:'detailed',timeline:makeTl(),timelineFile:path.join(P.dataDir,'timeline-base','timeline-douyin-'+ID+'-abcdef012345.json'),cached:false,localAsr:{status:'ready',ok:true},localOcr:{status:'ready',ok:true},metrics:{elapsedMs:7}};};
  const svc=new DouyinService({paths:P,getConfig:()=>({characterId:'cetus',ownerQQ:'10001'}),now:()=>now,safeFetchResourceImpl:fakeFetch,watchFlowFn:fakeFlow,sourceStore:src,authorizedSessionProvider:async()=>({cookie:'COOKIE_SECRET',uifid:'UIFID_SECRET'})});
  const r=await svc.watch({url:canonicalVideoUrl(ID),detailLevel:'detailed',query:'价格',atSec:12},ctxA);
  assert.equal(r.ok,true); assert.equal(r.status,'ready'); assert.equal(r.metadataSource,'authorized'); assert.equal(r.videoId,ID); assert.equal(r.author.nickname,'作者甲'); assert.equal(r.durationSec,25.249); assert.ok(r.watchRef);
  assert.equal(r.conflicts.count,1); assert.equal(r.conflicts.items[0].type,'number_conflict'); assert.ok(r.hits.some(h=>h.axis==='speech')&&r.hits.some(h=>h.axis==='ocr'));
  assert.equal(acquireCalls,1); assert.equal(flowCalls,1); assert.equal(seenFlow[0].shortForm,true); assert.equal(seenFlow[0].scope,'private'); assert.equal(seenFlow[0].expectedHash,hash); assert.equal(seenFlow[0].contentId,'douyin:'+ID); assert.equal(seenFlow[0].cid,'douyin:'+ID); assert.equal(seenFlow[0].detailLevel,'detailed'); assert.ok(seenFlow[0].partId.includes(hash.slice(0,12))); assert.equal('contentVersion' in seenFlow[0],false);
  const detailFetched=fetched.find(x=>x.u===detailApiUrl(ID)); assert.equal(detailFetched.headers.cookie,'COOKIE_SECRET'); assert.equal(detailFetched.headers.uifid,'UIFID_SECRET');
  const text=JSON.stringify(r); assert.ok(!text.includes('secret-signed-token')); assert.ok(!text.includes(P.dataDir)); assert.ok(!text.includes('COOKIE_SECRET')); assert.ok(!text.includes('UIFID_SECRET')); assert.equal('videoUrls' in r,false); assert.equal('timelineFile' in r,false);
  const q=await svc.query({watchRef:r.watchRef,atSec:12},ctxA); assert.equal(q.ok,true); assert.equal(q.conflicts.count,1); assert.ok(q.hits.some(h=>h.axis==='speech')&&q.hits.some(h=>h.axis==='ocr')); assert.equal(q.visualSelection.imageCount,0); assert.equal(acquireCalls,1); assert.equal(flowCalls,1);
  const bad=await svc.query({watchRef:r.watchRef,atSec:12},ctxB); assert.equal(bad.ok,false); assert.equal(bad.code,'douyin.watch_ref_invalid');
  fs.writeFileSync(file,Buffer.from('changed')); const ch=await svc.query({watchRef:r.watchRef,atSec:12},ctxA); assert.equal(ch.ok,false); assert.equal(ch.code,'douyin.source_changed');
  fs.writeFileSync(file,Buffer.from('fake-video-bytes')); const again=await svc.query({watchRef:r.watchRef},ctxA); assert.equal(again.ok,true); now+=30*60*1000+1; const exp=await svc.query({watchRef:r.watchRef},ctxA); assert.equal(exp.ok,false); assert.equal(exp.code,'douyin.watch_ref_invalid');
});

await check('DouyinService：fast 不下载；挑战壳返回 metadata_only；不支持类型与多链接明确拒绝',async()=>{
  const P=mkPaths('svc-b'); let flowCalls=0, acq=0; let last=null;
  const challenge='<html><script>var glb; jsvmprt; verifycenter</script></html>';
  const fake=async(u)=>{last=u; if(u===detailApiUrl(ID)) return {statusCode:200,headers:{'content-type':'application/json'},buffer:Buffer.from(JSON.stringify({aweme_detail:{aweme_id:ID,desc:'标题简介',author:{nickname:'某作者'},video:{duration:20000,width:720,height:1280,play_addr:{url_list:['https://v11-weba.douyinvod.com/a.mp4']}}}}))}; return {statusCode:200,headers:{'content-type':'text/html'},buffer:Buffer.from(challenge)};};
  const src={acquire:async()=>{acq++; return {file:'',hash:'',rootDir:P.dataDir,durationSec:20};}};
  const svcAuth=new DouyinService({paths:P,getConfig:()=>({characterId:'cetus'}),now:()=>1,safeFetchResourceImpl:fake,watchFlowFn:async()=>{flowCalls++;throw new Error('should not analyze fast');},sourceStore:src,authorizedSessionProvider:async()=>({cookie:'c',uifid:'u'})});
  const f=await svcAuth.watch({url:canonicalVideoUrl(ID),detailLevel:'fast'},ctxA); assert.equal(f.ok,true); assert.equal(f.status,'metadata_only'); assert.equal(f.title,'标题简介'); assert.equal(acq,0); assert.equal(flowCalls,0);
  const svcNo=new DouyinService({paths:P,getConfig:()=>({characterId:'vela'}),now:()=>1,safeFetchResourceImpl:fake,watchFlowFn:async()=>{flowCalls++;throw new Error('no');},sourceStore:src,authorizedSessionProvider:null});
  const no=await svcNo.watch({url:canonicalVideoUrl(ID),detailLevel:'detailed'},ctxA); assert.equal(no.ok,false); assert.equal(no.status,'metadata_only'); assert.equal(no.code,'douyin.metadata_unavailable'); assert.ok(no.warnings.some(w=>w.code==='douyin.public_challenge')); assert.equal(flowCalls,0); assert.equal(acq,0);
  const note=await svcNo.watch({url:'https://www.douyin.com/note/'+ID,detailLevel:'detailed'},ctxA); assert.equal(note.ok,false); assert.equal(note.code,'douyin.unsupported_content');
  const multi=await svcNo.watch({text:'https://www.douyin.com/video/12345678901 https://www.douyin.com/video/98765432109'},ctxA); assert.equal(multi.ok,false); assert.equal(multi.code,'douyin.multiple_targets'); assert.equal(multi.candidates.length,2);
});

await check('媒体路由/帮助：tool_use→media→douyin_watch 与 douyin_query 真正调度',async()=>{
  const P=mkPaths('svc-route'); const calls=[]; const stub={watch:async(a,c)=>{calls.push(['watch',a.detailLevel,c.conversationKey]);return {ok:true,smoke:'watch'};},query:async(a,c)=>{calls.push(['query',a.watchRef]);return {ok:true,smoke:'query'};}};
  const exec=createMediaTool({paths:P,getConfig:()=>({}),douyinService:stub});
  const reg=new ToolRegistry({getConfig:()=>({}),handlers:{media:exec}});
  const r=await reg.execute('tool_use',{tool:'media',action:'douyin_watch',params:{url:canonicalVideoUrl(ID),detailLevel:'fast'}},ctxA); assert.equal(r.smoke,'watch'); assert.equal(calls[0][0],'watch'); assert.equal(calls[0][1],'fast');
  const q=await reg.execute('tool_use',{tool:'media',action:'douyin_query',params:{watchRef:'dwr-x'}},ctxA); assert.equal(q.smoke,'query');
  const h=getHelpText('media'); assert.ok(h.includes('douyin_watch')&&h.includes('douyin_query')&&h.includes('watchRef')&&h.includes('metadata_only'));
});

console.log('DOUYIN_FLOW_TESTS_PASSED='+passed+' FAILED='+failures.length);
if(failures.length){console.error('FAILED: '+failures.join(' | ')); process.exitCode=1;}
try{fs.rmSync(tmpRoot,{recursive:true,force:true,maxRetries:4,retryDelay:50});}catch{}
