import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createTimeline, timelineAssetDir, timelineFilePath } from '../core/video/timeline.js';
import * as selMod from '../core/video/selection.js';
import * as svcMod from '../tools/media/douyin/service.js';
import { videoAttachmentRegistry } from '../core/qq/video-attachments.js';
import { shareCardRoleKey } from '../core/qq/share-card-registry.js';
import { clearVisionAcks } from '../core/video/vision-acks.js';
let passed=0; const failures=[];
async function check(name,fn){try{await fn();passed++;console.log('ok - '+name);}catch(e){failures.push(name);console.error('FAIL - '+name+'\n'+String(e&&e.stack||e).slice(0,3200));}}
const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'stellar-dy-kw-visual-'));
const ID='7685680181588391615';
function sp(id,s,e,text,extra={}){return {id,kind:'speech',origin:'asr',startSec:s,endSec:e,text,available:true,...extra};}
function makeTl(dur,id,times,speech=[],ocr=[]){const t=createTimeline({contentId:'test:'+id,partId:'part-'+id,cid:'test:'+id,durationSec:dur,title:'测试 '+id}); const base=path.join(tmp,'base-'+id); fs.mkdirSync(base,{recursive:true}); const ad=timelineAssetDir(base,t.partId); fs.mkdirSync(ad,{recursive:true}); t.localAvailable.keyframes=times.map((time,i)=>{const file='keyframes/k-'+i+'.jpg'; const abs=path.join(ad,file); fs.mkdirSync(path.dirname(abs),{recursive:true}); fs.writeFileSync(abs,Buffer.from('kw-anchor-fake-jpeg-'+i)); return {id:'kf-'+id+'-'+i,timeSec:time,timeLabel:String(time),reason:'cut',file,bytes:16};}); t.speech=speech; t.ocr=ocr; t.processing={speech:{status:'ready'},ocr:{status:'ready'}}; return {t,base};}
function hitRes(t,query,atSec=null,limit=10){return svcMod.selectHitsDetailed(t,{query,atSec,limit});}
function visuals(t,base,query,atSec,maxImages,provided){const hitResult=provided===undefined?hitRes(t,query,atSec,10):provided; return svcMod.DouyinService.prototype._visualsFor.call({},structuredClone(t),base,query,atSec,maxImages,hitResult);}
const timesOf=(w)=>w.sel?w.sel.keyframes.map(k=>k.timeSec):[];

await check('回退复现：单次关键词命中612s，修复后应锚定至最近真实帧604s而非全片分布',async()=>{
  const {t,base}=makeTl(1000,'single',[10,100,200,300,400,500,600,604,650,700,1000],[sp('a0',0,1,'开场普通叙述'),sp('k1',612,615,'uniqueNeedle612 命中目标语句'),sp('tail',900,901,'结果普通结束')]);
  const hits=hitRes(t,'uniqueNeedle612'); assert.equal(hits.hits.length,1); assert.equal(hits.hits[0].startSec,612); assert.equal(hits.hits[0].endSec,615);
  const w=visuals(t,base,'uniqueNeedle612',null,1);
  assert.equal(w.sel.selectionPolicy,'point-query'); assert.deepEqual(timesOf(w),[604]); assert.equal(w.sel.pointQuery.requestedSec,612); assert.equal(w.sel.pointQuery.actualSec,604); assert.equal(w.sel.pointQuery.absoluteOffsetSec,8); assert.equal(w.sel.pointQuery.exact,false); assert.equal(w.sel.pointQuery.approximate,true);
  const k=w.visualSelection.keywordQuery; assert.equal(k.status,'matched'); assert.equal(k.strategy,'single-anchor-point-query'); assert.equal(k.anchorCount,1); assert.equal(k.anchors[0].timeSec,612); assert.equal(k.anchors[0].startSec,612); assert.equal(k.anchors[0].endSec,615); assert.equal(k.untimedHitCount,0);
  const im=w.visualSelection.images[0]; assert.equal(im.timeSec,604); assert.equal(im.hitTimeSec,612); assert.equal(im.hitStartSec,612); assert.equal(im.hitEndSec,615); assert.equal(im.absoluteOffsetSec,8); assert.equal(im.uncertaintySec,8.5); assert.equal(im.exact,false); assert.equal(im.approximate,true); assert.equal(im.withinHitRange,false);
});

await check('单锚点 maxImages=1/2/4：保留预算且不超过，最近真实帧依次优先',async()=>{
  const {t,base}=makeTl(1000,'budgets',[10,100,200,300,400,500,600,604,650,700,1000],[sp('k',612,615,'uniqueNeedleBudget 命中语句')]); const h=hitRes(t,'uniqueNeedleBudget');
  const out=[1,2,4].map(n=>visuals(t,base,'uniqueNeedleBudget',null,n,h));
  assert.deepEqual(out.map(w=>w.visualSelection.images.length),[1,2,2]); assert.deepEqual(timesOf(out[0]),[604]); assert.deepEqual(timesOf(out[1]),[604,600]); assert.deepEqual(timesOf(out[2]),[604,600]); assert.equal(out[2].visualSelection.images.length<=4,true); assert.equal(out[2].visualSelection.images.every(im=>im.timeSec!==612||im.exact===true),true);
  for(const w of out){assert.equal(w.visualSelection.imageCount,w.sel.images.length); assert.equal(w.sel.keyframes.length<=w.visualSelection.sampling?.budget||w.sel.keyframes.length<=4,true);}
});

await check('多次关键词命中：预算内跨不同命中时间铺开，优先高相关场景再加近邻',async()=>{
  const {t,base}=makeTl(1000,'multi',[10,95,108,195,212,300,310,390,400,500,600],[sp('m1',100,102,'needleTriple scene one'),sp('m2',200,202,'needleTriple scene two'),sp('m3',300,302,'needleTriple scene three'),sp('other',400,402,'普通句')]);
  const h=hitRes(t,'needleTriple'); assert.equal(h.hits.length,3); const one=visuals(t,base,'needleTriple',null,1,h); const two=visuals(t,base,'needleTriple',null,2,h); const four=visuals(t,base,'needleTriple',null,4,h);
  assert.deepEqual(timesOf(one),[95]); assert.equal(one.visualSelection.keywordQuery.coveredAnchorCount,1); assert.equal(one.sel.selectionPolicy,'keyword-query');
  assert.deepEqual(timesOf(two),[95,195]); assert.equal(two.visualSelection.keywordQuery.coveredAnchorCount,2); assert.deepEqual(two.visualSelection.keywordQuery.uncoveredAnchors.map(a=>a.timeSec),[300]);
  assert.deepEqual(timesOf(four),[95,195,300,108]); const a=four.visualSelection.keywordQuery; assert.equal(a.status,'matched'); assert.equal(a.strategy,'multi-anchor-distinct-coverage'); assert.equal(a.anchorCount,3); assert.equal(a.coveredAnchorCount,3); assert.equal(a.assignments.length,4); assert.deepEqual([...new Set(a.assignments.map(x=>x.anchorIndex))].sort(),[0,1,2]); assert.equal(a.assignments.filter(x=>x.anchorIndex===0).length,2);
  const ims=four.visualSelection.images; assert.equal(ims[0].timeSec,95); assert.equal(ims[0].hitTimeSec,100); assert.equal(ims[0].absoluteOffsetSec,5); assert.equal(ims[0].approximate,true); assert.equal(ims[2].timeSec,300); assert.equal(ims[2].hitTimeSec,300); assert.equal(ims[2].exact,true); assert.equal(ims[2].approximate,false); assert.equal(ims[3].hitTimeSec,100); assert.equal(ims[3].absoluteOffsetSec,8); assert.equal(ims[3].approximate,true);
});

await check('关键词无命中/仅未知时间命中/无可用帧：明确无法定位，不返回冒充命中或概览图片',async()=>{
  const a=makeTl(100,'none',[10,50,90],[sp('n',20,21,'ordinary sentence')]); const no=visuals(a.t,a.base,'zzzzNotFound',null,4); assert.equal(no.visualSelection.imageCount,0); assert.equal(no.visualSelection.images.length,0); assert.equal(no.sel&&no.sel.images?no.sel.images.length:0,0); assert.equal(no.visualSelection.keywordQuery.status,'unresolved_no_keyword_hit'); assert.equal(no.visualSelection.keywordQuery.anchorCount,0); assert.match(no.visualSelection.note,/无法定位/);
  const b=makeTl(100,'unknown',[10,50,90],[{id:'u1',kind:'speech',origin:'asr',text:'needleUnknown 只有文字没有时间',available:true}]); const hb=hitRes(b.t,'needleUnknown'); assert.equal(hb.hits.length,1); assert.equal(hb.hits[0].startSec===undefined||hb.hits[0].startSec===null,true); const un=visuals(b.t,b.base,'needleUnknown',null,4,hb); assert.equal(un.visualSelection.imageCount,0); assert.equal(un.visualSelection.keywordQuery.status,'unresolved_no_reliable_time'); assert.equal(un.visualSelection.keywordQuery.untimedHitCount,1); assert.match(un.visualSelection.note,/无法定位/);
  const c=makeTl(100,'noframes',[],[sp('nf',40,42,'needleNoFrames 唯一命中')]); const nof=visuals(c.t,c.base,'needleNoFrames',null,4); assert.equal(nof.visualSelection.imageCount,0); assert.equal(nof.visualSelection.images.length,0); assert.equal(nof.visualSelection.keywordQuery.status,'unresolved_no_usable_frames'); assert.equal(nof.visualSelection.keywordQuery.anchorCount,1); assert.equal(nof.visualSelection.keywordQuery.coveredAnchorCount,0); assert.match(nof.visualSelection.note,/无法定位/);
});

await check('0秒有效、时间区间、重复命中与锚点规范化',async()=>{
  assert.equal(typeof selMod.buildKeywordAnchors,'function');
  const z=makeTl(100,'zero',[0,5,12],[sp('z',0,1,'zeroAnchorWord 从零秒开始')]); const hz=hitRes(z.t,'zeroAnchorWord'); const wz=visuals(z.t,z.base,'zeroAnchorWord',null,2,hz); assert.equal(wz.sel.pointQuery.requestedSec,0); assert.deepEqual(timesOf(wz),[0,5]); assert.equal(wz.visualSelection.keywordQuery.anchors[0].timeSec,0); assert.equal(wz.visualSelection.keywordQuery.anchors[0].endSec,1); assert.equal(wz.visualSelection.images[0].exact,true);
  const iv=makeTl(100,'interval',[180,210,260],[sp('i',200,250,'intervalNeedleWord 区间命中')]); const hv=hitRes(iv.t,'intervalNeedleWord'); assert.equal(hv.hits[0].startSec,200); assert.equal(hv.hits[0].endSec,250); const wv=visuals(iv.t,iv.base,'intervalNeedleWord',null,2,hv); assert.deepEqual(timesOf(wv),[210,180]); assert.equal(wv.visualSelection.keywordQuery.anchors[0].startSec,200); assert.equal(wv.visualSelection.keywordQuery.anchors[0].endSec,250); assert.equal(wv.visualSelection.images[0].hitTimeSec,200); assert.equal(wv.visualSelection.images[0].hitEndSec,250); assert.equal(wv.visualSelection.images[0].absoluteOffsetSec,10); assert.equal(wv.visualSelection.images[0].withinHitRange,true); assert.equal(wv.visualSelection.images[1].absoluteOffsetSec,20);
  const dv=makeTl(100,'dupe',[495,505,610],[sp('d1',500,503,'dupNeedleWord 同文命中')],[{id:'d2',kind:'ocr',origin:'ocr',startSec:500,endSec:500,timeSec:500,text:'dupNeedleWord 同文命中'}]); const hd=hitRes(dv.t,'dupNeedleWord'); assert.equal(hd.hits.length,2); const info=selMod.buildKeywordAnchors(hd.hits); assert.equal(info.anchors.length,1); assert.equal(info.rawHitCount,2); assert.equal(info.duplicateHits,1); assert.deepEqual(info.anchors[0].axes.sort(),['ocr','speech']); const wd=visuals(dv.t,dv.base,'dupNeedleWord',null,2,hd); assert.equal(wd.sel.selectionPolicy,'point-query'); assert.equal(wd.visualSelection.keywordQuery.strategy,'single-anchor-point-query'); assert.equal(wd.visualSelection.keywordQuery.anchorCount,1); assert.equal(wd.visualSelection.keywordQuery.rawHitCount,2); assert.deepEqual(timesOf(wd),[495,505]);
});

await check('atSec+query：指定时间优先，远端关键词锚点不能替换视觉目标',async()=>{
  const {t,base}=makeTl(1200,'priority',[100,195,500,900,1000,1004,1100],[sp('far1',100,102,'priorityNeedleWord far keyword hit'),sp('near',1000,1002,'目标时间附近的普通语音'),sp('far2',1100,1102,'priorityNeedleWord another far')]);
  const h=hitRes(t,'priorityNeedleWord',1000,10); const w=visuals(t,base,'priorityNeedleWord',1000,4,h); assert.equal(w.sel.selectionPolicy,'point-query'); assert.equal(w.sel.pointQuery.requestedSec,1000); assert.deepEqual(timesOf(w),[1000,1004]); assert.equal(w.visualSelection.keywordQuery,undefined); assert.equal(w.visualSelection.images.some(im=>im.timeSec===100||im.timeSec===1100),false); assert.equal(w.visualSelection.images[0].exact,true);
});

await check('复用已有hitResult：不重新全文搜索，且空命中结果不会被改写成命中',async()=>{
  const {t,base}=makeTl(1000,'reuse',[10,295,300,305,900],[sp('r',300,301,'computedNeedleWord timeline contains this')]);
  const provided={hits:[{axis:'speech',source:'asr',evidenceId:'fabricated-hit',startSec:300,endSec:301,text:'x',keywordMatched:true,keywordScore:1}],summary:{mode:'keyword'}}; const w=visuals(t,base,'noSuchQueryInTimeline',null,2,provided); assert.deepEqual(timesOf(w),[300,295]); assert.equal(w.visualSelection.keywordQuery.anchorCount,1); assert.equal(w.visualSelection.keywordQuery.anchors[0].timeSec,300);
  const empty={hits:[],summary:{mode:'keyword'}}; const none=visuals(t,base,'computedNeedleWord',null,4,empty); assert.equal(none.visualSelection.imageCount,0); assert.equal(none.visualSelection.keywordQuery.status,'unresolved_no_keyword_hit');
});

await check('真实服务watch与后续query一致：首轮关键词即锚定，后续追问同命中同图，ack整批不退化',async()=>{
  videoAttachmentRegistry.reset(); clearVisionAcks(); const P={dataDir:path.join(tmp,'svc-wq'),mediaDir:path.join(tmp,'svc-wq-media'),filesDir:path.join(tmp,'svc-wq-files'),stateDir:path.join(tmp,'svc-wq-state')}; for(const d of Object.values(P)) fs.mkdirSync(d,{recursive:true}); const cfg={characterId:'cetus',ownerQQ:'10001'}; const rk=shareCardRoleKey(P,cfg); const ctx={isOwner:true,trusted:true,audience:'owner',conversationKey:'private:10001',sessionKey:'private:10001',requestMessageId:'kw-wq-msg'};
  const data=Buffer.from('fake-mp4-keyword-anchor-watch-query'); const hash=crypto.createHash('sha256').update(data).digest('hex'); const srcFile=path.join(P.dataDir,'saved.mp4'); fs.writeFileSync(srcFile,data); const bucket='https://cdn.example/qq/kw-'+hash+'.mp4'; const reg=videoAttachmentRegistry.register({roleKey:rk,sessionKey:ctx.conversationKey,messageId:ctx.requestMessageId,files:[{name:'kw-sample.mp4',size:data.length,fileId:'x',fileHash:'h',resolveUrl:async()=>bucket}]});
  const base=path.join(P.dataDir,'timelines'); const partId='attachment-'+hash.slice(0,16); const built=makeTl(1000,'wq-copy',[10,95,195,295,300,310,500],[sp('s1',100,102,'watchQueryNeedle scene one'),sp('s2',200,202,'watchQueryNeedle scene two'),sp('s3',300,302,'普通内容')]); const timeline=built.t; timeline.contentId='attachment:'+hash.slice(0,16); timeline.partId=partId; const srcAsset=timelineAssetDir(built.base,'part-wq-copy'); const dstAsset=timelineAssetDir(base,partId); fs.cpSync(srcAsset,dstAsset,{recursive:true});
  const timelineFile=timelineFilePath(base,partId); const store={saveBuffer:async()=>({file:srcFile,hash,rootDir:P.dataDir,roleId:'cetus',durationSec:1000,width:180,height:320,hasAudio:true,sizeBytes:data.length,cached:false,refreshed:false})}; let calls=0; const svc=new svcMod.DouyinService({paths:P,getConfig:()=>cfg,sourceStore:store,safeFetchResourceImpl:async()=>({statusCode:200,headers:{'content-type':'video/mp4'},buffer:data}),watchFlowFn:async(input)=>{calls++;return {ok:true,status:'ready',detailLevel:'detailed',timelineFile,timeline,partId:input.partId,localAsr:{status:'ok',ok:true},localOcr:{status:'ok',ok:true},cached:false,code:''};}});
  const w=await svc.watch({attachmentRef:reg[0].ref,detailLevel:'detailed',query:'watchQueryNeedle',maxImages:2},ctx); assert.equal(w.ok,true); assert.equal(calls,1); assert.equal(w.visualSelection.imageCount,2); assert.equal(w.visualSelection.images.length,2); assert.deepEqual(w.visualSelection.images.map(x=>x.timeSec),[95,195]); assert.equal(w.visualSelection.selectionPolicy,'keyword-query'); assert.equal(w.visualSelection.keywordQuery.strategy,'multi-anchor-distinct-coverage'); assert.equal(w.visualSelection.keywordQuery.coveredAnchorCount,2);
  const q=await svc.query({watchRef:w.watchRef,query:'watchQueryNeedle',maxImages:2},ctx); assert.equal(q.ok,true); assert.equal(q.action,'douyin_query'); assert.deepEqual(q.visualSelection.images.map(x=>x.timeSec),w.visualSelection.images.map(x=>x.timeSec)); assert.deepEqual(q.visualSelection.images.map(x=>x.hitTimeSec),w.visualSelection.images.map(x=>x.hitTimeSec)); assert.deepEqual(q.visualSelection.keywordQuery.assignments.map(x=>[x.timeSec,x.hitTimeSec,x.anchorIndex,x.absoluteOffsetSec,x.approximate]),w.visualSelection.keywordQuery.assignments.map(x=>[x.timeSec,x.hitTimeSec,x.anchorIndex,x.absoluteOffsetSec,x.approximate])); assert.equal(q.visualSelection.keywordQuery.status,'matched'); assert.equal(q.visualSelection.keywordQuery.coveredAnchorCount,2); assert.equal(calls,1); assert.ok(Array.isArray(q.__visionAckIds)&&q.__visionAckIds.length===1); assert.equal(w.__visionAckIds.length,1); clearVisionAcks();
});

console.log('DOUYIN_KEYWORD_VISUAL_TESTS_PASSED='+passed+' FAILED='+failures.length);
if(failures.length){console.error('FAILED: '+failures.join(' | '));process.exitCode=1;}
try{fs.rmSync(tmp,{recursive:true,force:true,maxRetries:4,retryDelay:50});}catch{}
