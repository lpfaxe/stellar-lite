import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {probeInstance} from './local-runtime.mjs';
import {ensurePrivateTree} from '../core/video/private-root.js';
import {acquirePart} from '../tools/bili/verified-source.js';
import {createBiliTool} from '../tools/bili/index.js';

let calls=0,mode='once';
const server=http.createServer((req,res)=>{
  calls++;
  if((mode==='once'&&calls===1)||mode==='reset') return req.socket.destroy();
  if(mode==='timeout')return;
  res.end(JSON.stringify({ok:true,...expected,characterId:'demo',id:mode==='wrong'?'wrong':'demo',selfName:'demo'}));
});
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
const expected={id:'demo',port:server.address().port,name:'demo'};
const base='http://127.0.0.1:'+expected.port;
try{
  assert.equal((await probeInstance(base,expected,1500,true)).ok,true);
  assert.equal(calls,2);
  for(const [kind,count,retry] of [['reset',2,true],['reset',1,false],['wrong',1,true],['timeout',1,true]]){
    mode=kind;calls=0;
    assert.equal((await probeInstance(base,expected,kind==='timeout'?150:1000,retry)).ok,false);
    assert.equal(calls,count);
  }
}finally{server.closeAllConnections();server.close()}

const home=fs.mkdtempSync(path.join(os.tmpdir(),'stellar-owned-media-'));
try{
  {
  const {handleNotesRoutes}=await import('../console/routes/notes.js');
  const {readConfig}=await import('../core/config.js');
  const {createPaths}=await import('../core/paths.js');
  const paths=createPaths(path.join(home,'notes-test'));
  fs.mkdirSync(paths.dataDir,{recursive:true});
  const saved={...process.env};
  try {
    process.env.STELLAR_LITE_WATCHDOG='1';
    process.env.STELLAR_LITE_INSTANCE='cetus';
    for(const explicit of [false,true]){
      fs.writeFileSync(paths.configFile,JSON.stringify({console:{instanceId:'cetus'},...(explicit?{notesOrganize:{enabled:false}}:{})}));
      const config=readConfig(paths);
      let result;
      await handleNotesRoutes({req:{method:'GET'},res:{writeHead(code){assert.equal(code,200)},end(body){result=JSON.parse(String(body))}},url:new URL('http://localhost/api/notes/organize/status'),app:{paths,getConfig:()=>config},auth:{isAuthed:()=>true}});
      assert.deepEqual([result.enabled,result.applyEnabled],[!explicit,false]);
    }
  } finally {
    for(const k of ['STELLAR_LITE_WATCHDOG','STELLAR_LITE_INSTANCE']) if(saved[k]===undefined)delete process.env[k];else process.env[k]=saved[k];
  }
  }
  if(process.platform==='win32'){
    const dir=path.join(home,'denied');
    assert.equal(await ensurePrivateTree(home),home);
    await assert.rejects(()=>ensurePrivateTree(dir,()=>({ok:false})),/acl_unverified/);
    assert(!fs.existsSync(dir));
  }
  const paths={dataDir:home,biliDir:path.join(home,'bili'),stateDir:path.join(home,'state')};
  const file=path.join(home,'test.mp4');
  execFileSync('ffmpeg',['-loglevel','error','-nostdin','-f','lavfi','-i','testsrc2=size=160x90:rate=10:duration=3','-c:v','mpeg4',file],{windowsHide:true});
  const buffer=fs.readFileSync(file);
  const bvid='BV1xx411c7mD';
  let loads=0;
  const opts={home,streams:async({cid})=>{assert.equal(String(cid),'222');return {videoUrl:'mock'}},fetchFn:async()=>{loads++;return {statusCode:200,buffer}}};
  const cfg={characterId:'cetus',bili:{enabled:true},videoWatch:{lockPath:path.join(home,'test.lock')}};
  const tool=createBiliTool({paths,getConfig:()=>cfg,
    fetchViewFn:async()=>({bvid,title:'demo',aid:123,cid:111,duration:15,pages:[{cid:111,page:1,duration:12,part:'P1'},{cid:222,page:2,duration:3,part:'P2'}]}),
    fetchSubsFn:async()=>({ok:true,body:[{from:1,to:2,content:'P2 test line'}],lan:'zh'}),
    biliGetFn:async()=>({}),acquire: o=>acquirePart({...o,...opts})
  });
  const req={bvid,p:2,cid:222,timeline:true};
  const idx=await tool({...req,action:'video_index'});
  assert.equal(idx.ok,true);
  const q={...req,action:'video_query',mode:'text',query:'test',detailLevel:'detailed'};
  const fake=path.join(paths.biliDir,'video-cache','P1.mp4');
  fs.mkdirSync(path.dirname(fake),{recursive:true});fs.copyFileSync(file,fake);
  assert.equal((await tool({...q,localFile:fake})).videoWatch.status,'no_video_stream');
  assert.equal(loads,0);
  const start=Date.now();
  const res=await tool(q);
  assert.equal(res.videoWatch.status,'ready',JSON.stringify(res.videoWatch).slice(0,300));
  assert.equal(String(res.videoWatch.cid),'222');
  assert.equal(res.frameScan.complete,true);
  console.log('Synthetic 3s clip ms',Date.now()-start,'RSS MiB',Math.round(process.memoryUsage().rss/1048576));
  const target={roleKey:'cetus',bvid,cid:222,page:2,duration:3};
  const valid=await acquirePart({...opts,target});
  assert(valid);assert.equal(loads,1);
  fs.writeFileSync(valid.file,Buffer.alloc(buffer.length));
  const repaired=await acquirePart({...opts,target});
  assert.equal(repaired.hash,valid.hash);assert.equal(loads,2);
  assert.equal(await acquirePart({...opts,target:{...target,duration:18}}),null);
  assert.equal(await acquirePart({...opts,target:{...target,roleKey:'vela'},streams:async()=>null}),null);
  console.log('HEALTH_AND_MEDIA_BINDING_OK');
}finally{
  if(path.dirname(home)===path.resolve(os.tmpdir())&&path.basename(home).startsWith('stellar-owned-media-'))fs.rmSync(home,{recursive:true,force:true});
}
