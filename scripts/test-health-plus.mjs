import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { availabilityFor, startHealthMonitor, summarizeAvailability } from '../core/health/monitor.js';
import { collectHealth, diagnose, workerProbe, backupHealth } from '../core/health/probe.js';
import { backupHealthPayload, isAllowedBackupRelPath } from './cloud-backup.mjs';
import { healthView } from '../console/public/js/pages/health.js';
import { backupCoverage,backupTarget } from './health-local.mjs';
import { rehearseBackup } from './rehearse-backup.mjs';
import { createPaths } from '../core/paths.js';

export async function runHealthPlusTests({testCase,tmpRoot,srv}) {
  await testCase('Health 1 · 通道状态、守护采样和脱敏',async()=>{
    const on = {loggedIn:true,online:true,good:true,uin:'42'};
    const ws = {enabled:true,connected:true,targetUin:'42',selfId:'42'};
    assert.equal(diagnose(ws,on).state,'online');
    assert.equal(diagnose({...ws,stale:true},on).state,'stale');
    assert.equal(diagnose({...ws,connected:false},on).state,'disconnected');
    assert.equal(diagnose({...ws,selfId:'43'},on).state,'mismatch');
    assert.equal(diagnose(ws,null).state,'unavailable');
    assert.equal(diagnose({...ws,enabled:false},on).state,'disabled');
    const samples = new Map([[1,true],[2,false],[3,false],[4,true],[6,false],[7,true]]);
    const stats = summarizeAvailability(samples,8*60000);
    assert.equal(stats.observed,6); assert.equal(stats.availability24,50);
    assert.equal(stats.faults,1); assert.equal(stats.meanRecoveryMinutes,2);
    const app = {
      paths:createPaths(path.join(tmpRoot,'health-monitor')),
      getConfig:()=>({selfName:'<script>',model:{apiKey:'hidden-test'}}),
      qqWs:{status:()=>({...ws,wsUrl:'hidden-test'})},
      onebot:{checkLoginStatus:async()=>on},
      eventBus:{status:()=>({stop:{stopped:false}})},
      logger:{readRecent:()=>[{event:'qq.ws.close',ts:12345,reason:'hidden-test'}]},
      socialStore:{all:()=>[{lastIncomingAt:4567,lastAiReplyAt:8901}]},
    };
    const stop = startHealthMonitor(app);
    try {
      assert.equal(startHealthMonitor(app),stop);
      const data = await collectHealth(app);
      assert.equal(data.qq.outgoing,8901); assert.equal(data.qq.close,12345);
      assert.equal(data.availability.sampling,true);
      assert.equal(JSON.stringify(data).includes('hidden-test'),false);
      const markup = healthView(data,{instances:[{name:'<script>',online:false}]});
      assert.ok(markup.includes('&lt;script&gt;')); assert.ok(!markup.includes('<script>'));
    } finally { stop(); }
    assert.equal(availabilityFor(app).sampling,false);
  });
  await testCase('Health 2 · 独立 Worker 探测限定回环和服务身份',async()=>{
    const cfg = {enabled:true};
    const probe = (config,request)=>workerProbe(config,'voice-worker',8791,request);
    let calls=0;
    const request=async()=>{ calls++; return {ok:true,json:async()=>({ok:true,service:'voice-worker'})}; };
    assert.equal((await probe({enabled:false},request)).state,'disabled');
    for(const workerUrl of ['https://example.org','http://127.0.0.1:3400','http://u:p@localhost:8791']) {
      assert.equal((await probe({...cfg,workerUrl},request)).state,'unsupported');
    }
    assert.equal(calls,0);
    assert.equal((await probe(cfg,request)).state,'online');
    assert.equal((await probe(cfg,async()=>({ok:true,json:async()=>({ok:true,service:'audio-worker'})}))).state,'mismatch');
    assert.equal((await probe(cfg,async()=>{throw new Error('offline');})).state,'unreachable');
  });
  await testCase('Health 3 · 双角色临时副本恢复、漏库、过期回传和异常提醒',async()=>{
    const paths = createPaths(path.join(tmpRoot,'health-recovery'));
    fs.mkdirSync(paths.stateDir,{recursive:true});
    for(const role of ['cetus','vela']) {
      const target = backupTarget(role,paths);
      assert.equal(rehearseBackup(role,paths).ok,false);
      const dbChecks = [];
      for(const [rel,table] of Object.entries(target.stores)) {
        const file = path.join(target.latest,rel);
        fs.mkdirSync(path.dirname(file),{recursive:true});
        const db = new DatabaseSync(file);
        try {
          db.exec('CREATE TABLE '+table+'(status TEXT, due_at INTEGER)');
          if(table==='reminders') {
            db.exec("INSERT INTO reminders VALUES ('pending',1000),('pending',10000),('unknown',1),('sent',1),('cancelled',1)");
            if(role==='vela') db.exec("INSERT INTO reminders VALUES ('sending',100)");
          }
        } finally {db.close();}
        dbChecks.push({rel,integrity:'ok',bytes:fs.statSync(file).size});
      }
      fs.writeFileSync(target.state,JSON.stringify({dbChecks,lastCheckedAt:1000,lastBackupAt:1000}));
      assert.equal(backupCoverage(target,2000).status,'ok');
      assert.equal(backupCoverage(target,4000000).status,'stale_check');
      const report = rehearseBackup(role,paths,2000);
      assert.ok(report.ok,JSON.stringify(report));
      const payload = backupHealthPayload({dbChecks,lastCheckedAt:1000,lastBackupAt:1000,lastArchive:'secret'},target.latest,{at:900,ok:true});
      assert.ok(!JSON.stringify(payload).includes('secret'));
      assert.equal(isAllowedBackupRelPath('state/backup-health.json'),false);
      const remote = path.join(paths.stateDir,'backup-health.json');
      fs.writeFileSync(remote,JSON.stringify(payload));
      assert.equal(backupHealth(paths.stateDir,role,2000).state,'ok');
      assert.equal(backupHealth(paths.stateDir,role,2000).rehearsalOk,true);
      assert.equal(backupHealth(paths.stateDir,'other',2000).state,'incomplete');
      assert.equal(backupHealth(paths.stateDir,role,4000000).state,'stale');
      fs.writeFileSync(remote,JSON.stringify({...payload,failed:true}));
      assert.equal(backupHealth(paths.stateDir,role,2000).state,'failed');
      assert.equal(report.reminders.reviewBeforeRestoring,role==='cetus'?2:3);
      assert.equal(report.reminders.totals.sent,1);
      assert.equal(report.reminders.automaticDelivery,false);
      fs.unlinkSync(path.join(target.latest,'state/reminders.db'));
      assert.equal(backupHealthPayload({dbChecks},target.latest).checked.length,3);
      assert.equal(backupCoverage(target,2000).status,'coverage_gap');
      assert.deepEqual(rehearseBackup(role,paths).missingOrUnsafe,['state/reminders.db']);
    }
  });
  if (srv) await testCase('Health 4 · API 鉴权与只读输出',async()=>{
    const url = srv.url + '/api/health-plus';
    const denied = await fetch(url); assert.equal(denied.status,401);
    const login = await fetch(srv.url+'/api/login',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({code:srv.auth.passphrase})});
    const cookie=String(login.headers.get('set-cookie')||'').split(';')[0];
    const res = await fetch(url,{headers:{cookie}});
    assert.equal(res.status,200);
    const body=await res.json();assert.equal(body.ok,true);
    assert.ok(body.qq.state);assert.equal(body.backup.state,'unknown');
    assert.ok(!('selfId' in body.qq));assert.ok(!('workerUrl' in body.audio));
  });
}

if(process.argv[1] && path.resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  const tmpRoot=fs.mkdtempSync(path.join(os.tmpdir(),'sl-health-test-'));
  try { await runHealthPlusTests({tmpRoot,testCase:async(name,fn)=>{await fn();console.log('PASS',name);}}); }
  finally { fs.rmSync(tmpRoot,{recursive:true,force:true}); }
}
