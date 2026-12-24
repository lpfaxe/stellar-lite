import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { LifeService, LIFE_CONTEXT_PREFIX } from '../core/life/service.js';
import { registerLifeTool } from '../tools/life/index.js';
import { ExecutionGovernor } from '../core/security/execution-governor.js';
import { HOUR } from '../core/life/watch.js';

function make(root) {
  const paths={stateDir:fs.mkdtempSync(path.join(root,'life-'))};
  const cfg={ownerQQ:'12345',snowluma:{enabled:true},autonomy:{quietHours:[]},governance:{autonomyDailyQQTotal:5,autonomyDailyQQPerPerson:5}};
  const getConfig=()=>cfg;
  const w={now:Date.UTC(2026,10,1,2),stopped:false,allowed:true,sends:[],cfg,paths};
  const now=()=>w.now;
  const governor=new ExecutionGovernor({stateDir:paths.stateDir,getConfig,now,stopCheck:()=>w.stopped});
  const opts={paths,now,getConfig,governor,fetcher:async()=>w.response,
    usageLedger:{checkBudget:()=>({allowed:w.allowed})},
    getEventBus:()=>({isStopped:()=>w.stopped}),
    onebot:{async sendPrivateMsg(recipient,text){w.sends.push({recipient,text});return w.receipt;}},
    workLedger:{list:()=>[{status:'blocked',title:'等待素材'}]},
    reminderService:{isEnabled:()=>true,store:{list:()=>[{text:'攀岩',status:'pending',dueAt:w.now+HOUR}]}},
  };
  w.service=new LifeService(opts);
  w.restore=()=>new LifeService(opts);
  registerLifeTool({registerTool(_,fn){w.tool=fn;}},w.service);
  return w;
}
const owner={sessionKey:'owner:private',conversationKey:'private:12345',isOwner:true,trusted:true,eventType:'qq:private-message'};
const free={autonomySelf:true,sessionKey:'autonomy:free'};
const rss=(...items)=>({ok:true,body:'<rss>'+items.map(([title,url])=>'<item><title>'+title+'</title><link>https://example.com/'+url+'</link></item>').join('')+'</rss>'});

export async function runLifeTests({testCase,tmpRoot,app,srv}) {
  await testCase('Life 1 关注首次基线、过滤、等价链接、失败退避和持久化',async()=>{
    const w=make(tmpRoot), life=w.service;
    const args={action:'watch',title:'正片',url:'https://example.com/feed',hours:1,include:'第',exclude:'预告'};
    assert.throws(()=>w.tool(args,owner),/明确提供/);
    for(const url of ['http://localhost/a','https://127.0.0.1/','https://example.com/a?token=bad','file:///etc/passwd']) assert.throws(()=>life.change({...args,url}));
    w.tool(args,{...owner,lifeQuery:'帮我关注 '+args.url});
    w.response=rss(['第一集','a']);
    await life.tick();
    assert.equal(life.data.changes.length,0);
    w.now+=HOUR;
    w.response=rss(['第一集','b'],['第二集预告','c'],['第二集','d']);
    await life.tick();
    assert.deepEqual(life.data.changes.map(x=>x.title),['第二集']);
    w.now+=HOUR;
    w.response=rss(['第二集 修订','d?utm_source=x']);
    await life.tick();
    assert.equal(life.data.changes.length,1);
    w.now+=HOUR; w.response={ok:false,statusCode:502}; await life.tick();
    const r=w.restore().data.watches[0];
    assert.match(r.error,/502/); assert.equal(r.nextAt,w.now+2*HOUR);
    assert.equal(w.sends.length,0);
    life.change({action:'remove',id:r.id});
    assert.equal(life.data.changes.length,0);
  });
  await testCase('Life 2 静态网页只跟踪条件范围，删除后在途请求不复活',async()=>{
    const w=make(tmpRoot), life=w.service;
    const r=life.change({action:'watch',kind:'page',title:'版本',url:'https://example.com/',hours:1,include:'稳定版'});
    w.response={ok:true,body:'<main>测试版</main>'};await life.tick();
    w.now+=HOUR;w.response.body='<main>稳定版 2.0</main>';await life.tick();
    assert.equal(life.data.changes.length,1);
    w.now+=HOUR;w.response.body+='<script>刷新()</script>';await life.tick();
    assert.equal(life.data.changes.length,1);
    w.now+=HOUR;w.response.body='稳定版 3.0';
    let release;
    life.fetcher=()=>new Promise(resolve=>{release=resolve;});
    const p=life.tick();await Promise.resolve();
    life.change({action:'remove',id:r.id});release(w.response);await p;
    assert.deepEqual(life.data.changes,[]);
  });
  await testCase('Life 3 关心只在主人私聊提示一次，过期、改期、取消、结束和群聊隔离',async()=>{
    const w=make(tmpRoot), life=w.service;
    const r=w.tool({action:'care',title:'面试',dueAt:'1小时后'},{...owner,lifeQuery:'明天我要面试'}).item;
    assert.equal(life.context(owner),'');
    w.now+=HOUR;
    assert.equal(life.context({...owner,audience:'group'}),'');
    assert.equal(life.context({...owner,conversationKey:'private:999'}),'');
    const freeEmpty=life.context(free); assert.ok(freeEmpty.startsWith(LIFE_CONTEXT_PREFIX),'空兴趣也要明确给出 start 指引，且不改静态前缀'); assert.match(freeEmpty,/life\(action="interest"/); assert.equal(freeEmpty.includes('面试'),false,'主人关心私事绝不能进入自由活动指引');
    assert.match(life.context(owner),/面试/);
    assert.equal(w.restore().context(owner),'');
    life.change({action:'reschedule',id:r.id,dueAt:'30分钟后'});
    assert.equal(life.context(owner),'');
    w.now+=HOUR;life.context({...owner,queryText:'面试取消了'}); assert.equal(life.data.care.length,0);
    life.change({action:'care',title:'旅行',dueAt:'30分钟后',until:'1小时后'});
    w.now+=2*HOUR; assert.equal(life.context(owner),'');
    assert.throws(()=>w.tool({action:'list'},{...owner,inboxTriage:true}));
  });
  await testCase('Life 4 自主兴趣按周衰减，实际活动与主人记录隔离',async()=>{
    const w=make(tmpRoot), life=w.service;
    w.tool({action:'interest',title:'鸟类',next:'查迁飞路线'},free);
    assert.match(life.context(free),/迁飞/);
    assert.equal(life.context({...free,workRunId:'x'}),'');
    assert.throws(()=>w.tool({action:'watch'},free));
    assert.equal(w.tool({action:'list'},free).care,undefined);
    life.noteTurn({...free,ok:false,successTools:['web.fetch']});
    life.noteTurn({...free,ok:true,successTools:['web.search']});
    assert.deepEqual(life.data.activity.map(x=>x.tools),[['web.search']]);
    w.now+=28*24*HOUR; const decayed=life.context(free); assert.ok(decayed.startsWith(LIFE_CONTEXT_PREFIX)); assert.equal(decayed.includes('迁飞'),false,'衰减到 0 的旧兴趣不再注入'); assert.match(decayed,/life\(action="interest"/,'衰减后回到空兴趣的可选方向指引');
  });
  await testCase('Life 5 简报默认关闭，预算、急停、权限、回执未知和每日去重',async()=>{
    const w=make(tmpRoot), life=w.service;
    await life.tick();assert.equal(w.sends.length,0);
    assert.throws(()=>w.tool({action:'digest',enabled:true,time:'09:00'},owner));
    life.change({action:'digest',enabled:true,time:'09:00'});
    w.allowed=false;await life.tick();w.stopped=true;w.allowed=true;await life.tick();
    assert.equal(w.sends.length,0);
    w.stopped=false;await Promise.all([life.tick(),life.tick()]);
    await w.restore().tick();assert.equal(w.sends.length,1);assert.equal(life.data.digest.status,'unknown');
    assert.equal(w.sends[0].recipient,w.cfg.ownerQQ);assert.match(w.sends[0].text,/攀岩/);assert.match(w.sends[0].text,/等待素材/);
    w.now+=24*HOUR;w.receipt={message_id:'mock-2'};await life.tick();
    assert.equal(life.data.digest.status,'sent');assert.equal(w.sends.length,2);
    w.now+=24*HOUR;w.cfg.ownerQQ='12346';await life.tick();assert.equal(w.sends.length,2);
  });
  await testCase('Life 7 仅控制台逐来源授权，急停、静默、未知回执、到期取消',async()=>{
    const w=make(tmpRoot), life=w.service;
    const cfg=w.cfg;
    const watch=life.change({action:'watch',title:'更新',url:'https://example.com/feed',hours:1,notify:true});
    assert.throws(()=>w.tool({action:'notify',id:watch.id,enabled:true},owner));
    w.response=rss(['A','a']);await life.tick();
    w.now+=HOUR; w.response=rss(['B','b']);await life.tick();
    assert.equal(w.sends.length,0);
    life.change({action:'notify',id:watch.id,enabled:true});
    cfg.autonomy.quietHours=['00:00','12:00','12:00','00:00'];
    w.now+=HOUR;w.response=rss(['C','c']);await life.tick();
    assert.equal(life.data.changes[0].delivery,'queued');
    cfg.autonomy.quietHours=[];w.stopped=true;await life.tick();
    assert.equal(w.sends.length,0);
    w.stopped=false;await life.tick();await w.restore().tick();
    assert.equal(w.sends.length,1);assert.match(w.sends[0].text,/\/c/);
    assert.equal(life.data.changes[0].delivery,'unknown');
    w.allowed=false;w.now+=HOUR;w.response=rss(['D','d']);await life.tick();
    w.allowed=true;w.now+=25*HOUR;await life.tick();
    assert.equal(life.data.changes[0].delivery,'expired');
    cfg.governance.autonomyDailyQQTotal=0;
    w.now+=HOUR;w.response=rss(['E','e']);await life.tick();
    assert.equal(life.data.changes[0].delivery,'blocked');assert.equal(w.sends.length,1);
  });
  await testCase('Life 8 B 站匿名只读与 GitHub 正式版本筛选、来源错误可见',async()=>{
    const w=make(tmpRoot), life=w.service;
    const a={action:'watch',title:'UP',kind:'bili',hours:1};
    assert.throws(()=>life.change({...a,url:'https://example.com/123'}));
    const up=life.change({...a,url:'https://space.bilibili.com/123'});
    let list=[];
    life.biliReader=async(url,params,opts)=>{
      assert.match(url,/api\.bilibili\.com/);assert.equal(params.mid,'123');assert.equal(opts.cookieHeader,'');
      return {list:{vlist:list}};
    };
    await life.tick();w.now+=HOUR;
    list=[{title:'投稿',bvid:'BV1xx411c7mD'}];await life.tick();
    assert.match(life.data.changes[0].link,/BV1xx411c7mD/);
    life.biliReader=async()=>{throw new Error('denied');};w.now+=HOUR;await life.tick();
    assert.match(life.data.watches[0].error,/游客访问受限/);
    life.change({action:'remove',id:up.id});
    life.change({...a,kind:'github',url:'https://github.com/org/repo/releases'});
    let releases=[];
    life.fetcher=async url=>{assert.match(url,/api\.github\.com\/repos\/org\/repo\/releases/);return {ok:true,body:JSON.stringify(releases)};};
    await life.tick(); w.now+=HOUR;
    releases=[{draft:false,prerelease:true,tag_name:'v1rc'},{draft:false,prerelease:false,tag_name:'v1'}];await life.tick();
    assert.equal(life.data.changes.length,1);assert.match(life.data.changes[0].link,/releases\/tag\/v1$/);
    assert.equal(w.sends.length,0);
    const ctx={isOwner:true,trusted:true,audience:'owner',sessionKey:'console:chat',conversationKey:'',eventType:'console:chat'};
    assert.equal(life.owner(ctx),true);assert.equal(life.owner({...owner,sessionKey:'owner:private'}),true);
  });
  if (app && srv) await testCase('Life 6 控制台接口鉴权和写权限',async()=>{
    assert.equal(app.registry.isToolEnabled('life'),true);
    const url=srv.url+'/api/life';
    assert.equal((await fetch(url)).status,401);
    const login=await fetch(srv.url+'/api/login',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({code:srv.auth.passphrase})});
    const cookie=login.headers.get('set-cookie').split(';')[0];
    const state=await fetch(url,{headers:{cookie}});
    assert.equal(state.status,200);assert.equal((await state.json()).digest.enabled,false);
    const denied=await fetch(url,{method:'POST',headers:{cookie,'content-type':'application/json','x-forwarded-for':'203.0.113.9'},body:JSON.stringify({action:'digest',enabled:true,time:'10:00'})});
    assert.equal(denied.status,403);
  });
}
