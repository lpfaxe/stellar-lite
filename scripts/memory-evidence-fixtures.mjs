// Test-only: genuine synthetic persisted source/explicit panel action provenance.
// Never call these with formal DB or actual user messages.
let serial=0;
export function directFixture(db,{ownerId,speakerId=ownerId,roleKey='cetus',conversationKey='private:'+speakerId,sessionKey=conversationKey.startsWith('group:')?conversationKey:'owner:private',text,at=Date.now(),messageId='fixture-msg-'+(++serial),attachments=[]}={}){
 const raw=String(text),id=Number(db.prepare("INSERT INTO cache_msg(conversation_key,owner_id,speaker_id,role,kind,text,source_message_id,source_role,fact_text,attachment_ids,at,day_key) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)").run(conversationKey,conversationKey.startsWith('group:')?conversationKey:speakerId,speakerId,'user','text',raw,messageId,roleKey,raw,JSON.stringify(attachments),at,new Date(at).toISOString().slice(0,10)).lastInsertRowid);
 return {db,ownerId,speakerId,roleKey,conversationKey,sessionKey,requestId:messageId,messageId,messageAt:at,cacheMsgId:id,sourceExcerpt:raw,evidenceText:raw,eventType:conversationKey.startsWith('group:')?'qq:group-message':'qq:private-message',now:at,actor:'owner',source:'owner_claim',requireEvidence:true};
}
export function panelFixture({ownerId,speakerId=ownerId,roleKey='cetus',text,at=Date.now()}={}){
 const raw=String(text);
 return {ownerId,speakerId,roleKey,conversationKey:'panel:'+roleKey,sessionKey:'panel:'+roleKey,requestId:'panel:fixture-'+(++serial),messageAt:at,sourceExcerpt:raw,evidenceText:raw,eventType:'panel:confirm',panelConfirmed:true,now:at,actor:'manual',source:'manual',requireEvidence:false};
}