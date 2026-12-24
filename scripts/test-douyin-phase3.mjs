import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createTimeline, timelineAssetDir, summarizeTimeline } from '../core/video/timeline.js';
import * as sel from '../core/video/selection.js';
import * as svcMod from '../tools/media/douyin/service.js';
import { createStellarLiteApp } from '../core/app.js';
import { registerVisionAck, clearVisionAcks, pendingVisionAckCount, acknowledgeVisionAck } from '../core/video/vision-acks.js';
let passed=0; const failures=[];
async function check(name,fn){try{await fn();passed++;console.log('ok - '+name);}catch(e){failures.push(name);console.error('FAIL - '+name+'\n'+String(e&&e.stack||e).slice(0,3500));}}
const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'stellar-dy-p3-'));
function tl(dur,id){return createTimeline({contentId:'test:'+id,partId:'part-'+id,cid:'test:'+id,durationSec:dur,title:'测试 '+id});}
function sp(id,s,e,text,extra={}){return {id,kind:'speech',origin:'asr',startSec:s,endSec:e,text,available:true,...extra};}
function oc(id,s,e,t,text,extra={}){return {id,kind:'ocr',origin:'ocr',startSec:s,endSec:e,timeSec:t,text,...extra};}
function frames(dur,id,times){const t=tl(dur,id); const base=path.join(tmp,'base-'+id); fs.mkdirSync(base,{recursive:true}); const ad=timelineAssetDir(base,t.partId); fs.mkdirSync(ad,{recursive:true}); t.localAvailable.keyframes=times.map((time,i)=>{const file='keyframes/k-'+i+'.jpg'; const abs=path.join(ad,file); fs.mkdirSync(path.dirname(abs),{recursive:true}); fs.writeFileSync(abs,Buffer.from('phase3-fake-jpeg-'+i)); return {id:'kf-'+id+'-'+i,timeSec:time,timeLabel:String(time),reason:'cut',file,bytes:16};}); return {t,base};}
function runSel(t,base,extra={}){return sel.selectTimelineVisuals(structuredClone(t),{baseDir:base,query:'',atSec:null,mode:'auto',detailLevel:'detailed',...extra});}
function hitAt(hits,text){return hits.find(h=>String(h.text||'').includes(text));}

await check('P3导出与常量：摘要/hits/选帧策略可用，默认成本上限明确',async()=>{
  assert.equal(typeof svcMod.sanitizeFlowSummary,'function');
  assert.equal(typeof svcMod.selectHits,'function');
  assert.equal(typeof svcMod.selectHitsDetailed,'function');
  assert.equal(svcMod.SUMMARY_AXIS_MAX,12);
  assert.equal(svcMod.SUMMARY_TEXT_MAX,6000);
  assert.equal(sel.POINT_MATCH_TOLERANCE_SEC,2);
});

await check('P3摘要：四等分代表、0/缺失时间、精确相邻去重、保护否定数字单位、按轴统计',async()=>{
  const t=tl(100,'summary');
  t.speech=[
    sp('s1',0,1,'开头0秒'), sp('s2',1,2,'开头0秒'),
    sp('s3',10,11,'+5℃'), sp('s4',11,12,'-5℃'), sp('s5',12,13,'5℃'),
    sp('s6',13,14,'100ms'), sp('s7',14,15,'100s'),
    sp('s8',20,21,'不要停'), sp('s9',21,22,'要停'),
    sp('s10',60,61,'固定标题'), sp('s11',61,62,'固定标题'), sp('s12',90,91,'固定标题'),
    {id:'s13',kind:'speech',origin:'asr',text:'无时间证据',available:true},
    sp('s14',0,1,'隐藏',{available:false}), sp('s15',0,1,'   ',{available:true}),
  ];
  t.ocr=[oc('o1',0,0,0,'零秒画面'), oc('o2',0.5,0.5,0.5,'零秒画面'), {id:'o3',kind:'ocr',origin:'ocr',text:'无时间画面'}, oc('o4',50,50,50,'另一画面')];
  t.processing={speech:{status:'ready'},ocr:{status:'ready'}};
  const r=svcMod.sanitizeFlowSummary({localAsr:{status:'ok',ok:true,available:true},localOcr:{status:'ok',ok:true,available:true}},t,{});
  assert.deepEqual(r.speech.map(x=>x.text),['开头0秒','+5℃','-5℃','5℃','100ms','100s','不要停','要停','固定标题','固定标题','无时间证据']);
  assert.equal(r.speech[0].startSec,0); assert.equal(r.speech[0].endSec,2);
  assert.equal(r.speech.filter(x=>x.text==='固定标题').length,2);
  const miss=r.speech.find(x=>x.text==='无时间证据'); assert.equal(miss.startSec,null); assert.equal(miss.endSec,null);
  assert.equal(r.ocr.some(x=>x.text==='零秒画面'),true); const z=r.ocr.find(x=>x.text==='零秒画面'); assert.equal(z.startSec,0); assert.equal(z.timeSec,0);
  const om=r.ocr.find(x=>x.text==='无时间画面'); assert.equal(om.startSec,null); assert.equal(om.endSec,null); assert.equal(om.timeSec,null);
  assert.equal(r.coverage && typeof r.coverage.silent,'object'); assert.equal(Array.isArray(r.coverage.silent.intervals),true);
  const es=r.evidenceSummary; assert.equal(es.maxPerAxis,12); assert.equal(es.textCharLimit,6000);
  const a=es.axes.speech; assert.equal(a.rawValid,13); assert.equal(a.uniqueValid,11); assert.equal(a.duplicatesRemoved,2); assert.equal(a.returned,11); assert.equal(a.unknownTime,1);
  assert.deepEqual(a.quartiles.available,[8,0,1,1]); assert.deepEqual(a.quartiles.returned,[8,0,1,1]);
  assert.equal(a.latestAvailableStartSec,90); assert.equal(a.latestAvailableEndSec,91); assert.equal(a.latestReturnedStartSec,90); assert.equal(a.latestReturnedEndSec,91); assert.equal(a.truncated,false);
  const o=es.axes.ocr; assert.equal(o.rawValid,4); assert.equal(o.uniqueValid,3); assert.equal(o.duplicatesRemoved,1); assert.equal(o.returned,3); assert.equal(o.unknownTime,1);
  assert.equal(es.returnedChars,es.axes.speech.returnedChars+es.axes.ocr.returnedChars); assert.equal(es.truncated,false);
  const again=svcMod.sanitizeFlowSummary({},t,{}); assert.equal(again.speech.length,r.speech.length); assert.equal(again.evidenceSummary.returnedChars,r.evidenceSummary.returnedChars);
});

await check('P3摘要：字符预算硬上限与空桶回填、失败/无音轨/静音/稀疏区分',async()=>{
  const t=tl(120,'longtext'); t.speech=Array.from({length:40},(_,i)=>sp('s'+i,i*3,i*3+1,'字'.repeat(700)));
  t.processing={speech:{status:'ready'},ocr:{status:'ready'}};
  const r=svcMod.sanitizeFlowSummary({localAsr:{status:'ok',ok:true,available:true},localOcr:{status:'ok',ok:true,available:true}},t,{});
  const e=r.evidenceSummary; assert.equal(r.speech.length<=12,true); assert.equal(r.speech.length>0,true); assert.equal(e.returnedChars<=svcMod.SUMMARY_TEXT_MAX,true);
  assert.equal(e.truncated,true); assert.equal(e.axes.speech.truncated,true); assert.equal(e.axes.speech.uniqueValid,40);
  assert.equal(e.axes.speech.quartiles.returned.every(n=>n>=1),true);
  assert.equal(e.axes.speech.state,'normal');
  function states(mod,dur,flow){const x=tl(dur,'state-'+mod); t.processing=undefined; if(mod==='fail'){x.failures=[{id:'f1',source:'asr',startSec:0,endSec:dur,code:'asr.local_failed'}]; x.processing={speech:{status:'failed'},ocr:{status:'ready'}};} if(mod==='silent'){x.processing={speech:{status:'ready'},ocr:{status:'ready'}}; x.silent=[{startSec:0,endSec:dur}];} if(mod==='sparse'){x.processing={speech:{status:'ready'},ocr:{status:'ready'}}; x.speech=[sp('sp1',10,10.2,'很短')];} if(mod==='normal'){x.processing={speech:{status:'ready'},ocr:{status:'ready'}}; x.speech=Array.from({length:10},(_,i)=>sp('n'+i,i*10,i*10+10,'完整'));} return svcMod.sanitizeFlowSummary(flow,x,{}).evidenceSummary.axes.speech.state;}
  assert.equal(states('fail',60,{localAsr:{status:'failed',ok:false,available:true,code:'asr.local_failed'},localOcr:{status:'ok',ok:true}}),'failed');
  assert.equal(states('noaudio',60,{localAsr:{status:'unavailable',ok:false,available:false,code:'video.no_audio'},localOcr:{status:'ok',ok:true}}),'no_audio');
  assert.equal(states('silent',60,{localAsr:{status:'ok',ok:true,available:true},localOcr:{status:'ok',ok:true}}),'silent');
  assert.equal(states('sparse',100,{localAsr:{status:'ok',ok:true,available:true},localOcr:{status:'ok',ok:true}}),'sparse');
  assert.equal(states('normal',100,{localAsr:{status:'ok',ok:true,available:true},localOcr:{status:'ok',ok:true}}),'normal');
});

await check('P3冲突候选：0秒有效，缺失时间不伪0，保留来源时间且数字/否定冲突识别',async()=>{
  const a=tl(20,'conf0'); a.speech=[sp('a',0,1,'价格99元买一送一')]; a.ocr=[oc('b',0,0,0,'价格89元买一送一')];
  let r=svcMod.sanitizeFlowSummary({},a,{}); assert.equal(r.conflicts.count,1); assert.equal(r.conflicts.items[0].type,'number_conflict'); assert.equal(r.conflicts.items[0].atSec,0); assert.equal(r.conflicts.items[0].asr.source,'asr'); assert.equal(r.conflicts.items[0].asr.startSec,0); assert.equal(r.conflicts.items[0].ocr.source,'ocr'); assert.equal(r.conflicts.items[0].ocr.timeSec,0);
  const b=tl(20,'confmiss'); b.speech=[{id:'a',kind:'speech',origin:'asr',text:'价格99元'}]; b.ocr=[{id:'b',kind:'ocr',origin:'ocr',text:'价格89元'}];
  r=svcMod.sanitizeFlowSummary({},b,{}); assert.equal(r.conflicts.count,0); assert.equal(r.speech[0].startSec,null); assert.equal(r.ocr[0].timeSec,null);
  const c=tl(20,'confneg'); c.speech=[sp('a',2,3,'必须开启')]; c.ocr=[oc('b',2,2,2,'不要开启')]; r=svcMod.sanitizeFlowSummary({},c,{}); assert.equal(r.conflicts.count,1); assert.equal(r.conflicts.items[0].type,'negation_conflict');
});

await check('P3全片选帧：默认关闭旧行为、2张早晚/3张首中尾/4张长片分布，预算与实有帧约束',async()=>{
  const {t,base}=frames(1000,'whole',[10,100,200,300,400,500,600,700,800,900,950]);
  const a=runSel(t,base,{query:'',maxImages:2,maxKeyframes:2}); const b=runSel(t,base,{query:'',maxImages:2,maxKeyframes:2,selectionMode:'legacy'});
  assert.deepEqual(a.keyframes.map(k=>k.timeSec),b.keyframes.map(k=>k.timeSec)); assert.equal(a.selectionPolicy,undefined);
  const two=runSel(t,base,{query:'',maxImages:2,maxKeyframes:2,selectionMode:'whole-video'}); assert.deepEqual(two.keyframes.map(k=>k.timeSec),[10,950]); assert.equal(two.selectionPolicy,'whole-video');
  const three=runSel(t,base,{query:'',maxImages:3,maxKeyframes:3,selectionMode:'whole-video'}); assert.deepEqual(three.keyframes.map(k=>k.timeSec),[10,500,950]);
  const four=runSel(t,base,{query:'',maxImages:4,maxKeyframes:4,selectionMode:'whole-video'}); assert.deepEqual(four.keyframes.map(k=>k.timeSec),[10,300,700,950]); assert.equal(four.images.length,4);
  assert.equal(four.sampling.selectedKeyframes,4); assert.equal(four.sampling.availableKeyframes,11); assert.match(four.samplingCaveat,/抽样/);
  const low=runSel(t,base,{query:'',maxImages:1,maxKeyframes:4,selectionMode:'whole-video'}); assert.equal(low.images.length,1); assert.equal(low.images.length<=1,true);
  const {t:t2,base:b2}=frames(1000,'twoonly',[100,900]); const only=runSel(t2,b2,{query:'',maxImages:4,maxKeyframes:4,selectionMode:'whole-video'}); assert.deepEqual(only.keyframes.map(k=>k.timeSec),[100,900]); assert.equal(only.images.length,2);
  const {t:t3,base:b3}=frames(1000,'gap',[100,200,300]); fs.unlinkSync(path.join(timelineAssetDir(b3,t3.partId),t3.localAvailable.keyframes[1].file)); const gap=runSel(t3,b3,{query:'',maxImages:2,maxKeyframes:2,selectionMode:'whole-video'}); assert.equal(gap.images.some(i=>i.file===t3.localAvailable.keyframes[1].file),false); assert.equal(gap.images.length,2);
});

await check('P3定点选帧：真实最近帧+偏差/不确定性，不受dur*0.12过滤，不把邻帧冒称目标时间',async()=>{
  const {t,base}=frames(100,'shortpoint',[45]); const r=runSel(t,base,{atSec:20,maxImages:2,maxKeyframes:2,selectionMode:'point-query'}); assert.deepEqual(r.keyframes.map(k=>k.timeSec),[45]); assert.equal(r.selectionPolicy,'point-query'); assert.equal(r.pointQuery.requestedSec,20); assert.equal(r.pointQuery.actualSec,45); assert.equal(r.pointQuery.absoluteOffsetSec,25); assert.equal(r.pointQuery.uncertaintySec>=25,true); assert.equal(r.pointQuery.exact,false); assert.equal(r.visualFrames[0].approximate,true); assert.equal(r.visualFrames[0].timestampSec,45);
  const d=1341.022041; const times=[10,66.6,148.8,193.8,235.6,315.4,378.8,416,463.6,539,604,658,717.6,755.6,821,875.2,940.2,999.6,1052.8,1089.6,1160,1222.2,1235.2,1318]; const p=frames(d,'point',times);
  const a=runSel(p.t,p.base,{atSec:1280,maxImages:4,maxKeyframes:2,selectionMode:'point-query'}); assert.deepEqual(a.keyframes.map(k=>k.timeSec),[1318,1235.2]); assert.equal(a.pointQuery.exact,false); assert.equal(a.pointQuery.actualSec,1318); assert.equal(a.pointQuery.absoluteOffsetSec,38); assert.equal(a.pointQuery.uncertaintySec>=38,true); assert.equal(a.visualFrames[0].approximate,true); assert.equal(a.visualFrames[0].timestampSec,1318); assert.equal(a.coverage.some(c=>c.startSec>=1317.4&&c.endSec<=1318.6),true); assert.equal(a.coverage.some(c=>c.startSec>=1279.5&&c.startSec<=1280.5),false);
  const b=runSel(p.t,p.base,{atSec:670,maxImages:4,maxKeyframes:2,selectionMode:'point-query'}); assert.deepEqual(b.keyframes.map(k=>k.timeSec),[658,717.6]); assert.equal(b.pointQuery.absoluteOffsetSec,12);
  const c=runSel(p.t,p.base,{atSec:658,maxImages:2,maxKeyframes:2,selectionMode:'point-query'}); assert.equal(c.pointQuery.actualSec,658); assert.equal(c.pointQuery.absoluteOffsetSec,0); assert.equal(c.pointQuery.exact,true); assert.equal(c.visualFrames[0].approximate,false); assert.equal(c.pointQuery.uncertaintySec,0.5);
  const z=runSel(p.t,p.base,{atSec:0,maxImages:1,maxKeyframes:1,selectionMode:'point-query'}); assert.equal(z.pointQuery.requestedSec,0); assert.equal(z.pointQuery.actualSec,10); assert.equal(z.pointQuery.exact,false);
  const n=runSel(t,base,{atSec:null,maxImages:2,maxKeyframes:2,selectionMode:'whole-video'}); assert.equal(n.selectionPolicy,'whole-video'); assert.equal(n.images.length,1);
});

await check('P3 selectHits：atSec=0与缺失时间、时间/关键词兼顾、ASR/OCR独立、近似回退与纯关键词全轴',async()=>{
  const t=tl(1300,'hits'); t.speech=[
    sp('h0',0,1,'开场暗号：蓝色鲸鱼只在开头'), sp('h1',100,101,'普通中段内容'),
    sp('h670a',660,670,'限时优惠 蓝色鲸鱼'), sp('h670b',680,690,'另一个普通讲解'),
    sp('h1000',1000,1001,'蓝色鲸鱼隐藏尾声'), sp('h1280',1265,1275,'目标附近语音一'), sp('h1281',1276,1286,'目标附近语音二'), sp('hfinal',1290,1291,'末尾独有结论：独角鲸'),
    {id:'hmiss',kind:'speech',origin:'asr',text:'无时间不应算进0秒'}, sp('h5400',500,501,'较早普通句')];
  t.ocr=[oc('o0',0,0,0,'零秒字幕'), oc('o658',658,658,658,'蓝色鲸鱼只在屏幕中央'), oc('o1318',1318,1318,1318,'更远的字幕')];
  t.processing={speech:{status:'ready'},ocr:{status:'ready'}};
  let d=svcMod.selectHitsDetailed(t,{atSec:0,query:'',limit:5}); assert.equal(d.summary.atSec,0); assert.equal(d.hits.every(h=>h.nearby===true),true); assert.equal(hitAt(d.hits,'开场暗号').timeDistanceSec,0); assert.equal(d.hits.some(h=>String(h.text).includes('无时间不应算进0秒')),false);
  d=svcMod.selectHitsDetailed(t,{atSec:null,query:'独角鲸',limit:5}); assert.equal(d.summary.mode,'keyword'); assert.equal(hitAt(d.hits,'独角鲸').startSec,1290); assert.equal(hitAt(d.hits,'独角鲸').keywordMatched,true); assert.equal(hitAt(d.hits,'独角鲸').nearby,false);
  d=svcMod.selectHitsDetailed(t,{atSec:670,query:'',limit:5}); assert.equal(hitAt(d.hits,'限时优惠').nearby,true); assert.equal(hitAt(d.hits,'蓝色鲸鱼只在屏幕').nearby,true); assert.equal(d.summary.axes.speech.windowSec,25); assert.equal(d.summary.axes.ocr.windowSec,15);
  d=svcMod.selectHitsDetailed(t,{atSec:670,query:'蓝色鲸鱼',limit:6}); const both=hitAt(d.hits,'限时优惠'); const ocrNear=hitAt(d.hits,'屏幕中央'); const farKw=hitAt(d.hits,'隐藏尾声'); assert.equal(both.nearby,true); assert.equal(both.keywordMatched,true); assert.equal(ocrNear.nearby,true); assert.equal(ocrNear.keywordMatched,true); assert.equal(farKw.nearby,false); assert.equal(farKw.keywordMatched,true); assert.equal(farKw.startSec,1000);
  d=svcMod.selectHitsDetailed(t,{atSec:1280,query:'',limit:6}); assert.equal(d.summary.axes.ocr.nearCount,0); assert.equal(d.summary.axes.ocr.noNearby,true); assert.equal(d.summary.axes.ocr.farNearest.timeSec,1318); assert.equal(d.summary.axes.ocr.farNearest.distanceSec,38); const far=d.hits.find(h=>h.axis==='ocr'); assert.equal(far.approximate,true); assert.equal(far.nearby,false); assert.equal(far.timeDistanceSec,38); assert.equal(far.startSec,1318);
  d=svcMod.selectHitsDetailed(t,{atSec:1280,query:'隐藏尾声',limit:6}); const kwHit=hitAt(d.hits,'隐藏尾声'); assert.equal(kwHit.keywordMatched,true); assert.equal(kwHit.nearby,false);
  const empty=tl(100,'empty'); d=svcMod.selectHitsDetailed(empty,{atSec:50,query:'不存在',limit:5}); assert.deepEqual(d.hits,[]); assert.equal(d.summary.axes.speech.noNearby,true); assert.equal(d.summary.axes.ocr.noNearby,true);
  const wide=tl(10000,'wide'); wide.speech=[sp('w1',5026,5027,'刚好超过语音窗')]; wide.ocr=[oc('w2',5016,5016,5016,'刚好超过OCR窗')]; d=svcMod.selectHitsDetailed(wide,{atSec:5000,query:'',limit:5}); assert.equal(d.hits.every(h=>h.approximate===true),true); assert.equal(d.summary.axes.speech.windowSec,25); assert.equal(d.summary.axes.ocr.windowSec,15);
});

await check('P3 Douyin入口启用新策略（整体/点查），B站等默认调用仍legacy',async()=>{
  const {t,base}=frames(1000,'entry',[10,100,200,300,400,500,600,700,800,900,950]);
  const legacy=runSel(t,base,{query:'',maxImages:2,maxKeyframes:2}); assert.equal(legacy.selectionPolicy,undefined);
  const w=svcMod.DouyinService.prototype._visualsFor.call({},structuredClone(t),base,'',null,undefined); assert.equal(w.sel.selectionPolicy,'whole-video'); assert.equal(w.visualSelection.selectionPolicy,'whole-video'); assert.equal(w.sel.keyframes.length>2,true); assert.equal(w.sel.keyframes.length<=4,true);
  const p=svcMod.DouyinService.prototype._visualsFor.call({},structuredClone(t),base,'',1280,undefined); assert.equal(p.sel.selectionPolicy,'point-query'); assert.equal(p.sel.pointQuery.requestedSec,1280); assert.equal(p.visualSelection.pointQuery.absoluteOffsetSec,330); assert.equal(p.visualSelection.pointQuery.exact,false);
});

await check('P3 AgentLoop整批视觉回执：同轮1+4图，第二轮仅装3张时只确认完整送达的第一批',async()=>{
  clearVisionAcks(); const {AgentLoop}=await import('../core/brain/agent-loop.js'); const {SessionStore}=await import('../core/brain/session-store.js');
  const app=createStellarLiteApp({dataDir:fs.mkdtempSync(path.join(tmp,'loop-'))}); const store=new SessionStore(path.join(tmp,'sess-'+Date.now()));
  const acked={a:0,b:0}; const ta=registerVisionAck(()=>{acked.a++;}); const tb=registerVisionAck(()=>{acked.b++;});
  const img={mime:'image/png',base64:'iVBORw0KGgo=',label:'ok'}; const four=[1,2,3,4].map(i=>({...img,label:'batch2-'+i})); const reqs=[]; let step=0;
  const registry={overviewText:()=> 'tools',openAiTools:()=>[],firstUseNotice:()=>'',async execute(name,args){const q=String(args&&args.query||''); if(q==='one') return {ok:true,__visionImages:[img],__visionAckIds:[ta]}; return {ok:true,__visionImages:four,__visionAckIds:[tb]};}};
  const uses=[{id:'tc-a',type:'function',function:{name:'web',arguments:JSON.stringify({action:'search',query:'one'})}},{id:'tc-b',type:'function',function:{name:'web',arguments:JSON.stringify({action:'search',query:'two'})}}];
  const tc={role:'assistant',content:'',tool_calls:uses};
  const llm={async chat({messages}){reqs.push(JSON.parse(JSON.stringify(messages))); if(step===0){step=1;return {model:'fake',attempts:1,usage:{prompt_tokens:100,completion_tokens:5},message:tc};} return {model:'fake',attempts:1,usage:{prompt_tokens:100,completion_tokens:5},message:{role:'assistant',content:'完成'}};}};
  const usageLedger={checkBudget:()=>({allowed:true}),record:()=>({costCny:0,buckets:{cacheMiss:10,cacheHit:0,cacheWrite:0,output:5}})};
  const loop=new AgentLoop({paths:app.paths,getConfig:app.getConfig,sessionStore:store,usageLedger,registry,llmClient:llm,logger:{info(){},warn(){},error(){},debug(){}}});
  const r=await loop.run({sessionKey:'p3:batch',conversationKey:'private:10001',category:'other',audience:'owner',isOwner:true,trusted:true,eventType:'chat',eventSummary:'1+4视觉回执',maxRounds:2,toolsEnabled:true});
  assert.equal(r.ok,true); assert.equal(reqs.length>=2,true); const last=reqs[1][reqs[1].length-1]; const imgs=Array.isArray(last.content)?last.content.filter(p=>p.type==='image_url'):[]; assert.equal(imgs.length,4); assert.equal(JSON.stringify(reqs).includes('__visionImages'),false); assert.equal(JSON.stringify(reqs).includes('vack-'),false);
  assert.equal(acked.a,1); assert.equal(acked.b,0); assert.equal(acked.a+acked.b,1); assert.equal(pendingVisionAckCount(),1); assert.equal(acknowledgeVisionAck(ta),false); assert.equal(acknowledgeVisionAck(tb),true); assert.equal(pendingVisionAckCount(),0); clearVisionAcks();
});

console.log('DOUYIN_PHASE3_TESTS_PASSED='+passed+' FAILED='+failures.length);
if(failures.length){console.error('FAILED: '+failures.join(' | '));process.exitCode=1;}
try{fs.rmSync(tmp,{recursive:true,force:true,maxRetries:4,retryDelay:50});}catch{}
