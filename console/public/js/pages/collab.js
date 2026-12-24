import { api } from '../api.js';
import { esc, confirmDialog, toast } from '../ui.js';
const stages={draft:'初稿',critique:'审阅',independent:'独立意见',combine:'汇总'};
const cost=n=>'¥'+Number(n||0).toFixed(5);
// 「一起想一想」只保留真实协作；费用/耗时/工具效率统计已集中到 管理 → 运行与费用。
export async function renderCollab(host) {
  const {peer,paired}=await api.get('/api/studio');
  const peerName=peer==='cetus'?'Cetus':peer==='vela'?'Vela':'未指定';
  host.innerHTML=`<section class="card"><div class="card-head"><div><span class="eyebrow">共同思考</span><h3>一起想一想</h3></div><span class="pill ${peer&&paired?'ok':'warn'}"><i></i>${peer&&paired?'协作方 · '+peerName:'尚未配对'}</span></div>
    <form id="studioForm" class="studio-stack"><label class="field"><span>这次想一起想清楚什么？</span><textarea rows="5" maxlength="3000" required placeholder="写下问题或粘贴一段方案。两边只看到你这次选择共享的内容。" aria-label="协作问题"></textarea></label>
    <div class="row"><label class="field"><span>协作方式</span><select aria-label="协作方式"><option value="independent">各自回答，再汇总</option><option value="review">我写初稿，对方审阅</option><option value="discussion">初稿、审阅、修订</option></select></label><button class="btn" type="submit" ${peer&&paired?'':'disabled'} style="align-self:end;min-height:44px">开始协作</button></div>
    <small class="muted">每次 2–3 次模型请求，两边分别计费。仅共享本次问题和所需回答，不读取私聊、记忆或工具。统计与费用在「管理 → 运行与费用」。</small></form>
    <div id="studioOutput" aria-live="polite" class="studio-stack"></div></section>`;
  const form=host.querySelector('form'),out=host.querySelector('#studioOutput'),submit=form.querySelector('button');
  let sending=false;
  form.onsubmit=async e=>{
    e.preventDefault(); if(sending) return; const topic=form.querySelector('textarea').value.trim(),mode=form.querySelector('select').value;
    if(!topic) { toast('先写下这次要共同思考的问题', true); return; }
    if(!await confirmDialog({title:'与 '+peerName+' 共享本次问题？',message:mode==='independent'?'仅共享问题。两边独立回答后由当前角色汇总。':'共享问题和当前角色的初稿，供对方审阅。',confirmText:'确认协作'})) return;
    sending=true; submit.disabled=true; out.textContent='正在等待回答，请保留此页面…';
    try { const r=await api.post('/api/studio',{topic,mode,confirm:true}); out.innerHTML=(r.parts||[]).map(p=>`<article class="studio-group"><div class="card-head"><b>${esc(p.name)} · ${esc(stages[p.stage])}</b><small>${cost(p.cost)}</small></div><div style="white-space:pre-wrap">${esc(p.text)}</div></article>`).join(''); if(!r.ok) out.append(r.message); }
    catch(err) {out.textContent=err.message;toast(err.message,true);} finally { sending=false; submit.disabled=!(peer&&paired); }
  };
}
