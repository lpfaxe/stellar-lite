import { api } from '../api.js';
import { esc, fmtTime, toast, confirmDialog } from '../ui.js';
const STATUS_LABEL = { pending: '等待中', sending: '发送中', sent: '已发送', failed: '发送失败', unknown: '结果未知', cancelled: '已取消', done: '已完成', needs_review: '需主人核对' };
const STATUS_CLASS = { pending: '', sending: 'warn', sent: 'ok', failed: 'err', unknown: 'warn', cancelled: '', done: 'ok', needs_review: 'err' };
const cycles = { '': '仅一次', daily: '每天', weekdays: '周一至周五', every3: '每三天', weekly: '每周', monthly: '每月同日', month_end: '每月最后一天' };
function cls(r) { return STATUS_CLASS[r.status] || ''; }
function rowHtml(it) {
  const label = [STATUS_LABEL[it.status] || it.status, it.repeat && cycles[it.repeat], it.parentKey?.startsWith('later:') && '稍后提醒'].filter(Boolean).join(' · ');
  const due = '<span title="' + esc(it.dueText || '') + '">' + esc(it.dueLabel || fmtTime(it.dueAt)) + '</span>';
  const over = it.status === 'pending' && Number(it.dueAt) <= Date.now();
  const err = it.lastError ? '<div class="muted" style="font-size:12px;color:var(--danger,inherit)">错误：' + esc(it.lastError) + '</div>' : '';
  const msg = it.messageId ? ' · 回执 ' + esc(it.messageId) : '';
  let buttons = '';
  if (it.status === 'pending') buttons = '<button type="button" class="btn ghost sm" data-rem-action="reschedule" data-id="' + esc(it.id) + '">改期</button> <button type="button" class="btn ghost sm" data-rem-action="cancel" data-id="' + esc(it.id) + '">取消</button>';
  else if (it.status === 'failed' || it.status === 'unknown') buttons = '<button type="button" class="btn sm" data-rem-action="retry" data-id="' + esc(it.id) + '">重发一次</button> <button type="button" class="btn ghost sm" data-rem-action="cancel" data-id="' + esc(it.id) + '">取消</button>';
  if (['sent','pending','failed','unknown'].includes(it.status)) buttons += '<button type="button" class="btn sm" data-rem-action="complete" data-id="' + esc(it.id) + '">完成本次</button>';
  if (it.status === 'sent') buttons += '<button type="button" class="btn ghost sm" data-rem-action="snooze" data-id="' + esc(it.id) + '">稍后提醒</button>';
  return '<div class="list-item" style="display:flex;justify-content:space-between;gap:10px;align-items:flex-start;flex-wrap:wrap;overflow-wrap:anywhere">' +
    '<div style="min-width:0;flex:1 1 230px"><div><b>' + esc(it.text) + '</b> <span class="pill ' + cls(it) + '">' + esc(label) + '</span>' + (over ? ' <span class="pill warn">已到期待发</span>' : '') + '</div>' +
    '<div class="muted" style="font-size:12px;margin-top:3px">原定 ' + due + ' · 尝试 ' + esc(String(it.attempts || 0)) + ' 次 · ID ' + esc(it.id) + msg + '</div>' + err + '</div>' +
    '<div class="row" style="gap:6px;flex-wrap:wrap">' + buttons + '</div></div>';
}
export async function renderReminders(host) {
  host.innerHTML = '<section class="card"><p class="muted">加载待办提醒…</p></section>';
  let data = null;
  async function load() {
    const r = await api.get('/api/reminders');
    if (!r || !r.ok) throw new Error(r?.message || '加载失败');
    data = r; render();
  }
  function render() {
    if (!data) return;
    if (!data.enabled) {
      host.innerHTML = '<section class="card"><h3>待办提醒已关闭</h3><p class="muted">需要主人配置 capabilities.todo=true。当前不领取、不发送，pending 原样保留。</p></section>'; return;
    }
    const items = Array.isArray(data.items) ? data.items : [];
    const active = items.filter((x) => !['sent','cancelled','done'].includes(x.status));
    const history = items.filter((x) => ['sent','cancelled','done'].includes(x.status));
    const urgent = active.filter((x) => ['failed','unknown','needs_review'].includes(x.status) || (x.status === 'pending' && Number(x.dueAt) <= Date.now()));
    const counts = data.counts || {};
    host.innerHTML =
      '<section class="card" style="margin-bottom:14px"><div class="card-head"><div><h3>待办提醒</h3><small class="muted">只发给主人私聊；到点由服务端 Runner 直接发送，不叫醒模型。仅主人本人可新建/改期/取消。</small></div><button id="remRefresh" class="btn ghost sm" type="button">刷新</button></div>' +
      '<p class="muted" style="font-size:12px">Runner 每 ' + esc(String(Math.round((Number(data.tickMs) || 15000) / 1000))) + ' 秒查库，每次最多领取 ' + esc(String(data.batchSize || 3)) + ' 条；时区 ' + esc(data.timeZone || 'Asia/Shanghai') + '；pending ' + esc(String(counts.pending || 0)) + ' / sent ' + esc(String(counts.sent || 0)) + ' / failed ' + esc(String(counts.failed || 0)) + ' / unknown ' + esc(String(counts.unknown || 0)) + '。</p>' +
      (urgent.length ? '<div class="card" style="border-color:var(--danger,#c33);padding:10px;margin-top:8px"><b>需要关注：</b>有 ' + urgent.length + ' 条已到期未发、失败或结果未知。失败/unknown 不自动重发，请核对后点「重发一次」或取消。</div>' : '') +
      '<form id="remCreateForm" class="row" style="gap:8px;align-items:center;margin-top:10px;flex-wrap:wrap">' +
        '<input id="remText" type="text" maxlength="300" required placeholder="提醒我什么事（1–300字）" style="flex:2;min-width:260px" autocomplete="off">' +
        '<input id="remDue" type="text" maxlength="100" required placeholder="明天 09:00 / 30分钟后 / 2026-12-17 09:30" style="flex:1;min-width:220px" autocomplete="off">' +
        '<select id="remRepeat" aria-label="重复周期">' + Object.entries(cycles).map(([k,v]) => '<option value="' + k + '">' + v + '</option>').join('') + '</select>' +
        '<button type="submit" class="btn sm">新建提醒</button>' +
      '</form>' +
      '<small class="muted">首次提醒须在一年内。周一至周五不计节假日调整，每月同日遇短月取月末。离线期间错过多次只补发一次。完成仅结束本次，取消下一条待发提醒可终止周期。QQ 引用提醒回复「办好了」或「半小时后再叫我」即可处理。</small></section>' +
      '<section class="card" style="margin-bottom:14px"><div class="card-head"><h3>即将到来 / 待处理</h3><span class="tag">' + active.length + ' 条</span></div><div class="list">' + (active.length ? active.map(rowHtml).join('') : '<p class="muted">当前没有待处理提醒。</p>') + '</div></section>' +
      '<section class="card"><div class="card-head"><h3>已发送及历史记录</h3><span class="muted">' + history.length + ' 条（已发送 / 已取消 / 完成）</span></div><div class="list">' + (history.length ? history.map(rowHtml).join('') : '<p class="muted">暂无历史记录。</p>') + '</div></section>';
    host.querySelector('#remRefresh')?.addEventListener('click', async () => { try { await load(); } catch (e) { toast(e.message, true); } });
    host.querySelector('#remCreateForm')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const text = host.querySelector('#remText')?.value || ''; const dueAt = host.querySelector('#remDue')?.value || '';
      if (!text.trim()) { toast('请输入提醒内容', true); return; }
      try {
        const r = await api.post('/api/reminders', { action: 'create', text, dueAt, repeat: host.querySelector('#remRepeat').value });
        host.querySelector('#remText').value = ''; host.querySelector('#remDue').value = '';
        toast(r.item.deduped ? '已有相同待办提醒，未重复创建。' : '已创建提醒，首次时间 ' + r.item.dueLabel);
        await load();
      } catch (err) { toast(err.message || String(err), true); }
    });
    host.querySelectorAll('[data-rem-action]').forEach((btn) => btn.addEventListener('click', async () => {
      const id = btn.dataset.id; const action = btn.dataset.remAction; const item = items.find((x) => x.id === id);
      if (action === 'complete' || action === 'snooze') {
        const dueAt = action === 'snooze' ? window.prompt('何时再次提醒？', '30分钟后')?.trim() : '';
        if (action === 'snooze' && !dueAt) return;
        if (action === 'complete' && !await confirmDialog({ title: '确认完成这一次？', message: '本次尚未发送的稍后提醒会一起取消。后续周期继续。', confirmText: '完成本次' })) return;
        btn.disabled = true;
        try {
          const r = await api.post('/api/reminders', { action, id, dueAt });
          toast(action === 'complete' ? '已完成本次提醒' : (r.item.deduped ? '已有稍后提醒 ' : '下次提醒 ') + r.item.dueLabel);
          await load();
        } catch (err) { toast(err.message, true); }
        finally { btn.disabled = false; }
        return;
      }
      if (action === 'reschedule') { const dueAt = window.prompt('新的提醒时间（如 明天 09:00、30分钟后、2026-12-17 09:30）', ''); if (!dueAt || !dueAt.trim()) return; try { await api.post('/api/reminders', { action: 'reschedule', id, dueAt: dueAt.trim() }); toast('已改期'); await load(); } catch (err) { toast(err.message, true); } return; }
      if (action === 'cancel') { const ok = await confirmDialog({ title: '取消这条提醒？', message: item?.repeat && !item.advanced ? '取消这条待发提醒会终止以后的重复。' : '取消后将不再发送本次提醒。', confirmText: '取消提醒', danger: true }); if (!ok) return; try { await api.post('/api/reminders', { action: 'cancel', id }); toast('已取消'); await load(); } catch (err) { toast(err.message, true); } return; }
      if (action === 'retry') { const ok = await confirmDialog({ title: '由主人手动重发一次？', message: '只用于 failed/unknown。OneBot 不提供幂等键，手动重发可能导致主人收到重复消息；请先确认上次确实没收到。', confirmText: '重发一次', danger: true }); if (!ok) return; try { await api.post('/api/reminders', { action: 'retry', id }); toast('已重新排队，下次 Runner tick 发送。'); await load(); } catch (err) { toast(err.message, true); } }
    }));
  }
  try { await load(); } catch (err) { host.innerHTML = '<section class="card"><h3>待办提醒加载失败</h3><p class="muted">' + esc(err.message || String(err)) + '</p><button id="remRetry" class="btn sm">重试</button></section>'; host.querySelector('#remRetry')?.addEventListener('click', () => renderReminders(host), { once: true }); }
}
