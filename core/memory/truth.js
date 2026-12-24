import {createHash} from 'node:crypto';
import {saveClaim, normalizeClaimText, listInvalidatedClaimTexts} from './memory-claims.js';
import {verifiedCurrentFact,validateDirectSource} from './memory-integrity.js';

const hash = s=>createHash('sha256').update(s).digest('hex');
const DAY=86400000;
const inferred=new Set(['dream','consolidate','review','assistant','inference']);
const trusted=new Set(['owner_claim','owner_correction','manual','panel','reviewed']);
const privateLabel = row=>row.privacy==='secret'?'受保护事实':row.label;
export function ensureReview(db){
  db.exec("CREATE TABLE IF NOT EXISTS memory_review_v1(id INTEGER PRIMARY KEY, owner TEXT NOT NULL, fact_id INTEGER, rev INTEGER, label TEXT, kind TEXT, suggestion TEXT, source TEXT, cause TEXT, created INTEGER, state TEXT NOT NULL DEFAULT 'pending', resolved INTEGER, fingerprint TEXT UNIQUE); CREATE INDEX IF NOT EXISTS idx_review_scope ON memory_review_v1(owner,state,fact_id)");
}
function queue(db,owner,row,suggestion,cause,source='owner',now=Date.now()){
  ensureReview(db);
  const fp=hash(JSON.stringify([owner,row.id,row.claim_revision,row.label,suggestion,cause,source]));
  db.prepare("INSERT OR IGNORE INTO memory_review_v1(owner,fact_id,rev,label,kind,suggestion,source,cause,created,fingerprint) VALUES(?,?,?,?,?,?,?,?,?,?)")
    .run(owner,row.id||0,row.claim_revision||0,row.label,row.kind,String(suggestion||'').slice(0,200),source,cause,now,fp);
  return {ok:false,code:'needs_confirmation',message:'有争议的内容已留待确认，不能当成已确认事实。'};
}
export function reviewInference(db,owner,kind,label,text,source){
  if(!inferred.has(source) && source!=='unverified_tool')return null;
  return queue(db,owner,{kind,label},text,'inference',source);
}
export function validity(row, now=Date.now()){
  // An open durable todo remains open until a completion/cancellation event, independently of its due/relative date.
  if(row.kind==='note'&&String(row.label||'').startsWith('待办:'))return 'current';
  const s=row.text||'';
  const at=Number(row.updated_at||row.updatedAt||row.at);
  const age=now-at;
  const explicit=s.match(/(20\d\d)[年/-](\d{1,2})[月/-](\d{1,2})[日号]?/);
  if(row.kind==='promise' && explicit && now>=Date.UTC(+explicit[1],+explicit[2]-1,+explicit[3]+1)-28800000)return 'expired';
  if(['birthday','anniversary','identity','allergy'].includes(row.kind))return 'stable';
  if(at && /今天|明天|后天|今晚|目前心情/.test(s) && age>3*DAY)return 'expired';
  if(at && ((row.kind==='promise'&&age>30*DAY)||(/正在使用|目前用|当前设备|已部署|开发中/.test(s)&&age>60*DAY)||(['like','dislike'].includes(row.kind)&&age>180*DAY)))return 'aging';
  return 'current';
}
function activeRows(db,owner){
  return db.prepare("SELECT * FROM fact WHERE owner_id=? AND claim_status='active' ORDER BY updated_at DESC").all(owner);
}
function disputes(db,owner){
  if(!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='memory_review_v1'").get())return new Set();
  return new Set(db.prepare("SELECT fact_id FROM memory_review_v1 v WHERE owner=? AND state='pending' AND cause='dispute' AND EXISTS (SELECT 1 FROM fact WHERE id=v.fact_id AND claim_revision=v.rev AND claim_status='active')").all(owner).map(r=>r.fact_id));
}
export function usableFacts(rows,db,owner,now=Date.now(),{preserveOrder=true}={}){
  const blocked=new Set();
  for(const oid of new Set(rows.map(r=>r.ownerId||r.owner_id||owner)))for(const id of disputes(db,oid))blocked.add(id);
  const out=rows.filter(r=>!blocked.has(r.id)&&!inferred.has(r.source)&&verifiedCurrentFact(db,r,now)&&!['expired','aging'].includes(validity(r,now)));
  return preserveOrder?out:out.sort((a,b)=>rank(b)-rank(a));
}
function rank(r){return Number(trusted.has(r.source))*4+Number((r.claimRevision||r.claim_revision)>1)*2+Number(r.source==='auto');}
export function currentGuard(db,owner,query='',now=Date.now()){
  const blocked=disputes(db,owner);
  const old=[...listInvalidatedClaimTexts(db,owner)];
  const pin=[];
  for(const r of activeRows(db,owner)){
    const disputed=blocked.has(r.id),expired=['expired','aging'].includes(validity(r,now)),verified=verifiedCurrentFact(db,r,now);
    if(disputed||expired||inferred.has(r.source)||!verified){
      // No unscoped old-value strings: a matching word elsewhere cannot invalidate any other fact.
      if(disputed||query.includes(r.label))pin.push({score:3,text:privateLabel(r)+(expired?'已过时':'待核验')+'，不沿用未经确认值'});
    }else if(r.claim_revision>1&&r.privacy!=='secret'){
      pin.push({score:query.includes(r.label)?5:1,text:r.label+'＝'+r.text});
    }
  }
  const lines=pin.sort((a,b)=>b.score-a.score).slice(0,4).map(x=>x.text);
  return {old,notice:old.length||lines.length?'【现行记忆，优先于旧对话及推断】'+lines.join('；')+'。不确定时请询问，不恢复已撤销的旧说法。':''};
}
function sourceInput(db,opts){
  const {owner,text,requestId='',roleKey='',speakerId='',messageAt=0,conversationKey='',sessionKey='',sourceExcerpt='',cacheMsgId=0,eventType='owner_direct',now=Date.now()}=opts;
  return {db,ownerId:owner,kind:'note',actor:'owner',requestId,roleKey,speakerId,messageAt,conversationKey,sessionKey,sourceExcerpt:sourceExcerpt||text,evidenceText:sourceExcerpt||text,cacheMsgId,eventType,now};
}
export function detectCorrection(db,opts){
  const {owner,text,requestId='',roleKey='',now=Date.now()}=opts;
  const provenance=sourceInput(db,opts);
  if(!validateDirectSource(provenance).ok)return null;
  const s=String(text||'').normalize('NFKC').trim().replace(/[。！!]+$/,'');
  if(!owner||!s||s.length>200||/[\n?？“”「」"<>]|假如|比如|假设|举例|他说|她说|转发|如果|是不是|能不能|不要改|别改|不要记|可能|也许|不确定|好像|开玩笑/.test(s))return null;
  const direct=s.match(/^(?:(?:不对|你记错了|我之前说错了|更正|纠正一下)[,，:： ]*)?(?:把|将)?([^，,。]{2,80}?)(?:改成|改为|更正为|纠正为)([^,，。]{1,100})$/)
    ||s.match(/^(?:(?:不对|你记错了)[,， ]*)?不是(.{2,80}?)[,， ]*而?是([^,，。]{1,100})$/);
  const namedNot=s.match(/^(?:我的|我)?([^，,。]{2,40}?)不是(.{1,80}?)[,， ]*而?是([^,，。]{1,100})$/);
  const named=s.match(/^(?:更正|纠正一下|你记错了|不对)[,，:： ]*(?:我的)?([^是:：]{2,24})[是:：](.{1,100})$/);
  const cancel=s.match(/^(?:取消|撤销)(.{2,100})$/);
  const deny=s.match(/^(?:你记错了|我没说过|这不对|不对)[,，:： ]*(.*)$/);
  if(!direct&&!namedNot&&!named&&!cancel&&!deny)return null;
  const needle=normalizeClaimText((direct||namedNot||named||cancel||deny)[1]).replace(/^我的?/,'');
  const rows=activeRows(db,owner);
  const exact=rows.filter(r=>needle && (normalizeClaimText(r.text)===needle||normalizeClaimText(r.label)===needle));
  const partial=rows.filter(r=>needle && (needle.includes(normalizeClaimText(r.label))||needle.includes(normalizeClaimText(r.text))));
  const proposal=(namedNot?namedNot[3]:(direct||named)?.[2])?.trim()||'';
  const row=exact.length===1?exact[0]:null;
  if(!row||(!proposal&&!cancel)||namedNot&&normalizeClaimText(row.text)!==normalizeClaimText(namedNot[2])||row.privacy==='secret'||/^(记录|其它|其他|备注)$/.test(needle)){
    if(!needle)return {code:'ambiguous'};
    if(!direct&&!namedNot&&!named&&!cancel&&!exact.length&&!partial.length)return null;
    const target=exact.length===1?row:!exact.length&&partial.length===1?partial[0]:null;
    return queue(db,owner,(target?.privacy==='secret'?null:target)||{label:'需要指明更正对象',kind:'note'},target?.privacy==='secret'?'':s,exact.length===1&&target&&target.privacy!=='secret'?'dispute':'ambiguous','owner',now);
  }
  const value=proposal;
  if(/改成|改为|更正为|取消|撤销|还是|或者/.test(value))return {code:'ambiguous'};
  if(!cancel&&normalizeClaimText(row.text)===normalizeClaimText(value))return {ok:true,unchanged:true};
  const req={...provenance,kind:row.kind,label:row.label,privacy:row.privacy,weight:row.weight,targetId:row.id,
    text:value,relation:cancel?'cancelled':'corrected',source:'owner_correction',actor:'owner',requireEvidence:true,
    idempotencyKey:'direct:'+hash(JSON.stringify([roleKey,owner,requestId,s]))};
  return saveClaim(req);
}

// Opt-in explicit durable note grammar; ordinary casual/inferred talk never writes here.
export function detectContinuityDirective(db,opts){
  const {owner,text,requestId='',roleKey='',now=Date.now()}=opts;
  const provenance=sourceInput(db,opts);
  if(!validateDirectSource(provenance).ok)return null;
  const s=String(text||'').trim();
  if(!owner||!requestId||s.length>190||/[?？\n“”「」]|假如|假设|如果|不要记|举例|例如|转发|转述|不确定|可能|也许/.test(s))return null;
  const m=s.match(/^记住[：:\s]*(决定|待办)[：:]([^=＝：:\n]{1,18})[=＝：:]([^\n]{2,130})$/);
  const done=s.match(/^已完成待办[：:]([^，。\n]{1,18})[。]?$/);
  if(!m&&!done)return null;
  const label=m?m[1]+':'+m[2].trim():'待办:'+done[1].trim();
  const old=db.prepare("SELECT * FROM fact WHERE owner_id=? AND kind='note' AND label=? AND claim_status='active'").get(owner,label);
  if(done&&!old)return null;
  const relation=done?'cancelled':'new';
  if(m&&old&&normalizeClaimText(old.text)!==normalizeClaimText(m[3].trim()))return queue(db,owner,old,m[3].trim(),'dispute','owner',now);
  return saveClaim({...provenance,kind:'note',label,text:m?m[3].trim():'',targetId:done?old.id:0,relation,privacy:old?.privacy||'private',weight:5,source:done?'owner_correction':'owner_claim',actor:'owner',requireEvidence:true,idempotencyKey:'continuity:'+hash(JSON.stringify([roleKey,owner,requestId,s]))});
}

export function health(db,now=Date.now()){
  const rows=db.prepare('SELECT * FROM fact ORDER BY updated_at DESC').all();
  const pending=db.prepare("SELECT * FROM memory_review_v1 WHERE state='pending' ORDER BY created DESC").all()
    .filter(x=>!x.fact_id||rows.some(r=>r.id===x.fact_id&&r.claim_revision===x.rev&&r.claim_status==='active'));
  const history=db.prepare("SELECT created_at AS at,relation,to_claim_id AS id FROM memory_claim_correction ORDER BY id DESC LIMIT 100").all();
  const counts={pending:pending.length,active:0,retired:db.prepare("SELECT count(*) n FROM memory_claim_revision WHERE status IN ('superseded','cancelled')").get().n,
    conflicts:pending.filter(r=>r.cause==='dispute').length,aging:0,inferred:0,unverified:0,corrections:db.prepare("SELECT count(*) n FROM memory_claim_correction WHERE relation IN ('corrected','rectified','cancelled')").get().n};
  const sources={};
  const items=rows.filter(r=>r.claim_status==='active').map(r=>{
    const v=validity(r,now);
    const verified=verifiedCurrentFact(db,r,now);
    const status=pending.some(p=>p.fact_id===r.id&&p.cause==='dispute')?'dispute':inferred.has(r.source)?'inference':!verified?'unverified':v;
    if(status==='expired'||status==='aging')counts.aging++;
    else if(status==='inference')counts.inferred++;
    else if(status==='unverified')counts.unverified++;
    else if(status!=='dispute')counts.active++;
    const src=!verified?(inferred.has(r.source)?'模型推断':'未核验来源'):['manual','panel','reviewed'].includes(r.source)?'面板人工确认':r.source==='auto'?'本人消息提取':'本人原话确认';
    sources[src]=(sources[src]||0)+1;
    return {id:r.id,at:r.updated_at,rev:r.claim_revision,label:privateLabel(r),text:r.privacy==='secret'?'':r.text,status,src,owner:r.owner_id,secret:r.privacy==='secret'};
  });
  return {ok:true,counts,items,sources,pending:pending.slice(0,100).map(r=>({id:r.id,owner:r.owner,created:r.created,source:r.source,label:r.label,text:r.suggestion,cause:r.cause,factId:r.fact_id})),history};
}
export function resolveReview(db,b,provenance={}){
  const p=b.reviewId?db.prepare("SELECT * FROM memory_review_v1 WHERE id=? AND state='pending'").get(+b.reviewId):null;
  const r=b.id?db.prepare("SELECT * FROM fact WHERE id=? AND claim_status='active'").get(+b.id):null;
  if((b.reviewId&&!p)||(b.id&&(!r||r.claim_revision!==b.rev))||(p&&p.fact_id&&(!r||p.fact_id!==r.id||p.rev!==r.claim_revision)))return {ok:false,message:'记录已变化，请刷新'};
  if(!r&&!p)return {ok:false,message:'找不到记录'};
  if(b.action==='dismiss'&&p){db.prepare("UPDATE memory_review_v1 SET state='dismissed',resolved=? WHERE id=?").run(Date.now(),p.id);return {ok:true};}
  if(!['replace','cancel'].includes(b.action)||(!r&&b.action==='cancel')||r?.privacy==='secret'||(p&&!p.fact_id&&r)||(!r&&p.cause!=='inference'))return {ok:false,message:'请在原事实中核实后操作'};
  const text=String(b.text||'').trim();
  if(b.action==='replace'&&(!text||text.length>200))return {ok:false,message:'有效值应为 1–200 字'};
  const result=saveClaim({...provenance,db,ownerId:r?.owner_id||p.owner,kind:r?.kind||p.kind,label:r?.label||p.label,targetId:r?.id,
    relation:!r?'new':b.action==='cancel'?'cancelled':'corrected',text,source:'reviewed',privacy:r?.privacy||'private',weight:r?.weight||3,
    actor:'panel',requireEvidence:true,idempotencyKey:'panel:'+hash(JSON.stringify([provenance.requestId,r?.id,r?.claim_revision,p?.id,b.action,text]))});
  if(result.ok&&r&&b.action==='replace')db.prepare("UPDATE fact SET source='reviewed',updated_at=? WHERE id=?").run(Date.now(),r.id);
  if(result.ok&&p)db.prepare("UPDATE memory_review_v1 SET state='resolved',resolved=? WHERE id=?").run(Date.now(),p.id);
  return result;
}
