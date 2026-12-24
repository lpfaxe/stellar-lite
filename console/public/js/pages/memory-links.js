import { api } from '../api.js';
import { esc, fmtTime } from '../ui.js';

const states = { probation: '观察中', active: '活跃', cold: '休眠', superseded: '已更正', cancelled: '已撤销' };
const relations = { initial: '首次记录', new: '新建', corrected: '更正', rectified: '纠错', supplemented: '补充', cancelled: '撤销', reaffirmed: '再次确认' };
function label(row) {
  const cls = row.state === 'active' ? 'ok' : row.state === 'superseded' ? 'warn' : '';
  return `<span class="pill ${cls}">${esc(states[row.state] || row.state)}</span>`;
}
function entry(row) {
  return `<button class="btn ghost sm" type="button" style="display:flex;width:100%;text-align:left;justify-content:space-between;white-space:normal;height:auto;overflow-wrap:anywhere" data-type="${row.type}" data-id="${esc(row.id)}">
    <span>${esc(row.title)}<br><small class="muted">${esc(fmtTime(row.at))}${row.shared ? ' · 共用词 ' + esc(row.shared.slice(0,3).join('、')) : ''}</small></span>${label(row)}</button>`;
}
function detail(data) {
  const r = data.selected;
  const chain = data.chain.map(node => `<li style="border-left:2px solid var(--agent-accent);padding:6px 12px;list-style:none">
    ${label(node)} <small>${node.revision ? '第 ' + node.revision + ' 版 · ' + esc(relations[node.relation] || node.relation) + ' · ' : ''}${esc(fmtTime(node.at))}</small>
    <div>${esc(node.title)}</div></li>`).join('');
  return `<h3>${esc(r.title)}</h3>${label(r)}
    ${r.type === 'topic' ? `<p>活跃度 <meter min="0" max="1" value="${Number(r.activation)}"></meter> ${Number(r.activation).toFixed(2)} · 命中 ${Number(r.hits)} 次</p>
      <small>最近命中 ${esc(fmtTime(r.lastHit))} · ${r.pending ? '待整理' : '无待整理标记'}</small>` : ''}
    <h4>${r.type === 'fact' ? '更正记录 · 最新在前' : '话题沿革 · 从所选话题向后'}</h4>
    <ol style="padding:0">${chain || '<li>暂无可显示版本</li>'}</ol>
    <h4>可能有关的话题</h4><p class="muted">根据标题中的共同词语匹配，仅供查阅。</p>
    <div class="list">${data.related.map(entry).join('') || '<small>当前样本未发现相似标题。</small>'}</div>`;
}
export async function renderMemoryLinks(host) {
  const data = await api.get('/api/memory/links');
  const rows = [...data.topics, ...data.facts];
  host.innerHTML = `<div style="display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,340px),1fr));gap:16px;align-items:start;overflow-wrap:anywhere">
    <section class="card">
      <h3>我的记忆线索</h3>
      <p class="muted">当前角色与主人的私聊话题及主人事实。只读抽样，隐藏已屏蔽话题和秘密事实。</p>
      <div class="row" style="gap:8px;flex-wrap:wrap">
        <select aria-label="记忆类型或状态" data-filter>
          <option value="topic">话题 · ${data.topics.length}</option><option value="fact">事实 · ${data.facts.length}</option>
          <option value="pending">待整理预览 · ${data.pending.length}</option>
          ${Object.entries(states).map(([k,v]) => `<option value="${k}">${v}</option>`).join('')}
        </select>
        <input data-search aria-label="筛选标题" placeholder="在样本里查标题" style="min-width:0;flex:1">
      </div>
      <p class="muted" data-caption></p>
      <div class="list" data-items style="max-height:46vh;overflow:auto"></div>
      <form class="row" data-direct style="flex-wrap:wrap;margin-top:12px;gap:6px">
        <select aria-label="按编号查询类型" name="type"><option value="topic">话题</option><option value="fact">事实</option></select>
        <input name="id" required maxlength="128" aria-label="记忆编号" placeholder="完整编号" style="flex:1;min-width:0">
        <button type="submit" class="btn sm">查编号</button>
      </form>
    </section>
    <section class="card" data-detail aria-live="polite">选择一条记忆查看沿革和关联。</section></div>`;
  const filter = host.querySelector('[data-filter]');
  const search = host.querySelector('[data-search]');
  const panel = host.querySelector('[data-detail]');
  let serial = 0;
  async function select({ type, id }) {
    const token = ++serial;
    panel.textContent = '正在查找…';
    try {
      const result = await api.get('/api/memory/links?' + new URLSearchParams({ type, id }));
      if (serial === token) panel.innerHTML = detail(result);
    } catch (e) { if (serial === token) panel.textContent = e.message; }
  }
  function show() {
    const key = filter.value;
    const result = rows.filter(r => (r.type === key || r.state === key || (key === 'pending' && r.type === 'topic' && data.pending.includes(r.id))) &&
      r.title.toLowerCase().includes(search.value.trim().toLowerCase()));
    host.querySelector('[data-caption]').textContent = data.unconfigured ? '尚未设置主人账号。' : key === 'pending'
      ? '预览最近最多 8 条待整理话题。不会触发整理或调用模型。' : '当前样本命中 ' + result.length + ' 条，未列出的可按编号查找。';
    host.querySelector('[data-items]').innerHTML = result.map(entry).join('') || '<small>暂无匹配记忆</small>';
  }
  show();
  filter.onchange = show;
  search.oninput = show;
  host.querySelector('[data-direct]').onsubmit = e => {
    e.preventDefault();
    select(Object.fromEntries(new FormData(e.target)));
  };
  const click = e => {
    const button = e.target.closest('button[data-id][data-type]');
    if (button) select(button.dataset);
  };
  panel.onclick = click;
  host.querySelector('[data-items]').onclick = click;
}
