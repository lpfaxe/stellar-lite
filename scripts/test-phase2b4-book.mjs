import http from 'node:http';
import https from 'node:https';
import {EventEmitter} from 'node:events';
import {fetchAuthorizedQqFile} from '../core/security/safe-fetch.js';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import assert from 'node:assert/strict';
import ExcelJS from 'exceljs';
import {createStellarLiteApp} from '../core/app.js';
import {buildSyntheticBankDualColCsv} from './test-phase2b2b-b1-bank.mjs';
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'book-accept-'));
const csv=(id,amt)=>buildSyntheticBankDualColCsv({rows:[['2026-12-01 12:00:00','2026-12-01','POS消费','合成商家',amt,'','','CNY','交易成功',id,'','合成']]});
for(const role of ['vela','cetus']){
 const dataDir=path.join(dir,role);
 for(const sub of ['state','work','logs'])fs.mkdirSync(path.join(dataDir,sub),{recursive:true});
 fs.writeFileSync(path.join(dataDir,'config.json'),JSON.stringify({characterId:role,ownerQQ:'100001',snowluma:{enabled:true,targetUin:role==='vela'?'900000002':'900000003'},qq:{enabled:true,debounceMs:0},autonomy:{enabled:false,quietHours:['23:30','08:30']},coordinator:{enabled:false,dryRun:true},memory:{worker:false,model:false},inbox:{enabled:false},life:{enabled:false},proactive:{enabled:false},model:{provider:'mock',model:'mock'},work:{enabled:true,delegation:{enabled:true,bookMode:true,ownerQqFileFallback:true,longTermRetentionApproved:true,archiveTtlMs:2592000000}}}));
 let now=new Date(2026,11,21,13).getTime(),parse=0,compute=0;
 const files=[],texts=[];
 function start(){
  const app=createStellarLiteApp({dataDir});
  app.delegationService.now=()=>now;
  const p=app.delegationService._processor;
  assert.ok(p.bookMode);
  app.delegationService.registerProcessor({...p,async parseMaterial(x){parse++;return p.parseMaterial(x)},async computeResult(x){compute++;return p.computeResult(x)}});
  app.onebot.getPrivateFileUrl=async (_,id)=>({bytes:csv(id,id==='A'?'398.00':'23.00')});
  app.onebot.sendPrivateMsg=async (_,msg)=>({message_id:String(texts.push(msg))});
  app.onebot.uploadPrivateFile=async (_,{file,name})=>({file_id:String(files.push({name,data:Buffer.from(file.slice(9),'base64')}))});
  app.agentLoop.run=async()=>{throw new Error('unexpected_model')};
  return app;
 }
 let app=start();
 const send=(messageId,plain,fileId)=>app.qqWs.ingestEvent({key:'private:100001',userId:'100001',sender:'主人',messageId,plain,files:fileId?[{name:fileId+'.csv',fileId}]:[],images:[],records:[],forwardIds:[]});
 const tick=async()=>{now+=5000;await app.scheduler.tick(now)};
 const check=async(v,total)=>{
   const status=app.delegationService.summary().delegations[0];
   console.log(role,v,status?.status,status?.lastErrorCode,parse,compute,files.length);
   assert.equal(files.length,v);assert.equal(compute,v);
   const wb=new ExcelJS.Workbook();await wb.xlsx.load(files.at(-1).data);
   assert.equal(wb.worksheets.length,10);assert.equal(wb.worksheets[0].getCell('G2').value,total);
   assert.equal(wb.worksheets[0].getCell('B2').value,v);
   return wb.worksheets[0].getCell('A2').value;
 };
 try{
  await send('1','[文件:A.csv]','A');await tick();assert.equal(files.length,0);
  await send('2','帮我核对这份账单，整理成表格给我');await tick();
  const code=await check(1,398);
  app.stop();app=start();
  await send('3','[文件:B.csv]','B');await send('4',code+' 合进去');await tick();
  await check(2,421);assert.equal(parse,2);
  await send('5','那笔398元是给朋友垫付的，不算我的消费');await tick();
  await check(3,23);assert.equal(parse,2);
  await send('5','那笔398元是给朋友垫付的，不算我的消费');await tick();
  await send('6',code+' 撤销上次修正');await tick();
  await check(4,421);assert.equal(parse,2);
  await send('7','[文件:B.csv]','B');await send('8',code+' 合进去');await tick();
  assert.equal(files.length,4);assert.equal(compute,4);
  assert.ok(texts.at(-1).includes('相同材料'));
  const svc=app.delegationService;
  assert.equal(svc.handleBookCommand({userId:'999',conversationKey:'private:100001',messageId:'9',text:'撤销上次修正'}),false);
  assert.equal(svc.db.prepare('SELECT count(*) n FROM work_result_versions').get().n,4);
  const latest=svc.summary().delegations[0];
  const original=svc.getResultDetails(latest.delegationId,1);
  assert.equal(original.currencySummaries.CNY.consumptionAfterVerifiedRefundsMinor,39800);
  const ev=original.tableRows.find(r=>r.eventType==='expense').eventId;
  await send('10',code+' 把'+ev+'改为餐饮');await tick();await check(5,421);
  assert.equal(svc.getResultDetails(latest.delegationId).tableRows.find(r=>r.eventId===ev).category,'餐饮');
  assert.equal(parse,2);
  await send('11','[文件:核对账单给我表格.csv]','B');await tick();
  assert.equal(files.length,5);
  now+=3600000;
  const data=csv('D','19.00');
  let downloads=0,refresh=0;
  const meta=mid=>({file_id:'D',name:'银行账单D.csv',file_size:data.length,url:'http://untrusted.invalid/old'});
  app.onebot.getMsg=async mid=>({message_id:mid,message_type:'private',sender:{user_id:mid==='bad'?'500':'100001'},message:[{type:'file',data:meta(mid)}]});
  app.onebot.getPrivateFileUrl=async()=>{refresh++;return {url:'fresh_qq_only'}};
  svc.fetchAuthorizedQqFile=async(u,opt)=>{assert.ok(opt.active());assert.equal(u,'fresh_qq_only');downloads++;return data};
  const stage=mid=>app.qqWs.ingestEvent({key:'private:100001',userId:'100001',sender:'主人',messageId:mid,plain:'',files:[{...meta(mid),fileId:'D'}],images:[],records:[],forwardIds:[]});
  await stage('12');await tick();assert.equal(refresh,0);assert.equal(downloads,0);
  await send('13',code+' 合进去');await tick();await check(6,440);
  assert.equal(refresh,1);assert.equal(downloads,1);assert.equal(parse,3);
  await stage('14');await send('15',code+' 合进去');await tick();
  assert.equal(downloads,2);assert.equal(parse,3);assert.equal(compute,6);assert.equal(files.length,6);
  await stage('bad');await send('16',code+' 合进去');await tick();
  assert.equal(refresh,2);assert.equal(downloads,2);assert.equal(compute,6);
  now+=31*86400000;await tick();
  assert.equal(svc.db.prepare('SELECT count(*) n FROM work_materials WHERE deleted_at IS NULL').get().n,0);
  assert.equal(svc.db.prepare("SELECT count(*) n FROM work_result_versions WHERE table_json!='{}'").get().n,0);
  assert.equal(svc.db.prepare("SELECT count(*) n FROM work_delegations WHERE corrections_json!='[]'").get().n,0);
  // Two different private file messages, no download before a direct order.
  now=new Date(2027,0,24,13).getTime();
  const pair={A:csv('First','398.00'),B:csv('Second','23.00')};
  const incoming=id=>({name:'银行账单'+id+'.csv',file_id:id,file_size:pair[id].length,url:'http://stale.invalid/unused'});
  app.onebot.getMsg=async id=>({message_id:id,user_id:100001,message_type:'private',message:[{type:'file',data:incoming(id)}]});
  app.onebot.getPrivateFileUrl=async(_,id)=>({url:id});
  svc.fetchAuthorizedQqFile=async(id,opt)=>{assert.ok(opt.active());downloads++;return pair[id]};
  for(const id of ['A','B'])await app.qqWs.ingestEvent({key:'private:100001',userId:'100001',sender:'主人',messageId:id,plain:'',files:[{...incoming(id),fileId:id}],images:[],records:[],forwardIds:[]});
  await tick();assert.equal(downloads,2);
  await send('18','帮我核对这两份账单，把重复的纠正一下，整理成表格给我。');
  await tick();await tick();
  assert.equal(downloads,4);assert.equal(files.length,7);assert.equal(compute,7);
  const pairBook=new ExcelJS.Workbook();await pairBook.xlsx.load(files.at(-1).data);
  assert.equal(pairBook.worksheets[0].getCell('G2').value,421);
  console.log(role,'QQ_PAIR_OK');
 }finally{app.stop()}
}
// SnowLuma private-file URLs are non-TLS IPs. No network is used here.
const url='http://8.8.8.8/qq/file?openid=x&rkey=synthetic&fileType=1';
const opts={active:()=>true,maxBytes:2048,expectedSize:3,timeoutMs:1000};
const origH=http.request,origS=https.request;
let calls=[],response=403;
try{
 const stub=proto=>(o,cb)=>{
  calls.push([proto,o.hostname,o.servername,o.rejectUnauthorized]);
  const req=new EventEmitter();req.destroy=()=>{};
  req.end=()=>queueMicrotask(()=>{
    const res=new EventEmitter();res.destroy=()=>{};res.statusCode=proto==='tls'?response:200;
    res.headers={location:'http://127.0.0.1'};cb(res);res.emit('data',Buffer.from('abc'));res.emit('end');
  });
  return req;
 };
 http.request=stub('http');https.request=stub('tls');
 for(const bad of [url.replace('8.8.8.8','127.0.0.1'),url.replace('8.8.8.8','10.0.0.2'),url.replace('8.8.8.8','8.8.8.8:8080'),url.replace('rkey','wrong')])
   await assert.rejects(fetchAuthorizedQqFile(bad,opts));
 await assert.rejects(fetchAuthorizedQqFile(url,{...opts,active:()=>false}));
 assert.equal(calls.length,0);
 response=302;await assert.rejects(fetchAuthorizedQqFile(url,opts));assert.equal(calls.length,1);
 assert.deepEqual(calls[0],['tls','8.8.8.8','multimedia.nt.qq.com.cn',true]);
 response=200;assert.equal(String(await fetchAuthorizedQqFile(url,opts)),'abc');assert.equal(calls.length,2);
 response=403;assert.equal(String(await fetchAuthorizedQqFile(url,opts)),'abc');assert.equal(calls.length,4);
 await assert.rejects(fetchAuthorizedQqFile(url,{...opts,expectedSize:4}));
}finally{http.request=origH;https.request=origS}
console.log('QQ_FILE_POLICY_OK');
fs.rmSync(dir,{recursive:true,force:true});
console.log('BOOK_ACCEPTANCE_PASSED=2 FAILED=0');
