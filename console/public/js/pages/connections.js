import { api } from '../api.js';
import { esc, toast } from '../ui.js';

// 只读连接总览：统一 QQ、B站、小镇、模型的状态口径。登录与通道写操作各有唯一归属页。
export async function renderConnections(host, ctx = {}) {
  let status = null; let failed = '';
  async function load() {
    failed = '';
    try { status = await api.get('/api/status'); } catch (err) { failed = err?.message || String(err); }
    draw();
  }
  function draw() {
    if (!status) { host.innerHTML = `<section class="card"><h3>连接状态读取失败</h3><p class="mode-error">${esc(failed)}</p><button id="connRetry" class="btn ghost" type="button">重试</button></section>`; host.querySelector('#connRetry').onclick = load; return; }
    const s = status; const qq = s.qq || {}; const bili = s.bili || {}; const town = s.town || {}; const model = s.model || {}; const h = s.health || {}; const dev = Boolean(ctx.isDevMode?.());
    const qqOk = Boolean(qq.enabled && qq.loggedIn && qq.wsConnected && !qq.stale);
    const qqText = !qq.enabled ? '未启用' : qq.stale ? '心跳超时' : qqOk ? '在线' : qq.loggedIn ? 'WebSocket 未连线' : '未登录';
    const townText = town.running && town.connected ? '在线' : town.enabled ? '正在连接' : '待机';
    const rows = [
      { name: 'QQ / OneBot', state: qqText, ok: qqOk, detail: qq.nickname ? `${qq.nickname}${qq.selfId ? ' · ' + qq.selfId : ''}` : (qq.lastError || '账号登录与收发通道'), page: dev ? 'channels' : '', action: '通道与登录策略' },
      { name: 'B站', state: bili.enabled ? '能力已开启' : '已关闭', ok: Boolean(bili.enabled), detail: '动态浏览、字幕与互动开关以通道页为准；这里不重复登录入口', page: 'bili', action: '查看 B 站今日' },
      { name: '鱼缸小镇', state: townText, ok: Boolean(town.running && town.connected), detail: town.townName ? String(town.townName) : '可选的小镇桥接；关闭时零后台唤醒', page: 'town', action: '小镇与桥接' },
      { name: '模型', state: model.apiKeySet ? '凭据已配置' : '缺少 API Key', ok: Boolean(model.apiKeySet), detail: `${model.model || '模型'} · 思考深度 ${model.reasoningEffort || '默认'}（统一在「大脑与模型」修改）`, page: dev ? 'brain' : '', action: '模型与角色设置' },
      { name: '事件投递', state: Number(h.outbox?.pending) > 0 ? `待投递 ${Number(h.outbox.pending)}` : '空闲', ok: !(Number(h.outbox?.pending) > 0), detail: `事件队列待处理 ${Number(h.eventBus?.pendingCount || 0)} · 失败 ${Number(h.eventBus?.failureCount || 0)} · 丢弃 ${Number(h.eventBus?.droppedCount || 0)}`, page: 'health', action: '运行体检' },
    ];
    host.innerHTML = `<section class="card"><div class="card-head"><div><span class="eyebrow">统一连接摘要</span><h3>只看状态；修改去各自唯一的入口</h3></div><button id="connReload" class="btn ghost sm" type="button">重新体检</button></div>
      <div class="conn-list">${rows.map(r => `<div class="conn-row"><span class="conn-dot ${r.ok ? 'ok' : 'warn'}" aria-hidden="true"></span><div class="conn-copy"><b>${esc(r.name)}</b><small>${esc(r.detail)}</small></div><div class="conn-side"><span class="pill ${r.ok ? 'ok' : 'warn'}"><i></i>${esc(r.state)}</span>${r.page ? `<button class="link-btn" type="button" data-open-page="${esc(r.page)}">${esc(r.action)} ›</button>` : '<small class="muted">需要显式打开开发者模式</small>'}</div></div>`).join('')}</div>
      ${s.lastFailure ? `<p class="mode-warning"><b>最近失败：</b>${esc(String(s.lastFailure.error || s.lastFailure.reason || '').slice(0, 160))}</p>` : ''}
      <p class="mode-note">这里的「在线」只说明当前连接与能力状态，不代表刚完成过一次真实调用。要追查具体问题请到运行体检或维护页。</p></section>`;
    host.querySelector('#connReload')?.addEventListener('click', async () => { try { await load(); toast('状态已刷新'); } catch (err) { toast(err.message, true); } });
    host.querySelectorAll('[data-open-page]').forEach(b => b.onclick = () => ctx.openPage?.(b.dataset.openPage));
  }
  await load();
}
