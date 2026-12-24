import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {LiteScheduler} from '../triggers/scheduler.js';
import {createPaths} from '../core/paths.js';
import {readConfig,saveConfigPatch} from '../core/config.js';
import {handleOverviewRoutes} from '../console/routes/overview.js';
import {handleChannelsRoutes} from '../console/routes/channels.js';
import {createBiliTool} from '../tools/bili/index.js';
import {createRssTool,RssStore,parseFeedXml} from '../tools/rss/index.js';
import {watchInput,compareSource} from '../core/life/watch.js';

const retired={bili:{enabled:true,night:{enabled:true,windows:[{start:'11:00',end:'13:00',slots:1}]},triple:{enabled:true,time:'12:00',coin:1,dailyCap:true},commentWatch:{enabled:true}},qzone:{enabled:true,watch:true},rss:{enabled:true,autoPoll:true,autoNotify:true,pollIntervalMs:120000},capabilities:{listenComment:true,todo:true},autonomy:{enabled:false,social:{seedMode:'legacy',minNeed:20,maxSeedsPerDay:1,needEnabled:true,needH0Hours:30}}};
const now=Date.parse('2026-12-24T12:00:00+08:00'),today='2026-12-24';
async function fixture(fn){
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'retired-channels-')),paths=createPaths(root);
  for(const p of [paths.stateDir,paths.biliDir])fs.mkdirSync(p,{recursive:true});
  try{await fn(paths);}finally{fs.rmSync(root,{recursive:true,force:true});}
}
const legacyCfg=()=>({...structuredClone(retired),ownerQQ:'11111',proactive:{enabled:true},memory:{worker:false,model:false},inbox:{enabled:true,qzonePollEnabled:true,autoTriage:false,archiveHour:23},snowluma:{enabled:true},qq:{enabled:true}});
function noLegacy(cfg){
  assert.equal(cfg.bili.night,undefined);assert.equal(cfg.bili.triple.enabled,undefined);assert.equal(cfg.bili.triple.time,undefined);assert.equal(cfg.bili.triple.coin,undefined);assert.equal(cfg.bili.commentWatch,undefined);
  assert.equal(cfg.qzone.watch,undefined);assert.equal(cfg.rss.autoPoll,undefined);assert.equal(cfg.rss.autoNotify,undefined);assert.equal(cfg.rss.pollIntervalMs,undefined);assert.equal(cfg.capabilities.listenComment,undefined);
  assert.equal(cfg.autonomy.social.seedMode,undefined);assert.equal(cfg.autonomy.social.minNeed,undefined);assert.equal(cfg.autonomy.social.maxSeedsPerDay,undefined);
  assert.equal(cfg.bili.triple.dailyCap,true);assert.equal(cfg.autonomy.social.needEnabled,true);assert.equal(cfg.autonomy.social.needH0Hours,30);
}
test('old flags cannot revive scheduler routes while true Qzone inbox remains active',()=>fixture(async paths=>{
  const cfg=legacyCfg(),calls=[],notes=[],historical=['daily-plan.json','historical plan'],cursor=path.join(paths.stateDir,historical[0]);
  fs.writeFileSync(cursor,historical[1]);
  fs.writeFileSync(path.join(paths.biliDir,'scores.json'),JSON.stringify({days:{[today]:[{bvid:'BV1aa411c7mD',score:5}]}}));
  let stopped=false,likes=0;
  const scheduler=new LiteScheduler({paths,getConfig:()=>cfg,eventBus:{isStopped:()=>stopped,enqueue:async e=>{calls.push(e.eventType);return {ok:true};}},
    outbox:{flush:async()=>{calls.push('outbox');return {sent:0};}},onebot:{call:async(action)=>{calls.push(action);return {msglist:[{tid:'fixture',like_count:likes,comment_num:0}]};}},
    inboxStore:{ingest:e=>notes.push(e),stats:()=>({}),archiveDayToMemory:async()=>({ok:true}),pruneOldFiles:()=>0},
    memoryService:{},biliTool:async a=>{calls.push('bili:'+a.action);return {items:[{id:'x'}]};},
    rssStore:{pollAll:async()=>{calls.push('rss');return {newCount:1,newItems:[]}}}});
  assert.equal(typeof scheduler.generateDailyPlan,'undefined');assert.equal(typeof scheduler.pollCommentWatch,'undefined');
  assert.equal(typeof scheduler.pollQzoneWatch,'function');
  assert.equal((await scheduler.tick(now)).ok,true);
  ++likes;assert.equal((await scheduler.tick(now+6*60000)).ok,true);
  assert.equal(calls.filter(x=>x==='get_qzone_msg_list').length,2);assert.equal(notes.filter(e=>e.source==='qzone'&&e.kind==='like').length,1);
  assert.deepEqual([...new Set(calls)].sort(),['get_qzone_msg_list','outbox']);
  stopped=true;await scheduler.tick(now+12*60000);assert.equal(calls.filter(x=>x==='outbox').length,2);
  assert.equal(fs.readFileSync(cursor,'utf8'),historical[1]);assert.equal(fs.existsSync(path.join(paths.biliDir,'comment-watch-cursor.json')),false);
}));
test('legacy config is ignored at runtime; old disk untouched on read and cannot be re-enabled via save',()=>fixture(async paths=>{
  const source=legacyCfg();fs.writeFileSync(paths.configFile,JSON.stringify(source));const before=fs.readFileSync(paths.configFile);
  noLegacy(readConfig(paths));assert.deepEqual(fs.readFileSync(paths.configFile),before);
  const next=saveConfigPatch(paths,{...structuredClone(retired),bili:{...retired.bili,triple:{...retired.bili.triple,enabled:false,time:'03:00'}},qzone:{...retired.qzone,watch:false},inbox:{qzonePollEnabled:true},runMode:'minimal'});
  noLegacy(next);assert.equal(next.inbox.qzonePollEnabled,true);assert.equal(next.runMode,'minimal');
  const disk=JSON.parse(fs.readFileSync(paths.configFile));assert.equal(disk.bili.triple.time,'12:00');assert.equal(disk.qzone.watch,true);assert.equal(disk.rss.autoPoll,true);
}));
function fakeRes(){const res={headersSent:false,status:null,body:null,writeHead(code){this.status=code;this.headersSent=true;},setHeader(){},end(data){this.body=JSON.parse(data)}};return res;}
test('old plan API gone and capability endpoint excludes retired settings',async()=>{
  const app={getConfig:legacyCfg,updateConfig:p=>p,logger:{audit:()=>{}},usageLedger:{todaySummary:()=>({dailyLimitCny:1,totalCostCny:0,ratio:0})},memoryService:{stats:()=>({})}};
  const auth={requireLocalOrAllowedWrite:()=>true},q=(handler,pathname,method='GET')=>{const res=fakeRes();return Promise.resolve(handler({app,auth,req:{method},url:new URL('http://local'+pathname),res})).then(handled=>({handled,res}));};
  for(const [u,m] of [['/api/daily-plan','GET'],['/api/daily-plan/replan','POST']])assert.equal((await q(handleOverviewRoutes,u,m)).handled,false);
  const caps=(await q(handleChannelsRoutes,'/api/capabilities')).res.body;
  assert.equal(caps.biliNight,undefined);assert.equal(caps.biliTriple,undefined);assert.equal(caps.biliCommentWatch,undefined);assert.equal(caps.capabilities.listenComment,undefined);assert.equal(caps.rss.autoPoll,undefined);assert.equal(caps.qzone.watch,undefined);
  const tasks=(await q(handleOverviewRoutes,'/api/daily-tasks')).res.body.tasks.map(t=>t.id);
  assert.deepEqual(tasks,['memory-maint','budget']);
});
test('manual Bili triple dry-run and manual comment entry remain; no network',()=>fixture(async paths=>{
  const execute=createBiliTool({paths,getConfig:()=>({bili:{enabled:true,interact:{enabled:true},triple:{dailyCap:true}}})});
  const saved=globalThis.fetch;let calls=0;globalThis.fetch=async target=>{assert.equal(String(target),'https://api.bilibili.com/x/msgfeed/reply');calls++;return new Response(JSON.stringify({code:0,data:{items:[{id:'synthetic'}]}}));};
  try{
    const r=await execute({action:'triple',bvid:'BV1aa411c7mD'}, {isOwner:true,trusted:true});assert.equal(r.dryRun,true);assert.equal(r.preview.bvid,'BV1aa411c7mD');
    await assert.rejects(()=>execute({action:'comment_digest'},{isOwner:true,trusted:true}),/登录凭据/);assert.equal(calls,0);
    fs.writeFileSync(path.join(paths.biliDir,'credentials.json'),JSON.stringify({cookie:'SESSDATA=synthetic; buvid3=synthetic'}));
    assert.deepEqual(await execute({action:'comment_digest'},{isOwner:true,trusted:true}),{items:[{id:'synthetic'}]});assert.equal(calls,1);
  }finally{globalThis.fetch=saved;}
}));
test('manual RSS subscribe/list/poll dedup and new life watch parser survive',()=>fixture(async paths=>{
  const url='https://example.com/feed.xml',xml='<rss><channel><title>Fixture RSS</title><item><title>Anonymous release</title><link>https://example.com/1</link><guid>fixture-1</guid><description>Release</description></item></channel></rss>';
  assert.equal(parseFeedXml(xml,url).items.length,1);const manual=createRssTool({paths,getConfig:()=>({rss:{enabled:true}})}),owner={isOwner:true,trusted:true};
  const f=await manual({action:'add_feed',url},owner);assert.equal(f.ok,true);assert.equal((await manual({action:'list_feeds'},owner)).feeds.length,1);
  const store=new RssStore(paths.stateDir),fetcher=async()=>({body:xml});assert.equal((await store.pollAll({fetcher})).newCount,1);assert.equal((await store.pollAll({fetcher})).newCount,0);
  const source=watchInput({kind:'rss',url,hours:24},now);const checked=compareSource(source,{ok:true,body:xml},now);assert.equal(checked.seen.length>0,true);assert.deepEqual(checked.changes,[]);
  await manual({action:'remove_feed',id:f.feed.id},owner);assert.equal((await manual({action:'list_feeds'},owner)).feeds.length,0);
}));
