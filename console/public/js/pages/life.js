import { renderLifeActions, mountLifeActions } from './life-actions.js';
import { api } from '../api.js';
import { esc, fmtTime, toast, confirmDialog } from '../ui.js';
import { pulseHtml, mountPulse, directionsHtml, historyHtml } from './pulse.js';
import { renderDrivesSection, normalizeSelectionAudit, pickSelectionRaw, renderSelectionSection, renderProjectDevelopment, buildLifeAction, LIFE_V2_ACTION_URL } from './life-v2.js';

const stamp = v => v ? esc(fmtTime(v)) : '—';
const list = (rows,render,empty) => rows.length ? rows.map(render).join('') : '<p class="muted">'+empty+'</p>';
const button = (op,id,label) => '<button type="button" class="btn ghost sm" data-op="'+op+'" data-id="'+esc(id)+'">'+label+'</button>';
const remove = (r,label='移除') => button('remove',r.id,label);
const link = (s,url) => /^https?:\/\//.test(url) ? '<a href="'+esc(url)+'" rel="noopener noreferrer" target="_blank">'+esc(s)+'</a>' : esc(s);
const text = (name,label,required=false,value='') => '<label>'+label+'<input name="'+name+'" '+(required?'required ':'')+' value="'+esc(value)+'"></label>';
const head = (title,n) => '<div class="card-head"><h3>'+title+'</h3><span class="tag">'+n+'</span></div>';
const submit = t => '<button type="submit" class="btn sm">'+t+'</button>';
const kindLabel={rss:'订阅',page:'网页',github:'GitHub 正式版本',bili:'B 站 UP 主投稿'};
const deliveryLabel={queued:'待通知',sent:'已通知',unknown:'回执未知，不重发',failed:'通知失败',expired:'通知已过期',blocked:'通知被限制',cancelled:'已取消通知'};
const statusLabel={candidate:'候选',active:'进行中',waiting:'等新资料',paused:'暂停',completed:'已完成',abandoned:'已放下'};
const STATE_CLASSES=['ready','resting','waiting_update','no_candidate','quiet','budget','busy','failed','progress','shadow','disabled','legacy','stopped','conflict'];
const TUNE_LABELS=['好奇','探索','社交','表达','创作','求知','完成','整理'];
const prefBtn=(op,label,text)=>'<button type="button" class="btn ghost sm" data-op="'+op+'" '+(op.startsWith('fb')?'data-id':'data-label')+'="'+esc(label)+'">'+text+'</button>';
const pct = v => Math.round(Math.max(0,Math.min(1,Number(v)||0))*100)+'%';
function item(title,desc,actions) {
  return '<article class="life-item"><div class="life-item-head"><div class="life-item-title">'+title+'</div><div class="life-item-actions">'+actions+'</div></div>'+ (desc ? '<div class="life-item-desc">'+desc+'</div>' : '') +'</article>';
}
function fmtWait(ms) {
  if (!ms || ms<0) return '—'; const min=Math.floor(ms/60000); if(min<1) return '不到 1 分钟'; if(min<60) return min+' 分钟'; const h=Math.floor(min/60); if(h<24) return h+' 小时 '+(min%60)+' 分钟'; return Math.floor(h/24)+' 天 '+(h%24)+' 小时';
}
function whyPaused(r) {
  if (r.status!=='paused') return '';
  if (r.blockedReason==='no_progress') return '为什么暂停：连续多次没有宿主可核验的新产出。保留原来的方向，等新来源或下次可尝试时间再决定，不是惩罚。';
  if (r.blockedReason==='chose_rest') return '为什么暂停：主动选择休息。到期不会自动唤醒，想继续时由你或模型显式恢复。';
  return '为什么暂停：'+(r.blockedReason || '自己选择休息');
}
function explanationHtml(exp, reduced=false) {
  if (!exp) return '';
  const factors=(exp.breakdown||[]).map(f=>'<div class="life-factor"><span class="life-factor-label">'+esc(f.label)+' <small>×'+Math.round(Number(f.weight)*100)+'%</small></span><div class="life-factor-bar"><i style="width:'+pct(f.value)+'"></i></div><span class="life-factor-num">'+Number(f.value).toFixed(2)+' → '+Number(f.points).toFixed(2)+'</span></div>').join('');
  const deduct=(exp.deductions||[]).map(d=>'<span class="pill life-deduct">扣 '+Number(d.points).toFixed(2)+' · '+esc(d.label)+'</span>').join('');
  const labels=(exp.labels||[]).map(l=>'<span class="pill life-tag" title="'+esc(l.reason||'')+'">'+esc(l.label)+' '+Number(l.score).toFixed(2)+'</span>').join('');
  const probe=exp.exploration?.sampled ? ' · 小额随机探索 +'+Number(exp.exploration.bonus).toFixed(2) : '';
  const prefPills=(exp.preferenceNotes||[]).map(n=>'<span class="pill life-tag">'+(n.source==='feedback'?('项目反馈 '+(n.kind==='more'?'多推 +':'少推 ')):('标签「'+esc(n.label)+'」'+(Number(n.adjustment)>0?'+':'')+Number(n.adjustment).toFixed(2)+' '))+(n.source==='feedback'?'':(Number(n.adjustment)>0?'加分':'减分'))+'</span>').join('');
  return '<div class="life-reason'+(reduced?' is-compact':'')+'"><details><summary>动机依据 · 得分 '+Number(exp.score).toFixed(2)+' / 阈值 '+Number(exp.threshold).toFixed(2)+'</summary>'+
    '<p class="muted">固定规则、不训练、不调用模型。权重：动机 25% · 连续性 25% · 新鲜度 20% · 预期收获 15% · 情境 15%。标签只是可解释的倾向，不是真实情绪；社交只随近期活跃短暂出现。</p>'+
    (labels ? '<div class="life-pills">'+labels+'</div>' : '') + '<div class="life-factors">'+factors+'</div>'+
    '<div class="life-pills">'+(deduct || '<span class="pill life-pass">无近期扣分</span>')+(probe?'<span class="pill">'+probe+'</span>':'')+(Math.abs(Number(exp.preferenceAdjustment||0))>1e-9?'<span class="pill life-tag">可撤销偏好净调整 '+(Number(exp.preferenceAdjustment)>0?'+':'')+Number(exp.preferenceAdjustment).toFixed(3)+'</span>':'')+prefPills+'</div>'+
    '<small class="muted">'+esc(exp.summary||'')+'；随机探索率 '+Math.round(Number(exp.exploration?.rate||0)*100)+'%，奖励上限 0.08。</small></details></div>';
}
function projectHtml(r,exp,d) {
  const status=statusLabel[r.status]||r.status; const top=exp && exp.projectId===r.id;
  const verified=(r.updates||[]).filter(u=>u.verified===true).slice(0,2);
  const facts=[]; if(r.question) facts.push('<p><b>问题</b> '+esc(r.question)+'</p>'); if(r.nextStep) facts.push('<p><b>下一步</b> '+esc(r.nextStep)+'</p>');
  if(verified.length) facts.push('<p class="life-verified-line"><b>最近核验</b> '+verified.map(u=>esc(u.text)+' · <time>'+stamp(u.at)+'</time>').join('<br>')+'</p>');
  else if(r.progress && r.progress!=='已核验的新进展：自己的文档有新条目或新版本，详情只留脱敏证据引用') facts.push('<p><b>未核验想法</b> '+esc(r.progress)+'</p>');
  if(whyPaused(r)) facts.push('<p class="life-why">'+esc(whyPaused(r))+'</p>');
  if(r.lastOutcome && r.lastOutcome!=='progress') facts.push('<small class="muted">上次尝试：'+esc({failed:'执行失败',unknown:'回执未知',no_progress:'没有新的核验产出'}[r.lastOutcome]||r.lastOutcome)+' · 连续无进展 '+Number(r.noProgress||0)+' 次</small>');
  const fb=(d.motivation?.feedback||[]).find(f=>f.projectId===r.id); const terminal=['completed','abandoned'].includes(r.status);
  let actions=''; if(['active','candidate'].includes(r.status)) actions+=button('pause',r.id,'先休息'); if(['paused','waiting'].includes(r.status)) actions+=button('resume',r.id,'继续'); actions+=button('update',r.id,'记想法'); if(['active','candidate','waiting'].includes(r.status)) actions+=button('complete',r.id,'完成'); if(!terminal) actions+=remove(r,'放下');
  const feedbackHtml=terminal?'':'<div class="life-feedback"><span class="muted">动机反馈 · 只影响本角色的排序分，可随时撤回</span><div class="life-feedback-actions">'+(fb?.kind==='more'?'<span class="pill life-tag">当前：多推一点</span>':fb?.kind==='less'?'<span class="pill life-tag">当前：少推一点</span>':'<span class="pill">当前未反馈</span>')+prefBtn('fbMore',r.id,'多推一点')+prefBtn('fbLess',r.id,'少推一点')+(fb?prefBtn('fbClear',r.id,'撤回当前反馈'):'')+'</div></div>';
  return '<article class="life-project status-'+esc(r.status)+'"><div class="life-project-head"><div><h4>'+esc(r.title)+'</h4><div class="life-project-meta"><span class="life-status">'+esc(status)+'</span><span>兴趣 '+Number(r.weight).toFixed(0)+'/5</span><span>尝试 '+Number(r.attempts||0)+' 次</span><span>证据 '+Number((r.evidenceRefs||[]).length)+' 项</span></div></div><div class="life-item-actions">'+actions+'</div></div>'+facts.join('')+(top?explanationHtml(exp.explanation):'')+feedbackHtml+renderProjectDevelopment(r)+'</article>';
}

function tuningHtml(d) {
  const m=d.motivation||{labelAdjustments:{},feedback:[],history:[]}; const adjustments=m.labelAdjustments||{};
  const rows=TUNE_LABELS.map(label=>{const v=Number(adjustments[label]||0); return '<div class="life-tuning-row"><div><b>'+esc(label)+'</b><span class="muted"> 当前调整 '+(v>0?'+':'')+v.toFixed(2)+'</span></div><div class="life-item-actions">'+prefBtn('prefDown',label,'−0.25')+prefBtn('prefClear',label,'清零')+prefBtn('prefUp',label,'+0.25')+'</div></div>';}).join('');
  const active=(Array.isArray(m.history)?m.history:[]).filter(h=>h&&!h.undoneAt); const fbName=k=>k==='more'?'多推一点':k==='less'?'少推一点':'清除反馈';
  const history=active.slice(-8).reverse().map(h=>{let desc; if(h.kind==='label') desc='标签「'+esc(h.label)+'」 '+(Number(h.before)||0).toFixed(2)+' → '+(Number(h.after)||0).toFixed(2); else desc='项目「'+esc(h.projectTitle||'某方向')+'」 '+(h.before?fbName(h.before.kind):'未反馈')+' → '+(h.after?fbName(h.after.kind):'未反馈'); return '<div class="life-history-row"><span>'+desc+' · '+stamp(h.at)+'</span><button type="button" class="btn ghost sm" data-op="undoMot" data-id="'+esc(h.id)+'">撤回</button></div>';}).join('');
  return '<details class="life-add life-tuning"><summary>可撤销的动机偏好与反馈'+(active.length?' · 可撤回 '+active.length+' 项':'')+'</summary><p class="muted">这里只调整本角色的规则起点分，不改五因子权重、权限、门禁或核验证据。标签调整范围 −1.00 到 +1.00；单标签最多影响 ±0.12，总分偏好净调整最多 ±0.20。每次调整与反馈都会留下历史，可逐条撤回；历史里没有已撤回项。</p><div class="life-tuning-grid">'+rows+'</div><div class="life-history"><h4>调整历史（按最新在前）</h4>'+(history||'<p class="muted">还没有可撤回的偏好或反馈。对项目点“多推一点/少推一点”，或调整上面的标签，都会出现在这里。</p>')+'</div><p class="muted">这些是可撤销的本地偏好，不是训练数据，不会自动公开或改写记忆。</p></details>';
}

export async function renderLife(host, ctx={}) {
  let alive=true; let loadSeq=0; let lastSelection=normalizeSelectionAudit(null); const root=document.createElement('div'); host.replaceChildren(root); root.innerHTML='<div class="card"><p class="muted">正在加载自主生活…</p></div>';
  let d=null, summary=null;
  const load=async()=>{
    const seq=++loadSeq;
    const [nextLife,nextSummary,mind,actions]=await Promise.all([api.get('/api/life'),api.get('/api/autonomy/summary').catch(()=>null),api.get('/api/brain/mind').catch(()=>null),api.get('/api/life/actions').catch(()=>null)]);
    if(!alive || seq!==loadSeq) return;
    if(typeof ctx.isCurrent==='function' && !ctx.isCurrent()) return;
    d=nextLife; summary=nextSummary; const now=d.now||Date.now(); const exp=d.exploration||summary?.exploration||null;
    const projects=d.interests||[]; const live=projects.filter(r=>!['completed','abandoned'].includes(r.status)); const terminal=projects.filter(r=>['completed','abandoned'].includes(r.status));
    const active=live.filter(r=>r.status==='active').length; const maxActive=d.limits?.maxActive||3; const maxProjects=d.limits?.maxProjects||5;
    const verified=[]; for(const r of projects) for(const u of (r.updates||[])) if(u.verified===true) verified.push({title:r.title,text:u.text,at:u.at}); verified.sort((a,b)=>b.at-a.at);
    const recentVerified=verified.slice(0,4);
    const state=summary?.state|| (d.enabled?'ready':'disabled'); const stateClass=STATE_CLASSES.includes(state)?state:'ready'; const stateLabel=summary?.stateLabel||(d.enabled?'待机':'已关闭'); const stateDetail=summary?.stateDetail||(d.enabled?'自主记录可读；运行状态等待调度摘要。':'生活工具已停用，后台暂停。');
    const latestAt=summary?.journal?.latest?.at||d.activity?.[0]?.at||0; const waiting=latestAt?Math.max(0,now-latestAt):0;
    const todayProgress=Number(summary?.journal?.today?.progress||0); const todayCalls=Number(summary?.journal?.today?.modelCalls||0); const todayCost=Number(summary?.journal?.today?.costCny||0);
    const met=summary?.journal?.metrics||null; const invalidRate=met?(met.invalidWakeRate===null?'暂无样本（零分母）':(met.invalidWakeRate*100).toFixed(1)+'%'):'暂无样本';
    let nextTitle='还没有选下一步'; let nextDesc='可以从自己的一个小好奇开始；没有方向时，先休息也算正常。'; let nextProject=null;
    if(exp?.available && exp.projectId){ nextProject=projects.find(r=>r.id===exp.projectId)||null; nextTitle=exp.title||nextProject?.title||'自己的小项目'; nextDesc='下一步：'+(exp.next||nextProject?.nextStep||'先想一个小步骤'); }
    else if(exp?.available && exp.isSeed){ nextTitle=exp.title; nextDesc=exp.nextStep; }
    else if(exp?.available && exp.reason==='cold_start'){ nextTitle='从自己的好奇里挑一个小方向'; nextDesc='可选：'+(exp.directions||[]).join('；'); }
    else if(exp?.reason==='below_threshold'){ nextTitle='先休息，不调用模型'; nextDesc='没有方向的动机分达到阈值。到 '+stamp(exp.nextEligibleAt)+' 再看，或出现新来源时再评估。'; }
    else if(exp?.reason==='project_cooldown'){ nextTitle='等一等，不重复查看'; nextDesc='下次可尝试：'+stamp(exp.nextEligibleAt)+'。冷却期间不会因为闲着就反复唤醒。'; }
    else if(summary?.state==='disabled'||summary?.state==='stopped'||summary?.state==='conflict'){ nextTitle=stateLabel; nextDesc=stateDetail; }
    else if(exp && exp.available===false) nextDesc=exp.reason==='disabled'?'生活工具未启用。':'当前门禁不派发新的自由回合。';
    const planAt=summary?.nextCheckAt||d.plan?.nextCheckAt||0; const actualAt=summary?.nextActualAt||0;
    const status={unknown:'结果未知，今天不自动重发',sent:'已送达',failed:'投递失败',blocked:'额度或治理限制'}[d.digest.status]||'还未投递';
    const reflection=mind?.reflection||null; const focus=Array.isArray(reflection?.recentFocus)?reflection.recentFocus.slice(0,2):[];
    const interest=r=>item(esc(r.title)+' · '+Number(r.weight||0)+'/5',[r.reason,r.progress&&'自述 · '+r.progress,r.lastProgressAt&&'宿主核验于 '+fmtTime(r.lastProgressAt),stamp(r.updatedAt)].filter(Boolean).map(x=>esc(x)).join(' · '),'');
    const activityHtml=list((d.activity||[]).slice(0,12),r=>item(esc((r.tools||[]).join(' · ')),stamp(r.at),''),'暂时还没有实际工具活动。');
    const drivesHtml=renderDrivesSection(d.drives??d.motivationState?.dimensions??d.motivation?.drives??summary?.drives,{now});
    lastSelection=normalizeSelectionAudit(pickSelectionRaw(d,summary));
    const selectionHtml=renderSelectionSection(lastSelection,{history:d.motivation?.history||[]});
    const socialObj=summary?.social||null;
    const socialFilteredText=socialObj?.today?.seedsFiltered?Object.entries(socialObj.today.seedsFiltered).map(([k,v])=>esc(k)+':'+Number(v)).join('、'):'';
    const socialCardHtml=socialObj?'<section class="card"><div class="card-head"><h3>主动社交意愿（只读）</h3><span class="tag">'+(socialObj.needEnabled?'想念值已启用':'默认关闭')+'</span></div><div class="life-metrics"><div><span>今日主动发送</span><b>'+Number(socialObj.today?.proactiveSent||0)+'</b><small>影子种子 '+Number(socialObj.today?.seedsShadow||0)+' 条'+(socialFilteredText?' · 过滤 '+socialFilteredText:'')+'</small></div><div><span>近 7 天回复率</span><b>'+(Number(socialObj.last7d?.proactiveSent||0)?((Number(socialObj.last7d?.replyRate||0)*100).toFixed(1)+'%'):'0%')+'</b><small>'+Number(socialObj.last7d?.ownerReplied6h||0)+' / '+Number(socialObj.last7d?.proactiveSent||0)+'（6h 内）</small></div><div><span>近 7 天正向率</span><b>'+(Number(socialObj.last7d?.proactiveSent||0)?((Number(socialObj.last7d?.positiveRate||0)*100).toFixed(1)+'%'):'0%')+'</b><small>'+Number(socialObj.last7d?.ownerPositive||0)+' / '+Number(socialObj.last7d?.proactiveSent||0)+'</small></div><div><span>想念 / 未回复退避</span><b>'+(socialObj.need?Number(socialObj.need.value)+' / 100':'—')+'</b><small>'+(socialObj.noReply?.active?('冷却至 '+stamp(socialObj.noReply.cooldownUntil)):'未冷却')+' · 档位 '+esc(socialObj.noReply?.mode||'fixed')+' / '+Number(socialObj.noReply?.hoursCurrent||0)+'h</small></div></div></section>':'';
    root.innerHTML=
      '<div class="life-page">'+
      '<section class="card life-hero state-'+stateClass+'"><div class="life-hero-head"><div><div class="eyebrow">自主生活 · '+esc(summary?.role||'本角色')+'</div><h2>'+esc(stateLabel)+' <span class="life-state-dot"></span></h2><p class="life-state-detail">'+esc(stateDetail)+'</p></div><div class="life-hero-actions"><button type="button" class="btn sm" data-go-page="modes">暂停 / 调整节奏</button>'+button('refresh','','刷新')+'</div></div>'+
      '<div class="life-next"><span class="eyebrow">接下来想做的</span><strong>'+esc(nextTitle)+'</strong><p>'+esc(nextDesc)+'</p></div>'+
      '<div class="life-timing"><div><span>计划检查时间</span><b>'+stamp(planAt)+'</b><small>项目到期或公开来源的下个检查点，不等于一定会调用模型</small></div><div><span>下次实际行动</span><b>'+stamp(actualAt)+'</b><small>引擎目前排定的下一次唤回，仍会先过急停、安静、预算、忙碌和日限门禁</small></div></div>'+
      '<div class="life-metrics"><div><span>已等待</span><b>'+(latestAt?esc(fmtWait(waiting)):'—')+'</b><small>从上一次自由活动/记录起</small></div><div><span>今天核验进展</span><b>'+todayProgress+' 次</b><small>只算宿主验证的新产出</small></div><div><span>今天模型调用</span><b>'+todayCalls+' 轮</b><small>自由活动花费 ¥'+todayCost.toFixed(4)+'</small></div><div><span>个人项目</span><b>'+live.length+' / '+maxProjects+'</b><small>正式进行 '+active+' / '+maxActive+'</small></div></div>'+
      '<p class="life-observation muted">近 7 天自主观测（本角色）：模型回合 <b>'+Number(met?.modelTurns||0)+'</b> · 请求 '+Number(met?.modelCalls||0)+' 轮 · 可核验进展 '+Number(met?.progressTurns||0)+' 次 · 有效新决定 '+Number(met?.decisionTurns||0)+' 次 · 无变化 '+Number(met?.noChangeTurns||0)+' 次 · 失败 '+Number(met?.failureTurns||0)+' 次 · <b>无效唤醒率 '+invalidRate+'</b> · 7天自由活动费用 ¥'+Number(met?.costCny||0).toFixed(4)+' · 主人聊天 P95 '+(met?.ownerChatP95Ms===null||met?.ownerChatP95Ms===undefined?'暂无样本':Number(met.ownerChatP95Ms).toFixed(0)+' ms')+'。无效唤醒率只统计花了模型请求却既无核验进展也无有效新决定的自由回合，零分母不算 0%。</p>'+ '</section>'+
      renderLifeActions(actions)+socialCardHtml+
      '<div class="orbit-grid">'+pulseHtml(d)+directionsHtml(d)+'</div>'+historyHtml(d)+
      '<details class="card orbit-history"><summary>八维变化与规则详情</summary>'+drivesHtml+'</details>'+selectionHtml+
      '<div class="life-grid"><section class="card"><div class="card-head"><h3>最近的可核验进展</h3><span class="tag">'+verified.length+'</span></div>'+list(recentVerified,r=>item(esc(r.title),'<span class="life-verified-line">'+esc(r.text)+'</span> · '+stamp(r.at),''),'还没有宿主核验到的文档新条目或新版本。看过标题、自述想法或重复保存都不算。')+'</section>'+
      '<section class="card"><div class="card-head"><h3>心智与反思</h3><span class="tag">模拟偏好</span></div><p class="life-mood">'+esc(reflection?.moodTone||'还没有今天的反思摘要')+'</p>'+(focus.length?'<div class="life-pills">'+focus.map(x=>'<span class="pill life-tag">'+esc(x)+'</span>').join('')+'</div>':'')+'<p class="muted">这些数值和标签是本地规则的模拟偏好，不是真实感受或临床指标；只用来解释节奏。</p><button type="button" class="btn ghost sm" data-go-page="mind">查看心智与反思</button></section></div>'+
      '<section class="card life-projects"><div class="card-head"><h3>自己的方向</h3><span class="tag">'+live.length+' 个未结束</span></div>'+(live.length?live.map(r=>projectHtml(r,exp,d)).join(''):'<p class="muted">还没有自己的方向。可以从一个好奇的小问题、一个想做的小作品或一段公开知识开始。</p>')+'<details class="life-add"><summary>添加自己的方向</summary><form data-life="interest">'+text('title','项目名称',true)+text('question','想弄明白的问题')+text('nextStep','下一步的小动作')+submit('收下这个方向')+'</form></details>'+tuningHtml(d)+(terminal.length?'<details class="life-add"><summary>已完成 / 已放下 · '+terminal.length+'（保留防重复标记）</summary><div class="life-archive">'+terminal.map(r=>'<span>'+esc(r.title)+' · '+esc(statusLabel[r.status]||r.status)+'</span>').join('')+'</div></details>':'')+'</section>'+
      '<div class="life-grid"><section class="card">'+head('关注与简报',d.changes.length)+'<p><b>'+(d.digest.enabled?'每日简报已开启':'每日简报仅预览')+'</b> · '+esc(status)+'</p><div class="life-preview">'+esc(d.preview)+'</div><small class="muted">关注和简报只服务主人明确要求的信息；不会把私聊、群消息、提醒或凭据变成自己的项目。设置收在下方高级设置。</small></section>'+
      '<section class="card"><div class="card-head"><h3>最近自由活动</h3><span class="tag">'+Number((d.activity||[]).length)+'</span></div><small class="muted">只记实际工具名，不记参数、提示词和聊天正文。</small>'+activityHtml+'</section></div>'+
      '<details class="card life-advanced"><summary>关注、简报与高级设置</summary><p class="muted">这些是原有的关注来源、主人私聊关心与简报设置，和上面的个人项目分开；安全边界不变。</p><div class="life-columns">'+
      '<section class="card">'+head('关注变化',d.changes.length)+list(d.changes.slice(0,16),r=>item(link(r.title,r.link),esc(r.name)+' · '+esc(r.reason)+' · '+stamp(r.at)+' '+esc(deliveryLabel[r.delivery]||''),remove(r)),'有符合条件的更新时，会按时间显示在这里。')+'</section>'+
      '<section class="card">'+head('每日简报',d.digest.enabled?'已开启':'仅预览')+'<form data-life="digest"><label><input type="checkbox" name="enabled" '+(d.digest.enabled?'checked':'')+'> 每天发到我的 QQ 私聊</label><label>发送时间<input name="time" type="time" required value="'+esc(d.digest.time)+'"></label>'+submit('保存简报偏好')+'</form><small class="muted">每天最多一次，静默时段或预算不足会延后。'+esc(d.digest.day)+' '+esc(status)+'</small></section>'+
      '<section class="card">'+head('公开来源',d.watches.length)+list(d.watches,r=>item(link(r.title,r.url),esc(kindLabel[r.kind]||r.kind)+' · 每 '+esc(r.hours)+' 小时 · 上次 '+stamp(r.checkedAt)+(r.error?' · <span class="life-error">'+esc(r.error)+'</span>':'')+(r.notify?' · 已授权私聊通知':' · 仅自己记录'),button('notify',r.id,r.notify?'关闭通知':'开启通知')+remove(r)),'第一次检查仅记录现状，不推送历史条目。')+'<details><summary>添加公开来源</summary><form data-life="watch">'+text('title','名称',true)+'<label>类型<select name="kind"><option value="rss">RSS / Atom</option><option value="page">静态网页</option><option value="bili">B 站 UP 主投稿</option><option value="github">GitHub 正式版本</option></select></label><small class="muted">只用公开接口，不登录；添加后可逐个开启私聊通知。</small><label>公开地址<input type="url" name="url" required placeholder="https://…"></label>'+text('include','包含任一词，用逗号分隔')+text('exclude','排除任一词')+'<label>每隔几小时检查<input name="hours" value="12" type="number" min="1" max="168" required></label>'+text('until','截止时间，可留空')+submit('开始关注')+'</form></details></section>'+
      '<section class="card">'+head('下次聊起',d.care.length)+'<p class="muted">只在主人下次私聊时给角色一次提示，不会主动发消息。</p>'+list(d.care,r=>item(esc(r.title),(r.expired?'已过期':r.offeredAt?'已提示角色':'等待私聊')+' · '+stamp(r.dueAt)+' 至 '+stamp(r.expiresAt),button('reschedule',r.id,'改期')+remove(r)),'没有等待关心的话题。')+'<form data-life="care">'+text('title','简短话题，例如面试',true)+text('dueAt','最早询问时间，例如明天 18:00',true)+text('until','过期时间，默认三天后')+submit('留个话题')+'</form></section>'+
      '<section class="card">'+head('原始记录（只读）',d.interests.length)+'<div class="muted">只读兼容旧快照；新项目操作请用上方的自己的方向。<br>'+list(d.interests,interest,'暂无记录。')+'</div></section>'+
      '</div></details></div>';
    mountPulse(root);
    mountLifeActions(root,{api,reload:load,isCurrent:()=>alive&&(!ctx.isCurrent||ctx.isCurrent())});
    for(const form of root.querySelectorAll('form')){ form.onsubmit=async e=>{e.preventDefault(); const body={action:form.dataset.life,...Object.fromEntries(new FormData(form))}; if(body.action==='digest') body.enabled=form.elements.enabled.checked; await save(body,form.querySelector('button'));}; }
    for(const b of root.querySelectorAll('[data-op]')) b.onclick=async()=>{
      const {op,id,label}=b.dataset;
      if(op==='whyChosen'){const panel=root.querySelector('#lifeWhyPanel'); if(panel){panel.hidden=!panel.hidden; b.setAttribute('aria-expanded',String(!panel.hidden));} return;}
      if(op==='restorePreference'){const req=buildLifeAction('restorePreference',{projectId:id||lastSelection.chosenProjectId||'',restorePreferenceId:lastSelection.restorePreferenceId,history:d.motivation?.history||[]}); if(!req||!req.body)return; await save(req.body,b,req.url);return;}
      if(op==='pauseSelection'){const projectId=id||lastSelection.chosenProjectId; const req=buildLifeAction('pauseSelection',{projectId}); if(!req){toast('当前没有可暂停的候选项目',true);return;} await save(req.body,b,req.url);return;}
      if(op==='notRecommend'){const projectId=id||lastSelection.chosenProjectId; const req=buildLifeAction('notRecommend',{projectId}); if(!req){toast('当前没有可标记的候选项目',true);return;} if(!await confirmDialog({title:'不再推荐这道题？',message:'将尝试把这道题标记为不再推荐。当前后端若尚未实现该动作，会直接返回错误，失败不会显示已保存；暂停此题只改变项目节奏，两者不是同一操作。',confirmText:'不再推荐'})) return; await save(req.body,b,req.url);return;}
      if(op==='refresh'){try{await load();}catch(e){toast(e.message,true);}return;} const r=(d.interests||[]).find(x=>x.id===id);
      if(op==='fbMore'||op==='fbLess'||op==='fbClear'){await save({action:'feedback',id,kind:op==='fbMore'?'more':op==='fbLess'?'less':'clear'},b);return;}
      if(op==='prefUp'||op==='prefDown'||op==='prefClear'){const current=Number(d.motivation?.labelAdjustments?.[label]||0); if(op==='prefClear'&&current===0){toast('这个标签当前没有调整');return;} const target=op==='prefClear'?0:Math.max(-1,Math.min(1,Math.round((current+(op==='prefUp'?0.25:-0.25))*100)/100)); await save({action:'preferLabel',label,adjustment:target},b);return;}
      if(op==='undoMot'){await save({action:'undoMotivation',id},b);return;}
      if(op==='pause'){await save({action:'interest',id,status:'paused'},b);return;}
      if(op==='resume'){await save({action:'interest',id,status:'active'},b);return;}
      if(op==='complete'){if(await confirmDialog({title:'已核对产物和完成条件？',message:'请先检查笔记和引用来源。手动完成后保留最小防重复标记，不会自动复活；也可以随时选一个新方向。',confirmText:'标记完成'})) await save({action:'interest',id,status:'completed'},b);return;}
      if(op==='notify'){const w=d.watches.find(x=>x.id===id); const enabled=!w.notify; if(enabled&&!await confirmDialog({title:'开启新变化通知？',message:'以后发现符合条件的新内容时，仅发送到你的 QQ 私聊。静默时段延后，超过 24 小时跳过，受每日额度限制。',confirmText:'开启通知'})) return; await save({action:op,id,enabled},b); return;}
      if(op==='remove'){const interest=r||(d.interests||[]).find(x=>x.id===id); const msg=interest?'放下这个方向？会留下不可复活的防重复标记，已完成的产出记录不会被删除。':d.watches.some(x=>x.id===id)?'移除公开来源也将清除其更新记录。':'移除这条记录？'; if(await confirmDialog({title:interest?'放下自己的方向？':'移除记录？',message:msg,danger:true,confirmText:interest?'放下':'移除'})) await save({action:op,id},b); return;}
      if(op==='reschedule'){const dueAt=window.prompt('最早询问时间，例如明天 18:00。'); if(dueAt) await save({action:op,id,dueAt},b); return;}
      if(op==='update'&&r){const progress=window.prompt('记下最近的想法或自述（不会计为宿主核验的进展）',r.progress||''); if(progress===null) return; const next=window.prompt('下次想做的小步骤',r.nextStep||r.next||''); if(next!==null) await save({action:'interest',id,title:r.title,progress,progressKind:'idea',nextStep:next},b);}
    };
  };
  const save=async(body,b,url=LIFE_V2_ACTION_URL)=>{b.disabled=true; try{await api.post(url,body); toast('已保存'); await load();}catch(e){toast(e.message,true);}finally{if(b&&b.isConnected)b.disabled=false;}};
  try{await load();}catch(e){if(alive) root.innerHTML='<div class="card"><p class="muted">自主生活加载失败：'+esc(e.message)+'</p><button type="button" class="btn sm" id="lifeRetry">重试</button></div>'; const rb=root.querySelector('#lifeRetry'); if(rb) rb.onclick=()=>{root.innerHTML='<div class="card"><p class="muted">正在重新加载…</p></div>'; load().catch(err=>toast(err.message,true));};}
  return ()=>{if(!alive)return; alive=false; loadSeq++; try{root.replaceChildren();}catch{} };
}
