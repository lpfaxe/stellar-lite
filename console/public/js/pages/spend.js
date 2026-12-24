import { balanceBlock, paintBalance } from './dsh-balance.js';
import { esc } from '../ui.js';

const money = n => Number.isFinite(n) ? '¥' + (n / 1e6).toFixed(6) : '—';
const shortMoney = n => Number.isFinite(n) ? '¥'+(n/1e6).toFixed(n!==0&&Math.abs(n)<10000?6:2) : '—';
const number = n => Number.isFinite(n) ? n.toLocaleString('zh-CN') : '—';
const rate = c => c && c.hit+c.miss>0 ? (100*c.hit/(c.hit+c.miss)).toFixed(2)+'%' : '—';
const dims = {activity:'用途', channel:'会话', peer:'联系人', day:'日期'};
const FIELDS=['amount','calls','hit','miss','out','hitFee','missFee','outFee'];
function sum(rows) {
  return Object.fromEntries(FIELDS.map(k=>[k,rows.reduce((v,r)=>v+(Number.isFinite(r[k])?r[k]:0),0)]));
}
const dayMs=86400000;
function dayStamp(day){
  if(typeof day!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(day))throw Error('账单日期无效');
  const stamp=Date.parse(day+'T00:00:00Z');
  if(!Number.isFinite(stamp)||new Date(stamp).toISOString().slice(0,10)!==day)throw Error('账单日期无效');
  return stamp;
}

// /api/spend expresses costs in integer micro-CNY (1e-6 元).
// Keep missing days as null—no row does not establish free usage.
export function buildSpendOverview(report){
  if(!report||report.ok===false||!Array.isArray(report.cells))throw Error('费用数据不可用');
  const first=dayStamp(report.from),last=dayStamp(report.to);
  const days=Math.round((last-first)/dayMs)+1;
  if(days<1||days>31)throw Error('账单时段异常');
  const byDay=new Map(),activities=new Map();
  for(const c of report.cells){
    if(!c||!Number.isSafeInteger(c.amount)||c.amount<0||!Number.isSafeInteger(c.calls)||c.calls<0||
      !Number.isFinite(c.hit)||c.hit<0||!Number.isFinite(c.miss)||c.miss<0)throw Error('费用记录格式不完整');
    const at=dayStamp(c.day);
    if(at<first||at>last)throw Error('费用记录不在当前时段');
    if(!byDay.has(c.day))byDay.set(c.day,[]);
    byDay.get(c.day).push(c);
    const key=typeof c.activity==='string'&&c.activity.trim()?c.activity:'未细分用途';
    if(!activities.has(key))activities.set(key,[]);
    activities.get(key).push(c);
  }
  const daily=Array.from({length:days},(_,i)=>{
    const day=new Date(first+i*dayMs).toISOString().slice(0,10),rows=byDay.get(day);
    return {day,...(rows?sum(rows):{amount:null,calls:null,hit:null,miss:null})};
  });
  const totals=report.cells.length?sum(report.cells):null;
  if(totals&&!Number.isSafeInteger(totals.amount))throw Error('费用累计超过显示范围');
  const sorted=[...activities].map(([label,rows])=>({label,...sum(rows)})).sort((a,b)=>b.amount-a.amount||b.calls-a.calls||a.label.localeCompare(b.label));
  const remaining=sorted.slice(4);
  const byActivity=sorted.length>5?[...sorted.slice(0,4),{label:'其余 '+remaining.length+' 类用途',...sum(remaining)}]:sorted;
  return {from:report.from,to:report.to,days,daily,total:totals,byActivity,recordedDays:byDay.size,maxDay:Math.max(0,...daily.map(d=>d.amount||0))};
}
const dayKind=d=>d.amount===null?'missing':d.amount===0?'zero':'positive';
const dayDescription=d=>d.day+' · '+(d.amount===null?'无记录':money(d.amount)+' · '+number(d.calls)+' 次请求');
export function spendOverviewHtml(vm,selectedDay){
  const chosen=vm.daily.find(d=>d.day===selectedDay)||[...vm.daily].reverse().find(d=>d.amount!==null)||vm.daily.at(-1);
  const max=vm.maxDay||1;
  const title=vm.days===1?'今天':('近 '+vm.days+' 天');
  const total=vm.total;
  const plot='<div class="spend-plot-scroll"><div class="spend-plot" role="group" aria-label="每日模型费用（人民币）" style="--day-count:'+vm.days+'"><div class="spend-yaxis" aria-hidden="true"><span>'+shortMoney(vm.maxDay)+'</span><span>¥0</span></div><div class="spend-days">'+
    vm.daily.map(d=>'<button type="button" class="spend-day" data-trend-day="'+esc(d.day)+'" data-kind="'+dayKind(d)+'" aria-pressed="'+(d.day===chosen.day)+'" aria-label="'+esc(dayDescription(d))+'" title="'+esc(dayDescription(d))+'"><span class="spend-column" aria-hidden="true"><i style="--height:'+((d.amount||0)/max*100).toFixed(5)+'%"></i></span><small>'+esc(d.day.slice(5).replace('-','/'))+'</small></button>').join('')+
    '</div></div></div>';
  const split=vm.byActivity.length?'<div class="spend-purpose">'+vm.byActivity.map((g,i)=>{
    const percent=total.amount>0?g.amount/total.amount*100:null;
    return '<div class="spend-purpose-row" data-purpose><span class="spend-rank">'+String(i+1).padStart(2,'0')+'</span><div class="spend-purpose-label"><span>'+esc(g.label)+'</span><span class="spend-purpose-track" aria-hidden="true"><i style="width:'+(percent??0).toFixed(5)+'%"></i></span></div><span class="spend-purpose-share">'+(percent===null?'—':percent.toFixed(1)+'%')+'</span><b title="'+esc(money(g.amount))+'">'+esc(money(g.amount))+'</b></div>';
  }).join('')+'</div>':'<p class="spend-empty-split">没有可用的用途记录。</p>';
  return '<div class="spend-overview-top"><div><small class="spend-kicker">'+esc(title)+'模型花费 <span>· 人民币</span></small><strong class="spend-total-value" data-period-total>'+esc(total?money(total.amount):'—')+'</strong><span class="spend-range">'+esc(vm.from)+' — '+esc(vm.to)+'</span></div><div class="spend-kpis"><span><small>请求次数</small><b>'+number(total?.calls)+'</b></span><span><small>输入命中</small><b>'+rate(total)+'</b></span></div></div>'+
    '<section class="spend-trend-section"><div class="spend-section-head"><h4>日花费趋势</h4><span>'+vm.recordedDays+' / '+vm.days+' 日有记录</span></div>'+
    (total?'':'<p class="spend-empty" role="status">本时段没有可用的费用记录，不将无记录算作零花费。</p>')+plot+
    '<div class="spend-chart-caption"><span class="spend-day-readout" data-day-readout aria-live="polite">'+esc(dayDescription(chosen))+'</span><span class="spend-legend" aria-label="图例"><i class="legend-zero"></i> 零花费 <i class="legend-missing"></i> 无记录</span></div></section>'+
    '<section class="spend-purpose-section"><div class="spend-section-head"><h4>费用用途分布</h4><span>按金额 · 含历史未细分</span></div>'+split+'</section>';
}
function summaryText(s={}) {
  const fmt = n => Number.isFinite(n) ? '¥'+n.toFixed(4) : '—';
  const used=s.limitedCostCny,limit=s.dailyLimitCny;
  const ratio=Number.isFinite(used)&&Number.isFinite(limit)&&limit>0?Math.min(100,Math.max(0,100*used/limit)):null;
  return '<div class="spend-today"><span>今日模型花费 <strong>'+fmt(s.costTodayCny??s.totalCostCny)+'</strong></span>'+
    '<span>计入预算 '+fmt(used)+' / '+fmt(limit)+' · 主人另计 '+fmt(s.ownerChatCostCny)+'</span></div>'+
    (ratio===null?'': '<div class="spend-budget-track" role="meter" aria-label="今日计入预算限额的使用率" aria-valuemin="0" aria-valuemax="100" aria-valuenow="'+ratio.toFixed(1)+'" aria-valuetext="'+esc(fmt(used)+' / '+fmt(limit))+'"><i style="width:'+ratio.toFixed(2)+'%"></i></div>');
}

export function updateSpend(root,status) {
  root.querySelectorAll('[data-spend-card]').forEach(card=>{
    const summary=card.querySelector('[data-spend-snapshot]');
    const next=summaryText(status);
    if(summary&&summary.innerHTML!==next){
      summary.innerHTML=next;
      card.querySelector('[data-reload]')?.click();
    }else card.refreshDshBalance?.(false);
  });
}

export function spendCard(s={}) {
  return '<section class="card spend-dashboard" data-spend-card="1" aria-label="模型费用概览"><div class="spend-topbar"><div><span class="eyebrow">COST / 模型费用</span><h3>花费一览</h3></div>'+
    '<div class="spend-period"><select aria-label="账单时段" data-period><option value="1">今天</option><option value="7" selected>近 7 天</option><option value="30">近 30 天</option></select><button type="button" class="btn ghost sm" data-reload aria-label="刷新费用数据">刷新</button></div></div>'+
    '<div class="spend-snapshot" data-spend-snapshot>'+summaryText(s)+'</div>'+balanceBlock()+'<div data-spend-visual aria-busy="true"><div class="spend-loading" role="status">正在核对账本…</div></div>'+
    '<details class="bill-panel spend-details"><summary><b>费用明细</b><span>筛选、精确金额与 Token</span></summary><div class="bill-tools"><select aria-label="汇总方式" data-dim>'+Object.entries(dims).map(([k,v])=>'<option value="'+k+'">按'+v+'</option>').join('')+'</select><input type="search" placeholder="搜索 QQ 号、用途或日期" aria-label="筛选费用"></div><div data-items aria-live="polite"></div></details>'+
    '<p class="spend-footnote">全体模型请求，含主人聊天；不含本机算力或外部服务费。金额来自当前角色的使用账本。</p></section>';
}

export function spendRows(report, dim, query = '') {
  const rows = report.cells.filter(c=>Object.keys(dims).some(k=>String(c[k]??'').includes(query.trim())));
  const total = sum(rows);
  const groups = new Map();
  for (const c of rows) {
    if (!groups.has(c[dim])) groups.set(c[dim],[]);
    groups.get(c[dim]).push(c);
  }
  const items = [...groups].map(([label,list])=>({label,list,...sum(list)}))
    .sort((a,b)=>dim==='day'?String(b.label).localeCompare(String(a.label)):b.amount-a.amount);
  return '<div class="bill-total"><b>'+esc(report.from)+' 至 '+esc(report.to)+' · '+(rows.length?money(total.amount):'—')+'</b><span>'+total.calls+' 次请求 · 输入命中 '+rate(total)+' · 未命中 '+number(total.miss)+' tokens</span></div>'+
    (items.map(g=>'<details class="bill-item" data-bill-group="'+esc(String(g.label??''))+'"><summary><b>'+esc(g.label)+'</b><span>'+g.calls+' 次 · 命中 '+rate(g)+'</span><strong>'+money(g.amount)+'</strong></summary>'+
      '<div class="bill-track"><i style="width:'+(total.amount?100*g.amount/total.amount:0)+'%"></i></div>'+
      '<p>缓存输入 '+number(g.hit)+' / '+money(g.hitFee)+'　未命中输入 '+number(g.miss)+' / '+money(g.missFee)+'　输出 '+number(g.out)+' / '+money(g.outFee)+'</p>'+
      g.list.sort((a,b)=>String(b.day).localeCompare(String(a.day))||b.amount-a.amount).map(c=>'<div class="bill-line"><span>'+esc([...new Set(Object.keys(dims).filter(k=>k!==dim).map(k=>c[k]).filter(v=>v!==g.label))].join(' · '))+'</span><span>'+c.calls+' 次　'+money(c.amount)+'</span></div>').join('')+'</details>').join('') || '<p>本时段没有匹配的请求。</p>')+
    '<p class="bill-note">按模型用量估算，含主人聊天。抽帧、制图按调用工具和处理结果的整次请求归类，同一请求只计一次。混合请求单列，不含本机算力或外部服务费。群聊按触发者统计。分项独立取整。</p>'+
    '<p class="bill-note">本时段按旧轨迹匹配 '+esc(report.recovered??'未记录')+' 次，缺少用途记录 '+esc(report.unknown??'未记录')+' 次。旧记录仍计入会话总额。</p>';
}

export async function fetchSpendJson(url,{signal}={}){
  const res=await fetch(url,{method:'GET',credentials:'same-origin',cache:'no-store',headers:{accept:'application/json'},signal});
  if(!res.ok)throw Error(res.status===401?'登录已过期，请刷新登录':'费用读取失败，请重试');
  return res.json();
}
export function mountSpend(root, fetchJson=fetchSpendJson, signal=new AbortController().signal) {
  const card=root.querySelector('[data-spend-card]');
  if(!card)return;
  const period=card.querySelector('[data-period]'),dim=card.querySelector('[data-dim]'),input=card.querySelector('input'),out=card.querySelector('[data-items]'),visual=card.querySelector('[data-spend-visual]');
  let report, vm, ticket=0, selectedDay, lastPeriod, balanceReadAt=0;
  card.refreshDshBalance=(force=false)=>{
    if(signal.aborted||(!force&&Date.now()-balanceReadAt<60000))return;
    balanceReadAt=Date.now();void paintBalance(card,fetchJson,signal);
  };
  const draw=()=>{
    if(!report)return;
    const opened=new Set([...out.querySelectorAll('details[open][data-bill-group]')].map(d=>d.dataset.billGroup));
    out.innerHTML=spendRows(report,dim.value,input.value);
    out.querySelectorAll('[data-bill-group]').forEach(d=>{d.open=opened.has(d.dataset.billGroup)});
  };
  function select(button){
    const day=vm?.daily.find(d=>d.day===button.dataset.trendDay);if(!day)return;
    selectedDay=day.day;
    visual.querySelectorAll('[data-trend-day]').forEach(b=>b.setAttribute('aria-pressed',String(b===button)));
    visual.querySelector('[data-day-readout]').textContent=dayDescription(day);
  }
  async function load(){
    if(signal.aborted)return;
    card.refreshDshBalance(true);
    const seq=++ticket,days=period.value,changed=lastPeriod!==days;
    if(changed){report=null;vm=null;selectedDay=null;out.textContent='正在核对账本…';visual.innerHTML='<div class="spend-loading" role="status">正在核对账本…</div>';}
    lastPeriod=days;
    visual.setAttribute('aria-busy','true');card.querySelector('[data-reload]').disabled=true;
    try{
      const next=await fetchJson('/api/spend?days='+days,{signal});
      if(signal.aborted||ticket!==seq)return;
      vm=buildSpendOverview(next);
      if(vm.days!==Number(days))throw Error('账单返回时段不匹配');
      report=next;
      visual.innerHTML=spendOverviewHtml(vm,selectedDay);
      selectedDay=visual.querySelector('[aria-pressed="true"]')?.dataset.trendDay;
      visual.querySelectorAll('[data-trend-day]').forEach(button=>{button.addEventListener('click',()=>select(button));button.addEventListener('focus',()=>select(button));});
      draw();
    }catch{
      if(!signal.aborted&&ticket===seq){report=null;vm=null;visual.innerHTML='<div class="spend-error" role="status"><b>费用读取失败</b><span>没有可验证的统计，点击刷新重试。</span></div>';out.textContent='费用读取失败，请重试。'}
    }finally{
      if(!signal.aborted&&ticket===seq){visual.setAttribute('aria-busy','false');card.querySelector('[data-reload]').disabled=false;}
    }
  }
  period.onchange=load;dim.onchange=input.oninput=draw;card.querySelector('[data-reload]').onclick=load;
  void load();
}
