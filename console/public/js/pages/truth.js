import {api} from '../api.js';
import {esc,toast,fmtTime} from '../ui.js';

const endpoint='/api/memory/health';
const labels={stable:'长期',current:'有效',inference:'推断',dispute:'有争议',aging:'待复核',expired:'已过期',ambiguous:'对象不明'};
export async function mountHealth(host){
  try{
    const {items,pending,counts:c,sources,history}=await api.get(endpoint);
    if(!host.isConnected)return;
    const buttons=[];
    function button(title,row,review,action){
      const idx=buttons.push({row,review,action})-1;
      return '<button class="btn ghost sm" data-review="'+idx+'">'+title+'</button>';
    }
    function render(row,p){
      const status=p?.cause||row.status;
      const actions=[];
      if(!row?.secret && (row||status==='inference'))actions.push(button('核实 / 更正',row,p,'replace'));
      if(row&&!row.secret)actions.push(button('撤销',row,p,'cancel'),'<button class="btn ghost sm js-fact-history" data-id="'+row.id+'">历史</button>');
      if(p)actions.push(button('忽略建议',row,p,'dismiss'));
      return `<div class="truth-row"><div><small class="muted">${esc(labels[status])} · ${esc(p?.owner||row.owner)} · ${esc(row?.src||p.source)} ${row?'v'+row.rev:''} · ${esc(fmtTime(p?.created||row.at))}</small>
        <div><strong>${esc(row?.label||p.label)}</strong> ${esc(row?.text||'')}</div>
        ${p?.text?'<div>待核实 · '+esc(p.text)+'</div>':''}</div><div>${actions.join(' ')}</div></div>`;
    }
    host.innerHTML=`<section class="card truth"><h3>记忆健康</h3><div class="truth-counts">${[['有效',c.active],['待确认',c.pending],['争议',c.conflicts],['时效待核',c.aging],['失效版本',c.retired],['历次更正与撤销',c.corrections]].map(([k,v])=>'<div>'+k+' <strong>'+v+'</strong></div>').join('')}</div>
       <p class="muted">${Object.entries(sources).map(([k,v])=>esc(k)+' '+v).join(' · ')}。争议、过期和推断内容暂停主动引用。忽略争议后恢复原值。</p>
       <div id="factClaimHistory"></div><h4>待确认（最近 100 条）</h4>${pending.map(p=>render(items.find(x=>x.id===p.factId),p)).join('')||'暂无待确认内容'}
       <h4>事实与来源</h4>${items.map(r=>render(r,null)).join('')||'暂无记录'}
       <details><summary>最近版本活动</summary>${history.map(h=>'<p>'+esc(fmtTime(h.at))+' · #'+h.id+' · '+esc(h.relation)+'</p>').join('')}</details></section>`;
    for(const el of host.querySelectorAll('[data-review]'))el.onclick=async()=>{
      const {row,review,action}=buttons[el.dataset.review];
      const text=action==='replace'?prompt('请核实后填写完整的现行事实',review?.cause==='inference'?review.text:row.text):'';
      if(text===null||action==='cancel'&&!confirm('撤销这条事实并保留历史版本？'))return;
      el.disabled=true;
      try{
        await api.post(endpoint,{id:row?.id,rev:row?.rev,reviewId:review?.id,action,text});
        document.querySelector('.js-mem-tab[data-tab="health"]')?.click();
      }catch(e){toast(e.message);el.disabled=false;}
    };
  }catch(e){host.textContent='核验失败，'+e.message;}
}
