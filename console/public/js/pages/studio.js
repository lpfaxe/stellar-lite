import { api } from '../api.js';
import { esc, confirmDialog, toast } from '../ui.js';

const stages={draft:'初稿',critique:'审阅',independent:'独立意见',combine:'汇总'};
const seconds=n=>(n/1000).toFixed(1)+' 秒';
const cost=n=>'¥'+Number(n||0).toFixed(5);
const tile=(k,v)=>'<div class="stat-tile"><small>'+k+'</small><b>'+esc(String(v))+'</b></div>';
export async function renderStudio(host) {
  const {peer,paired,stats}=await api.get('/api/studio');
  const peerName=peer==='cetus'?'Cetus':peer==='vela'?'Vela':'未指定';
  host.innerHTML=`<section class="card">
    <div class="card-head"><h3>一起想一想</h3><span class="pill ${peer&&paired?'ok':'warn'}">${peer&&paired?'协作方 · '+peerName:'尚未配对'}</span></div>
    <form id="studioForm" class="studio-stack">
    <textarea rows="5" maxlength="3000" required placeholder="写下问题或粘贴一段方案。两边只看到你这次选择共享的内容。" aria-label="协作问题"></textarea>
    <div class="row"><select aria-label="协作方式">
      <option value="independent">各自回答，再汇总</option><option value="review">我写初稿，对方审阅</option><option value="discussion">初稿、审阅、修订</option>
    </select><button class="btn" type="submit" ${peer&&paired?'':'disabled'}>开始协作</button></div>
    <small class="muted">每次 2–3 次模型请求，两边分别计费。仅共享本次问题和所需的回答，不读取私聊、记忆或工具。</small></form>
    <div id="studioOutput" aria-live="polite" class="studio-stack"></div></section>
    <section class="card"><div class="card-head"><h3>近期调用分析</h3><span class="muted">最近 ${stats.count} 条回合记录</span></div>
    <div class="studio-grid">${stats.groups.map(g=>`<div class="studio-group">
      <div class="card-head"><b>${esc(g.label)}</b><b>${cost(g.cost)}</b></div>
      <small>${g.turns} 回合 · ${g.calls} 轮模型调用 · ${g.failed} 回合失败</small>
      <div class="studio-grid">${tile('缓存命中',g.hit+g.miss?Math.round(100*g.hit/(g.hit+g.miss))+'%':'—')}${tile('平均耗时',g.timed?seconds(g.ms/g.timed):'—')}</div>
      <small class="muted">工具有进展 ${g.useful} 次 · 无进展 ${g.noChange} 次 · 模型累计 ${seconds(g.modelMs)}</small>
    </div>`).join('')||'<p class="muted">新回合结束后显示费用与耗时。</p>'}</div>
    <small class="muted">仅统计已记录的调用。历史记录可能缺少耗时和进展字段。完整账单请看总览。</small>
    </section><section class="card"><h3>工具返回量排行</h3>
    ${stats.tools.map(t=>`<div class="list-item studio-line"><b>${esc(t.name)}</b><span>${t.chars.toLocaleString()} 字符 · ${t.calls} 次 · 均耗时 ${seconds(t.ms/t.calls)}</span>
      <small class="muted">失败或未确认 ${t.failed} · 重复或空结果 ${t.repeat}</small></div>`).join('')||'<p class="muted">暂无工具记录</p>'}</section>`;
  const form=host.querySelector('form'),out=host.querySelector('#studioOutput');
  form.onsubmit=async e=>{
    e.preventDefault();
    const topic=form.querySelector('textarea').value.trim(),mode=form.querySelector('select').value;
    if (!topic || !await confirmDialog({title:'与 '+peerName+' 共享本次问题？',message:mode==='independent'?'仅共享问题。两边独立回答后由当前角色汇总。':'共享问题和当前角色的初稿，供对方审阅。',confirmText:'确认协作'})) return;
    form.querySelector('button').disabled=true;
    out.textContent='正在等待回答，请保留此页面…';
    try {
      const r=await api.post('/api/studio',{topic,mode,confirm:true});
      out.innerHTML=(r.parts||[]).map(p=>`<article class="studio-group"><div class="card-head"><b>${esc(p.name)} · ${esc(stages[p.stage])}</b><small>${cost(p.cost)}</small></div><div style="white-space:pre-wrap">${esc(p.text)}</div></article>`).join('');
      if (!r.ok) out.append(r.message);
    } catch(err) {out.textContent=err.message;toast(err.message,true);}
    finally { form.querySelector('button').disabled=false; }
  };
}
