
// Host-only feedback provenance. The model never receives or constructs these events.
// Existing receipts are opaque; no message body or raw QQ identifier is returned or retained.
import { createHash } from 'node:crypto';

export const ACTION_FEEDBACK_MAX_AGE_MS = 36 * 3600_000;
const proven = new WeakSet();
const NONE = Object.freeze({kind:'none',verified:false});
const scalar = (v,max=160) => {
  if (typeof v !== 'string' && typeof v !== 'number') return '';
  const s=String(v).trim();
  return s && s.length<=max && !/[\u0000-\u001f\u007f]/u.test(s) ? s : '';
};
const hash = (...v) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
export const actionOwnerHash = ownerQQ => {
  const owner = scalar(ownerQQ,80);
  return owner ? createHash('sha256').update(owner).digest('hex') : '';
};
function binding(notification,ownerQQ,role,now) {
  const ownerHash=actionOwnerHash(ownerQQ);
  const roleKey=scalar(role,80), id=scalar(notification?.id,160);
  const mid=scalar(notification?.messageId,160);
  const sentAt=Number(notification?.at);
  if (!ownerHash || !roleKey || !id || !mid || notification.status!=='confirmed' ||
      notification.role!==roleKey || notification.ownerHash!==ownerHash ||
      !Number.isFinite(now) || !Number.isFinite(sentAt) || sentAt<=0 || sentAt>now ||
      now-sentAt>ACTION_FEEDBACK_MAX_AGE_MS) return null;
  return {role:roleKey,ownerHash,notificationId:id,mid,sentAt,receiptKey:hash('receipt',roleKey,ownerHash,mid)};
}
function issue(kind,b,eventId,now,source) {
  const event=Object.freeze({kind,verified:true,eventId,role:b.role,ownerHash:b.ownerHash,
    notificationId:b.notificationId,receiptKey:b.receiptKey,at:now,source});
  proven.add(event);
  return event;
}
export const isVerifiedActionFeedback = event => Boolean(event && proven.has(event));

// Natural-text feedback must refer to the actual delivery, or arrive as a trusted native reply.
// Reject ambiguous/quoted/metalinguistic speech rather than manufacturing positive sentiment.
const negative = /(?:不用(?:了|再(?:提醒|推荐|发))|不需要|不(?:太|怎么)?喜欢|没(?:有)?用|别(?:再)?(?:提醒|推荐|发|催)|不要(?:再)?(?:提醒|推荐|发|催)|不感兴趣|不(?:想|会)看|退订|取消(?:这条|提醒|推荐)|不(?:好|合适|满意)|not (?:helpful|interested|good|great|worthwhile)|no thanks|don't (?:send|remind|like))/iu;
const positive = /(?:谢谢|感谢|辛苦了|很(?:有用|实用|及时|喜欢|满意|不错|棒|好)|真(?:不错|棒|有用|及时)|太(?:棒|好|有用|及时|贴心)了|做得(?:真)?(?:很好|不错)|挺(?:好|不错|实用|有用)|我(?:很)?喜欢|我(?:会|想|愿意)(?:试试|去看|看看|采纳)|我(?:已经|已)(?:采纳|用了|看了)|采纳(?:了|吧)|就按(?:这个|你说的)|helpful|thanks?|great|love it|will try|good suggestion)/iu;
const explicitReference = /(?:(?:刚才|上次|这条|那条|这个|那个|你(?:刚才|之前)?(?:发来|推荐|分享|提醒|提到|给我))[^。！？!?]{0,32}(?:提醒|推荐|分享|建议|消息|视频|内容|信息|帖子|链接|结果|草稿|方案|有用|喜欢|不错|谢谢|感谢|采纳)|(?:谢谢|感谢)(?:你)?(?:刚才|上次)(?:的)?(?:提醒|推荐|分享|建议)|(?:不用|别|不要)(?:再)?(?:提醒|推荐|催|发这种)|(?:就按|采纳)(?:这个|你说的|你的建议))/u;
const ambiguousSpeech = /(?:[“”「」『』"]|反话|讽刺|开玩笑|假设|比如|例如|翻译|改写|(?:什么|哪个)意思|怎么(?:说|表达)|如果|不是说|并非|所谓|(?:谢谢|好|棒)(?:了)?(?:个鬼|才怪)|[?？]|what does|translate|meaning)/iu;
const ambiguous = /(?:[“”「」『』"]|反话|讽刺|开玩笑|假设|比如|例如|翻译|改写|怎么(?:说|表达)|如果|不是说|并非|所谓|不(?:觉得|是|算|能说|太)?(?:谢谢|有用|喜欢|好|棒)|没(?:有)?(?:感谢|喜欢)|(?:谢谢|好|棒)(?:了)?(?:个鬼|才怪)|[?？])/iu;

export function classifyActionFeedback(info,{notification,ownerQQ,role,now=Date.now()}={}) {
  const at=Number(now);
  const b=binding(notification,ownerQQ,role,at);
  const owner=scalar(ownerQQ,80);
  if (!b || info?.isOwner!==true || info.trusted!==true || info.ownerChat!==true ||
      info.sessionKey!=='owner:private' || info.autonomySelf || info.executionSource ||
      info.workRunId || info.workItemId || info.inboxTriage || info.mediaAside ||
      info.audience==='group' || info.executionPrincipal==='autonomy' || info.executionPrincipal==='scheduled' ||
      (info.peerId!==undefined && scalar(info.peerId,80)!==owner) ||
      (info.conversationKey!==undefined && info.conversationKey!=='private:'+owner) ||
      (info.eventType!==undefined && !['qq:owner','qq:active-mode','qq:private-message'].includes(info.eventType))) return NONE;
  if (info.receivedAt!==undefined) {
    const received=Number(info.receivedAt);
    if (!Number.isFinite(received) || received < b.sentAt || received > at) return NONE;
  }
  const messageId=scalar(info.requestMessageId,160);
  const replyId=scalar(info.replyToMessageId,160);
  if (!messageId || messageId===b.mid || (info.replyToMessageId && !replyId) ||
      (replyId && replyId!==b.mid)) return NONE;
  const text=typeof info.queryText==='string' ? info.queryText.normalize('NFKC').trim() : '';
  if (!text || text.length>300 || (!replyId && !explicitReference.test(text))) return NONE;
  const kind=ambiguousSpeech.test(text) ? 'reply' : negative.test(text) ? 'negative' :
    !ambiguous.test(text) && positive.test(text) ? 'positive' : 'reply';
  // Idempotency key independent of the selected notification so the same inbound cannot reward another delivery.
  return issue(kind,b,hash('message',b.role,b.ownerHash,messageId),at,'owner_reply');
}

// Only authenticated host endpoints may call this; tool/model data must never be passed here.
export function classifyExplicitActionFeedback({notification,ownerQQ,role,kind,now=Date.now()}={}) {
  const at=Number(now),b=binding(notification,ownerQQ,role,at);
  if (!b || !['positive','negative'].includes(kind)) return NONE;
  return issue(kind,b,hash('explicit',b.role,b.ownerHash,b.receiptKey),at,'owner_ui');
}




// Existing QQ-space inbox records are native receipt evidence, not model text or generic sentiment.
// Only a directly linked explicit owner comment can apply the same bounded social reward.
export function classifySpaceCommentFeedback({row,draft,ownerQQ,role,now=Date.now()}={}){
  const sent=Number(draft?.publishedAt),at=Number(row?.at),cid=scalar(row?.commentId),tid=scalar(draft?.receiptId);
  if(draft?.status!=='published'||!tid||scalar(row?.tid)!==tid||row?.kind!=='comment'||!cid||
      scalar(row?.actorId)!==scalar(ownerQQ)||!Number.isFinite(at)||at<sent||at>now)return NONE;
  const b=binding({...draft,status:'confirmed',messageId:'qzone:'+tid,at:sent},ownerQQ,role,now);
  if(!b)return NONE;
  const text=typeof row.text==='string'?row.text.normalize('NFKC').trim():'';
  if(!text||text.length>300)return NONE;
  const kind=ambiguousSpeech.test(text)?'reply':negative.test(text)?'negative':
    !ambiguous.test(text)&&positive.test(text)?'positive':'reply';
  return issue(kind,b,hash('qzone_comment',b.role,b.ownerHash,tid,cid),at,'owner_space_comment');
}
