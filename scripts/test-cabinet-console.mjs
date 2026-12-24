import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable, Writable } from 'node:stream';
import { finished } from 'node:stream/promises';
import { visiblePanels } from '../console/public/js/navigation.js';

const base = fs.mkdtempSync(path.join(os.tmpdir(), 'sl-cabinet-console-'));
const root = path.resolve(base);
function env(role) {
  const dataDir = path.join(root, role);
  const filesDir = path.join(dataDir,'files');
  const stateDir = path.join(dataDir,'state');
  fs.mkdirSync(filesDir, {recursive:true}); fs.mkdirSync(stateDir,{recursive:true});
  return {paths:{dataDir,filesDir,stateDir}, getConfig:()=>({characterId:role,selfName:role}),logger:{audit(){}}};
}
async function request(handler, app, method, query, data, allowed=true) {
  const body = data === undefined ? Buffer.alloc(0) : Buffer.isBuffer(data) ? data : Buffer.from(JSON.stringify(data));
  const req = Readable.from(body.length ? [body] : []);
  req.method=method; req.headers={'content-type':Buffer.isBuffer(data)?'application/octet-stream':'application/json','content-length':String(body.length)};
  const chunks=[]; const res=new Writable({write(c,e,cb){chunks.push(Buffer.from(c));cb();}});
  res.req=req; res.headers={}; res.headersSent=false;
  res.writeHead=(status,headers={})=>{res.statusCode=status;res.headers={...res.headers,...headers};res.headersSent=true;return res;};
  res.setHeader=(k,v)=>{res.headers[k]=v;}; res.getHeader=k=>res.headers[k];
  const auth={requireLocalOrAllowedWrite(){if(!allowed){res.writeHead(403);res.end('denied');} return allowed;}};
  const done=finished(res);
  assert.equal(await handler({req,res,url:new URL(query,'http://localhost'),app,auth}),true,query);
  await done; const bytes=Buffer.concat(chunks); let json;
  try{json=JSON.parse(bytes.toString('utf8'));}catch{}
  return {status:res.statusCode,headers:res.headers,bytes,json};
}
try{
 const {handleCabinetRoutes}=await import('../console/routes/cabinet.js');
 assert.equal(typeof handleCabinetRoutes,'function');
 assert(visiblePanels('affairs',{devMode:false}).some(p=>p.key==='cabinet'), 'file cabinet must be visible in simple mode');
 const cetus=env('cetus'),vela=env('vela');
 const bin=Buffer.from([0,1,255,2,0,0,17]);
 const url='/api/cabinet';
 let r=await request(handleCabinetRoutes,cetus,'PUT',url+'/upload?name='+encodeURIComponent('资料.bin'),bin);
 assert(r.status>=200&&r.status<300, JSON.stringify(r.json));
 r=await request(handleCabinetRoutes,cetus,'GET',url+'/files');
 assert.equal(r.status,200);assert(r.json.files.some(f=>f.name==='资料.bin'));
 r=await request(handleCabinetRoutes,vela,'GET',url+'/files');
 assert.equal(r.json.files.length,0,'roles must remain isolated');
 r=await request(handleCabinetRoutes,cetus,'GET',url+'/download?name='+encodeURIComponent('资料.bin'));
 assert.equal(r.status,200);assert.deepEqual(r.bytes,bin);assert.match(r.headers['Content-Disposition']||r.headers['content-disposition']||'',/attachment/i);
 r=await request(handleCabinetRoutes,cetus,'GET',url+'/preview?name='+encodeURIComponent('资料.bin'));
 assert(r.status>=400,'binary preview must not appear editable');
 r=await request(handleCabinetRoutes,cetus,'POST',url+'/save',{name:'资料.bin',text:'wrong'});
 assert(r.status>=400);assert.deepEqual(fs.readFileSync(path.join(cetus.paths.filesDir,'资料.bin')),bin);
 r=await request(handleCabinetRoutes,cetus,'POST',url+'/rename',{name:'资料.bin',newName:'改名.bin'});
 assert(r.status>=200&&r.status<300,JSON.stringify(r.json));
 r=await request(handleCabinetRoutes,cetus,'POST',url+'/trash',{name:'改名.bin',confirmed:false});
 assert(r.status>=400);assert(fs.existsSync(path.join(cetus.paths.filesDir,'改名.bin')));
 r=await request(handleCabinetRoutes,cetus,'POST',url+'/trash',{name:'改名.bin',confirmed:true},false);
 assert.equal(r.status,403);assert(fs.existsSync(path.join(cetus.paths.filesDir,'改名.bin')));
 r=await request(handleCabinetRoutes,cetus,'POST',url+'/trash',{name:'改名.bin',confirmed:true});
 assert(r.status>=200&&r.status<300,JSON.stringify(r.json));const id=r.json.id||r.json.item?.id;
 assert(id);assert(!fs.existsSync(path.join(cetus.paths.filesDir,'改名.bin')));
 r=await request(handleCabinetRoutes,cetus,'GET',url+'/trash');assert(r.json.files?.some(f=>f.id===id)||r.json.items?.some(f=>f.id===id)||r.json.trash?.some(f=>f.id===id));
 r=await request(handleCabinetRoutes,cetus,'POST',url+'/restore',{id,trashId:id});
 assert(r.status>=200&&r.status<300,JSON.stringify(r.json));assert.deepEqual(fs.readFileSync(path.join(cetus.paths.filesDir,'改名.bin')),bin);
 r=await request(handleCabinetRoutes,cetus,'GET',url+'/download?name='+encodeURIComponent('../secret.bin'));
 assert(r.status>=400);
 r=await request(handleCabinetRoutes,cetus,'DELETE',url+'/files?name='+encodeURIComponent('改名.bin'));
 assert.equal(r.status,405);assert(fs.existsSync(path.join(cetus.paths.filesDir,'改名.bin')));
 console.log('Cabinet console route, role isolation, navigation, and recoverable deletion: PASS');
}finally{
 const safe=path.resolve(os.tmpdir())+path.sep;
 if(root.startsWith(safe)&&path.basename(root).startsWith('sl-cabinet-console-'))fs.rmSync(root,{recursive:true,force:true});
}
