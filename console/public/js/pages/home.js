import { pulseHtml, mountPulse, directionsHtml } from './pulse.js';
import { spendCard, mountSpend } from './spend.js';
import { activityBoardHtml } from './home-activity.js';
import { api } from '../api.js';
import { esc } from '../ui.js';

const fmtTime = (at) => { const n = Number(at); if (!Number.isFinite(n) || n <= 0) return '—'; const d = new Date(n); return Number.isNaN(d.getTime()) ? '—' : d.toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }); };
const text = (value, max = 180) => value === null || value === undefined || typeof value === 'object' ? '' : String(value).replace(/\s+/g, ' ').trim().slice(0, max);
const firstTime = (...values) => { for (const value of values) { const n = Number(value); if (Number.isFinite(n) && n > 0) return n; } return 0; };
const STATE_LABELS = { conflict: '调度冲突', stopped: '已急停', disabled: '自主探索已关闭', shadow: '影子观察', legacy: '旧自主模式', quiet: '安静时段', budget: '预算不足', busy: '正在忙', failed: '上次执行失败', progress: '最近取得进展', resting: '主动休息', waiting_update: '等待新资料', no_candidate: '还没有自己的方向', ready: '准备好了' };

async function fetchJson(url, { signal } = {}) {
  const res = await fetch(url, { method: 'GET', credentials: 'same-origin', cache: 'no-store', headers: { accept: 'application/json' }, signal });
  const raw = await res.text();
  let data = null;
  try { data = raw ? JSON.parse(raw) : {}; } catch { data = { ok: res.ok, raw }; }
  if (res.status === 401) throw new Error('登录状态已过期，请刷新登录');
  if (!res.ok) throw new Error(data?.message || data?.error || ('HTTP ' + res.status));
  return data;
}

// Pure projection for the four home blocks; no raw prompts, chat text or private notes are read here.
export function homeViewModel(s = {}, life = {}, now = Date.now()) {
  const inst = s.instance || {};
  const name = text(inst.selfName || inst.name, 40) || 'AI';
  const accent = /^#[0-9a-fA-F]{6}$/.test(String(inst.accent || '')) ? inst.accent : '#3694e0';
  const qqOnline = Boolean(s.qq?.enabled && s.qq?.loggedIn && s.qq?.wsConnected);
  const onlineLabel = qqOnline ? 'QQ 在线' : (s.qq?.enabled ? 'QQ 未连接' : 'QQ 未启用');
  const aut = s.autonomy && typeof s.autonomy === 'object' ? s.autonomy : {};
  const j = aut.journal && typeof aut.journal === 'object' ? aut.journal : {};
  const today = j.today && typeof j.today === 'object' ? j.today : {};
  const stopped = Boolean(aut.stopped || s.stop?.stopped);
  const rawState = text(aut.state, 32).toLowerCase().replace(/[^a-z_]/g, '');
  const state = rawState || (stopped ? 'stopped' : (aut.conflict ? 'conflict' : 'unknown'));
  const stateLabel = text(aut.stateLabel, 40) || STATE_LABELS[state] || (stopped ? '已急停' : '状态待确认');
  const activeSessions = Array.isArray(s.activeSessions) ? s.activeSessions.length : Number(s.activeSessions || 0);
  const doing = stopped ? '已经紧急停止，等待你手动恢复；此刻不会响应后台行动。' : (activeSessions > 0 ? '正在处理当前对话。' : (text(aut.headline, 180) || (s.runMode === 'idle' ? '处于摸鱼模式，此刻没有新的自主行动。' : '此刻待机，等待下一次经过门禁的机会。')));
  const fallbackDetail = stopped ? '紧急停止已生效：QQ 响应与后台唤醒都已暂停，需要你在顶部手动恢复。' : state === 'conflict' ? '两套调度同时开启，已经互相拦停；请到运行模式只保留一套。' : state === 'disabled' ? '自主探索已关闭；你仍可以在对话里主动找她。' : state === 'quiet' ? '当前处于安静时段，不派发后台行动，等安静时段结束。' : '暂无更多结构化说明；运行方式与真实生效状态以运行模式页为准。';
  const whyDetail = text(aut.stateDetail, 260) || fallbackDetail;
  const runtime = [aut.runtime, aut.schedule, aut.coordinatorRuntime, aut.reconcile].find((x) => x && typeof x === 'object') || {};
  const slots = [
    { label: '最早可行动', at: firstTime(runtime.nextEligibleAt, aut.nextEligibleAt), field: 'nextEligibleAt' },
    { label: '已排定唤回', at: firstTime(runtime.nextActualAt, aut.nextActualAt), field: 'nextActualAt' },
    { label: '下一次检查', at: firstTime(runtime.nextCheckAt, aut.nextCheckAt, aut.plan?.nextCheckAt), field: 'nextCheckAt' },
    { label: '上次排程的下一时段', at: firstTime(j.lastDispatch?.nextEligibleAt, s.nextFreeAt), field: 'nextFreeAt' },
    { label: '探索再评估', at: firstTime(aut.exploration?.nextEligibleAt), field: 'exploration' },
  ];
  const timeSlots = slots.filter((x) => x.at > 0);
  const next = timeSlots[0] || null;
  const nextExtra = timeSlots.slice(1).filter((x) => x.at !== next?.at).slice(0, 2);
  const nextHeadline = next ? fmtTime(next.at) : (state === 'waiting_update' ? '有新来源时再评估' : (stopped || state === 'disabled' ? '当前不会自动排程' : '暂无排定时间'));
  const nextWindow = next ? next.label : (state === 'waiting_update' ? '等待新资料' : '没有已知的下一次机会');
  const results = []; const seen = new Set();
  const addResult = (title, detail, at, source) => { if (!detail) return; const key = title + '|' + detail + '|' + Number(at || 0); if (seen.has(key) || results.some((x) => x.title === title && x.detail === detail)) return; seen.add(key); results.push({ title: title || '可核验成果', detail, at: Number(at) || 0, source }); };
  for (const e of Array.isArray(j.recent) ? j.recent : []) { if (!e || e.outcome !== 'progress') continue; addResult(text(e.title, 100) || '可核验进展', text(e.reason, 220) || '取得了宿主可核验的进展。', e.at, 'journal'); }
  for (const p of Array.isArray(life.interests) ? life.interests : []) { for (const u of Array.isArray(p.updates) ? p.updates : []) { if (!u || u.verified !== true) continue; addResult(text(p.title, 100) || '自己的项目', text(u.title || u.summary || u.text, 220), u.at, 'life'); } }
  results.sort((a, b) => (b.at || 0) - (a.at || 0));
  return { name, accent, onlineLabel, qqOnline, state, stateClass: STATE_LABELS[state] ? state : 'unknown', stateLabel, whyDetail, doing, next, nextExtra, nextHeadline, nextWindow, results: results.slice(0, 3), progressToday: Number(today.progress || 0), now };
}

export function homeViewHtml(vm, status = {}, life = {}) {
  const initial=Array.from(vm.name||'A')[0]||'A';
  const activity=status?.autonomy?.activity||null,resources=status?.autonomy?.resources||null;
  const activityHtml=(activity||resources)?activityBoardHtml(activity,resources):'';
  const records=Array.isArray(activity?.records)?activity.records:[];
  const extra=vm.nextExtra.length?'<div class="home-v2-extra">'+vm.nextExtra.map(x=>'<span>'+esc(x.label)+' <time>'+esc(fmtTime(x.at))+'</time></span>').join('')+'</div>':'';
  const renderResult=e=>'<li><b>'+esc(e.title)+'</b><p>'+esc(e.detail)+'</p><small>'+esc(fmtTime(e.at))+' · '+(e.source==='life'?'生活记录已核验':'自由回合回执')+'</small></li>';
  const results=vm.results.length?
    '<ul class="home-v2-results">'+renderResult(vm.results[0])+'</ul>'+
    (vm.results.length>1?'<details class="dash-inner-details"><summary>查看此前 '+(vm.results.length-1)+' 项成果</summary><ul class="home-v2-results">'+vm.results.slice(1).map(renderResult).join('')+'</ul></details>':'')
    :'<p class="muted home-v2-empty">暂无宿主可核验的成果。</p>';
  const candidate=life.exploration?.available&&life.exploration?.title?text(life.exploration.title,78):'';
  const inboxCount=Number(status.inbox?.needsReview||0)+Number(status.inbox?.pending||0);
  const reportSummary=activity?records.length+' 条近期记录':'资源与活动质量';
  return '<section class="home-hero home-v2-hero dash-hero" style="--role-accent:'+esc(vm.accent)+'" aria-label="当前角色">'+
    '<div class="home-hero-main"><div class="home-avatar" aria-hidden="true">'+esc(initial)+'</div><div class="home-hero-copy"><span class="eyebrow">STELLAR / 今日简介</span><h2>'+esc(vm.name)+'</h2><div class="dash-hero-status"><span class="dash-state dash-state-'+esc(vm.stateClass)+'"><i aria-hidden="true"></i>'+esc(vm.stateLabel)+'</span><span class="home-v2-online'+(vm.qqOnline?' is-online':'')+'">'+esc(vm.onlineLabel)+'</span></div></div><div class="home-hero-actions"><button type="button" class="btn sm" data-open-page="chat">和 '+esc(vm.name)+' 说话</button><button type="button" class="btn ghost sm" data-open-page="inbox">收件箱'+(inboxCount>0?' · '+esc(inboxCount):'')+'</button></div></div>'+
    '<div class="dash-hero-meta"><span>今日核验进展 <b>'+esc(vm.progressToday)+' 次</b></span>'+(candidate?'<span class="dash-topic">候选方向 <b>'+esc(candidate)+'</b></span>':'')+'<button type="button" class="link-btn" data-open-page="life">自主生活详情 ›</button></div></section>'+
    '<div class="dash-main-grid">'+spendCard(status)+
    '<section class="card dash-now" aria-label="当前状态与成果"><div class="dash-now-header"><div><span class="eyebrow">NOW / 动态</span><h3>此刻动态</h3></div><button type="button" class="link-btn" data-open-page="modes">运行模式 ›</button></div>'+
    '<div class="dash-now-block" data-home-section="doing"><div class="dash-now-label">当前活动</div><p class="dash-activity-copy">'+esc(vm.doing)+'</p></div>'+
    '<details class="dash-inner-details dash-reason" data-home-section="why"><summary>调度依据 <span>'+esc(vm.stateLabel)+'</span></summary><p>'+esc(vm.whyDetail)+'</p><small class="muted">等待或休息不一定是故障。</small></details>'+
    '<div class="dash-now-block dash-next" data-home-section="next"><div class="dash-now-label">下一次机会 · '+esc(vm.nextWindow)+'</div><strong>'+esc(vm.nextHeadline)+'</strong>'+extra+'<small>届时重新检查门禁与预算，不保证一定执行。</small></div>'+
    '<div class="dash-now-block dash-results" data-home-section="results"><div class="dash-now-label">最近成果 <span>仅显示核验结果</span></div>'+results+'</div></section></div>'+
    '<div class="dash-fold-grid">'+(activityHtml?'<details class="card dash-fold" data-report-fold="1"><summary><span class="dash-fold-icon" aria-hidden="true">▤</span><span class="dash-fold-copy"><b>自主实践报告</b><small>完整质量指标 · 历史证据链 · 资源备份</small></span><span class="dash-fold-meta">'+esc(reportSummary)+'</span></summary><div class="dash-fold-body">'+activityHtml+'</div></details>':'')+
    '<details class="card dash-fold" data-motivation-fold="1"><summary><span class="dash-fold-icon" aria-hidden="true">◎</span><span class="dash-fold-copy"><b>动机与探索计划</b><small>八维状态 · 兴趣种子 · 在途项目</small></span><span class="dash-fold-meta">展开查看</span></summary><div class="dash-fold-body"><div class="orbit-grid">'+pulseHtml(life)+directionsHtml(life)+'</div></div></details></div>';
}

// The host may be a shared #pageHost. Only a private root is written after this synchronous attach, so a late response can never clobber another page or role.
export async function renderHome(host, ctx = {}) {
  const controller = new AbortController();
  let alive = true;
  const root = document.createElement('div'); root.className = 'home-view'; root.setAttribute('data-home-view', 'true');
  host.replaceChildren(root);
  root.innerHTML = '<div class="card home-v2-loading" role="status"><p class="muted">正在读取此刻状态…</p></div>';
  const isCurrent = () => alive && !controller.signal.aborted && (typeof ctx.isCurrent !== 'function' || ctx.isCurrent());
  const cleanup = () => { if (!alive) return; alive = false; try { controller.abort(); } catch {} };
  try {
    const statusPromise = Promise.resolve().then(() => ctx.refreshStatusBar ? ctx.refreshStatusBar({ isCurrent }) : api.get('/api/status'));
    const lifePromise = fetchJson('/api/life', { signal: controller.signal }).catch((err) => { if (err?.name === 'AbortError') throw err; return null; });
    const [status, life] = await Promise.all([statusPromise, lifePromise]);
    if (!isCurrent()) return cleanup;
    if (!status) { root.innerHTML = '<div class="card home-v2-error"><h3>暂时读不到运行状态</h3><p class="muted">请稍后刷新；没有用缓存状态冒充实时数据。</p><button type="button" class="btn sm" data-open-page="overview">重新读取</button></div>'; root.querySelector('[data-open-page]')?.addEventListener('click', () => ctx.openPage?.('overview')); return cleanup; }
    const vm = homeViewModel(status, life || {}, Date.now());
    const html = homeViewHtml(vm, status, life || {});
    if (!isCurrent()) return cleanup;
    root.innerHTML = html;
    mountSpend(root, fetchJson, controller.signal);
    mountPulse(root);
    root.querySelectorAll('[data-open-page]').forEach((btn) => btn.addEventListener('click', () => ctx.openPage?.(btn.dataset.openPage)));
    return cleanup;
  } catch (err) {
    if (isCurrent()) { root.innerHTML = '<div class="card home-v2-error"><h3>首页加载中断</h3><p class="muted">' + esc(err?.name === 'AbortError' ? '页面已切换或请求已取消。' : (err?.message || '请稍后刷新')) + '</p><button type="button" class="btn sm" data-open-page="overview">重新读取</button></div>'; root.querySelector('[data-open-page]')?.addEventListener('click', () => ctx.openPage?.('overview')); }
    return cleanup;
  }
}
