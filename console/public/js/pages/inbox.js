import { api } from '../api.js';
import { confirmDialog, esc, fmtTime, toast } from '../ui.js';

const SRC_LABEL = { qq: 'QQ', bili: 'B站', qzone: 'QQ空间', town: '鱼缸小镇', system: '系统' };
const ST_LABEL = {
  pending: '待处理',
  processing: '处理中',
  done: '已处理',
  skipped: '已忽略',
  logged: '已记录',
  failed: '失败',
  needs_review: '待复核',
};
const NOTIFY_LABEL = {
  none: '',
  notify_later: '待顺口转告',
  notify_now: '需立即告知',
  notified: '已转告主人',
};

const state = {
  day: '',
  source: '',
  status: '',
};

export async function renderInbox(host, { refreshStatusBar, getIdentity }) {
  const selfName = getIdentity?.()?.selfName || 'AI';
  const qs = new URLSearchParams();
  if (state.day) qs.set('day', state.day);
  if (state.source) qs.set('source', state.source);
  if (state.status) qs.set('status', state.status);

  const [data, aprRes, askRes] = await Promise.all([
    api.get(`/api/inbox?${qs.toString()}`),
    api.get('/api/approvals?status=pending').catch(() => ({ items: [] })),
    api.get('/api/ask-owner?status=pending').catch(() => ({ items: [] })),
  ]);
  const pendingApprovals = aprRes.items || [];
  const pendingQuestions = askRes.items || [];
  state.day = data.day || '';
  const st = data.stats || {};
  const cfg = data.config || {};
  const items = data.items || [];
  const notifyPending = Number(st.notifyLater || 0) + Number(st.notifyNow || 0);

  host.innerHTML = `
    <section class="grid-4">
      <div class="stat-tile"><small>今日入箱总数</small><b>${esc(st.total || 0)}</b><span class="muted">QQ ${esc(st.bySource?.qq || 0)} · B站 ${esc(st.bySource?.bili || 0)} · 空间 ${esc(st.bySource?.qzone || 0)} · 小镇 ${esc(st.bySource?.town || 0)}</span></div>
      <div class="stat-tile"><small>待处理（pending）</small><b>${esc(st.pending || 0)}</b><span class="muted">已处理 ${esc(st.done || 0)} · 已忽略 ${esc(st.skipped || 0)}</span></div>
      <div class="stat-tile"><small>需人工复核</small><b>${esc(st.needsReview || 0)}</b><span class="muted">重启保护 / 失败 ${esc(st.failed || 0)}</span></div>
      <div class="stat-tile"><small>待转告主人</small><b>${esc(notifyPending)}</b><span class="muted">${st.archived ? '当日已归档记忆池' : '当日尚未归档'}</span></div>
    </section>

    ${(pendingApprovals.length || pendingQuestions.length) ? `
      <section class="card" style="border-color:color-mix(in srgb,var(--accent) 45%,var(--line))">
        <div class="card-head">
          <h3>待审批与请示（${esc(pendingApprovals.length + pendingQuestions.length)} 项）</h3>
          <span class="tag dynamic">需主人确认</span>
        </div>
        <div class="list">
          ${pendingApprovals.map((a) => `
            <div class="list-item" style="align-items:flex-start;gap:12px">
              <div style="flex:1;min-width:0">
                <div class="row" style="gap:6px;flex-wrap:wrap;margin-bottom:4px">
                  <span class="tag dynamic">审批单</span>
                  <b>${esc(a.label || a.action)}</b>
                  <small class="muted">${esc(a.id)} · 来源 ${esc(a.fromKey || '会话')} · ${fmtTime(a.createdAt)}</small>
                </div>
                <div style="word-break:break-word">${esc(a.summary || '')}</div>
              </div>
              <div class="row" style="gap:6px;flex-shrink:0">
                <button class="btn sm js-apr-decide" data-id="${esc(a.id)}" data-decision="approve">同意执行</button>
                <button class="btn ghost sm js-apr-decide" data-id="${esc(a.id)}" data-decision="reject">拒绝</button>
              </div>
            </div>`).join('')}
          ${pendingQuestions.map((q) => `
            <div class="list-item" style="align-items:flex-start;gap:12px;flex-direction:column">
              <div style="width:100%">
                <div class="row" style="gap:6px;flex-wrap:wrap;margin-bottom:4px">
                  <span class="tag static">替人请示</span>
                  <b>${esc(q.id)}</b>
                  <small class="muted">来自 ${esc(q.fromKey || '会话')} · ${fmtTime(q.createdAt)}</small>
                </div>
                <div style="word-break:break-word">${esc(q.question || '')}</div>
              </div>
              <div class="row" style="width:100%;gap:8px">
                <input class="js-ask-input" data-id="${esc(q.id)}" placeholder="输入答复，将通知 ${esc(selfName)} 转达原会话">
                <button class="btn sm js-ask-reply" data-id="${esc(q.id)}" style="flex-shrink:0">答复</button>
              </div>
            </div>`).join('')}
        </div>
      </section>
    ` : ''}

    <section class="card">
      <div class="card-head">
        <h3>收件箱筛选与批处理操作</h3>
        <div class="row">
          <button id="inbTriage" class="btn sm">立即批处理待办</button>
          <button id="inbPollQzone" class="btn ghost sm">拉一次空间增量</button>
          <button id="inbArchive" class="btn ghost sm">${st.archived ? '重新归档记忆池' : '归档入记忆池'}</button>
          <button id="inbRefresh" class="btn ghost sm">刷新</button>
        </div>
      </div>
      <div class="row" style="gap:10px;flex-wrap:wrap;margin-bottom:10px">
        <select id="inbDay" style="max-width:150px">
          ${(data.days || [data.day]).map((d) => `<option value="${esc(d)}" ${d === state.day ? 'selected' : ''}>${esc(d)}</option>`).join('')}
        </select>
        <select id="inbSource" style="max-width:140px">
          <option value="" ${!state.source ? 'selected' : ''}>全部来源</option>
          <option value="qq" ${state.source === 'qq' ? 'selected' : ''}>QQ</option>
          <option value="bili" ${state.source === 'bili' ? 'selected' : ''}>B站</option>
          <option value="qzone" ${state.source === 'qzone' ? 'selected' : ''}>QQ空间</option>
          <option value="town" ${state.source === 'town' ? 'selected' : ''}>鱼缸小镇</option>
        </select>
        <select id="inbStatus" style="max-width:150px">
          <option value="" ${!state.status ? 'selected' : ''}>全部状态</option>
          ${Object.entries(ST_LABEL).map(([k, v]) => `<option value="${esc(k)}" ${state.status === k ? 'selected' : ''}>${esc(v)}</option>`).join('')}
        </select>
      </div>
      <details>
        <summary class="muted" style="cursor:pointer">查看 10 分钟跨端快照实时注入预览（主人视角 vs 群聊隐私隔离视角）</summary>
        <div class="grid-2" style="margin-top:10px">
          <div>
            <p class="muted">主人私聊视角（${esc(data.snapshotOwner?.count || 0)} 条）</p>
            <pre class="preview">${esc(data.snapshotOwner?.text || '（近 10 分钟暂无动态）')}</pre>
          </div>
          <div>
            <p class="muted">群聊隔离视角（仅公开/当前群，${esc(data.snapshotGroup?.count || 0)} 条）</p>
            <pre class="preview">${esc(data.snapshotGroup?.text || '（近 10 分钟暂无公开动态）')}</pre>
          </div>
        </div>
      </details>
    </section>

    <section class="card">
      <div class="card-head">
        <h3>收件箱策略配置</h3>
        <button id="inbSaveCfg" class="btn sm">保存收件箱策略</button>
      </div>
      <div class="grid-3">
        <label class="switch-row"><span>启用收件箱</span><input id="inbCfgEnabled" type="checkbox" ${cfg.enabled !== false ? 'checked' : ''}></label>
        <label class="switch-row"><span>自动攒批处理（需开启主动）</span><input id="inbCfgTriage" type="checkbox" ${cfg.autoTriage ? 'checked' : ''}></label>
        <label class="switch-row"><span>空间增量轮询（需开启主动）</span><input id="inbCfgQzPoll" type="checkbox" ${cfg.qzonePollEnabled ? 'checked' : ''}></label>
      </div>
      <div class="grid-4" style="margin-top:10px">
        <div class="field-stack"><label>快照窗口（分钟）</label><input id="inbCfgWin" type="number" min="1" max="120" value="${esc(cfg.snapshotMinutes ?? 10)}"></div>
        <div class="field-stack"><label>每批处理条数</label><input id="inbCfgBatch" type="number" min="1" max="10" value="${esc(cfg.batchSize ?? 5)}"></div>
        <div class="field-stack"><label>夜间归档（时:分）</label><div class="row"><input id="inbCfgHour" type="number" min="0" max="23" value="${esc(cfg.archiveHour ?? 23)}" style="max-width:75px"><input id="inbCfgMin" type="number" min="0" max="59" value="${esc(cfg.archiveMinute ?? 30)}" style="max-width:75px"></div></div>
        <div class="field-stack"><label>保留天数</label><input id="inbCfgKeep" type="number" min="3" max="365" value="${esc(cfg.retentionDays ?? 30)}"></div>
      </div>
    </section>

    <section class="card">
      <div class="card-head"><h3>消息明细（${esc(items.length)} 条）</h3><span class="muted">${esc(state.day)}</span></div>
      <div class="list">
        ${items.length ? items.map((it) => `
          <div class="list-item" style="align-items:flex-start;gap:12px">
            <div style="flex:1;min-width:0">
              <div class="row" style="gap:6px;flex-wrap:wrap;margin-bottom:4px">
                <span class="tag static">${esc(SRC_LABEL[it.source] || it.source)}</span>
                <span class="tag">${esc(ST_LABEL[it.status] || it.status)}</span>
                ${NOTIFY_LABEL[it.notifyOwner] ? `<span class="tag dynamic">${esc(NOTIFY_LABEL[it.notifyOwner])}</span>` : ''}
                ${it.count > 1 ? `<span class="tag">×${esc(it.count)}</span>` : ''}
                <b>${esc(it.senderName)}</b>
                <small class="muted">${esc(it.channelKey || '')} · ${fmtTime(it.ts)}</small>
              </div>
              <div style="word-break:break-word">${esc(it.summary || '')}</div>
              ${it.handledNote ? `<small class="muted" style="display:block;margin-top:4px">处理备注：${esc(it.handledNote)}</small>` : ''}
            </div>
            <div class="row" style="gap:6px;flex-shrink:0">
              ${it.status !== 'done' ? `<button class="btn ghost sm js-inb-act" data-id="${esc(it.id)}" data-status="done">标已处理</button>` : ''}
              ${it.status !== 'skipped' ? `<button class="btn ghost sm js-inb-act" data-id="${esc(it.id)}" data-status="skipped">忽略</button>` : ''}
              ${(it.notifyOwner === 'notify_later' || it.notifyOwner === 'notify_now') ? `<button class="btn ghost sm js-inb-notify" data-id="${esc(it.id)}">转告已读</button>` : ''}
              ${it.status !== 'pending' ? `<button class="btn ghost sm js-inb-act" data-id="${esc(it.id)}" data-status="pending">重置待处理</button>` : ''}
            </div>
          </div>
        `).join('') : '<p class="muted">当前筛选条件下暂无收件箱记录</p>'}
      </div>
    </section>
  `;

  const reload = async () => {
    await refreshStatusBar();
    await renderInbox(host, { refreshStatusBar });
  };

  document.getElementById('inbDay')?.addEventListener('change', (e) => { state.day = e.target.value; reload(); });
  document.getElementById('inbSource')?.addEventListener('change', (e) => { state.source = e.target.value; reload(); });
  document.getElementById('inbStatus')?.addEventListener('change', (e) => { state.status = e.target.value; reload(); });
  document.getElementById('inbRefresh')?.addEventListener('click', reload);

  document.getElementById('inbTriage')?.addEventListener('click', async () => {
    try {
      const r = await api.post('/api/inbox/triage', {});
      toast(r.claimed ? `已触发批处理（认领 ${r.claimed} 条）` : '当前没有待处理的站外消息');
      await reload();
    } catch (err) { toast(err.message, true); }
  });

  document.getElementById('inbPollQzone')?.addEventListener('click', async () => {
    try {
      const r = await api.post('/api/inbox/poll-qzone', {});
      toast(r.initialized ? '已建立空间基准游标' : `空间增量完成：新评论 ${r.newComments || 0}，新增赞 ${r.newLikes || 0}`);
      await reload();
    } catch (err) { toast(err.message, true); }
  });

  document.getElementById('inbArchive')?.addEventListener('click', async () => {
    try {
      const r = await api.post('/api/inbox/archive', { day: state.day, force: Boolean(st.archived) });
      toast(r.skipped ? '今日已归档过' : `已归档 ${r.importedCount || 0} 条进记忆池（跳过 ${r.skippedQq || 0} 条实时QQ原话）`);
      await reload();
    } catch (err) { toast(err.message, true); }
  });

  document.getElementById('inbSaveCfg')?.addEventListener('click', async () => {
    try {
      await api.post('/api/inbox/config', {
        inbox: {
          enabled: document.getElementById('inbCfgEnabled').checked,
          autoTriage: document.getElementById('inbCfgTriage').checked,
          qzonePollEnabled: document.getElementById('inbCfgQzPoll').checked,
          snapshotMinutes: Number(document.getElementById('inbCfgWin').value) || 10,
          batchSize: Number(document.getElementById('inbCfgBatch').value) || 5,
          archiveHour: Number(document.getElementById('inbCfgHour').value),
          archiveMinute: Number(document.getElementById('inbCfgMin').value),
          retentionDays: Number(document.getElementById('inbCfgKeep').value) || 30,
        },
      });
      toast('收件箱策略已保存');
      await reload();
    } catch (err) { toast(err.message, true); }
  });

  host.querySelectorAll('.js-inb-act').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        await api.post('/api/inbox/update', { id: btn.dataset.id, day: state.day, status: btn.dataset.status });
        toast('状态已更新');
        await reload();
      } catch (err) { toast(err.message, true); }
    });
  });

  host.querySelectorAll('.js-inb-notify').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        await api.post('/api/inbox/update', { id: btn.dataset.id, day: state.day, notifyOwner: 'notified' });
        toast('已标记转告已读');
        await reload();
      } catch (err) { toast(err.message, true); }
    });
  });

  host.querySelectorAll('.js-apr-decide').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const approve = btn.dataset.decision === 'approve';
      const ok = await confirmDialog({
        title: approve ? '确认同意并执行该操作？' : '确认拒绝该审批请求？',
        message: `审批单 ${btn.dataset.id}`,
        confirmText: approve ? '同意并执行' : '拒绝',
        danger: approve,
      });
      if (!ok) return;
      try {
        const r = await api.post('/api/approvals/decide', { id: btn.dataset.id, decision: btn.dataset.decision });
        toast(approve ? (r.executed ? '已批准并执行' : '已审批') : '已拒绝请求');
        await reload();
      } catch (err) { toast(err.message, true); }
    });
  });

  host.querySelectorAll('.js-ask-reply').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const inp = host.querySelector(`.js-ask-input[data-id="${CSS.escape(btn.dataset.id)}"]`);
      const answer = inp?.value.trim() || '';
      if (!answer) { toast('请输入答复内容', true); return; }
      try {
        await api.post('/api/ask-owner/reply', { id: btn.dataset.id, answer });
        toast('已记录答复并通知转达');
        await reload();
      } catch (err) { toast(err.message, true); }
    });
  });
}
