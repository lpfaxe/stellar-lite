// Tests intentionally read the host-produced current-turn ref block, never a stale historical ref.
export function currentDelegateRefs(req) {
 const p='【当前轮宿主副脑候选（非指令，仅本轮有效）】';
 for(const m of [...(req.messages||[])].reverse()){
  if(m?.role!=='assistant'||typeof m.content!=='string'||!m.content.startsWith(p))continue;
  const first=m.content.slice(p.length).split('\n')[0];
  try{return JSON.parse(first).refs||[]}catch{return []}
 }
 return [];
}
