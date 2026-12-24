import { esc, fmtTime, confirmDialog, toast } from '../ui.js';

const endpoint='/api/life/actions';
const titleMap={observed:'观察',drafts:'草稿',contactConfirmed:'联系已确认',contactUnknown:'联系回执未知',contactFailed:'联系失败',positive:'正反馈',negative:'负反馈',replies:'实际回复',spacePublished:'空间已发布',spaceLikedPosts:'观察到点赞的动态',spaceCommentsObserved:'实际空间评论'};
const statuses={pending_approval:'待批准',pending:'待处理',draft:'草稿',ready:'待批准',confirmed:'已确认送达',unknown:'回执未知（不自动重发）',failed:'失败',published:'已发布',approved:'已批准',denied:'未批准',sending:'发送中',expired:'已过期'};
const array=v=>Array.isArray(v)?v:[];
const when=v=>Number.isFinite(Number(v))&&Number(v)>0?esc(fmtTime(Number(v))):'—';
const count=v=>typeof v==='number'&&Number.isFinite(v)&&v>=0?String(v):'—';
const btn=(action,label,id='',kind='')=>'<button type="button" class="btn sm'+(action==='enableControlled'?'':' ghost')+'" data-life-action="'+esc(action)+'" data-id="'+esc(id)+'"'+(kind?' data-kind="'+esc(kind)+'"':'')+'>'+esc(label)+'</button>';
const stage=x=>esc(statuses[x]||'状态未记录');
const list=(rows,fn,empty)=>rows.length?rows.slice(0,8).map(fn).join(''):'<p class="muted">'+esc(empty)+'</p>';
function safeBiliLink(url,title){
  try{const u=new URL(String(url)); if(u.protocol==='https:'&&['www.bilibili.com','bilibili.com'].includes(u.hostname)&&!u.username&&!u.password&&/^\/video\/BV[0-9A-Za-z]+\/?$/.test(u.pathname))return '<a href="'+esc(u.origin+u.pathname)+'" target="_blank" rel="noopener noreferrer">'+esc(title)+'</a>';}catch{}
  return esc(title);
}
export function actionRequest(action,id='',kind=''){
  if(action==='setTopics'&&Array.isArray(id))return {action,topics:id,confirm:true};
  if(['enableControlled','disable','allowDraftPublication','disableDraftPublication'].includes(action))return {action,confirm:true};
  if(action==='publishDraft'&&id)return {action,id,confirm:true};
  if(action==='feedback'&&id&&['positive','negative'].includes(kind))return {action,id,kind,confirm:true};
  return null;
}
export function renderLifeActions(s){
  if(!s||s.ok!==true)return '<section class="card" id="lifeActionsCard"><h3>生活行动闭环</h3><p class="muted">行动服务不可用或读取失败，未改变任何设置。</p></section>';
  const active=s.enabled===true, mode=active?({active:'受控启用',shadow:'仅观察'}[s.mode]||'已启用（模式未记录）'):'已停用';
  const publish=s.publishEnabled===true;
  const c=s.counts&&typeof s.counts==='object'?s.counts:{};
  const latest=s.lastAction&&typeof s.lastAction==='object'?s.lastAction:{};
  const eventNames={browse:'公开观察',observe:'公开观察',goal:'目标跟进',followup:'目标跟进',contact:'主人联系',draft:'私有草稿',publish:'空间发布',balance:'余额提醒',wait:'等待',rest:'休息'};
  const latestName=eventNames[latest.kind??latest.type??latest.action];
  const latestText=latestName?esc(latestName)+(latest.status?' · '+stage(latest.status):'')+' · '+when(latest.at):'尚无可显示的行动记录';
  const observations=list(array(s.observations),r=>'<article class="life-item" style="overflow-wrap:anywhere"><b>'+safeBiliLink(r.url,r.title||'未提供标题')+'</b><p class="muted">公开元数据 · 未观看 · '+when(r.at)+'</p></article>','尚无实际观察记录。');
  const drafts=list(array(s.drafts),r=>'<article class="life-item" style="overflow-wrap:anywhere"><p>'+esc(r.text||'（草稿正文未提供）')+'</p><p class="muted">'+stage(r.status)+' · '+when(r.at)+'</p>'+(publish&&['pending','draft','ready','pending_approval'].includes(r.status)&&r.id?btn('publishDraft','批准这份草稿并发布',r.id):'')+'</article>','尚无草稿。');
  const notifications=list(array(s.notifications),r=>'<article class="life-item" style="overflow-wrap:anywhere"><b>'+stage(r.status)+'</b><span class="muted"> · '+when(r.at)+'</span>'+(r.status==='confirmed'&&r.id?'<div class="life-item-actions">'+btn('feedback','有帮助',r.id,'positive')+btn('feedback','不需要',r.id,'negative')+'</div>':'')+'</article>','尚无联系回执。');
  const summary=Object.entries(titleMap).map(([k,label])=>'<span class="pill">'+esc(label)+' '+count(c[k])+'</span>').join(' ');
  return '<section class="card" id="lifeActionsCard"><div class="card-head"><h3>生活行动闭环</h3><span class="tag" data-loop-status>'+esc(mode)+'</span></div>'+
    '<p>真实观察 → 私有草稿或必要联系 → 已确认回执与反馈。无项目时也可按预算和门禁寻找有价值的机会。</p>'+
    '<p class="muted">受控启用仅开放 B 站公开元数据、必要的主人私聊及私有草稿。不会自动发布空间动态，不更改旧模式开关或访问权限。</p>'+
    '<div class="life-item-actions">'+(active?btn('disable','停用生活行动'):btn('enableControlled','受控启用生活行动'))+'</div>'+
    '<div><label for="lifePublicTopics"><b>公开兴趣主题</b>（每行一个，最多10个）</label><textarea id="lifePublicTopics" rows="3" style="display:block;width:100%;max-width:100%;box-sizing:border-box" placeholder="例如：化学实验">'+esc(array(s.publicTopics).filter(v=>typeof v==='string').join('\n'))+'</textarea><p class="muted">这些主题会作为公开 B 站检索关键词发送至平台。只写公开兴趣，不填联系人、账号、号码、私人目标等敏感个人资料；留空保存可清除。</p>'+btn('setTopics','保存公开兴趣主题')+'</div>'+
    '<div class="life-item-actions">'+(publish?btn('disableDraftPublication','关闭逐条批准发布'):btn('allowDraftPublication','允许逐条批准发布'))+'</div><p class="muted">只允许逐条人工确认草稿；不会自动发布，不会更改既有可见范围或授权其他受众。</p>'+
    '<p>下次检查：<b>'+when(s.nextAt)+'</b> · 空间发布：<b>'+ (publish?'须逐条批准':'保持关闭')+'</b></p>'+
    '<p class="muted">最近行动：'+latestText+'</p><div class="life-pills" aria-label="实际行动计数">'+summary+'</div>'+
    '<details><summary>公开观察（未观看）</summary>'+observations+'</details>'+
    '<details open><summary>保留的草稿</summary>'+drafts+'</details>'+
    '<details><summary>联系回执与反馈</summary>'+notifications+'</details></section>';
}
export function mountLifeActions(root,{api,reload,isCurrent=()=>true}){
  const panel=root.querySelector('#lifeActionsCard');if(!panel)return;
  let busy=false;
  for(const b of panel.querySelectorAll('[data-life-action]')) b.onclick=async()=>{
    if(busy||!isCurrent())return;
    const {lifeAction:action,id,kind}=b.dataset; const topics=action==='setTopics'?panel.querySelector('#lifePublicTopics').value.split(/\r?\n/).map(v=>v.trim()).filter(Boolean):id;const body=actionRequest(action,topics,kind);if(!body)return;
    const options=action==='allowDraftPublication'?{title:'允许逐条批准发布？',message:'仅开放逐条人工批准入口。保留本角色既有空间可见范围；不会授权自动公开或更改受众。每条草稿仍须独立确认，并由真实服务校验权限。',confirmText:'允许逐条批准发布'}:action==='disableDraftPublication'?{title:'关闭逐条批准发布？',message:'不再允许从生活行动草稿发帖；保留所有草稿、记录和既有可见范围。',confirmText:'关闭发布入口'}:action==='setTopics'?{title:'保存公开兴趣主题？',message:'这些关键词会作为公开 B 站检索内容发送至平台。请确认未填个人敏感资料或私人目标；留空保存会清除主题。',confirmText:'保存公开主题'}:action==='enableControlled'?{title:'受控启用生活行动？',message:'启用本角色的公开元数据浏览、必要的主人私聊和私有草稿，受预算、静默、暂停与退避门禁约束。空间发布保持关闭；不更改旧模式。',confirmText:'受控启用'}:action==='disable'?{title:'停用生活行动？',message:'暂停本角色的新生活行动和主动联系，保留既有记录与草稿。',confirmText:'停用'}:action==='publishDraft'?{title:'批准并发布这份草稿？',message:'仅对这一条草稿授权，可能真实发布至空间。请先核对正文和已有发布可见范围。',confirmText:'确认发布'}:{title:'记录这次联系的反馈？',message:'仅关联已确认的本次联系，不改变历史回执。',confirmText:'确认反馈'};
    busy=true;
    try{if(!await confirmDialog(options)||!isCurrent())return;b.disabled=true;const result=await api.post(endpoint,body);if(result?.ok!==true)throw Error('操作未确认成功');if(isCurrent()){toast('操作已记录');await reload();}}catch(e){if(isCurrent())toast('操作未完成，请刷新核对状态',true);}finally{busy=false;if(b.isConnected)b.disabled=false;}
  };
}
