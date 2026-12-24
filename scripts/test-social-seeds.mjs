
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as seeds from '../core/autonomy/social-seeds.js';
import * as prompt from '../core/autonomy/prompt.js';
import { normalizeSocialConfig, computeSocialNeed } from '../core/life/social-need.js';
import { AutonomyStore } from '../core/autonomy/store.js';
import { AutonomyEngine } from '../core/autonomy/engine.js';
import { SocialShareCardStore } from '../core/life/share-cards.js';

let passed=0;
async function test(name,run){await run();passed++; console.log('[PASS] '+name);}
const HOUR=3600_000, DAY=24*HOUR;
const NOON=new Date('2026-12-23T14:00:00+08:00').getTime(), OWNER='555666777';
const temp=async run=>{
 const stateDir=fs.mkdtempSync(path.join(os.tmpdir(),'stellar-retired-social-seed-'));
 try{await run(stateDir);}finally{fs.rmSync(stateDir,{recursive:true,force:true});}
};

await test('retired model/prompt/build/dispatch APIs are physically absent, historical config is inactive',()=>{
 for(const mode of ['on','shadow','off','junk']){
   const cfg=normalizeSocialConfig({seedMode:mode,needEnabled:true,minNeed:100,maxSeedsPerDay:20,shareCards:true});
   assert.equal(cfg.seedMode,'off');
   assert.equal(cfg.seedRetired,true);
   assert.equal(cfg.needEnabled,true);
   assert.equal(cfg.shareCards,true);
   assert.equal(cfg.minNeed,100);assert.equal(cfg.maxSeedsPerDay,20);
 }
 for(const name of ['runSocialSeedStep','buildSocialSeedTask','parseSocialSeedOutput','filterAndRankSocialSeeds','bigramJaccard','normalizeSeedText','isOwnerCurrentlyActive'])assert.equal(seeds[name],undefined,name);
 assert.equal(prompt.buildSocialSeedPrompt,undefined);
 for(const name of ['append','lastEntryAt','recentSeedTexts'])assert.equal(seeds.SocialSeedJournal.prototype[name],undefined);
});

await test('independent legacy autonomy prompt and genuine need computation remain available',()=>{
 const p=prompt.buildAutonomyPrompt({selfName:'Vela',ownerName:'主人'});
 assert.match(p.system,/should_act=false 是正常且被鼓励的/);
 const a=computeSocialNeed({now:NOON,lastOwnerInteractionAt:NOON-12*HOUR,cfg:{seedMode:'on'}});
 const b=computeSocialNeed({now:NOON,lastOwnerInteractionAt:NOON-12*HOUR,cfg:{seedMode:'off'}});
 assert.deepEqual(a,b);
});

await test('historical seed JSONL unchanged byte-for-byte; old/malformed/future rows safely excluded',()=>temp(async stateDir=>{
 const journal=new seeds.SocialSeedJournal({stateDir,now:()=>NOON});
 assert.deepEqual(journal.listRecent(),[]);
 assert.equal(fs.existsSync(journal.file),false);
 const shadow={at:NOON-HOUR,status:'social_seed_shadow',mode:'shadow',selected:{seed:'fixture only'},filteredReasons:{duplicate_seed:2},modelCalls:1,costCny:0.012};
 const sent={at:NOON-2*HOUR,status:'social_seed_enqueued',mode:'on',selected:{seed:'fixture send'},modelCalls:1,costCny:0.007};
 const before=Buffer.from([JSON.stringify({at:NOON-8*DAY,status:'old'}),'{partial',JSON.stringify(shadow),JSON.stringify({at:NOON+2*HOUR,status:'future'}),JSON.stringify(sent),''].join('\r\n'),'utf8');
 fs.writeFileSync(journal.file,before);
 assert.deepEqual(journal.listRecent({days:7}),[shadow,sent]);
 assert.deepEqual(fs.readFileSync(journal.file),before);
}));

function makeEngine(stateDir,{mode,at=NOON,candidate={available:false,reason:'project_cooldown'}}){
 const store=new AutonomyStore({stateDir}),queued=[],journalRows=[],calls={llm:0};
 const cfg={characterId:'vela',ownerQQ:OWNER,
   autonomy:{enabled:false,mode:'free',dryRun:false,quietHours:['23:30','08:30'],minGapMinutes:120,social:{needEnabled:true,seedMode:mode,minNeed:0,maxSeedsPerDay:20,shareCards:true}},
   coordinator:{enabled:true,exploreWhenIdle:'on',dryRun:false}};
 const engine=new AutonomyEngine({paths:{stateDir},store,getConfig:()=>cfg,
   journal:{append:r=>{journalRows.push(r);return r},get:()=>null,list:()=>journalRows},
   life:{freeCandidate:()=>candidate},socialStore:{data:{conversations:{['private:'+OWNER]:{lastIncomingAt:at-48*HOUR,lastAiReplyAt:at-48*HOUR}}}},
   eventBus:{isStopped:()=>false,hasSessionWork:()=>false,status:()=>({activeSessions:[],pendingCount:0}),enqueue:t=>{queued.push(t);return Promise.resolve({ok:true})}},
   llmClient:{chat:async()=>{calls.llm++;throw Error('retired LLM must never be called')}},
   usageLedger:{checkBudget:()=>({allowed:true})},now:()=>at});
 return {engine,store,queued,calls,journalRows};
}

await test('even old seedMode shadow/on cannot bypass candidate cooldown or create/consume records',async ()=>{
 for(const mode of ['off','shadow','on'])await temp(async stateDir=>{
   const cards=new SocialShareCardStore({stateDir,now:()=>NOON});
   const added=cards.add({projectId:'p1',noteId:'cn-1',title:'观察记录',body:'真实研究证据保留',at:NOON});
   assert.ok(added.card);
   const {engine,store,queued,calls}=makeEngine(stateDir,{mode});
   const r=await engine.exploreWhenIdle({trigger:'timer',now:NOON});
   assert.equal(r.reason,'project_cooldown',mode);
   assert.equal(calls.llm,0);assert.equal(queued.length,0);assert.equal(store.status(NOON).total,0);
   assert.equal(cards.get(added.card.id,{now:NOON}).used,false);
   assert.equal(fs.existsSync(path.join(stateDir,seeds.SOCIAL_SEED_JOURNAL_FILE)),false);
 });
});

await test('quiet-hours gate remains intact for configured legacy on',()=>temp(async stateDir=>{
 const at=new Date('2026-12-23T02:00:00+08:00').getTime();
 const {engine,queued,calls}=makeEngine(stateDir,{mode:'on',at,candidate:{available:false,reason:'no_candidate'}});
 const r=await engine.exploreWhenIdle({trigger:'timer',now:at});
 assert.equal(r.reason,'quiet_hours');assert.equal(calls.llm,0);assert.equal(queued.length,0);
}));

await test('a real independent research candidate still dispatches a bounded free turn, never old direct social generation',()=>temp(async stateDir=>{
 const {engine,queued,calls,journalRows}=makeEngine(stateDir,{mode:'on',candidate:{available:true,reason:'selected',projectId:'fixture-project',title:'研究记录',score:0.81}});
 const r=await engine.exploreWhenIdle({trigger:'timer',now:NOON});
 assert.equal(r.action,'free_turn');
 assert.equal(queued.length,1);assert.equal(queued[0].sessionKey,'autonomy:free');
 assert.equal(calls.llm,0);
 assert.ok(journalRows.some(x=>x.decision==='dispatched'&&x.projectId==='fixture-project'));
 assert.equal(fs.existsSync(path.join(stateDir,seeds.SOCIAL_SEED_JOURNAL_FILE)),false);
}));
console.log('\nretired social-seed tests: '+passed+' passed');
