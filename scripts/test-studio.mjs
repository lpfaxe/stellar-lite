import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {acceptPeer,collaborate,contribute} from '../console/routes/studio.js';
import {OutcomeTracker,efficiency} from '../core/brain/outcomes.js';
import {isAllowedBackupRelPath,buildRemoteSnapshotScript,buildRemoteFingerprintScript} from './cloud-backup.mjs';
export async function runStudioTests({testCase,tmpRoot,srv}) {
  await testCase('Studio 1 · 双角色差异化审阅、重放防护、急停与预算', async()=>{
    const dir=fs.mkdtempSync(path.join(tmpRoot,'pair-'));
    const key=crypto.randomBytes(32);
    fs.writeFileSync(path.join(dir,'studio-pair.key'),key);
    let calls=0;
    const mock=id=>({paths:{stateDir:dir},getConfig:()=>({characterId:id,selfName:id}),
      eventBus:{isStopped:()=>false},usageLedger:{checkBudget:()=>({allowed:true}),record:()=>({costCny:0.01})},
      turnTraceStore:{record(){}},llmClient:{chat:async({messages,tools})=>{
        assert.equal(tools.length,0); assert.equal(messages.length,2); calls++;
        return {message:{content:id+'回答'}};}}});
    const a=mock('cetus'),b=mock('vela');
    const send=async(url,opts)=>{
      assert.equal(url,'http://127.0.0.1:3410/internal/studio');
      const body=JSON.parse(opts.body),sig=opts.headers['x-studio-signature'];
      assert.equal(acceptPeer({...body,topic:'tamper'},sig,key,'vela'),false);
      assert.equal(acceptPeer(body,sig,key,'vela'),true);
      assert.equal(acceptPeer(body,sig,key,'vela'),false);
      if(body.stage==='independent') assert.equal(body.material,'');
      return {ok:true,json:async()=>({ok:true,part:await contribute(b,body.stage,body.topic,body.material)})};
    };
    for(const mode of ['independent','discussion','review']) {
      const result=await collaborate(a,'模拟问题',mode,send);
      assert.equal(result.ok,true); assert.equal(result.parts[1].name,'vela');
    }
    assert.equal(calls,8);
    a.eventBus.isStopped=()=>true;
    await assert.rejects(collaborate(a,'测试','review',send),/急停/);
    b.usageLedger.checkBudget=()=>({allowed:false,reason:'预算不足'});
    await assert.rejects(contribute(b,'draft','测试'),/预算/);
    assert.equal((await fetch(srv.url+'/api/studio')).status,401);
    assert.equal((await fetch(srv.url+'/internal/studio',{method:'POST',body:'{}'})).status,403);
  });
  await testCase('Studio 2 · 结构化失败、无变化、去重与跨会话隔离', async()=>{
    const t=new OutcomeTracker(), read=(result,session='self')=>t.classify({result,tool:'web',action:'search',session,readOnly:true,autonomous:true});
    assert.equal(read({ok:false}),'failed'); assert.equal(read({skipped:true}),'skipped');
    assert.equal(read({pendingApproval:true}),'uncertain'); assert.equal(read({items:[]}),'empty');
    assert.equal(read({items:[1],now:1}),'progress'); assert.equal(read({items:[1],now:2}),'repeat');
    assert.equal(read({items:[1]},'other'),'progress'); assert.equal(read({items:[2]}),'progress');
    const g=efficiency([{category:'test',tools:[{ok:false,outcome:'failed',tool:'x',action:'test'}]}]);
    assert.equal(g.groups[0].noChange,1); assert.equal(g.tools[0].failed,1);
  });
  await testCase('Studio 3 · 回传清单、WAL、快照与凭据排除',async()=>{
    assert.equal(isAllowedBackupRelPath('state/reminders.db'),true);
    assert.equal(isAllowedBackupRelPath('state/reminders.db-wal'),false);
    assert.equal(isAllowedBackupRelPath('state/reminders.db-wal',{includeWalInFingerprint:true}),true);
    assert.equal(isAllowedBackupRelPath('state/life.json'),true);
    assert.equal(isAllowedBackupRelPath('state/studio-pair.key'),false);
    for (const s of [buildRemoteSnapshotScript('/tmp/demo','probe'),buildRemoteFingerprintScript('/tmp/demo')]) {
      assert.ok(s.includes('state/reminders.db')); new Function('require',s);
    }
  });
}
