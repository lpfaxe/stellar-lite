// A bounded, receipt-backed everyday autonomy lane. The old research lane remains separate.
import fs from 'node:fs';
import path from 'node:path';
import { createHash,randomUUID } from 'node:crypto';
import { atomicWriteJson } from '../config.js';
import { backgroundDayKey,quietHoursAt,quietHoursEnd } from '../background/budget.js';
import { actionOwnerHash,classifyActionFeedback,classifyExplicitActionFeedback,classifySpaceCommentFeedback } from '../life/action-feedback.js';
import { computeSocialNeed } from '../life/social-need.js';
const H=3600000,D=24*H,MIN=60000;
const finite=(v,fallback=0)=>Number.isFinite(Number(v))?Number(v):fallback;
const word=(v,max=80)=>/^[a-zA-Z0-9_.:-]{1,160}$/.test(String(v||''))?String(v).slice(0,max):'unknown';
const line=(v,max=300)=>String(v??'').replace(/[\u0000-\u001f\u007f]/g,' ').replace(/\s+/g,' ').trim().slice(0,max);
const hash=(...parts)=>createHash('sha256').update(JSON.stringify(parts)).digest('hex');
const date=(v,n)=>Math.max(0,Math.min(n+14*D,finite(v)));
const urlOf=v=>/^https:\/\/www\.bilibili\.com\/video\/BV[0-9A-Za-z]{10}\/?$/.test(String(v||''))?String(v).replace(/\/$/,''):'';
const ARR=v=>Array.isArray(v)?v:[];
export function normalizePublicTopics(raw){
  return [...new Map(ARR(raw).filter(v=>typeof v==='string').map(v=>v.trim().replace(/ +/g,' ')).filter(t=>/^[\p{Script=Han}A-Za-z0-9 -]{2,40}$/u.test(t)&&/[\p{Script=Han}A-Za-z0-9]/u.test(t)&&!/\d{5,}/.test(t.replace(/[ -]/g,''))&&!/(?:QQ号|微信号|手机号|身份证|银行卡|密码|账号|private account|account id|phone number)/i.test(t)).map(t=>[t.toLowerCase(),t])).values()].slice(0,10);
}

const count=(v,n=160)=>ARR(v).slice(-n);
export function lifeActionConfig(cfg={}){
  const r=cfg?.life?.actionLoop||{};
  return {enabled:r.enabled===true,mode:r.mode==='active'?'active':'shadow',paused:r.paused===true,
    browseEnabled:r.browseEnabled===true,contactEnabled:r.contactEnabled===true,draftEnabled:r.draftEnabled===true,
    publishEnabled:r.publishEnabled===true,publicTopics:normalizePublicTopics(r.publicTopics),
    qzoneRight:[1,4,64].includes(Number(r.qzoneRight))?Number(r.qzoneRight):4,
    browseIntervalMs:Math.max(12*H,Math.min(3*D,finite(r.browseIntervalHours,24)*H)),
    noReplyMs:Math.max(36*H,Math.min(168*H,finite(r.noReplyHours,36)*H)),
    sharedAttention:r.sharedAttention!==false};
}
function empty(role,ownerHash){return {version:1,role,ownerHash,nextAt:0,lastAction:null,lastBrowseAt:0,browseRetryAt:0,observations:[],drafts:[],notifications:[],feedback:[],pendingContacts:[]};}
function validRecord(x){return x&&typeof x==='object'&&!Array.isArray(x);}
function normalizeGoals(rows,role,at){
  return ARR(rows).filter(validRecord).map(r=>{
    const kind=['alert','inquiry'].includes(r.kind)?r.kind:'goal',key=line(r.key,160),source=line(r.sourceRef,160);
    const text=line(r.contactText,450); const expires=date(r.expiresAt,at); const created=finite(r.at,at);
    if(!key||!source||!text||created>at+MIN||!expires||expires<=at)return null;
    return {id:hash(role,kind,key),kind,sourceKey:hash(role,kind,key),sourceRef:source,title:line(r.title,120),text,at:created,expiresAt:expires,priority:kind==='inquiry'?120:kind==='alert'?100:60,alert:['alert','inquiry'].includes(kind)?r:null};
  }).filter(Boolean);
}
function normalizedObservation(row,at,role){
  const url=urlOf(row?.url),title=line(row?.title,120),key=line(row?.key,160);
  if(!url||!title||!key)return null;
  return {id:hash(role,'bili',url),key,title,url,description:line(row.description,180),topicMatch:row.topicMatch===true,kind:'bili',watched:false,at};
}
function safeReceipt(result){
  const rid=String(result?.receiptId||'').trim();
  return result?.status==='confirmed'&&result?.simulated!==true&&rid&&rid.length<=124?{status:'confirmed',receiptId:rid}:result?.status==='failed'?{status:'failed',code:word(result.code||'send_failed')}:{status:'unknown',code:word(result?.code||'receipt_missing')};
}
export class LifeActionLoop {
  constructor({stateDir,attentionDir='',getConfig=()=>({}),getRole=()=>'',now=()=>Date.now(),budget=null,isStopped=()=>false,isBusy=()=>false,adapters={},onFeedback=()=>null,getAlerts=null,logger=null}={}){
    this.file=path.join(stateDir,'life-action-loop.json');this.attentionDir=attentionDir;this.getConfig=getConfig;this.getRole=getRole;this.now=now;this.budget=budget;this.isStopped=isStopped;this.isBusy=isBusy;this.adapters=adapters;this.onFeedback=onFeedback;this.getAlerts=getAlerts;this.logger=logger;this.running=false;this.fatal='';this.wakeRequested=false;this.nextAlertProbe=0;
  }
  enabled(){return lifeActionConfig(this.getConfig()).enabled;}
  nudge(){this.wakeRequested=true;return true;}
  _identity(){const role=String(this.getRole()||'').trim(),ownerId=String(this.getConfig()?.ownerQQ||'').trim();if(!/^[a-zA-Z0-9_-]{1,60}$/.test(role)||!/^\d{5,15}$/.test(ownerId))throw Error('identity_unavailable');return {role,ownerId,ownerHash:actionOwnerHash(ownerId)};}
  _load(i){
    if(this.fatal)throw Error(this.fatal);
    if(!fs.existsSync(this.file))return empty(i.role,i.ownerHash);
    let x;try{x=JSON.parse(fs.readFileSync(this.file,'utf8'));}catch{throw Error('state_unreadable');}
    if(!validRecord(x)||x.version!==1||x.role!==i.role||x.ownerHash!==i.ownerHash)throw Error('identity_mismatch');
    for(const k of ['observations','drafts','notifications','feedback','pendingContacts'])if(!Array.isArray(x[k]))throw Error('state_invalid');
    if(x.notifications.some(n=>!validRecord(n)||n.role!==i.role||n.ownerHash!==i.ownerHash)||x.drafts.some(n=>!validRecord(n)||n.role!==i.role||n.ownerHash!==i.ownerHash))throw Error('identity_mismatch');
    return x;
  }
  _save(s){try{
    // Keep all pending/unknown receipts and unconsumed drafts in the bounded ledger; never prune an unresolved receipt to retry it.
    s.observations=count(s.observations,100);s.drafts=count(s.drafts,100);s.feedback=count(s.feedback,200);s.notifications=count(s.notifications,500);s.pendingContacts=count(s.pendingContacts.filter(x=>validRecord(x)&&x.expiresAt>this.now()),50);
    // Incoming true-owner feedback can arrive while a network observation is awaiting.
    // Merge its fresh, already-verified receipt-relative events instead of replacing them
    // with the older in-flight view. All IO below is synchronous inside one host process.
    if(fs.existsSync(this.file)){
      const cur=JSON.parse(fs.readFileSync(this.file,'utf8'));
      if(cur.version!==1||cur.role!==s.role||cur.ownerHash!==s.ownerHash||!Array.isArray(cur.feedback))throw Error('identity_mismatch');
      const seen=new Set(s.feedback.map(f=>f.eventId));
      for(const f of cur.feedback)if(validRecord(f)&&!seen.has(f.eventId)){s.feedback.push(f);seen.add(f.eventId);}
      s.feedback=count(s.feedback,200);
    }
    atomicWriteJson(this.file,s);
  }catch(e){this.fatal='state_write_failed';throw e;}}
  _snapshot(s,cfg,ok=true,reason=''){
    const statuses=ARR(s.notifications),feedback=ARR(s.feedback),published=ARR(s.drafts).filter(d=>d.status==='published');
    const spaceObserved=published.some(d=>d.engagement?.observedAt>0);
    const stat={observed:ARR(s.observations).length,drafts:ARR(s.drafts).length,contactConfirmed:statuses.filter(x=>x.status==='confirmed').length,contactUnknown:statuses.filter(x=>['unknown','sending'].includes(x.status)).length,contactFailed:statuses.filter(x=>x.status==='failed').length,positive:feedback.filter(x=>x.kind==='positive').length,negative:feedback.filter(x=>x.kind==='negative').length,replies:feedback.filter(x=>x.kind==='reply').length,spacePublished:published.length,spaceLikedPosts:spaceObserved?published.filter(d=>d.engagement?.liked===true).length:null,spaceCommentsObserved:spaceObserved?published.reduce((n,d)=>n+ARR(d.engagement?.commentKeys).length,0):null};
    return {ok,enabled:cfg.enabled,mode:cfg.enabled?cfg.mode:'off',paused:cfg.paused,publishEnabled:cfg.publishEnabled,browseEnabled:cfg.browseEnabled,contactEnabled:cfg.contactEnabled,publicTopics:cfg.publicTopics,nextAt:finite(s.nextAt),lastAction:s.lastAction,reason,counts:stat,
      observations:ARR(s.observations).slice(-8).reverse().map(({id,title,url,kind,at})=>({id,title:line(title,120),url:urlOf(url),kind,at,watched:false})),
      drafts:ARR(s.drafts).slice(-20).reverse().map(({id,text,status,at,sourceUrl})=>({id,text:line(text,450),status,at,sourceUrl:urlOf(sourceUrl)})),
      notifications:statuses.slice(-15).reverse().map(({id,status,at,kind})=>({id,status:status==='sending'?'unknown':status,at,kind,feedback:feedback.filter(f=>f.notificationId===id).map(f=>f.kind)}))};
  }
  snapshot(){const c=lifeActionConfig(this.getConfig());try{return this._snapshot(this._load(this._identity()),c);}catch(e){return this._snapshot(empty('',''),c,false,word(e.message));}}
  _gate(cfg,at,{contact=false,skipBusy=false}={}){
    const runtime=this.getConfig()||{}; cfg=lifeActionConfig(runtime);
    if(!cfg.enabled||cfg.mode!=='active'||cfg.paused)return 'disabled';if(runtime.coordinator?.enabled!==true||runtime.coordinator?.dryRun!==false||runtime.autonomy?.enabled===true)return 'coordinator_unavailable';
    if(this.isStopped())return 'stopped';if(!skipBusy&&this.isBusy())return 'busy';if(quietHoursAt(at,runtime))return 'quiet_hours';
    if(contact&&!cfg.contactEnabled)return 'contact_disabled';return '';
  }
  _identityStill(i){try{const cur=this._identity();return i.role===cur.role&&i.ownerHash===cur.ownerHash;}catch{return false;}}
  _owner(i){const m=this.adapters.ownerMeta?.()||{};return String(m.ownerId||'')===i.ownerId&&m.denied!==true?m:null;}
  _contactBlocked(s,i,cfg,at,candidate){
    const meta=this._owner(i);if(!meta)return 'owner_unavailable';
    // Owner-solicited answers and a separately authorized exact balance alarm are not casual social nudges.
    // Their durable source claims prevent repeat notifications; they still share budget, pause and quiet gates.
    if(['inquiry','alert'].includes(candidate?.kind))return '';
    const current=backgroundDayKey(at,this.getConfig());const ns=ARR(s.notifications);
    if(ns.some(n=>backgroundDayKey(n.at,this.getConfig())===current))return 'contact_daily_limit';
    const latest=ns.filter(n=>['confirmed','unknown','sending'].includes(n.status)).at(-1);
    const lastIn=finite(meta.lastIncomingAt);if(lastIn>0&&at-lastIn<10*MIN)return 'owner_active';
    if(latest&&latest.at>=lastIn&&at-latest.at<cfg.noReplyMs)return 'no_reply_cooldown';
    if(ns.at(-1)?.status==='failed'&&at-ns.at(-1).at<6*H)return 'contact_backoff';
    return '';
  }
  _claimAttention(i,cfg,at,id){
    if(!cfg.sharedAttention||!this.attentionDir)return {ok:true};
    try{fs.mkdirSync(this.attentionDir,{recursive:true});const key=backgroundDayKey(at,this.getConfig()),f=path.join(this.attentionDir,i.ownerHash+'-'+key+'.json');
      // Exclusive create across independent Cetus/Vela processes. No raw owner ID, messages or credentials here.
      const fd=fs.openSync(f,'wx',0o600);try{fs.writeFileSync(fd,JSON.stringify({role:i.role,at,id}));}finally{fs.closeSync(fd);}
      return {ok:true};
    }catch(e){return {ok:false,reason:e?.code==='EEXIST'?'shared_attention_limit':'shared_attention_unavailable'};}
  }
  _finish(s,at,kind,status,reason='',wait=30*MIN,ran=false){s.lastAction={kind,status,reason:word(reason||status),at};s.nextAt=at+Math.max(MIN,wait);this._save(s);return {ok:status!=='failed',handled:true,ran,action:ran?'life_action':'none',kind,reason:reason||status,nextEligibleAt:s.nextAt};}
  async _reserve(i,kind,at,source){
    if(!this.budget?.reserve||!this.budget?.settle)return {ok:false,reason:'budget_unavailable'};
    const runId='life-'+kind+'-'+randomUUID();try{const b=await this.budget.reserve({roleId:i.role,kind,runId,now:at,meta:{roleId:i.role,sourceKey:source,trigger:'life_action'}});return b?.ok===true?{ok:true,runId}:b||{ok:false,reason:'budget_denied'};}catch{return {ok:false,reason:'budget_unavailable'};}
  }
  async _settle(i,seat,status,requests=0,costCny=0,code=''){
    try{const b=await this.budget.settle({roleId:i.role,runId:seat.runId,status,requests:Math.max(0,Math.floor(finite(requests))),costCny:Math.max(0,finite(costCny)),now:this.now(),errorCode:word(code||status)});if(b?.ok!==true){this.fatal='budget_settle_failed';return false;}return true;}catch{this.fatal='budget_settle_failed';return false;}
  }
  _sourceBlocked(s,c,at){
    const attempts=s.notifications.filter(n=>n.sourceKey===c.sourceKey);
    if(!attempts.length)return false;
    // Explicit answers/threshold alarms retain a pending external obligation. A proven
    // non-send may retry once after backoff; never retry unknown, in-flight or confirmed.
    return !['inquiry','alert'].includes(c.kind)||attempts.length>=2||
      attempts.some(n=>n.status!=='failed')||at-Math.max(...attempts.map(n=>finite(n.at)))<6*H;
  }
  async _contact(s,i,cfg,at,c){
    const blocked=this._contactBlocked(s,i,cfg,at,c)||this._gate(cfg,at,{contact:true});if(blocked)return {ok:true,handled:false,reason:blocked};
    if(this._sourceBlocked(s,c,at))return {ok:true,handled:false,reason:'duplicate'};
    const seat=await this._reserve(i,'contact',at,c.sourceKey);
    if(!seat.ok){return this._finish(s,at,'contact','waiting',seat.reason||'budget_wait',Math.max(15*MIN,finite(seat.until)-at));}
    if(this._gate(cfg,this.now(),{contact:true})||!this._identityStill(i)||!this._owner(i)){await this._settle(i,seat,'released');return this._finish(s,at,'contact','waiting','gate_changed',30*MIN);}
    // Persist sending before calling any external action. Crash/missing receipt remains unknown; do not replay.
    const n={id:c.id,sourceKey:c.sourceKey,kind:c.kind,role:i.role,ownerHash:i.ownerHash,at,status:'sending',messageId:''};
    let alertClaimed=false;
    try{
      if(c.alert?.claim){const q=await c.alert.claim({role:i.role,ownerId:i.ownerId,now:at,actionId:c.id});if(q?.ok!==true){await this._settle(i,seat,'released');return this._finish(s,at,'contact','waiting','alert_not_claimed',30*MIN);}alertClaimed=true;if(q.text)c={...c,text:line(q.text,450)};}
      const claim=['inquiry','alert'].includes(c.kind)?{ok:true}:this._claimAttention(i,cfg,at,n.id);
      if(!claim.ok){if(alertClaimed)try{await c.alert?.release?.({role:i.role,ownerId:i.ownerId,now:this.now(),actionId:c.id});}catch{};await this._settle(i,seat,'released');return this._finish(s,at,'contact','waiting',claim.reason,2*H);}
      s.notifications.push(n);this._save(s);
    }catch(err){if(alertClaimed)try{await c.alert?.unknown?.({role:i.role,ownerId:i.ownerId,now:this.now(),actionId:c.id});}catch{};await this._settle(i,seat,'released');throw err;}
    let attempt;try{attempt=await this.budget.noteContactAttempt({roleId:i.role,runId:seat.runId,now:this.now(),targetKey:'owner'});}catch{attempt=null;}
    if(attempt?.ok!==true){n.status='failed';n.code='budget_contact_attempt_failed';this._save(s);await this._settle(i,seat,'released');if(alertClaimed)try{await c.alert?.release?.({role:i.role,ownerId:i.ownerId,now:this.now(),actionId:c.id});}catch{};return this._finish(s,at,'contact','failed',n.code,6*H);}
    if(this._gate(cfg,this.now(),{contact:true})||!this._identityStill(i)||!this._owner(i)){n.status='failed';n.code='gate_changed';this._save(s);await this._settle(i,seat,'failed',0,0,n.code);if(alertClaimed)try{await c.alert?.release?.({role:i.role,ownerId:i.ownerId,now:this.now(),actionId:c.id});}catch{};return this._finish(s,at,'contact','failed',n.code,6*H);}
    let r;try{r=safeReceipt(await this.adapters.sendOwner({text:c.text,ownerId:i.ownerId,now:at,actionId:c.id}));}catch{r={status:'unknown',code:'delivery_unknown'};}
    n.status=r.status;n.messageId=r.receiptId||'';n.code=r.code||'';n.at=this.now();this._save(s);
    if(r.status==='confirmed'){
      let confirmed;try{confirmed=await this.budget.confirmOutbound({roleId:i.role,runId:seat.runId,now:this.now(),receiptId:r.receiptId});}catch{}
      if(confirmed?.ok!==true){n.budgetError=true;s.reconcileRequired='budget_outbound_confirm_failed';this._save(s);}
      if(alertClaimed)try{await c.alert?.confirm?.({role:i.role,ownerId:i.ownerId,now:this.now(),actionId:c.id,receiptId:r.receiptId});}catch{n.alertReconcile=true;this._save(s);}
      await this._settle(i,seat,'settled');return this._finish(s,at,'contact','confirmed','receipt_confirmed',2*H,true);
    }
    if(alertClaimed)try{await (r.status==='unknown'?c.alert?.unknown:c.alert?.release)?.({role:i.role,ownerId:i.ownerId,now:this.now(),actionId:c.id});}catch{}
    await this._settle(i,seat,r.status==='unknown'?'unknown':'failed',0,0,r.code);return this._finish(s,at,'contact',r.status,r.code,6*H,true);
  }
  _contactFromObservation(s,i,cfg,at,selected,assessment){
    if(!selected||selected.topicMatch!==true||!cfg.contactEnabled)return;
    const text=line(assessment?.contactText,450);if(!text)return;
    const id=hash(i.role,'contact',selected.id);if(s.notifications.some(n=>n.sourceKey===id)||s.pendingContacts.some(n=>n.sourceKey===id))return;
    s.pendingContacts.push({id,sourceKey:id,kind:'bili',sourceRef:selected.url,title:selected.title,text,at,expiresAt:at+D,priority:30});
  }
  async _browse(s,i,cfg,at){
    const index=Math.abs(Math.floor(at/D))%Math.max(1,cfg.publicTopics.length), topic=cfg.publicTopics[index]||'';
    const seat=await this._reserve(i,'free',at,'life:bili:'+hash(topic).slice(0,20));if(!seat.ok)return this._finish(s,at,'browse','waiting',seat.reason||'budget_wait',Math.max(15*MIN,finite(seat.until)-at));
    if(this._gate(cfg,this.now())||!this._identityStill(i)){await this._settle(i,seat,'released');return this._finish(s,at,'browse','waiting','gate_changed',30*MIN);}
    let result,assessment=null;let observations=[];
    try{
      result=await this.adapters.browse({topic,now:at});
      if(!result||result.ok===false||result.code||!Array.isArray(result.items))throw Error('browse_unavailable');
      const seen=new Set(s.observations.map(r=>r.id));
      for(const raw of result.items.slice(0,6)){const n=normalizedObservation(raw,at,i.role);if(n&&!seen.has(n.id)){seen.add(n.id);observations.push(n);}}
      if(observations.length&&this.adapters.assess&&!this._gate(cfg,this.now())&&this._identityStill(i)){
        assessment=await this.adapters.assess({items:observations,now:at});
      }
      s.observations.push(...observations);s.lastBrowseAt=at;s.browseRetryAt=0;
      const selected=observations.find(o=>o.key===assessment?.selectedKey);
      if(selected&&assessment){this._contactFromObservation(s,i,cfg,at,selected,assessment);
        const text=line(assessment.draftText,450),id=hash(i.role,'draft',selected.id);
        if(cfg.draftEnabled&&text&&!s.drafts.some(d=>d.id===id))s.drafts.push({id,role:i.role,ownerHash:i.ownerHash,sourceId:selected.id,sourceUrl:selected.url,text,status:'draft',at});
      }
      this._save(s);
      await this._settle(i,seat,'settled',assessment?.modelCalls,assessment?.costCny);
      return this._finish(s,at,'browse',observations.length?'observed':'rested',observations.length?'metadata_observed':'no_new_metadata',30*MIN,true);
    }catch(e){s.browseRetryAt=at+6*H;this._save(s);await this._settle(i,seat,'failed',assessment?.modelCalls,assessment?.costCny,'browse_failed');return this._finish(s,at,'browse','failed','browse_failed',6*H,true);}
  }
  async _pullSpaceEngagement(s,i,at){
    const published=s.drafts.filter(d=>d.status==='published'&&d.receiptId&&d.publishedAt>0&&at-d.publishedAt<=7*D);
    if(!published.length||typeof this.adapters.spaceEngagement!=='function')return;
    let rows;try{rows=await this.adapters.spaceEngagement({receipts:published.map(d=>d.receiptId),now:at});}catch{return;}
    if(!this._identityStill(i))return;
    let changed=false;
    for(const row of ARR(rows).slice(0,600)){
      const draft=published.find(d=>d.receiptId===row.tid);
      if(!draft||!Number.isFinite(row.at)||row.at<draft.publishedAt||row.at>at)continue;
      const e=draft.engagement ||= {liked:false,commentKeys:[],observedAt:0};
      if(row.kind==='like'){
        if(!e.liked){e.liked=true;changed=true;}
      }else if(row.kind==='comment'&&row.commentId&&/^\d{5,15}$/.test(String(row.actorId||''))&&String(row.actorId)!==String(this.getConfig()?.snowluma?.targetUin||'')){
        const key=hash(i.role,draft.receiptId,row.commentId);
        if(e.commentKeys.includes(key)||e.commentKeys.length>=300)continue;
        e.commentKeys.push(key);changed=true;
        const event=classifySpaceCommentFeedback({row,draft,ownerQQ:i.ownerId,role:i.role,now:at});
        if(event?.verified)this._feedback(s,event);
      }else continue;
      if(row.at>e.observedAt){e.observedAt=row.at;changed=true;}
    }
    if(changed)this._save(s);
  }
  async tick({now:rawNow=null}={}){
    const at=rawNow===null?this.now():Number(rawNow);const cfg=lifeActionConfig(this.getConfig());
    if(!cfg.enabled||cfg.mode!=='active'||cfg.paused)return {ok:true,handled:false,reason:cfg.enabled?'shadow':'disabled'};
    if(this.running)return {ok:true,handled:true,reason:'life_in_flight'};
    const gate=this._gate(cfg,at);if(gate)return {ok:true,handled:true,reason:gate,nextEligibleAt:gate==='quiet_hours'?quietHoursEnd(at,this.getConfig()):null};
    this.running=true;
    try{
      const i=this._identity(),s=this._load(i);
      if(s.reconcileRequired)return {ok:false,handled:true,reason:word(s.reconcileRequired)};
      const normalDue=finite(s.nextAt)<=at,probe=this.wakeRequested||at>=this.nextAlertProbe;
      this.wakeRequested=false;
      if(!normalDue&&!probe)return {ok:true,handled:false,reason:'life_waiting',nextEligibleAt:s.nextAt};
      let candidates=[];
      if(probe||normalDue){
        this.nextAlertProbe=at+5*MIN;
        try{const a=await (this.getAlerts?.({role:i.role,ownerId:i.ownerId,now:at})||[]);candidates.push(...normalizeGoals(a,i.role,at));}catch{}
      }
      if(normalDue)await this._pullSpaceEngagement(s,i,at);
      if(normalDue)try{const goals=await (this.adapters.goals?.({now:at})||[]);candidates.push(...normalizeGoals(goals,i.role,at));}catch{}
      if(normalDue)candidates.push(...s.pendingContacts.filter(x=>validRecord(x)&&x.expiresAt>at));
      candidates=candidates.filter(x=>!this._sourceBlocked(s,x,at)).sort((a,b)=>finite(b.priority)-finite(a.priority)||a.at-b.at);
      if(candidates.length&&cfg.contactEnabled){const r=await this._contact(s,i,cfg,at,candidates[0]);if(r.handled)return r;}
      if(!normalDue)return {ok:true,handled:false,reason:'life_waiting',nextEligibleAt:s.nextAt};
      if(cfg.browseEnabled&&this.getConfig()?.bili?.enabled!==false&&at>=finite(s.browseRetryAt)&&(!s.lastBrowseAt||at-s.lastBrowseAt>=cfg.browseIntervalMs))return await this._browse(s,i,cfg,at);
      s.nextAt=at+30*MIN;this._save(s);return {ok:true,handled:false,reason:candidates.length?'contact_waiting':'life_no_due',nextEligibleAt:s.nextAt};
    }catch(e){this.logger?.warn?.('life-action','tick.failed',{code:word(e?.message||'life_action_failed')});return {ok:false,handled:true,reason:'life_action_unavailable'};}
    finally{this.running=false;}
  }
  socialSummary(at=this.now()){
    try{
      const i=this._identity(),s=this._load(i),cfg=lifeActionConfig(this.getConfig()),meta=this._owner(i)||{};
      const rows=s.notifications.filter(n=>n.status==='confirmed'&&n.at>=at-7*D&&n.at<=at),ids=new Set(rows.map(n=>n.id)),f=s.feedback.filter(x=>ids.has(x.notificationId)&&x.at<=at);
      const pos=new Set(f.filter(x=>x.kind==='positive').map(x=>x.notificationId)).size;
      const replied=new Set(f.filter(x=>x.source==='owner_reply').map(x=>x.notificationId)).size;
      const recent=s.notifications.filter(n=>['confirmed','unknown','sending'].includes(n.status)).at(-1),incoming=finite(meta.lastIncomingAt),last=finite(recent?.at),unanswered=last>0&&last>=incoming;
      const need=computeSocialNeed({now:at,lastOwnerInteractionAt:Math.max(incoming,finite(meta.lastAiReplyAt)),lastProactiveAt:last,lastProactiveReplied:!unanswered,noReplyBackoffHours:cfg.noReplyMs/H,cfg:{needEnabled:true}});
      return {ok:true,todayConfirmed:rows.filter(n=>backgroundDayKey(n.at,this.getConfig())===backgroundDayKey(at,this.getConfig())).length,weekConfirmed:rows.length,weekReplied:replied,weekPositive:pos,need,activeCooldown:unanswered&&at-last<cfg.noReplyMs,cooldownUntil:unanswered?last+cfg.noReplyMs:0};
    }catch{return {ok:false};}
  }
  _feedback(s,event){
    if(!event||!event.verified||!['positive','negative','reply'].includes(event.kind))return {ok:false,reason:'no_verified_feedback'};
    if(s.feedback.some(f=>f.eventId===event.eventId||f.notificationId===event.notificationId&&f.kind===event.kind))return {ok:false,reason:'feedback_duplicate'};
    // Apply via trusted internal provenance before recording, not a model-originated event.
    // Persist receipt-relative feedback where only counts and IDs are retained.
    const r=this.onFeedback(event);if(r?.ok===false)return {ok:false,reason:'feedback_not_accepted'};s.feedback.push({...event});this._save(s);return {ok:true,kind:event.kind};
  }
  recordOwnerFeedback(info={}){
    if(!this.enabled())return {ok:false,reason:'disabled'};
    try{const i=this._identity(),s=this._load(i);const candidates=s.notifications.filter(x=>x.status==='confirmed').reverse();
      for(const notification of candidates){const event=classifyActionFeedback(info,{notification,ownerQQ:i.ownerId,role:i.role,now:this.now()});if(event?.kind!=='none'&&event?.verified)return this._feedback(s,event);}
      return {ok:false,reason:'no_linked_feedback'};
    }catch{return {ok:false,reason:'feedback_unavailable'};}
  }
  recordExplicitFeedback({id,kind,confirmed}={}){
    if(confirmed!==true||!this.enabled())return {ok:false,reason:'feedback_confirmation_required'};
    try{const i=this._identity(),s=this._load(i),notification=s.notifications.find(x=>x.id===id&&x.status==='confirmed');
      return this._feedback(s,classifyExplicitActionFeedback({notification,ownerQQ:i.ownerId,role:i.role,kind,now:this.now()}));
    }catch{return {ok:false,reason:'feedback_unavailable'};}
  }
  async approveDraft({id,confirmed}={}){
    const cfg=lifeActionConfig(this.getConfig()),at=this.now();
    if(confirmed!==true||!cfg.publishEnabled||!cfg.enabled||cfg.mode!=='active'||this.running)return {ok:false,reason:'publish_not_authorized'};
    const gate=this._gate(cfg,at);if(gate)return {ok:false,reason:gate};
    this.running=true;
    try{
      const i=this._identity(),s=this._load(i),draft=s.drafts.find(x=>x.id===id);
      if(!draft||draft.status!=='draft'||at-draft.at>7*D||!s.observations.some(o=>o.id===draft.sourceId))return {ok:false,reason:'draft_unavailable'};
      if(s.drafts.some(d=>['published','unknown','publishing'].includes(d.status)&&at-finite(d.publishedAt||d.at)<3*D))return {ok:false,reason:'publish_cooldown'};
      if(!this._owner(i)||!this._identityStill(i))return {ok:false,reason:'owner_unavailable'};
      const seat=await this._reserve(i,'contact',at,'life:qzone:'+draft.id);if(!seat.ok)return {ok:false,reason:seat.reason||'budget_wait'};
      if(this._gate(cfg,this.now())||!this._identityStill(i)||!lifeActionConfig(this.getConfig()).publishEnabled){await this._settle(i,seat,'released');return {ok:false,reason:'gate_changed'};}
      draft.status='publishing';draft.publishedAt=at;this._save(s);
      let r;try{r=safeReceipt(await this.adapters.publishDraft({text:draft.text,right:cfg.qzoneRight,ownerId:i.ownerId,now:at,confirmed:true,actionId:draft.id}));}catch{r={status:'unknown',code:'publish_unknown'};}
      draft.status=r.status==='confirmed'?'published':r.status;draft.receiptId=r.receiptId||'';draft.publishedAt=this.now();this._save(s);await this._settle(i,seat,r.status==='confirmed'?'settled':r.status==='unknown'?'unknown':'failed');
      return {ok:r.status==='confirmed',status:draft.status,reason:r.status==='confirmed'?'receipt_confirmed':'not_confirmed'};
    }catch{this.fatal='state_or_publish_unavailable';return {ok:false,reason:this.fatal};}finally{this.running=false;}
  }
}
