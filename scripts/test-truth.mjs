import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {directFixture,panelFixture} from './memory-evidence-fixtures.mjs';
import {openDb,closeDb,upsertFact,saveManualFact,suppressInvalidatedRecall} from '../core/memory/memory-db.js';
import {ensureReview,detectCorrection,currentGuard,health,resolveReview,validity} from '../core/memory/truth.js';
import {webGuard,inspectNote,reviewProgress,affinity} from '../core/life/review.js';

const dir=fs.mkdtempSync(path.join(os.tmpdir(),'stellar-truth-')),file=path.join(dir,'facts.db');
try{
  let db=openDb({file});
  ensureReview(db);
  const owner='tester', base={db,ownerId:owner,kind:'promise',label:'行程',text:'12月2日去旅游'};
  assert.ok(saveManualFact({...base,...panelFixture({ownerId:owner,text:base.text})}).ok);
  const ingress=text=>({...directFixture(db,{ownerId:owner,text}),owner,text});
  assert.equal(detectCorrection(db,ingress('如果把12月2日去旅游改成回家')),null);
  assert.ok(detectCorrection(db,ingress('把12月2日去旅游改成12月4日去旅游')).ok);
  assert.equal(suppressInvalidatedRecall('十二月二号去旅行\n12月2日考试',currentGuard(db,owner).old),'十二月二号去旅行\n12月2日考试','同词无证据上下文不可粗暴全行屏蔽');
  assert.equal(detectCorrection(db,ingress('你记错了，行程')).code,'needs_confirmation');
  assert.equal(health(db).counts.conflicts,1);
  assert.match(currentGuard(db,owner).notice,/待核验/);
  const item=health(db).items[0];
  assert.equal(resolveReview(db,{...item,rev:1,action:'cancel'}).ok,false);
  assert.ok(resolveReview(db,{...item,reviewId:health(db).pending[0].id,action:'replace',text:'12月6日去旅游'},panelFixture({ownerId:owner,text:'12月6日去旅游'})).ok);
  assert.equal(upsertFact({...base,label:'日程',source:'dream',text:'明天去钓鱼'}).code,'needs_confirmation');
  closeDb({file});db=openDb({file});ensureReview(db);
  assert.equal(health(db).counts.pending,1);
  assert.match(currentGuard(db,owner).notice,/12月6日/);
  assert.equal(currentGuard(db,'other').notice,'');
  assert.equal(validity({kind:'promise',text:'2020年5月2日去旅游'}),'expired');
}finally{closeDb({file});fs.rmSync(dir,{recursive:true,force:true});}

const web=webGuard();
let calls=0;
for(const url of ['a','a','b','c'])await web.run('fetch',{url},()=>{calls++;return {ok:false};});
assert.equal(calls,2);
assert.ok(web.exhausted);
const content='|日期|时间|天气|月相|来源|\n'+'||||||\n'.repeat(7)+'看不到月亮写不可见\n没有观察写未观察';
const inspection=inspectNote({content},new Set());
assert.ok(inspection.moon);
assert.ok(!inspectNote({content:content.replace('||||||','|晴|||||')},new Set()).moon);
const p={id:'1',seedId:'seed-local-moon-phase-card-v1',doneWhen:'未观察'};
const rec={receiptId:'r',roleId:'a',runId:'t',projectId:'1',inspection,tool:'notes',persisted:true,relevant:true,status:'ok'};
for(const role of ['b','a']){
  reviewProgress(p,[{receiptId:'r',ref:'n'}],[rec],role,'t',123);
  assert.equal(!!p.completionVerified,role==='a');
}
assert.ok(affinity([{type:'clear_draft_formed',dimension:'创作',projectId:'p',at:1}],['创作'],'p',2)<0);
console.log('truth OK');
