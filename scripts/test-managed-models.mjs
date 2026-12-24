// Opt-in Windows lab integration. Run from repo root. Synthetic video only.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import cp from 'node:child_process';
import {syncBuiltinESMExports} from 'node:module';
import {once} from 'node:events';
import {setTimeout as wait} from 'node:timers/promises';
import {fileURLToPath,pathToFileURL} from 'node:url';
import assert from 'node:assert/strict';
const file=fileURLToPath(import.meta.url);
if (process.send) {
 const [role,root]=process.argv.slice(2);
 let simulateFailure=false;
 const original=cp.spawn;
 const launches=[];
 const alive=new Set();
 cp.spawn=(exe,args,opts)=>{
   // Only the last isolated case substitutes a failed ASR launcher.
   const c=simulateFailure && args.includes('--stdio') && args.includes('sensevoice')
     ? original(process.execPath,['-e','process.exit(3)'],opts)
     : original(exe,args,opts);
   if(args.includes('--stdio')){
     const kind=args[args.indexOf('--provider')+1];
     launches.push(kind);alive.add(c.pid);
     c.on('exit',()=>alive.delete(c.pid));
   }
   return c;
 };
 syncBuiltinESMExports();
 const {watchVideo}=await import(pathToFileURL(path.resolve('tools/video/watch.js')).href);
 process.on('message',async mode=>{
   if(mode==='status') return process.send({launches,active:alive.size});
   simulateFailure=mode==='outage';
   const cid=simulateFailure?'failure':'synthetic';
   const cfg={videoWatch:{managedModels:{enabled:true,stateDir:path.join(root,'control'),idleSeconds:10}}};
   const t=Date.now();
   const r=await watchVideo({videoPath:path.join(root,'fixture.mp4'),videoDurationSec:3,cfg,
    withAudio:false,withAsr:false,withFrames:true,maxFrames:1,
    timelineOptions:{roleId:role,rootDir:path.join(root,role),lockPath:path.join(root,'both.lock'),
      contentId:'synthetic:'+cid,cid,detailLevel:simulateFailure?'detailed':mode,maxKeyframes:1,threads:2,scope:'private'}});
   const tl=r.timeline;
   process.send({role,mode,launches,active:alive.size,ms:Date.now()-t,status:tl?.status,code:tl?.code,
     asr:tl?.localAsr?.status,ac:tl?.localAsr?.code,ocr:tl?.localOcr?.status,oc:tl?.localOcr?.code,
     calls:[tl?.localAsr?.stats?.asrCalls,tl?.localOcr?.stats?.backendCalls],degraded:tl?.recognitionDegraded});
 });
} else {
 const root=fs.mkdtempSync(path.join(os.tmpdir(),'stellar-managed-smoke-'));
 for (const dir of ['control','first','second']) fs.mkdirSync(path.join(root,dir));
 cp.execFileSync('ffmpeg',['-v','error','-f','lavfi','-i','color=c=navy:s=640x360:r=10:d=3','-f','lavfi','-i','anullsrc=r=16000:cl=mono:d=3',
 '-vf',"drawtext=fontfile='C\\:/Windows/Fonts/msyh.ttc':text='离线测试':fontsize=34:fontcolor=white:x=100:y=250",
 '-threads','2','-c:v','libx264','-c:a','aac',path.join(root,'fixture.mp4')],{windowsHide:true});
 const roles=['first','second'].map(id=>cp.fork(file,[id,root],{windowsHide:true}));
 async function run(i,mode){
   const c=roles[i];const get=once(c,'message',{signal:AbortSignal.timeout(90000)});
   c.send(mode);const [res]=await get;console.log(JSON.stringify(res));return res;
 }
 try{
   const fast=await run(0,'fast');
   assert.equal(fast.launches.length,0);
   const first=await run(0,'detailed');
   assert.equal(first.degraded,false);assert.deepEqual(first.launches,['sensevoice','ppocr-v5']);
   const second=await run(1,'detailed');
   assert.equal(second.degraded,false);assert.deepEqual(second.calls,[1,1]);
   assert.deepEqual(second.launches,[]);
   await wait(11700);
   for(const n of [0,1])assert.equal((await run(n,'status')).active,0);
   const cached=await run(1,'detailed');
   assert.deepEqual(cached.calls,[0,0]);assert.deepEqual(cached.launches,[]);
   const outage=await run(1,'outage');
   assert.equal(outage.degraded,true);
   assert.equal(outage.status,'ready');
   assert.equal(outage.ac,'media.worker_unavailable');
   assert.equal(outage.ocr,'ok');
   const retry=await run(1,'outage');
   assert.equal(retry.ac,'media.worker_cooling');
   assert.deepEqual(retry.launches,['sensevoice','ppocr-v5']);
   assert.equal(retry.calls[1],0);
   await wait(11500);
   assert.equal((await run(1,'status')).active,0);
   console.log('PASS managed model lifecycle and isolated caches');
 }finally{for(const c of roles)c.disconnect()}
}
