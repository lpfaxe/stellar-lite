// Resolve the wrapper exactly once. Root parameters take precedence over
// params, including explicitly supplied false/empty values; dispatch, policy,
// spending and receipt annotation must observe the same invocation.
export function resolveToolInvocation(name,args={}){
  if(name!=='tool_use')return {name,args:args||{},action:String(args?.action||'').trim().toLowerCase()};
  const {tool,params,...rest}=args||{};
  const target=String(tool||'').trim();
  const merged={...(params&&typeof params==='object'?params:{}),...rest};
  return {name:target,args:merged,action:String(merged.action||'').trim().toLowerCase()};
}
const READONLY_ACTIONS=new Map([
  ['memory', new Set(['regions','catalog','search','read_topic','pages','read_page','scenes','read_scene','facts_list','profiles','zone_notes','inbox','inbox_stats'])],
  ['web',new Set(['search','fetch','status'])],
  ['notepad',new Set(['list','read'])],
  ['rss',new Set(['list','check'])],
  ['media',new Set(['list','doc_read','pdf_check','pdf_outline','pdf_read','spill_read','audio_status'])],
]);
export function isReadOnlyToolCall(tool,args){
  const call=resolveToolInvocation(tool,args);
  return call.name==='tool_help'||Boolean(READONLY_ACTIONS.get(call.name)?.has(call.action));
}
