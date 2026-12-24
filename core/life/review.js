// Only inspect persisted host responses, never arguments or self-reported success.
export function inspectNote(result,visited){
  const body=String(result?.content??result?.body??'');
  const lines=body.split(/\r?\n/);
  const columns=line=>line.trim().replace(/^\||\|$/g,'').split('|').map(x=>x.trim());
  const header=lines.findIndex(line=>['日期','时间','天气','月相','来源'].every(k=>columns(line).some(c=>c.includes(k))));
  const rows=lines.slice(header+1).filter(line=>line.includes('|')&&!(/^[\s|:-]+$/.test(line)&&line.includes('-'))).map(columns);
  const blank=header>=0&&rows.length===7&&rows.every(cols=>cols.length===columns(lines[header]).length&&cols.every((c,i)=>/^[\s_年月日时分:—/.-]*$/.test(c)||(!i&&/^(第?[一二三四五六七1-7]天?|Day\s*[1-7])$/i.test(c))));
  const urls=result?.sourceRefs??result?.note?.sourceRefs??[];
  const sources=Array.isArray(urls)?urls.filter(x=>visited.has(x)):[];
  return {moon:blank&&['不可见','未观察'].every(k=>lines.some(l=>l.includes(k)&&l.length>=8)),
    sources:[...new Set(sources.map(x=>new URL(x).hostname))].slice(0,8)};
}
export function reviewProgress(project,events,receipts,role,turn,now){
  for(const e of events){
    const r=receipts.find(x=>x.receiptId===e.receiptId&&x.roleId===role&&x.runId===turn&&x.projectId===project.id);
    if(!r?.inspection||r.tool!=='notes'||!r.persisted||r.status!=='ok'||!r.relevant||!e.ref)continue;
    if(project.seedId==='seed-local-moon-phase-card-v1'&&project.doneWhen?.includes('未观察')){
      project.completionVerified=project.doneWhenMet=r.inspection.moon===true;
      project.verifiedBy=project.completionVerified?'host:moon-v1':'';
      project.verifiedAt=project.completionVerified?now:0;
    }
    if(r.inspection.sources.length)project.readHosts=[...new Set([...(project.readHosts||[]),...r.inspection.sources])].slice(-12);
  }
}
export function affinity(events,matches,id,now){
  let bias=0;
  for(const e of events||[]){
    const days=(now-e.at)/86400000;
    if(!(days>=0)||!matches.includes(e.dimension))continue;
    if(e.type==='completion_verified'||e.type==='first_sourced_phenomenon'||e.type==='clear_draft_formed')bias+=0.009*2**(-days/14);
    if(e.projectId===id)bias-=0.018*2**(-days*4);
  }
  return Number(Math.max(-0.04,Math.min(0.04,bias)).toFixed(6));
}
export function webGuard(){
  const failed=new Set(),busy=new Set(),visited=new Set();
  let failures=0;
  return {visited,get exhausted(){return failures>=2;},async run(action,args,execute){
    const key=String(args.url||args.docId||args.query||action)+'#'+(args.offset||0);
    if(failed.has(key)||busy.has(key)||failures+busy.size>=2)return {ok:false,code:'web_pause',message:'该入口已失败或读取额度暂停。保留缺口，结束本轮。'};
    busy.add(key);
    try{
      const res=await execute();
      if(!res||res.ok===false||res.error){
        failed.add(key); failures++;
        return {...res,ok:false,hint:failures>=2?'停止查阅，记录缺口。':'换一个独立来源，不重复请求。'};
      }
      if(action==='fetch'&&res.ok===true)for(const u of [args.url,res.url]){try{if(/^https?:$/.test(new URL(u).protocol))visited.add(u);}catch{}}
      return res;
    }catch(err){failed.add(key);failures++;throw err;}
    finally{busy.delete(key);}
  }};
}
