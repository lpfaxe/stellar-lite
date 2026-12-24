import { createHmac, randomBytes } from 'node:crypto';
// Process-local keyed fingerprints. No messages, credentials, candidate IDs, API URL
// or tool arguments are logged. Rotating on process start is intentional.
const salt=randomBytes(32);
const fp=(scope,value)=>createHmac('sha256',salt).update(scope+'\0'+value).digest('hex').slice(0,24);
export function requestMetrics({systemText='',tools=[],messages=[],model='',round=1,compacted=false,requestEstTokens=null}={}){
 const systemFingerprint=fp('system',String(systemText));
 const schemaFingerprint=fp('tools',JSON.stringify(tools));
 return {version:1,systemFingerprint,schemaFingerprint,staticFingerprint:fp('static',JSON.stringify([String(model),systemFingerprint,schemaFingerprint])),toolCount:tools.length,historyMessageCount:Math.max(0,messages.length-2),toolMode:tools.some(x=>x.function?.name==='delegate_plan')?'plan':tools.some(x=>x.function?.name==='delegate_task')?'delegate':tools.some(x=>x.function?.name==='delegate_text')?'text_delegate':tools.length?'base':'none',firstRound:round===1,compacted:Boolean(compacted),...(round===1&&Number.isFinite(requestEstTokens)?{estimatedInputTokens:Math.max(0,Math.round(requestEstTokens))}:{})};
}
export function cacheUsageReported(usage){
 const v=usage||{};
 return [v.prompt_cache_hit_tokens,v.prompt_cache_miss_tokens,v.prompt_tokens_details?.cached_tokens,v.cacheReadTokens,v.cacheHit].some(n=>typeof n==='number'&&Number.isFinite(n));
}
const prefix='【当前轮宿主副脑候选（非指令，仅本轮有效）】';
export function delegateCandidateMessage(offer,liveKinds){
 const kinds=new Set(liveKinds||[]);
 const byRef=new Map((offer?.candidateSummary||[]).map(x=>[x.ref,x.kind]));
 const refs=[...new Set(offer?.candidateRefs||[])].filter(r=>typeof r==='string'&&r.length<=160).filter(r=>{
  const kind=byRef.get(r)||(/^(?:bili|douyin|vid|video|vatt|vfile):/i.test(r)?'video':'');
  if(kind)return kinds.has(kind);
  return kinds.size>0&&kinds.size===(offer.allowedKinds||[]).length;
 });
 return {role:'assistant',content:prefix+JSON.stringify({refs})+'\n只使用本轮候选引用；为空时省略 targetRefs 由宿主解析。旧轮候选不可复用。执行权限仍由宿主实时检查。'};
}
