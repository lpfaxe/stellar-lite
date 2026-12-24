import { esc } from '../ui.js';
import { normalizeDrives } from './life-v2.js';

const names = ['好奇心','探索欲','求知欲','创作欲','表达欲','完成欲','整理欲','社交意愿'];
const seedLabels = {ready:'可用',seeds_disabled:'未开启',seed_check_failed:'读取失败',seed_limit:'今日探索次数已用完',budget_unavailable:'预算暂停',no_fresh_seed:'等待新题目',no_compliant_seed:'所需工具或能力不可用'};
const clamp = v => Math.max(0,Math.min(100,Number(v)||0));
const clock = t => t && Number.isFinite(+t) ? new Date(+t).toLocaleString('zh-CN',{month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hour12:false}) : '';
const delta = n => n == null ? '' : (n>0?'+':'') + Number(n.toFixed(2));

function coords(i,r) {
  const a = i*Math.PI/4;
  return [150+Math.sin(a)*r,136-Math.cos(a)*r].map(v=>v.toFixed(1));
}
function polygon(values,cls) {
  return '<polygon class="'+cls+'" points="'+values.map((v,i)=>coords(i,clamp(v)*.92).join(',')).join(' ')+'"/>';
}
function radar(rows) {
  if (!rows.every(d=>d.present)) return '<p class="muted">八维数据尚未齐全，暂不绘制。</p>';
  const grid = [25,50,75,100].map(n=>polygon(rows.map(()=>n),'orbit-ring')).join('');
  return '<svg class="orbit-map" viewBox="0 0 300 274" role="img" aria-label="八维动机，实线为当前值，虚线为长期基线">'+grid+
    rows.map((d,i)=>{const [x,y]=coords(i,92),[tx,ty]=coords(i,116);
      return '<path d="M150 136 L'+x+' '+y+'"/><text x="'+tx+'" y="'+ty+'" dy=".35em" text-anchor="middle">'+esc(d.label)+'</text>';}).join('')+
    polygon(rows.map(d=>d.baseline),'orbit-base')+polygon(rows.map(d=>d.value),'orbit-shape')+
    rows.map((d,i)=>{const [x,y]=coords(i,clamp(d.value)*.92);return '<circle cx="'+x+'" cy="'+y+'" r="3.6"/>';}).join('')+'</svg>';
}

export function pulseHtml(life = {}) {
  const rows = normalizeDrives(life.drives);
  const preferred = rows.reduce((best,d,i)=>(d.events[0]?.at||0)>(rows[best].events[0]?.at||0)?i:best,2);
  const detail = (d,i) => '<div data-drive-info="'+i+'" '+(i===preferred?'':'hidden')+'><b>'+names[i]+' · '+(d.present?Math.round(d.value):'—')+'</b>　基线 '+esc(d.baseline)+' · 半衰期 '+esc(d.halfLifeHours)+' 小时'+
    (d.events.length?d.events.map(e=>'<p><time>'+esc(clock(e.at))+'</time>　'+esc(e.reason)+'　<b>'+delta(e.delta)+'</b></p>').join(''):'<p>尚无可核验的变化记录。</p>')+'</div>';
  return '<section class="card orbit-pulse"><div class="orbit-heading"><h3>动机分布</h3><span>'+(!rows.some(d=>d.present)?'数据暂不可用':life.drivesEnabled===false?'仅预览':'实线为当前值 · 虚线为基线')+'</span></div>'+
    '<div class="orbit-body"><div class="orbit-plot">'+radar(rows)+'</div><div class="orbit-list">'+rows.map((d,i)=>
      '<button type="button" data-dimension="'+i+'" aria-pressed="'+(i===preferred)+'"><span>'+names[i]+'</span><b>'+(d.present?Math.round(d.value):'—')+'</b>'+
      '<i><em style="width:'+clamp(d.value)+'%"></em></i></button>').join('')+'</div></div>'+
    '<div class="orbit-info" aria-live="polite">'+rows.map(detail).join('')+'</div></section>';
}

export function mountPulse(root) {
  const panel = root.querySelector('.orbit-pulse');
  if(!panel)return;
  panel.querySelectorAll('[data-dimension]').forEach(b=>b.onclick=()=>{
    const index=b.dataset.dimension;
    panel.querySelectorAll('[data-dimension]').forEach(el=>el.setAttribute('aria-pressed',String(el===b)));
    panel.querySelectorAll('[data-drive-info]').forEach(el=>el.hidden=el.dataset.driveInfo!==index);
    panel.querySelectorAll('circle').forEach((el,i)=>el.setAttribute('r',String(i===Number(index)?6:3.6)));
  });
}

export function directionsHtml(d={}) {
  const pool=d.seedStatus, x=d.exploration;
  const options=Array.isArray(pool?.options)?pool.options:[];
  const projects=(Array.isArray(d.interests)?d.interests:[]).filter(p=>p && ['active','candidate','waiting'].includes(p.status));
  const heading=x?.available && x?.title ? x.title : '暂无选中的方向';
  const detail=x?.available ? x.nextStep||x.next : x?.reason==='project_cooldown'?'已有项目在等待下一次检查。':x?.reason==='below_threshold'?'暂时没有达到动机阈值的方向。':'等有合适的材料再继续。';
  return '<section class="card orbit-directions"><div class="orbit-heading"><h3>探索计划</h3><span>'+projects.length+' 个在途项目</span></div>'+
    '<div class="orbit-next"><small>'+(x?.isSeed?'可尝试的新题目':'候选下一步')+'</small><h3>'+esc(heading)+'</h3><p>'+esc(detail)+'</p></div>'+
    '<details><summary>兴趣种子 · '+esc(seedLabels[pool?.reason]||'暂无数据')+'<span>'+options.length+' 个备选</span></summary>'+
    (Number.isFinite(pool?.remaining)?'<p>今日无项目探索剩余 '+pool.remaining+' 次。仍受总预算和安静时段限制。</p>':'')+
    options.map(r=>'<div class="orbit-topic"><span>'+esc(r.title)+'</span><small>'+(r.sourceType==='local_creation'?'创作':'查证')+'</small></div>').join('')+'</details>'+
    '<div class="orbit-projects">'+projects.slice(0,3).map(p=>'<div class="orbit-topic"><span>'+esc(p.title)+'</span><small>'+({active:'进行中',waiting:'等待中',candidate:'候选'})[p.status]+'</small></div>').join('')+'</div></section>';
}

export function historyHtml(d={}) {
  const rows=Array.isArray(d.selectionAudit)?d.selectionAudit.slice(-10).reverse():[];
  const actions={dispatched:'已派发',shadow:'仅预览',waited:'等待',rested:'休息',none:'未执行',blocked:'已拦截'};
  const reasons={budget:'预算不足',source_tried:'今日已尝试',quiet_hours:'安静时段',no_candidate:'暂无方向',below_threshold:'动机不足',cooldown:'冷却中',project_cooldown:'等待项目',seed:'兴趣种子',project:'已有项目',no_project_limit:'探索次数已用完'};
  return '<details class="card orbit-history"><summary>最近的选择记录 · '+rows.length+'</summary>'+
    (rows.map(r=>'<div class="orbit-topic"><time>'+esc(clock(r.at))+'</time><span>'+esc(r.chosenTitle||r.candidates?.find(c=>c.selected)?.title||reasons[r.reason]||'没有选中项目')+'</span><small>'+esc(actions[r.actualAction]||'检查')+' · '+esc(reasons[r.reason]||r.reason||'—')+'</small></div>').join('')||'<p>还没有记录。</p>')+'</details>';
}
