// Single visibility/heat policy for ordinary memory reads and explicit historical evidence.
// No private data may be made public merely by storing a derived summary.
const DAY=86400000;
export const HOT_DAYS=30;
export function hotTopic(row,now=Date.now()){
  return !!row && !Number(row.suppressed) && row.life_state!=='superseded' &&
    ((row.activity_state==='open' && Number(row.importance)>=50) ||
     (row.life_state!=='cold' && row.activity_state!=='closed' && Number(row.ended_at||0)>=Number(now)-HOT_DAYS*DAY));
}
export function hotScene(row,now=Date.now()){
  return !!row && !Number(row.suppressed) && row.life_state!=='superseded' && row.status!=='merged' &&
    ((row.activity_state==='open' && Number(row.importance)>=50) ||
     (row.life_state!=='cold' && row.activity_state!=='closed' && Number(row.forget_level||0)<4 &&
      Number(row.updated_at||row.created_at||0)>=Number(now)-HOT_DAYS*DAY));
}
export function hotTopicSql(alias='t'){
  return "(COALESCE("+alias+".suppressed,0)=0 AND "+alias+".life_state<>'superseded' AND (("+alias+".activity_state='open' AND "+alias+".importance>=50) OR ("+alias+".life_state<>'cold' AND "+alias+".activity_state<>'closed' AND "+alias+".ended_at>=?)))";
}
export function hotSceneSql(alias='s'){
  return "(COALESCE("+alias+".suppressed,0)=0 AND "+alias+".life_state<>'superseded' AND "+alias+".status<>'merged' AND (("+alias+".activity_state='open' AND "+alias+".importance>=50) OR ("+alias+".life_state<>'cold' AND "+alias+".activity_state<>'closed' AND "+alias+".forget_level<4 AND "+alias+".updated_at>=?)))";
}
export function cutoff(now=Date.now()){return Number(now)-HOT_DAYS*DAY;}
export function topicVisible(db,row,{ownerId='',conversationKey='',solo=false}={}){
  if(!row)return false;
  const ck=String(row.conversation_key||'');
  const who=String(ownerId||'');
  if(!who)return ck==='self'||String(row.owner_id)==='self';
  if(ck.startsWith('private:'))return ck==='private:'+who;
  if(ck.startsWith('group:')){
    if(ck===conversationKey||row.owner_id===who)return true;
    if(!solo||!/^\d{5,12}$/.test(who))return false;
    return Boolean(db.prepare("SELECT 1 FROM topic_participant p WHERE p.topic_id=? AND p.role='user' AND p.qq=?").get(row.id,who));
  }
  return String(row.owner_id||'')===who;
}
export function sceneVisible(db,row,{ownerId='',conversationKey='',allowArchive=false,now=Date.now()}={}){
  if(!row)return false;
  row=db.prepare('SELECT * FROM memory_scene WHERE id=?').get(String(row.id))||null;if(!row)return false;
  const sub=row.subject_id?db.prepare('SELECT kind,external_id FROM memory_subject WHERE id=?').get(row.subject_id):null;
  const linked=db.prepare('SELECT t.* FROM memory_topic_scene l JOIN topic t ON t.id=l.topic_id WHERE l.scene_id=?').all(row.id);
  const count=Number(db.prepare('SELECT COUNT(*) n FROM memory_topic_scene WHERE scene_id=?').get(row.id).n);
  if(!allowArchive&&(count!==linked.length||linked.some(t=>!hotTopic(t,now))||(!linked.length&&row.source==='dream')))return false;
  if(row.privacy==='normal'){
    // A legacy public scene carrying a private conversation must not expose even the generated synopsis.
    if(linked.some(t=>!topicVisible(db,t,{ownerId,conversationKey,solo:true})))return false;
    return true;
  }
  return !!sub && sub.kind==='user' && String(sub.external_id)===String(ownerId) && (!conversationKey||conversationKey==='private:'+ownerId);
}
export function explicitArchiveRequest(text=''){
 const q=String(text).trim();
 return !!q && !/^(?:转发|引用|听说|据说|假设|假如|如果|举例|比如)[:：,，\s]?/.test(q) && !/(?:不要|别|无需|不用|不必)(?:再)?(?:调取|查|检索|翻|回顾|回忆|读|找)/.test(q) &&
   (/(?:还记得|记不记得|你记得|以前聊|当时说|那时候说|上次说|聊过什么|说过什么|原话|更正链|历史记忆)/.test(q)||
    (/(?:回顾|查证|回忆|翻(?:出|看|一下|找)|调取|检索|查(?:看|找|一下|到)|找(?:出|一下|找))/.test(q)&&/(?:聊天|记忆|历史|之前|以前|过去|旧档|旧话题|原文|原话|收件箱|聊过|说过|天前|月前|上个月|上周|\d{4}[-年]|\d+月|月份|[一二三四五六七八九十]+月)/.test(q)));
}
export function zonedDay(ms=Date.now(),zone=Intl.DateTimeFormat().resolvedOptions().timeZone){
  const parts=new Intl.DateTimeFormat('en-CA',{timeZone:zone,year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(new Date(ms));
  const val=k=>parts.find(x=>x.type===k)?.value;
  return val('year')+'-'+val('month')+'-'+val('day');
}
export function validDay(day){
  const s=String(day);if(!/^\d{4}-\d{2}-\d{2}$/.test(s))return false;
  const date=new Date(s+'T00:00:00Z');return Number.isFinite(date.getTime())&&date.toISOString().slice(0,10)===s;
}
export function addDaysIso(day,n){return new Date(Date.parse(day+'T00:00:00Z')+n*DAY).toISOString().slice(0,10);}
export function midnight(day,zone){
  if(!validDay(day))throw Error('invalid date');
  let ms=Date.parse(day+'T00:00:00Z');
  const fmt=new Intl.DateTimeFormat('en-CA',{timeZone:zone,year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23'});
  for(let i=0;i<3;i++){
    const p=Object.fromEntries(fmt.formatToParts(new Date(ms)).map(x=>[x.type,x.value]));
    const represented=Date.UTC(+p.year,+p.month-1,+p.day,+p.hour,+p.minute,+p.second);
    ms+=Date.parse(day+'T00:00:00Z')-represented;
  }
  return ms;
}
export function archiveBounds(from,to,timezone=Intl.DateTimeFormat().resolvedOptions().timeZone){
  if(!validDay(from)||!validDay(to)||from>to)throw Error('日期必须是有效 YYYY-MM-DD 且开始不晚于结束');
  return {start:midnight(from,timezone),end:midnight(addDaysIso(to,1),timezone)};
}
// All old original chat events can be read by explicit request without warming or rewriting them.
// topic_msg aliases cache by a stable link; legacy unmatched rows remain marked as legacy/unverified.
export function archiveSearch(db,{ownerId='',conversationKey='',from,to,timezone,query='',limit=20,cursor=''}={}){
  let bounds;try{bounds=archiveBounds(from,to,timezone);}catch(e){return {ok:false,code:'invalid_date',message:e.message};}
  let after={at:-1,kind:'',id:0};
  if(cursor)try{after=JSON.parse(Buffer.from(String(cursor),'base64url').toString('utf8'));if(!Number.isFinite(after.at)||!Number.isFinite(after.id)||!['topic','cache'].includes(after.kind))throw Error('cursor');}catch{return {ok:false,code:'invalid_cursor'};}
  const n=Math.max(1,Math.min(20,Math.floor(Number(limit)||12)));
  const q=String(query||'').trim().slice(0,120);
  const ownCk=conversationKey.startsWith('group:')?conversationKey:'private:'+ownerId;
  if(!ownerId||!ownCk)return {ok:false,code:'forbidden'};
  const rows=db.prepare("WITH records AS ("+
    "SELECT m.id AS rid,'topic' AS kind,m.topic_id AS topicId,m.seq,m.text,m.at,m.speaker_id,m.role,m.source_message_id,m.source_role,t.conversation_key FROM topic_msg m JOIN topic t ON t.id=m.topic_id WHERE t.conversation_key=? AND m.at>=? AND m.at<? "+
    "UNION ALL SELECT c.id,'cache','',0,c.text,c.at,c.speaker_id,c.role,c.source_message_id,c.source_role,c.conversation_key FROM cache_msg c WHERE c.conversation_key=? AND c.at>=? AND c.at<? AND NOT EXISTS(SELECT 1 FROM topic_msg m JOIN topic t ON t.id=m.topic_id WHERE t.conversation_key=c.conversation_key AND (m.source_cache_id=c.id OR (c.source_message_id<>'' AND m.source_message_id=c.source_message_id AND m.role=c.role AND m.speaker_id=c.speaker_id AND m.source_role=c.source_role) OR (c.source_message_id='' AND m.source_cache_id=0 AND m.at=c.at AND m.speaker_id=c.speaker_id AND m.role=c.role AND m.text=c.text)))) "+
    "SELECT * FROM records WHERE (at>? OR (at=? AND (kind>? OR (kind=? AND rid>?)))) AND (?='' OR instr(lower(text),lower(?))>0) ORDER BY at,kind,rid LIMIT ?"
   ).all(ownCk,bounds.start,bounds.end,ownCk,bounds.start,bounds.end,after.at,after.at,after.kind,after.kind,after.id,q,q,n+1);
  const items=rows.slice(0,n).map(r=>({topicId:r.topicId||null,recordId:r.rid,recordKind:r.kind,source:'原存时间线',messageId:r.source_message_id||null,sequence:r.seq||null,at:r.at,speakerId:r.speaker_id,role:r.role,text:r.text,legacyUnlinked:!r.source_message_id}));
  // Return a bounded matching excerpt as well as exact source coordinates. Full historic text
  // may be requested by same authenticated route, with a continuation cursor; never hide clipping.
  const excerptCap=Math.max(200,Math.min(1000,Math.floor(5000/n)));for(const item of items){if(item.text.length>excerptCap){const pos=q?item.text.toLowerCase().indexOf(q.toLowerCase()):0;const fromOffset=Math.max(0,pos-Math.floor(excerptCap/3));item.totalChars=item.text.length;item.offset=fromOffset;item.text=item.text.slice(fromOffset,fromOffset+excerptCap);item.truncated=true;}}
  const last=rows[n-1];return {ok:true,items,from,to,timezone:timezone||Intl.DateTimeFormat().resolvedOptions().timeZone,
    nextCursor:rows.length>n?Buffer.from(JSON.stringify({at:last.at,kind:last.kind,id:last.rid})).toString('base64url'):null,
    note:'仅返回有权限的现存原文；旧版从未保存或仅保留摘要的记录可能缺失，不能推断不存在。历史说法不代表当前事实。'};
}

export function archiveReadMessage(db,{ownerId='',conversationKey='',recordId,recordKind='',offset=0,maxChars=2400}={}){
 const ck=conversationKey.startsWith('group:')?conversationKey:'private:'+ownerId;
 const id=Number(recordId);if(!ownerId||!Number.isInteger(id)||id<1)return {ok:false,code:'invalid_record'};
 const row=recordKind==='topic'?db.prepare('SELECT m.*,t.conversation_key FROM topic_msg m JOIN topic t ON t.id=m.topic_id WHERE m.id=? AND t.conversation_key=?').get(id,ck):recordKind==='cache'?db.prepare('SELECT * FROM cache_msg WHERE id=? AND conversation_key=?').get(id,ck):null;
 if(!row)return {ok:false,code:'not_found'};
 const text=String(row.text||''),i=Math.max(0,Math.floor(Number(offset)||0)),n=Math.max(200,Math.min(4000,Math.floor(Number(maxChars)||2400)));
 return {ok:true,recordId:id,recordKind,topicId:row.topic_id||null,sourceMessageId:row.source_message_id||null,at:row.at,speakerId:row.speaker_id,role:row.role,text:text.slice(i,i+n),offset:i,totalChars:text.length,nextOffset:i+n<text.length?i+n:null,note:'历史原文，不是现行事实；未增加活跃度'};
}

// View only: keep the stored bytes untouched. Timestamp the entire user turn, including its
// paired assistant and tool messages; archive-request results cannot silently replay later.
export function hotSessionView(state={},now=Date.now()){
 const floor=cutoff(now),list=Array.isArray(state.messages)?state.messages:[];
 let enabled=false;
 const messages=[];
 for(const m of list){
   if(m?.role==='user'&&Number(m.at)>0){enabled=Number(m.at)>=floor&&Number(m.at)<=now+60000&&m.historyScope!=='archive';}
   if(enabled)messages.push(m);
 }
 const summaryFromAt=Number(state.summaryFromAt)||0;
 return {...state,messages,summary:summaryFromAt>=floor&&summaryFromAt<=now+60000?String(state.summary||''):'',summaryFromAt};
}

export function pageVisible(db,page,{ownerId='',conversationKey='',allowArchive=false,now=Date.now()}={}){
 if(!page||(!allowArchive&&Number(page.updated_at)<cutoff(now)))return false;
 if(page.privacy!=='normal'&&!db.prepare("SELECT 1 FROM memory_subject WHERE id=? AND kind='user' AND external_id=?").get(String(page.subject_id),String(ownerId)))return false;
 let sources;try{sources=Array.isArray(page.sources)?page.sources:JSON.parse(page.sources||'[]');}catch{return false;}
 if(!Array.isArray(sources))return false;
 for(const id of sources){if(!String(id).startsWith('tp_'))continue;const t=db.prepare('SELECT * FROM topic WHERE id=?').get(id);if(!t||!topicVisible(db,t,{ownerId,conversationKey,solo:true})||(!allowArchive&&!hotTopic(t,now)))return false;}
 return true;
}

export function archiveZone(db,{source,from,to,timezone,query='',limit=12,cursor=''}={}){
 if(!['bili','qzone'].includes(source))return {ok:false,code:'invalid_source'};
 try{archiveBounds(from,to,timezone);}catch(e){return {ok:false,code:'invalid_date'};}
 const n=Math.max(1,Math.min(20,Math.floor(Number(limit)||12))),q=String(query||'').slice(0,120);
 let after=0;if(cursor){try{after=Number(Buffer.from(String(cursor),'base64url').toString());if(!Number.isSafeInteger(after)||after<1)throw Error('cursor');}catch{return {ok:false,code:'invalid_cursor'};}}
 const rows=db.prepare("SELECT id,zone,day_key,at,text,source FROM zone_note WHERE zone=? AND day_key>=? AND day_key<=? AND id>? AND (?='' OR instr(lower(text),lower(?))>0) ORDER BY id LIMIT ?").all(source,from,to,after,q,q,n+1);
 return {ok:true,items:rows.slice(0,n).map(r=>({...r,sourceType:'原存见闻摘要',isRawMedia:false})),from,to,nextCursor:rows.length>n?Buffer.from(String(rows[n-1].id)).toString('base64url'):null,note:'历史见闻摘要，不是视频/网页的完整原件；不自动增加活跃度。'};
}
