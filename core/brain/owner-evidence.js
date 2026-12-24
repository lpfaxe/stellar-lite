// A host-only capability. Model output or a quoted QQ payload can never synthesize it.
const issued = new WeakSet();
function scopedRole(cfg) { return String(cfg?.characterId || '').trim(); }
export function directRawText(raw) {
  if (typeof raw === 'string') return /\[CQ:|^\s*[<{]/i.test(raw) ? '' : raw.trim();
  if (!Array.isArray(raw) || !raw.length || raw.some(s=>s?.type!=='text')) return '';
  return raw.map(s=>String(s.data?.text ?? '')).join('').trim();
}
export function bindOwnerEvidence(cfg, msg, receivedAt=Date.now()) {
  const owner = String(cfg?.ownerQQ || '').trim(), roleKey=scopedRole(cfg);
  const messageId = String(msg?.messageId || '').trim(), text=String(msg?.ownerRawText || '').trim();
  const messageAt=Number(receivedAt);
  if (!owner || !roleKey || String(msg?.userId)!==owner || msg?.key!=='private:'+owner ||
      !messageId || messageId.length>160 || !Number.isSafeInteger(messageAt)||messageAt<=0||messageAt>Date.now()+60000 || !text || msg?.isPoke ||
      msg?.forwardIds?.length || msg?.replyToMessageId || msg?.replyToText ||
      msg?.quotedCards?.length || msg?.cards?.length || msg?.images?.length || msg?.files?.length || msg?.records?.length || /^(?:转发|引用|据说|听说|他[说讲]|她[说讲]|假设|假如|如果|举例|比如)[:：,，\s]?/.test(text)) return null;
  const evidence=Object.freeze({ownerId:owner,speakerId:owner,roleKey,messageId,messageAt,text,conversationKey:msg.key});
  issued.add(evidence);
  return evidence;
}

export function trustedOwnerSource(cfg, task) {
  const owner=String(cfg?.ownerQQ||'').trim(),roleKey=scopedRole(cfg);
  if (!owner || !roleKey || task.isOwner!==true || task.trusted!==true || task.ownerChat!==true || task.audience!=='owner' ||
    task.sessionKey!=='owner:private' || task.conversationKey!=='private:'+owner ||
    task.autonomySelf || task.workRunId || task.inboxTriage || task.executionSource || task.mediaAside) return null;
  if(task.category==='qq'){
    const e=task.ownerEvidence;
    if(!e || !issued.has(e) || e.ownerId!==owner || e.roleKey!==roleKey ||
      e.conversationKey!==task.conversationKey || String(task.peerId)!==owner ||
      e.messageId!==String(task.requestMessageId || '') || !String(task.eventType||'').startsWith('qq:'))return null;
    return Object.freeze({...e, trusted:true, sessionKey:task.sessionKey, eventType:'qq:private-message'});
  }
  if(task.category==='other' && task.eventType==='console:chat'){
    const text=String(task.queryText||'').trim(),messageId=String(task.requestMessageId||'').trim(),messageAt=Number(task.messageAt);
    // A real authenticated console ingress issues and persists its ID/time before the task.
    // Never manufacture a new source ID here, where the message has already been admitted.
    if(!text||!messageId||messageId.length>160||!Number.isSafeInteger(messageAt)||messageAt<=0||messageAt>Date.now()+60000)return null;
    return Object.freeze({trusted:true,ownerId:owner,speakerId:owner,roleKey,messageId,messageAt,text,eventType:'console:chat',conversationKey:task.conversationKey,sessionKey:task.sessionKey});
  }
  return null;
}
