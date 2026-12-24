import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { UsageLedger } from '../core/brain/usage-ledger.js';
import { requestSpend, pendingSummary, spendReport } from '../core/brain/spend.js';
import { spendRows, spendCard } from '../console/public/js/pages/spend.js';
import { buildEventUserTurn, estimateTokens } from '../core/brain/context-assembler.js';
import { prepareHistoryForModel } from '../core/brain/session-store.js';

const call = (name, args) => ({function:{name, arguments:JSON.stringify(args)}});
const frames = call('tool_use',{tool:'bili',params:{action:'video_clip'}});
const visual = call('media',{action:'diagram_visual'});
assert.equal(requestSpend({tool_calls:[frames]}),'frames');
assert.equal(requestSpend({tool_calls:[visual]}),'visual');
assert.equal(requestSpend({tool_calls:[visual]},['frames']),'mixed');
assert.equal(requestSpend({},['frames','frames']),'frames');
assert.equal(requestSpend({tool_calls:[call('qq',{action:'send_image'})]}),'base');
const dir = fs.mkdtempSync(path.join(os.tmpdir(),'stellar-spend-'));
try {
  const ledger = new UsageLedger(dir);
  const now = new Date(2026,0,2,15).getTime();
  const options = {at:now,sessionKey:'qq:group:1234',peerId:'5678',category:'qq',usage:{prompt_tokens:1100,prompt_cache_hit_tokens:1000,completion_tokens:15}};
  ledger.todaySummary(now);
  for (let i=0;i<30;i++) ledger.record({...options,spendKind:i<10?'frames':'visual'});
  const cached = ledger.todaySummary(now).totalCostCny;
  assert.equal(cached,ledger.todaySummary(now,{fresh:true}).totalCostCny);
  const row = ledger.record({...options,sessionKey:'qq:private:9012', at:now-3*86400000});
  const trace = {at:row.at+10,durationMs:500,sessionKey:row.sessionKey,rounds:[{round:1,...row.buckets,costCny:row.costCny}],tools:[{round:1,tool:'media',action:'diagram_visual'}]};
  const today = spendReport(ledger,1,[],now);
  assert.equal(today.cells.reduce((v,c)=>v+c.amount,0),Math.round(cached*1e6));
  assert.equal(today.cells.length,2);
  assert.match(spendRows(today,'peer','5678'),/群内触发者 5678/);
  assert.match(spendRows(today,'activity','抽帧'),/10 次/);
  assert.match(spendCard({costTodayCny:1}),/¥1.0000/);
  assert.equal(spendReport(ledger,7,[trace],now).recovered,1);
  assert.equal(spendReport(ledger,7,[trace,trace],now).unknown,1);
  assert.equal(spendReport(ledger,7,[{...trace,at:now}],now).unknown,1);
  assert.equal(JSON.stringify(today).includes('sessionKey'),false);
} finally { fs.rmSync(dir,{recursive:true,force:true}); }

const state={summary:'已核对过的公开资料。'.repeat(50),messages:[]};
let before=0,after=0;
for(let i=0;i<10;i++){
  const opts={cfg:{},now:1700000000000+i*1000,eventSummary:'继续第'+i+'步'};
  const original=buildEventUserTurn({...opts,sessionSummary:state.summary});
  const turn=buildEventUserTurn({...opts,sessionSummary:pendingSummary(state)});
  before+=estimateTokens(original.userText);
  after+=estimateTokens(turn.userText);
  const old=JSON.stringify(prepareHistoryForModel(state.messages));
  state.messages.push({role:'user',content:turn.userText,eventText:turn.eventText});
  assert.equal(JSON.stringify(prepareHistoryForModel(state.messages).slice(0,-1)),old);
}
assert.ok(after<before);
assert.equal(pendingSummary({...state,summary:'新摘要'}),'新摘要');
assert.equal(pendingSummary({...state,messages:state.messages.slice(1)}),state.summary);
console.log('10-turn new user tokens estimate',{before,after});
