import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { LifeService, LIFE_CONTEXT_PREFIX } from '../core/life/service.js';
import { extractLifeEvidence } from '../core/life/evidence.js';
import { registerLifeTool } from '../tools/life/index.js';
import { NotesStore } from '../core/notes/store.js';
import { MindEngine, parseReflectionJson } from '../core/mind/engine.js';

const free={autonomySelf:true,sessionKey:'autonomy:free'};
const HOUR=3600_000;
function makeLife(tmpRoot,{role='cetus',name='',now=Date.UTC(2026,11,17,2,0,0),cfg={}}={}) {
  const dir=fs.mkdtempSync(path.join(tmpRoot,name||('life-'+role+'-')));
  const w={now,dir,cfg:{characterId:role,ownerQQ:'12345',snowluma:{enabled:true},autonomy:{quietHours:[]},life:{maxActiveProjects:3,maxProjects:5,projectBackoffMinutes:30,projectRecoveryMinutes:1440,contextMaxChars:600},...cfg}};
  const opts=()=>({paths:{stateDir:dir},now:()=>w.now,getConfig:()=>w.cfg,governor:{assertRunning(){}},getEventBus:()=>({isStopped:()=>false}),usageLedger:{checkBudget:()=>({allowed:true})},onebot:{async sendPrivateMsg(){throw new Error('不应外发');}},workLedger:{list:()=>[]},reminderService:{isEnabled:()=>false,store:{list:()=>[]}}});
  w.service=new LifeService(opts());
  w.restore=()=>{ w.service=new LifeService(opts()); return w.service; };
  w.tool=(args,ctx=free)=>w.service.change(args); // 权限本身由 Life 4 和现有工具测试覆盖；这里直接走服务生命周期。
  return w;
}
const at=(w,id)=>w.service.interests(w.now).find(r=>r.id===id);
const idea=(title,extra={})=>({title,origin:'personal_create',source:'self',sourceRef:title,question:'它为什么这样？',nextStep:'先做一个小尝试，记下真实的新发现',...extra});
const turn=(projectId,id,evidence=[],extra={})=>({...free,ok:true,autonomyTurnId:id,projectId,toolTrace:evidence.map(e=>({tool:'notes',ok:true,outcome:'progress',evidence:e})),...extra});

export async function runAutonomyProjectTests({testCase,tmpRoot}) {
  await testCase('Project C1: v1 生活数据无损迁移、未知字段保留、损坏只读不覆盖',async()=>{
    const dir=fs.mkdtempSync(path.join(tmpRoot,'life-migrate-')); const file=path.join(dir,'life.json'); const now=Date.UTC(2026,11,17,2);
    const legacy={version:1,watches:[],changes:[],interests:[{id:'legacy1',title:'旧项目',createdAt:now-1000,updatedAt:now-1000,strength:3,updates:[],color:'blue',nested:{x:1}}],care:[],activity:[],digest:{enabled:false,time:'09:00',status:'',day:'',lastSent:0},customTop:{keep:true}};
    const original=JSON.stringify(legacy); fs.writeFileSync(file,original); const cfg={characterId:'cetus'};
    const svc=new LifeService({paths:{stateDir:dir},now:()=>now,getConfig:()=>cfg});
    assert.equal(fs.readFileSync(file,'utf8'),original,'只读构造不得重写旧文件'); const old=svc.interests(now)[0]; assert.equal(old.status,'active'); assert.equal(old.color,'blue'); assert.deepEqual(old.nested,{x:1}); assert.equal(old.roleId,'cetus');
    svc.change({action:'interest',id:'legacy1',question:'接下来查什么'}); const saved=JSON.parse(fs.readFileSync(file,'utf8'));
    assert.equal(saved.version,2); assert.deepEqual(saved.customTop,{keep:true}); assert.equal(saved.interests[0].color,'blue'); assert.deepEqual(saved.interests[0].nested,{x:1}); assert.equal(saved.interests[0].question,'接下来查什么'); assert.equal(saved.interests[0].status,'active');
    const bad='{broken legacy json'; fs.writeFileSync(file,bad); const broken=new LifeService({paths:{stateDir:dir},now:()=>now,getConfig:()=>cfg}); assert.equal(broken.readError,true); assert.throws(()=>broken.change({action:'interest',title:'新方向',nextStep:'测试'}),/停止写入/); assert.equal(fs.readFileSync(file,'utf8'),bad,'损坏文件必须原样保留');
  });

  await testCase('Project C2: 反思候选来源/隐私/角色门禁、去重最多3、私有候选接入',async()=>{
    const w=makeLife(tmpRoot,{role:'cetus',name:'life-reflect-'}), svc=w.service; const now=w.now;
    const raw=[
      idea('  候鸟迁飞的导航  ','公共来源'),
      idea('候鸟迁飞的导航', '重复标题'),
      {...idea('制作一本观鸟手账'),sourceRef:'手账-灵感1',question:'怎么做？',nextStep:'先画一页'},
      {...idea('看懂云和天气'),question:'云怎么读',nextStep:'每天记一朵云'},
      {...idea('第四个有效候选'),nextStep:'不应超过三条'},
      {title:'整理主人的体检报告',origin:'personal_create',source:'self',sourceRef:'private'},{title:'记录群友的微信号',origin:'public_explore',source:'bili',sourceRef:'群聊'},{title:'保存 API token 到笔记',origin:'personal_create',source:'self'},{title:'研究陌生来源',origin:'private_chat',source:'owner'},{title:'来源不明确的公开项目',origin:'public_explore',source:'bili'},
    ];
    const res=svc.ingestProjectIdeas(raw,{roleId:'cetus',at:now,publicContext:{bili:true}});
    assert.equal(res.ok,true); assert.equal(res.accepted,3); assert.equal(res.created.length,3); assert.ok(res.created.length<=3);
    const rows=svc.interests(now); assert.equal(rows.length,3); for(const r of rows){assert.equal(r.status,'candidate');assert.equal(r.roleId,'cetus');assert.equal(r.visibility,'private');assert.equal(r.origin.visibility,'private');assert.equal(r.lastProgressAt,0);assert.equal(r.attempts,0);}
    const dumped=JSON.stringify(svc.snapshot()); for(const bad of ['体检报告','微信号','API token','陌生来源','第四个有效候选']) assert.equal(dumped.includes(bad),false);
    assert.ok(res.rejected.includes('privacy'),'应记录隐私拒绝: '+JSON.stringify(res.rejected)); assert.ok(res.rejected.includes('origin'),'应记录来源种类拒绝: '+JSON.stringify(res.rejected)); assert.ok(res.rejected.includes('unclear_source'),'应记录来源不明确拒绝: '+JSON.stringify(res.rejected));
    const again=svc.ingestProjectIdeas([idea('候鸟迁飞的导航','公共来源')],{roleId:'cetus',at:now+HOUR,publicContext:{bili:true}}); assert.deepEqual(again.created,[]); assert.equal(svc.interests(w.now).length,3,'同标题同来源不得重复入库');
    const cold=makeLife(tmpRoot,{role:'cetus',name:'life-reflect-no-public-'}).service.ingestProjectIdeas([{title:'看到公开科普想做鸟鸣识别',origin:'public_explore',source:'bili',sourceRef:'视频'}],{publicContext:false}); assert.equal(cold.accepted,0); assert.ok(cold.rejected.includes('unclear_source'));
    // 从真实 reflectDaily 的假模型输出到生活库，验证只桥接合法建议。
    const rdir=fs.mkdtempSync(path.join(tmpRoot,'mind-reflect-life-')); const role='cetus'; const cfg={characterId:role,selfName:'Cetus',mind:{enabled:true},life:w.cfg.life};
    const linked=new LifeService({paths:{stateDir:rdir},now:()=>now,getConfig:()=>cfg});
    const mind=new MindEngine({paths:{stateDir:rdir},getConfig:()=>cfg,now:()=>now,memoryService:{listTopics:()=>[],listZoneNotes:({zone})=>zone==='bili'?[{text:'公开科普：候鸟迁徙'}] : []}}); mind.setLife(linked);
    const reply={moodTone:'想多知道一点',projectIdeas:[{title:'做一份候鸟迁徙地图笔记',origin:'public_explore',source:'bili',sourceRef:'公开科普：候鸟迁徙',question:'迁徙路线有哪些停靠点',nextStep:'查一张公开路线图并画到自己的本子上'},{title:'整理主人的私人聊天',origin:'personal_create',source:'self',sourceRef:'x'}]};
    const parsed=parseReflectionJson(JSON.stringify(reply)); assert.equal(parsed.projectIdeas.length,2); const rr=await mind.reflectDaily({force:true,source:'manual',now,ask:async()=>JSON.stringify(reply)});
    assert.equal(rr.ok,true); assert.equal(rr.projectCandidates.created.length,1,'桥接应只收下来源明确的公开候选，拒绝原因：'+JSON.stringify(rr.projectCandidates.rejected)); assert.equal(linked.interests(now).length,1); const cand=linked.interests(now)[0]; assert.equal(cand.status,'candidate'); assert.equal(cand.origin.kind,'public_explore'); assert.equal(cand.origin.source,'bili'); assert.equal(cand.roleId,role); assert.equal(cand.visibility,'private');
  });

  await testCase('Project C3: 空兴趣显式起步、固定静态前缀、动态≤600字且3/5限额',async()=>{
    const w=makeLife(tmpRoot,{role:'vela',name:'life-context-',cfg:{characterId:'vela'}}), svc=w.service; const now=w.now;
    const empty=svc.freeCandidate({now}); assert.equal(empty.available,true); assert.equal(empty.reason,'cold_start'); assert.equal(empty.projectId,''); assert.equal(empty.directions.length,3);
    const c0=svc.context(free); assert.ok(c0.startsWith(LIFE_CONTEXT_PREFIX)); assert.match(c0,/life\(action="interest"/); assert.ok(JSON.parse(c0.slice(LIFE_CONTEXT_PREFIX.length)).how.includes('life(action="interest"')); assert.ok(JSON.parse(c0.slice(LIFE_CONTEXT_PREFIX.length)).directions.length>=2); assert.equal(svc.context({...free,workRunId:'x'}),''); assert.equal(svc.context({...free,sessionKey:'owner:private'}),'');
    const add=(title,more={})=>svc.change({action:'interest',title,nextStep:'步骤'.repeat(45),question:'问题'.repeat(35),progress:'想法'.repeat(40),...more}).id;
    const a=add('A 项目'); const ca=svc.context(free); assert.ok(ca.startsWith(LIFE_CONTEXT_PREFIX)); const body=ca.slice(LIFE_CONTEXT_PREFIX.length); assert.ok(body.length<=600,'动态正文='+body.length); assert.equal(JSON.parse(body).ready.length,1); assert.equal(ca.includes('<script'),false);
    const b=add('B 项目'); const c=add('C 项目'); const three=svc.context(free); assert.ok(three.slice(LIFE_CONTEXT_PREFIX.length).length<=600); assert.ok(JSON.parse(three.slice(LIFE_CONTEXT_PREFIX.length)).ready.length>=1); assert.ok(JSON.parse(three.slice(LIFE_CONTEXT_PREFIX.length)).ready.length<=3);
    assert.throws(()=>add('D 项目'),/最多同时推进 3 个/);
    svc.change({action:'interest',id:a,status:'paused'}); const d=svc.change({action:'interest',title:'D 项目',status:'active'}); svc.change({action:'interest',id:b,status:'paused'}); const e=svc.change({action:'interest',title:'E 项目',status:'active'});
    svc.change({action:'interest',id:c,status:'paused'}); assert.throws(()=>add('F 项目'),/最多 5 个未结束项目/);
    // 真正候选可被共享空闲调度直接选中，无需人再点“开始”。
    const cw=makeLife(tmpRoot,{role:'vela',name:'life-candidate-'}); const out=cw.service.ingestProjectIdeas([idea('做一个自己的声音小实验')],{publicContext:true}); const pick=cw.service.freeCandidate({now:cw.now}); assert.equal(pick.available,true); assert.equal(pick.projectId,out.created[0]); assert.equal(pick.reason,'candidate'); assert.equal(cw.service.context(free).includes(out.created[0]),true);
  });

  await testCase('Project C4: 宿主只认新文档证据，失败/同内容/未知退避，三次无进展暂停，跨日重启按当前一步恢复',async()=>{
    const w=makeLife(tmpRoot,{role:'cetus',name:'life-progress-'}), ns=new NotesStore({root:fs.mkdtempSync(path.join(tmpRoot,'notes-evidence-'))}), t0=w.now;
    const svc=w.service; const id=svc.change({action:'interest',title:'候鸟观测笔记',question:'路线怎样变化',nextStep:'记录第一批观察'}).id;
    const saved=ns.save({title:'迁徙观察 1',text:'第一批观察：今天看到一群候鸟向北飞。'}); assert.equal(saved.changed,true); const ev1=extractLifeEvidence({tool:'notes',args:{action:'save'},result:saved}); assert.equal(ev1.length,1); assert.equal(ev1[0].change,'new_entry');
    const first=svc.noteTurn(turn(id,'turn-progress-1',ev1)); assert.equal(first.progress,true); assert.equal(first.evidenceRefs.length,1); let p=at(w,id); assert.equal(p.status,'active'); assert.equal(p.attempts,1); assert.equal(p.noProgress,0); assert.equal(p.lastProgressAt,t0); assert.equal(p.nextEligibleAt,0); assert.equal(p.evidenceRefs.length,1); assert.equal(p.updates[0].verified,true); assert.equal(p.updates[0].kind,'observation'); assert.ok(JSON.stringify(p).includes('今天看到')===false,'进展只留摘要和脱敏引用，不复制正文');
    const before=JSON.stringify(svc.data); const dup=svc.noteTurn(turn(id,'turn-progress-1',ev1)); assert.equal(dup.duplicate,true); assert.equal(JSON.stringify(svc.data),before,'同回合重放不重复扣尝试/记进展');
    assert.equal(extractLifeEvidence({tool:'web',args:{action:'fetch'},result:{ok:true,body:'标题：候鸟'}}).length,0); assert.equal(extractLifeEvidence({tool:'notes',args:{action:'read'},result:{ok:true,note:saved.note,body:'x'}}).length,0);
    // 模型自述只是未核验想法，不改 lastProgressAt/noProgress。
    svc.change({action:'interest',id,progress:'我已经看完了全部资料',progressKind:'observation',nextStep:'写笔记'}); p=at(w,id); assert.equal(p.lastProgressAt,t0); assert.equal(p.evidenceRefs.length,1); assert.ok(p.updates.some(u=>u.verified===false&&u.text==='我已经看完了全部资料'));
    w.now=t0+HOUR; const same=ns.save({title:'另一标题但同正文',text:'第一批观察：今天看到一群候鸟向北飞。'}); assert.equal(same.changed,false); assert.equal(same.deduped,true); assert.equal(extractLifeEvidence({tool:'notes',args:{action:'save'},result:same}).length,0);
    const no=svc.noteTurn(turn(id,'turn-same-2',[{id:ev1[0].id,kind:'document',change:'new_entry',tool:'notes',revision:ev1[0].revision,ref:ev1[0].ref}],{successTools:['web.fetch']})); assert.equal(no.progress,false,'旧证据/无新版本不算新进展'); p=at(w,id); assert.equal(p.noProgress,1); assert.equal(p.attempts,2); assert.equal(p.lastProgressAt,t0); assert.equal(p.nextEligibleAt,w.now+30*60000); assert.equal(p.lastOutcome,'no_progress');
    w.now=p.nextEligibleAt; let s=w.restore(); assert.equal(s.freeCandidate({now:w.now}).projectId,id); const failed=s.noteTurn({...free,ok:false,autonomyTurnId:'turn-fail-3',projectId:id}); assert.equal(failed.progress,false); p=at(w,id); assert.equal(p.attempts,3); assert.equal(p.noProgress,2); assert.equal(p.lastProgressAt,t0); assert.equal(p.nextEligibleAt,w.now+60*60000); assert.equal(p.lastOutcome,'failed');
    w.now=p.nextEligibleAt; s=w.restore(); const unk=s.noteMiss({projectId:id,turnId:'turn-unknown-4',outcome:'unknown'}); assert.equal(unk.progress,false); p=at(w,id); assert.equal(p.attempts,4); assert.equal(p.noProgress,3); assert.equal(p.status,'paused'); assert.equal(p.blockedReason,'no_progress'); assert.equal(p.lastProgressAt,t0); assert.equal(p.nextEligibleAt,w.now+24*HOUR); assert.equal(p.lastOutcome,'unknown'); assert.equal(p.evidenceRefs.length,1);
    const cooling=s.freeCandidate({now:w.now}); assert.equal(cooling.available,false); assert.equal(cooling.reason,'project_cooldown'); assert.equal(cooling.nextEligibleAt,p.nextEligibleAt); const dupUnknown=s.noteMiss({projectId:id,turnId:'turn-unknown-4',outcome:'unknown'}); assert.equal(dupUnknown.duplicate,true); assert.equal(at(w,id).attempts,4);
    w.now=p.nextEligibleAt; s=w.restore(); const due=s.freeCandidate({now:w.now}); assert.equal(due.available,true); assert.equal(due.projectId,id); assert.equal(due.recover,true); assert.equal(new Date(w.now).getUTCDate()!==new Date(t0).getUTCDate(),true,'跨到了次日');
    const updated=ns.update({id:saved.note.id,text:'第一批观察：今天看到一群候鸟向北飞。\n第二版：补了一张停靠点地图。'}); assert.equal(updated.changed,true); const ev2=extractLifeEvidence({tool:'notes',args:{action:'update'},result:updated}); assert.equal(ev2.length,1); assert.equal(ev2[0].change,'new_version'); assert.notEqual(ev2[0].id,ev1[0].id);
    const resumed=s.noteTurn(turn(id,'turn-next-day-5',ev2,{successTools:['notes.update']})); assert.equal(resumed.progress,true); p=at(w,id); assert.equal(p.status,'active'); assert.equal(p.noProgress,0); assert.equal(p.lastProgressAt,w.now); assert.equal(p.attempts,5); assert.equal(p.evidenceRefs.length,2); assert.equal(p.nextEligibleAt,0); assert.equal(p.evidenceRefs.includes(ev1[0].id),true); assert.equal(p.evidenceRefs.includes(ev2[0].id),true);
    const noop=ns.update({id:saved.note.id,text:'第一批观察：今天看到一群候鸟向北飞。\n第二版：补了一张停靠点地图。'}); assert.equal(noop.changed,false); assert.equal(extractLifeEvidence({tool:'notes',args:{action:'update'},result:noop}).length,0);
    const restored=w.restore(); const re=restored.interests(w.now).find(r=>r.id===id); assert.equal(re.status,'active'); assert.equal(re.evidenceRefs.length,2); assert.equal(re.lastProgressAt,w.now);
  });

  await testCase('Project C5: 新来源续做、主动休息不自动恢复、主动放弃不复活、等待到期',async()=>{
    const w=makeLife(tmpRoot,{role:'vela',name:'life-revive-'}), svc=w.service; const first=svc.ingestProjectIdeas([idea('做一本自己的观鸟手账',{sourceRef:'灵感-v1'})],{publicContext:true}); const id=first.created[0]; let p=at(w,id); assert.equal(p.status,'candidate');
    for(let i=1;i<=3;i++){ if(i>1) w.now=p.nextEligibleAt; svc.noteMiss({projectId:id,turnId:'idle-'+i,outcome:'no_progress'}); p=at(w,id); assert.equal(p.noProgress,i); }
    assert.equal(p.status,'paused'); assert.equal(p.blockedReason,'no_progress');
    const sameSrc=svc.ingestProjectIdeas([idea('做一本自己的观鸟手账',{sourceRef:'灵感-v1'})],{at:w.now+1,publicContext:true}); assert.deepEqual(sameSrc.revived,[]); assert.equal(at(w,id).status,'paused','重复旧来源不能刷新退避');
    const newSrc=svc.ingestProjectIdeas([idea('做一本自己的观鸟手账',{sourceRef:'灵感-v2',nextStep:'画第二页：记录鸟鸣'})],{at:w.now+2,publicContext:true}); assert.deepEqual(newSrc.revived,[id]); p=at(w,id); assert.equal(p.status,'active'); assert.equal(p.noProgress,0); assert.equal(p.nextEligibleAt,0);
    // 主动休息：等再久也不被调度器自动唤醒；只有模型/主人显式 active 或新来源走正常恢复。
    svc.change({action:'interest',id,status:'paused'}); p=at(w,id); assert.equal(p.blockedReason,'chose_rest'); w.now+=2*24*HOUR; assert.equal(svc.freeCandidate({now:w.now}).projectId,''); assert.equal(svc.freeCandidate({now:w.now}).reason,'cold_start'); svc.change({action:'interest',id,status:'active'}); assert.equal(at(w,id).status,'active');
    // 等待新资料：未到期不派，到期可派当前一步，不补过去周期。
    svc.change({action:'interest',id,status:'waiting',nextEligibleAt:w.now+2*HOUR}); assert.equal(svc.freeCandidate({now:w.now}).available,false); assert.equal(svc.freeCandidate({now:w.now}).reason,'project_cooldown'); assert.equal(svc.freeCandidate({now:w.now+2*HOUR}).projectId,id);
    svc.change({action:'interest',id,status:'abandoned'}); p=at(w,id); assert.equal(p.status,'abandoned'); assert.equal(p.updates.length,0); assert.equal(p.progress,''); assert.equal(p.evidenceRefs.length,0); assert.throws(()=>svc.change({action:'interest',id,status:'active'}),/不会复活/); assert.throws(()=>svc.change({action:'interest',title:'做一本自己的观鸟手账',status:'active'}),/已归档|不会复活/); assert.deepEqual(svc.freeCandidate({now:w.now+10*HOUR}).projectId,'');
    const again=svc.ingestProjectIdeas([idea('做一本自己的观鸟手账',{sourceRef:'灵感-v3'})],{at:w.now+11,publicContext:true}); assert.deepEqual(again.created,[]); assert.deepEqual(again.revived,[]); assert.equal(at(w,id).status,'abandoned');
    const c=svc.change({action:'interest',title:'另一个小方向',nextStep:'试一次'}); svc.change({action:'remove',id:c.id}); const tomb=at(w,c.id); assert.equal(tomb.status,'abandoned'); assert.equal(tomb.progress,''); assert.equal(tomb.updates.length,0); assert.throws(()=>svc.change({action:'interest',title:'另一个小方向',status:'active'}),/已归档|已结束的项目不会复活/); assert.deepEqual(svc.freeCandidate({now:w.now}).projectId,'');
  });

  await testCase('Project C6: 两角色生活库隔离，跨角色项目更新/证据/候选均拒绝',async()=>{
    const a=makeLife(tmpRoot,{role:'cetus',name:'life-role-cetus-'}), b=makeLife(tmpRoot,{role:'vela',name:'life-role-vela-'}); assert.notEqual(a.dir,b.dir);
    const ai=a.service.ingestProjectIdeas([idea('Cetus 的小编辑项目')],{roleId:'cetus',publicContext:true}); const bi=b.service.ingestProjectIdeas([idea('Vela 的自由探索项目')],{roleId:'vela',publicContext:true}); const aid=ai.created[0],bid=bi.created[0]; assert.ok(aid&&bid&&aid!==bid);
    assert.equal(a.service.interests(a.now).some(r=>r.id===bid),false); assert.equal(b.service.interests(b.now).some(r=>r.id===aid),false); assert.equal(JSON.stringify(a.service.snapshot()).includes('Vela 的自由探索项目'),false); assert.equal(JSON.stringify(b.service.snapshot()).includes('Cetus 的小编辑项目'),false); assert.equal(fs.readFileSync(path.join(a.dir,'life.json'),'utf8').includes('Vela 的自由探索项目'),false);
    const wrong=a.service.ingestProjectIdeas([idea('越权建议')],{roleId:'vela',publicContext:true}); assert.equal(wrong.ok,false); assert.equal(wrong.reason,'role_mismatch'); assert.equal(a.service.interests(a.now).length,1);
    const cross=a.service.noteMiss({projectId:bid,turnId:'cross-role-turn',outcome:'unknown'}); assert.equal(cross.progress,false); assert.equal(b.service.interests(b.now)[0].attempts,0); assert.throws(()=>a.service.change({action:'remove',id:bid}),/记录不存在/);
    const ns=new NotesStore({root:fs.mkdtempSync(path.join(tmpRoot,'notes-role-'))}); const saved=ns.save({title:'Vela私有笔记',text:'只有 Vela 自己的观察'}); const ev=extractLifeEvidence({tool:'notes',args:{action:'save'},result:saved}); const denial=a.service.noteTurn(turn(bid,'cross-role-evidence',ev)); assert.equal(denial.progress,false); assert.equal(b.service.interests(b.now)[0].evidenceRefs.length,0); assert.equal(b.service.data.activity.length,0);
  });

  await testCase('Project C7: 工具层可调整节奏但自述/失败/未知不能刷进展或突破权限',async()=>{
    const w=makeLife(tmpRoot,{role:'cetus',name:'life-tool-'}), registered={}; registerLifeTool({registerTool(spec,fn){registered.spec=spec;registered.fn=fn;}},w.service); const role={characterId:'cetus'};
    const made=w.service.change({action:'interest',title:'工具层项目',nextStep:'先写一页',question:'为什么'}); assert.equal(made.status,'active');
    const self=registered.fn({action:'interest',id:made.id,progress:'我查了很多资料，解决了',progressKind:'inference'},free); assert.equal(self.ok,true); const p=at(w,made.id); assert.equal(p.lastProgressAt,0); assert.equal(p.noProgress,0); assert.equal(p.evidenceRefs.length,0); assert.equal(p.updates[0].verified,false); assert.equal(p.updates[0].kind,'inference');
    const forged=w.service.noteTurn(turn(made.id,'forged',[{id:'ev_000000000000000000000000',kind:'document',change:'new_entry',revision:'a'.repeat(64),ref:'notes:cn-20261217-000000-abcd'}])); assert.equal(forged.progress,false); assert.equal(at(w,made.id).lastProgressAt,0);
    assert.throws(()=>registered.fn({action:'watch',title:'越权',url:'https://example.com/feed'},free),/自由活动只可管理自己的兴趣/); assert.equal(w.service.interests(w.now).some(r=>r.title==='越权'),false); const listed=registered.fn({action:'list'},free); assert.equal(listed.care,undefined); assert.equal(listed.interests[0].status,'active'); assert.ok(registered.spec.parameters.properties.status.enum.includes('abandoned')); assert.ok(registered.spec.parameters.properties.nextEligibleAt); assert.ok(!registered.spec.parameters.properties.evidenceRefs,'模型没有直接写证据引用的参数入口');
    assert.equal(registered.fn({action:'interest',id:made.id,status:'paused'},free).item.status,'paused'); assert.equal(registered.fn({action:'interest',id:made.id,status:'active'},free).item.status,'active'); assert.equal(registered.fn({action:'interest',id:made.id,status:'abandoned'},free).item.status,'abandoned');
  });
}
