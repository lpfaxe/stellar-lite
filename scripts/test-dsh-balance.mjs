import assert from 'node:assert/strict';
import {fork} from 'node:child_process';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';import os from 'node:os';import path from 'node:path';
import {createDeepseekBalanceService, readWhaleBalance, registerDeepseekBalanceTool} from '../core/balance/deepseek.js';
if(process.argv[2]==='--claim-worker'){
  const [dir,role,time]=process.argv.slice(3),ownerId='11111',clock=()=>Number(time);
  const service=createDeepseekBalanceService({getConfig:()=>({ownerQQ:ownerId,characterId:role}),sharedDir:dir,now:clock,readSnapshot:()=>readWhaleBalance({dir,now:clock})});
  process.on('message',()=>{const won=!!service.reserveAlert({ownerId,role});process.send({won},()=>process.disconnect());});process.send('ready');
  await new Promise(done=>process.once('disconnect',done));
}else{
const home=mkdtempSync(path.join(os.tmpdir(),'stellar-balance-'));let n=0;const pass=t=>{n++;console.log('[PASS]',t)};
const cfg={ownerQQ:'11111',characterId:'cetus'},cfg2={...cfg,characterId:'vela'};let now=Date.UTC(2026,11,24,10);
const file=path.join(home,'.dshw-usage.json'),day=()=>new Date(now+8*3600000).toISOString().slice(0,10);
const book=(at,u,ccy='CNY')=>({currency:ccy,lastAt:at,days:{[day()]:{day:day(),lastAt:at,lastUnits:u}}});
function ledger(amount,at=now,ccy='CNY'){const acc='fake-'+ccy;return {date:day(),lastBalance:amount/1e8,history:{unrelated:123},accounting:{version:1,active:acc,books:{[acc]:book(at,amount,ccy),'another-CNY':book(at,56700e8)}}}}
const write=(u,at=now,c='CNY')=>writeFileSync(file,JSON.stringify(ledger(u,at,c)));
const create=c=>createDeepseekBalanceService({getConfig:()=>c,sharedDir:home,readSnapshot:()=>readWhaleBalance({dir:home,now:()=>now}),now:()=>now});
const a=create(cfg),b=create(cfg2),ownerId=cfg.ownerQQ,one={ownerId,role:'cetus'},two={ownerId,role:'vela'};
try {
  assert.equal((await a.status()).status,'unknown');pass('missing source is unknown, not zero');
  write(499999999); const s=await a.status();assert.deepEqual([s.status,s.amountText,s.low],['fresh','4.99999999',true]);assert(!JSON.stringify(s).includes('another'));assert(!JSON.stringify(s).includes('fake'));pass('active CNY exact 1e-8 and redacted projection');
  write(450000000,now-31*60_000);assert.equal((await a.status()).status,'stale');assert.equal(await a.reserveAlert(one),null);pass('stale never alerts');
  write(10e8,now+3600000);assert.equal((await a.status()).status,'unknown');write(0,now,'USD');assert.equal((await a.status()).status,'unknown');pass('future time and other currency not used');
  writeFileSync(file,'{"lastBalance":0}');assert.equal((await a.status()).status,'unknown');pass('unverified legacy and corrupt input not used');
  write(5e8);assert.equal((await a.status()).low,false);assert.equal(await a.reserveAlert(one),null);pass('exactly five is healthy');
  ++now;write(0); const [x,y]=await Promise.all([a.reserveAlert(one),b.reserveAlert(two)]);assert.equal(Number(!!x)+Number(!!y),1);const winner=x?a:b,who=x?one:two,cl=x||y;
  const wrong=x?b:a;assert.equal(await wrong.finishAlert({...who,claimId:cl.claimId,outcome:'confirmed'}),false);assert.equal(await winner.finishAlert({...who,claimId:cl.claimId,outcome:'confirmed'}),true);
  assert.equal(await a.reserveAlert(one),null); pass('two roles share one claim; zero alerts; wrong role cannot confirm');
  ++now;write(6e8);await a.observe({ownerId});++now;write(4e8);const c=await b.reserveAlert(two);assert(c);assert.equal(await b.finishAlert({...two,claimId:c.claimId,outcome:'unknown'}),true);assert.equal(await a.reserveAlert(one),null);pass('recharge rearms; uncertain receipt does not resend');
  ++now;write(6e8);await b.observe({ownerId});++now;write(4e8);const f=await a.reserveAlert(one);assert(f);assert(await a.finishAlert({...one,claimId:f.claimId,outcome:'failed'}));assert.equal(await b.reserveAlert(two),null);now+=31*60000;write(3e8);assert(await b.reserveAlert(two));pass('confirmed non-delivery retries only after cooldown');
  const other=await a.observe({ownerId:'99999'});assert.notEqual(other?.status,'fresh');assert.equal(await a.reserveAlert({ownerId:'99999',role:'cetus'}),null);pass('configured owner binding');
  let run;registerDeepseekBalanceTool({registerTool:(_,fn)=>{run=fn}},a);
  const ctx={sessionKey:'owner:private',conversationKey:'private:11111',category:'qq',peerId:ownerId,isOwner:true,trusted:true,audience:'owner',claimSource:{trusted:true,ownerId,roleKey:'cetus',sessionKey:'owner:private',conversationKey:'private:11111',text:'DeepSeek 余额还有多少？'}};
  assert.equal((await run({action:'read'},ctx)).amountText,'3.00');
  for(const override of [{audience:'group'},{peerId:'99999'},{claimSource:null},{autonomySelf:true},{workRunId:'other'},{executionSource:'untrusted'},{sessionKey:'other'}])assert.equal((await run({action:'read'},{...ctx,...override})).ok,false);
  pass('verified owner DM only; group/background/other denied');
  ++now;write(5e8);assert.equal(a.observe({ownerId}).alertEligible,false);++now;write(4.9e8);assert.equal(a.observe({ownerId}).alertEligible,true);
  async function simultaneous(){
    const kids=['cetus','vela'].map(role=>fork(new URL(import.meta.url),['--claim-worker',home,role,String(now)],{stdio:['ignore','ignore','inherit','ipc']}));
    let timer;try{return await Promise.race([new Promise((resolve,reject)=>{
      let ready=0;const results=[];for(const child of kids){child.once('error',reject);child.once('exit',(code)=>{if(code!==0)reject(Error('worker exited: '+code));});child.on('message',m=>{if(m==='ready'){if(++ready===2)kids.forEach(k=>k.send('go'));}else{results.push(m.won);if(results.length===2)resolve(results);}});}
    }),new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('worker timeout')),10000);})]);}finally{clearTimeout(timer);for(const k of kids)if(k.connected)k.kill();}
  }
  const winners=await simultaneous();assert.equal(winners.filter(Boolean).length,1);assert.equal(b.observe({ownerId}).alertEligible,false);pass('independent OS processes race to claim one recovery episode; no repeat while in flight');
  // Production registration and scheduler entry, isolated config/data. No real model or sender.
  const {createStellarLiteApp}=await import('../core/app.js');const prevFetch=globalThis.fetch;let io=0,delivered=0;
  globalThis.fetch=async()=>{io++;throw Error('offline fixture')};const at=Date.parse('2026-12-24T12:00:00+08:00');
  const app=createStellarLiteApp({dataDir:path.join(home,'app-fixture'),deepseekBalanceSharedDir:path.join(home,'app-alerts'),lifeActionAttentionDir:path.join(home,'app-attention'),deepseekBalanceReadSnapshot:()=>({status:'fresh',currency:'CNY',amountText:'2.10',observedAt:at,low:true,accountKey:'test-only',source:'fixture'})});
  try{
    const actual=app.getConfig();Object.assign(actual,{ownerQQ:ownerId,characterId:'cetus',timeZone:'Asia/Shanghai',autonomy:{enabled:false,quietHours:['23:30','08:30'],maxTotalPerDay:6},coordinator:{enabled:true,dryRun:false,maxModelRunsPerDay:6},life:{actionLoop:{enabled:true,mode:'active',contactEnabled:true,browseEnabled:false,draftEnabled:false,publishEnabled:false}}});
    assert.equal((await app.registry.execute('tool_use',{tool:'deepseek_balance',action:'read'},ctx)).amountText,'2.10');
    assert.equal((await app.registry.execute('tool_use',{tool:'deepseek_balance',action:'read'},{...ctx,audience:'group'})).ok,false);
    const loop=app.lifeActionLoop;loop.now=()=>at;loop.adapters.ownerMeta=()=>({ownerId,lastIncomingAt:0,lastAiReplyAt:0,denied:false});loop.adapters.goals=()=>[];
    loop.adapters.sendOwner=async e=>{assert.equal(e.ownerId,ownerId);assert(!JSON.stringify(e).includes('2.10'));delivered++;return {status:'confirmed',receiptId:'fake-observed-receipt'};};
    await loop.tick({now:at});assert.equal(delivered,1);assert.equal(loop.snapshot().counts.contactConfirmed,1);assert.equal(app.deepseekBalance.observe({ownerId}).alertEligible,false);assert.equal(io,0);
    pass('actual app registered owner tool and integrated life-action tick reaches only the synthetic owner DM and settles a verified receipt');
  }finally{globalThis.fetch=prevFetch;app.stop();}
  console.log('PASS '+n+'/'+n);
} finally {rmSync(home,{recursive:true,force:true})}
}
