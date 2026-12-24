import { api } from '../api.js';
import { esc } from '../ui.js';
import {spendCard,mountSpend,fetchSpendJson} from './spend.js';

const valid = v => v != null && v !== '' && Number.isFinite(Number(v));
const money = v => valid(v) ? '¥' + Number(v).toFixed(3) : '—';
const pct = v => valid(v) ? (Number(v) * 100).toFixed(1) + '%' : '—';
const seconds = n => (Number(n || 0) / 1000).toFixed(1) + ' 秒';
const escNum = n => Number(n || 0).toLocaleString('zh-CN');

// 运行与费用：账单、缓存、上下文成本与协作调用效率放在同一页，避免 Studio 再混一个管理入口。
export async function renderRunCost(host, ctx = {}) {
  const controller=new AbortController();
  const signal=ctx.signal?AbortSignal.any([ctx.signal,controller.signal]):controller.signal;
  const root=document.createElement('div');root.className='run-cost-view';host.replaceChildren(root);
  root.innerHTML='<div class="card" role="status">正在读取运行与费用…</div>';
  const [c, studio] = await Promise.all([api.get('/api/cost'), api.get('/api/studio').catch(() => ({ stats: { count: 0, groups: [], tools: [] } }))]);
  if(signal.aborted||ctx.isCurrent?.()===false)return ()=>controller.abort();
  const st = studio.stats || {}; const groups = st.groups || []; const tools = st.tools || [];
  root.innerHTML = spendCard(c)+`<section class="card"><div class="card-head"><div><span class="eyebrow">运行与费用</span><h3>今天的真实调用账本</h3></div><button id="costRefresh" class="btn ghost sm" type="button">刷新</button></div>
    <div class="home-metrics cost-metrics"><div><small>今日总花费</small><b>${money(c.totalCostCny)}</b></div><div><small>计入预算限额</small><b>${money(c.limitedCostCny)}<span> / ${money(c.dailyLimitCny)}</span></b></div><div><small>主人聊天（不设上限）</small><b>${money(c.ownerChatCostCny)}</b></div><div><small>今日缓存命中</small><b>${pct(c.cacheHitRate)}</b></div><div><small>输入 Token</small><b>${escNum((c.buckets?.cacheHit || 0) + (c.buckets?.cacheMiss || 0))}</b></div><div><small>记录回合</small><b>${Number(c.turns || 0)}</b></div></div>
    <div class="budget-line"><span style="width:${Math.min(100, Math.max(0, Number(c.ratio || 0) * 100)).toFixed(1)}%"></span></div><small class="muted">限额只约束主动运行与对外互动，不限制主人和她的直接聊天。${c.peak ? ' 当前为高峰价格时段。' : ''}</small>
</section>
    <section class="card"><div class="card-head"><div><h3>任务效率与开销</h3><small class="muted">来自协作与调用统计，最近 ${Number(st.count || 0)} 条回合记录。</small></div></div>
      <div class="efficiency-grid">${groups.map(g => `<div class="efficiency-card"><div class="card-head"><b>${esc(g.label)}</b><span>${money(g.cost)}</span></div><div class="home-metrics mini"><div><small>模型调用</small><b>${Number(g.calls || 0)} 轮 · ${Number(g.turns || 0)} 回合</b></div><div><small>缓存命中</small><b>${g.hit + g.miss > 0 ? pct(g.hit / (g.hit + g.miss)) : '—'}</b></div><div><small>平均响应</small><b>${g.timed ? seconds(g.ms / g.timed) : '—'}</b></div><div><small>有工具进展</small><b>${Number(g.useful || 0)} 次</b></div></div><small class="muted">无进展 ${Number(g.noChange || 0)} 次 · 失败 ${Number(g.failed || 0)} 回合 · 模型累计 ${seconds(g.modelMs)}</small></div>`).join('') || '<p class="muted">还没有足够的回合记录。历史记录可能缺少耗时与进展字段，不用它们推断效率。</p>'}</div></section>
    <section class="card"><div class="card-head"><h3>工具返回量</h3><span class="tag">最近记录</span></div><div class="home-list">${tools.length ? tools.slice(0, 12).map(t => `<div class="home-progress"><b>${esc(t.name)}</b><small>${escNum(t.chars)} 字符 · ${Number(t.calls || 0)} 次 · 均耗时 ${seconds((t.ms || 0) / Math.max(1, t.calls || 1))} · 失败或未确认 ${Number(t.failed || 0)} · 重复或空结果 ${Number(t.repeat || 0)}</small></div>`).join('') : '<p class="muted">暂无工具记录。</p>'}</div></section>`;
  mountSpend(root,fetchSpendJson,signal);
  root.querySelector('#costRefresh')?.addEventListener('click',()=>{controller.abort();if(ctx.openPage)ctx.openPage('run-cost');else void renderRunCost(host,ctx)});
  return ()=>controller.abort();
}
