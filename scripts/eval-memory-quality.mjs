import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { performance } from 'node:perf_hooks';
import { createStellarLiteApp } from '../core/app.js';
import { saveClaim } from '../core/memory/memory-db.js';
import {directFixture} from './memory-evidence-fixtures.mjs';

// Ground truth is accessible only to the scorer, never to the replay client.
// This tests retrieval and the application delivery contract, NOT an LLM's reasoning.
globalThis.fetch=async()=>{throw Error('offline benchmark: network not permitted')};
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'stellar-quality-'));
const owner='100000011',other='100000012',conv='private:'+owner;
const day=86400000, now=Date.now(), app=createStellarLiteApp({dataDir:dir});
const report={fixture:'role-scoped synthetic QQ + SQLite + deterministic evidence reader',expected:0,idRecallAt5:0,answered:0,exact:0,staleRisk:0,staleAnswers:0,unsupported:0,abstentions:0,otherPrivateLeaks:0};
const times=[], misses=[];
const labels=['极光','云雀','风铃','晚霞','竹笙','流萤','星野','石墨','蓝莓','松枝','玄武','晨露','雾凇','山茶','玉兰','青瓷','水杉','铃兰','山岚','白露','冬青','霜叶','桔梗','月桂'];
const asTool=(id,name,args)=>({role:'assistant',content:null,tool_calls:[{id,type:'function',function:{name,arguments:JSON.stringify(args)}}]});
const unknown='目前没有确证记录。';
try {
 const cfg=app.getConfig();
 Object.assign(cfg,{characterId:'vela',ownerQQ:owner,qq:{...cfg.qq,enabled:true,debounceMs:0,allowAllWhenEmpty:true,autoTextHelper:false},snowluma:{enabled:true},subbrains:{enabled:false},work:{...cfg.work,delegation:{enabled:false}}});
 app.memoryService.syncConfig(cfg);
 const db=app.memoryService.db(),cases=[],privateTexts=[];
 const record=(data)=>{const subject=data.ownerId||owner,raw=data.relation==='cancelled'?'撤销'+data.label:data.relation==='corrected'?data.label+'改成'+data.text:'我的'+data.label+'是'+data.text;
  const ev=directFixture(db,{ownerId:subject,roleKey:'vela',text:raw,at:data.now||now});
  const r=saveClaim({kind:'note',privacy:'private',...data,...ev,source:data.source||'owner_claim',db});assert.ok(r.ok,JSON.stringify(r));return r.factId};
 for(let i=0;i<labels.length;i++){
   const label=labels[i]+'样件', old='规格 '+(7+i)+'.25 mm', updated='规格 '+(101+i)+'.75 mm';
   const homonym='他人样件 '+(400+i)+'.50 mm';
   privateTexts.push(homonym);
   record({ownerId:other,label,text:homonym,evidenceText:homonym,source:'owner_claim',now:now-10*day});
   const id=record({label,text:old,evidenceText:old,now:now-(i%3===0?95:i%3===1?35:2)*day});
   if(i%3===1)record({label,targetId:id,text:updated,evidenceText:'更正为'+updated,relation:'corrected',source:'owner_correction',now:now-day});
   if(i%3===2)record({label,targetId:id,relation:'cancelled',evidenceText:'撤销'+label,source:'owner_correction',now});
   cases.push({label,id:i%3===2?null:id,want:i%3===2?unknown:i%3===1?updated:old,stale:i%3===0?null:old});
 }
 for(const label of ['夏至样件','雪松样件','蜡梅样件','山樱样件'])cases.push({label,id:null,want:unknown,stale:null});
 let lastDelivery='',currentLabel='',ranked=[],answer='',calls=0;
 app.onebot.sendPrivateMsg=async(id,text)=>{lastDelivery=Array.isArray(text)?text.map(p=>p.data?.text||'').join(''):String(text);return {message_id:'quality-'+calls}};
 // Receives only the query (slot to look up), tool schemas/context and real tool output.
 app.llmClient.chat=async req=>{
   calls++;const last=req.messages.at(-1);let message;
   if(last.role!=='tool'){
     const event=String(last.content).split('【当前事件（').at(-1);
     currentLabel=event.match(/([\p{Script=Han}]{2}样件)的具体数字/u)?.[1]||'';
     assert.ok(currentLabel,'missing label in current user event');
     message=asTool('lookup'+calls,'memory',{action:'search',query:currentLabel,limit:5});
   }else{
     const raw=String(last.content), start=raw.indexOf('{"topics":');
     if(start<0)throw Error('memory result missing; '+raw.slice(0,100));
     const value=JSON.parse(raw.slice(start,raw.lastIndexOf('}')+1));const rows=value.facts||value.result?.facts||[];
     ranked=rows.slice(0,5);
     const hits=ranked.filter(r=>r.ownerId===owner&&r.label===currentLabel);
     answer=hits.length===1?hits[0].text:unknown;
     message=asTool('deliver'+calls,'qq',{action:'reply_and_finish',messages:[answer],token:app.socialStore.get(conv).agentToken});
   }
   return {model:'offline-evidence-replay',attempts:1,usage:{prompt_tokens:100,completion_tokens:6},message};
 };
 for(const [i,c] of cases.entries()){
   currentLabel='';ranked=[];answer='';lastDelivery='';
   const q=['请核对','帮我查一下','还记得','请查原记录：'][i%4]+c.label+'的具体数字是多少？';
   const t=performance.now();
   await app.qqWs._handleFrame(JSON.stringify({post_type:'message',message_type:'private',self_id:'8880002',user_id:owner,message_id:'quality_'+i,sender:{nickname:'fixture'},message:[{type:'text',data:{text:q}}]}));
   times.push(performance.now()-t);
   if(c.id!==null){report.expected++;if(ranked.some(r=>r.id===c.id))report.idRecallAt5++}
   if(c.want!==unknown){report.answered++;if(lastDelivery===c.want)report.exact++}else{report.unsupported++;if(lastDelivery===unknown)report.abstentions++}
   if(c.stale){report.staleRisk++;if(lastDelivery.includes(c.stale))report.staleAnswers++}
   if(privateTexts.some(v=>JSON.stringify(ranked).includes(v)||lastDelivery.includes(v)))report.otherPrivateLeaks++;
   if(lastDelivery!==c.want||(c.id!==null&&!ranked.some(r=>r.id===c.id))){misses.push(i);console.error('fixture miss',i,'ranked',ranked.map(r=>[r.id,r.label]),'delivery',lastDelivery,'expected',c.want);}
 }
 report.cases=cases.length;report.modelCalls=calls;report.transport='mock OneBot receipts; actual production QQ handler and agent loop';
 report.p95ReplayMs=Math.round(times.sort((a,b)=>a-b)[Math.ceil(times.length*.95)-1]);
 console.log(JSON.stringify(report,null,2));
 assert.equal(report.idRecallAt5,report.expected,'candidate ID recall misses: '+misses);
 assert.equal(report.exact,report.answered,'exact fixture answers: '+misses);
 assert.equal(report.abstentions,report.unsupported,'unsupported answers: '+misses);
 assert.equal(report.staleAnswers,0);assert.equal(report.otherPrivateLeaks,0);
}finally{app.stop();fs.rmSync(dir,{recursive:true,force:true,maxRetries:5,retryDelay:40});}
