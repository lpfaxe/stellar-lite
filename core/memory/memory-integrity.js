// A fact is usable only when its current version is backed by exact original speaker evidence.
// This module intentionally never uses embedding/model summaries to establish evidence.
import {createHash} from 'node:crypto';
import {extractFacts,isDirectAssertionText,validCalendarDates} from './memory-facts.js';
const hash=s=>createHash('sha256').update(s).digest('hex');
const normalize=s=>String(s??'').normalize('NFKC').trim().toLowerCase().replace(/\s+/g,' ').replace(/[。.!！?？;；,，、]+$/g,'').trim();
const clean=s=>String(s??'').trim();
const token=(s,max=160)=>typeof s==='string'&&s.length>0&&s.length<=max&&!/[\u0000-\u0020\u007f]/u.test(s);
const bad=(code,message='事实必须来自同一主体的完整真实原话；未核验内容不得生效。')=>({ok:false,code,message});
const roleOk=s=>/^[a-zA-Z0-9_-]{1,80}$/.test(String(s||''));
const emptyAttachments=raw=>{try{return Array.isArray(JSON.parse(raw||'[]'))&&JSON.parse(raw||'[]').length===0;}catch{return false;}};
function canonical(entry){
  const requestId=clean(entry.requestId??entry.messageId),speakerId=clean(entry.speakerId),roleKey=clean(entry.roleKey||entry.sourceRole),conversationKey=clean(entry.conversationKey),messageAt=Number(entry.messageAt),ownerId=clean(entry.ownerId||entry.owner_id),sessionKey=clean(entry.sessionKey||entry.conversationKey),eventType=clean(entry.eventType);
  return {requestId,speakerId,roleKey,conversationKey,messageAt,ownerId,sessionKey,eventType,cacheMsgId:Number(entry.cacheMsgId)||0};
}
function timeOk(at,now=Date.now()){return Number.isSafeInteger(at)&&at>0&&at<=now+60000;}
function metaOk(b,now){return token(b.requestId)&&token(b.speakerId,80)&&token(b.ownerId,80)&&roleOk(b.roleKey)&&token(b.conversationKey)&&token(b.sessionKey)&&timeOk(b.messageAt,now);}
function scopeOk(b){
  return b.ownerId===b.speakerId&&((b.conversationKey==='private:'+b.speakerId&&['owner_direct','qq:private-message','console:chat','chat'].includes(b.eventType))||
    (/^group:[^\s:]+$/.test(b.conversationKey)&&['qq:group-message','qq:message','qq:private-message','owner_direct'].includes(b.eventType)));
}
function evidenceHash(b,text){return hash(JSON.stringify([b.roleKey,b.conversationKey,b.requestId,b.speakerId,b.messageAt,b.eventType,text]));}
function exactSourceRow(db,b,source){
  if(!db||typeof db.prepare!=='function')return null;
  const args=[b.requestId,b.roleKey,b.speakerId,b.conversationKey,b.messageAt];
  let rows=[];
  try{rows=db.prepare("SELECT id AS cache_id,role,fact_text,attachment_ids FROM cache_msg WHERE source_message_id=? AND source_role=? AND speaker_id=? AND conversation_key=? AND at=? AND role='user'").all(...args);}catch{return null;}
  if(!rows.length)try{rows=db.prepare("SELECT m.source_cache_id AS cache_id,m.role,m.fact_text,m.attachment_ids FROM topic_msg m JOIN topic t ON t.id=m.topic_id WHERE m.source_message_id=? AND m.source_role=? AND m.speaker_id=? AND t.conversation_key=? AND m.at=? AND m.role='user'").all(...args);}catch{return null;}
  if(!rows.length||rows.some(r=>r.role!=='user'||!emptyAttachments(r.attachment_ids)||clean(r.fact_text)!==source))return null;
  const matching=rows.filter(r=>!b.cacheMsgId||Number(r.cache_id)===b.cacheMsgId);
  if(!matching.length)return null;
  return {cacheMsgId:Number(matching[0].cache_id)||0};
}
const escape=s=>String(s).replace(/[.*+?^$(){}|[\]\\]/g,'\\$&');
const stripMy=s=>s.replace(/^我的?/,'').trim();
const statements=s=>[normalize(s),...String(s).split(/[，,。；;！!]+/).map(normalize).filter(Boolean)];
function sameFact(source,kind,label,value){
  return extractFacts(source).some(f=>f.kind===kind&&normalize(f.label)===normalize(label)&&normalize(f.text)===normalize(value));
}
function explicitNote(source,label,value){
  const n=normalize(source),l=normalize(label),v=normalize(value);
  if(!l||!v||/^(记录|其它|其他|备注)$/.test(l))return false;
  const durable=n.match(/^记住[:\s]*(决定|待办)[:]\s*([^=:\n]{1,18})[=:](.+)$/);
  if(durable&&l===durable[1]+':'+durable[2].trim())return normalize(durable[3])===v;
  for(const statement of statements(n)){
    const prefix=new RegExp('^(?:记住[:\\s]*)?(?:我的|我)?'+escape(l)+'\\s*(?:是|为|等于|=|:| +)\\s*(.+)$');
    const p=prefix.exec(statement);
    if(p&&normalize(p[1])===v)return true;
    if(p&&normalize(statement)===v&&p[1])return true;
    const neg=new RegExp('^(?:我的|我)?'+escape(l)+'\\s*((?:不是|并非|没有|不等于).+)$').exec(statement);
    if(neg&&normalize(neg[1])===v)return true;
  }
  return false;
}
function correctionEvidence(source,target,value,relation){
  if(!target)return false;
  const n=normalize(source),label=normalize(target.label),old=normalize(target.text),v=normalize(value);
  const refers=s=>{const t=stripMy(normalize(s));return t===label||t===old||normalize(s)===label||normalize(s)===old;};
  if(relation==='cancelled'){
    const c=n.match(/^(?:取消|撤销)\s*(.+)$/);
    const done=n.match(/^已完成待办[:]\s*(.+)$/);
    return Boolean(c&&refers(c[1])||done&&label==='待办:'+normalize(done[1]));
  }
  const change=n.match(/^(?:(?:不对|你记错了|我之前说错了|更正|纠正一下)[,:\s]*)?(?:把|将)?(.{1,100}?)(?:改成|改为|更正为|纠正为)(.{1,200})$/);
  if(change&&refers(change[1])&&normalize(change[2])===v)return true;
  const not=n.match(/^(?:(?:不对|你记错了)[,:\s]*)?(.*?)不是(.{1,100}?)[,， ]*而?是(.{1,160})$/);
  if(not&&(!not[1].trim()||refers(not[1]))&&normalize(not[2])===old&&normalize(not[3])===v)return true;
  const named=n.match(/^(?:更正|纠正一下|你记错了|不对)[,:\s]*(?:我的)?(.{1,60}?)(?:是|:)(.+)$/);
  if(named&&refers(named[1])&&normalize(named[2])===v)return true;
  return false;
}
function assertion(source,entry,target){
  const relation=String(entry.relation||'new').toLowerCase(),kind=target&&!['new','supplemented'].includes(relation)?target.kind:entry.kind,label=target&&!['new','supplemented'].includes(relation)?target.label:entry.label,value=entry.text;
  if(relation==='cancelled')return correctionEvidence(source,target,value,relation);
  if(['corrected','rectified'].includes(relation)&&correctionEvidence(source,target,value,relation))return true;
  // The new value itself must be supported for reaffirm/new or automatic directly observed replacement.
  return sameFact(source,kind,label,value)||(kind==='note'||kind==='identity'||kind==='promise'||kind==='anniversary')&&explicitNote(source,label,value);
}
export function validateDirectSource(entry={}){
  const b=canonical(entry),now=Number(entry.now)||Date.now(),source=clean(entry.sourceExcerpt);
  if(!metaOk(b,now)||!source||source.length>600)return bad('evidence_required');
  if(!validCalendarDates(source)||!scopeOk(b)||!isDirectAssertionText(source))return bad('untrusted_source');
  const row=exactSourceRow(entry.db,b,source);if(!row)return bad('source_message_not_verified');
  return {ok:true,verified:true,...b,cacheMsgId:row.cacheMsgId,sourceExcerpt:source,sourceHash:evidenceHash(b,source)};
}
export function validateClaimEvidence(entry={},target=null){
  const b=canonical(entry),now=Number(entry.now)||Date.now(),source=clean(entry.sourceExcerpt),evidence=clean(entry.evidenceText||entry.evidence);
  if(!metaOk(b,now)||!source||source.length>600||!evidence)return bad('evidence_required');
  if(!validCalendarDates(source))return bad('invalid_date');
  if(b.eventType==='panel:confirm'){
    // Authenticated deliberate editing is not a claim that the subject spoke in chat.
    if(entry.panelConfirmed!==true||!['manual','panel'].includes(entry.actor)||!b.requestId.startsWith('panel:')||b.conversationKey!=='panel:'+b.roleKey||b.sessionKey!==b.conversationKey||source!==evidence||/假如|假设|如果|转述|据说|听说|不确定|可能|例如|举例/.test(source)||(['new','corrected','rectified','supplemented','reaffirmed'].includes(entry.relation)&&normalize(source)!==normalize(entry.text)))return bad('invalid_panel_provenance');
    return {ok:true,verified:true,...b,sourceExcerpt:source,sourceHash:evidenceHash(b,source)};
  }
  const direct=validateDirectSource(entry);if(!direct.ok)return direct;
  // Evidence is the complete source or a whole assertive clause, never a bare value sliced from negation.
  if(!statements(source).includes(normalize(evidence)))return bad('evidence_not_complete');
  if(!assertion(source,entry,target)||normalize(source)!==normalize(evidence)&&!assertion(evidence,entry,target))return bad('unsupported_value');
  return direct;
}
export function verifiedCurrentFact(db,row,now=Date.now()){
  const id=Number(row?.id),revision=Number(row?.claim_revision??row?.claimRevision),ownerId=clean(row?.owner_id??row?.ownerId);
  if(!id||!revision||!ownerId||String(row.claim_status??row.claimStatus??'active')!=='active')return false;
  try{
    const e=db.prepare("SELECT r.value_norm,r.value_text,r.status,r.actor,e.owner_id,e.message_excerpt,e.message_hash,e.event_type,e.conversation_key,e.session_key,e.source_message_id,e.speaker_id,e.message_at,e.source_role,e.cache_msg_id FROM memory_claim_revision r JOIN memory_claim_evidence e ON e.id=r.evidence_id WHERE r.claim_id=? AND r.revision_no=? AND r.owner_id=? AND r.status='active'").get(id,revision,ownerId);
    if(!e||e.owner_id!==ownerId||normalize(e.value_text)!==normalize(row.text)||e.value_norm!==normalize(row.text))return false;
    const b=canonical({ownerId,speakerId:e.speaker_id,roleKey:e.source_role,requestId:e.source_message_id,messageAt:e.message_at,conversationKey:e.conversation_key,sessionKey:e.session_key,eventType:e.event_type,cacheMsgId:e.cache_msg_id});
    if(!metaOk(b,now)||!e.message_excerpt||!validCalendarDates(e.message_excerpt))return false;
    if(b.eventType==='panel:confirm'){if(!b.requestId.startsWith('panel:')||b.conversationKey!=='panel:'+b.roleKey||b.sessionKey!==b.conversationKey||!['manual','panel'].includes(e.actor))return false;}
    else if(!scopeOk(b)||!isDirectAssertionText(e.message_excerpt))return false;
    // An actually verified source snapshot survives ordinary compression, not guessed legacy rows.
    return e.message_hash===evidenceHash(b,e.message_excerpt);
  }catch{return false;}
}
