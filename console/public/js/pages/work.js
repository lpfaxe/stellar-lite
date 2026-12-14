import { api } from '../api.js';
import { confirmDialog, esc, fmtTime, toast } from '../ui.js';

const STATUS = {
  open: ['待到期', ''], running: ['执行中', 'warn'], waiting_owner: ['待主人处理', 'warn'],
  retry_wait: ['等待重试', 'warn'], blocked: ['受阻', 'err'], done: ['已完成', 'ok'],
  cancelled: ['已取消', ''], paused: ['已暂停', ''], interrupted: ['已中断', 'err'],
};
const STATUS_KEYS = ['open', 'running', 'waiting_owner', 'retry_wait', 'blocked', 'done', 'paused', 'cancelled'];
let filterStatus = '';
let expandedId = '';
let expandedData = null;

function statusPill(status) {
  const s = STATUS[status] || [status || '未知', ''];
  return '<span class="pill ' + s[1] + '"><i></i>' + esc(s[0]) + '</span>';
}
function isoLocal(value) {
  if (!value) return '';
  const d = new Date(value); if (!Number.isFinite(d.getTime())) return '';
  return d.toLocaleString();
}
function renderDetail(d) {
  if (!d) return '';
  const runs = (d.runs || []).map((r) => '<div class="list-item" style="align-items:flex-start;flex-wrap:wrap"><div style="flex:1;min-width:220px"><b>' + esc(r.runId) + '</b> · ' + statusPill(r.status) + ' · ' + esc(r.outcome || '尚无结论') + '<div class="muted" style="font-size:12px">触发 ' + esc(r.trigger) + ' · 尝试 ' + esc(r.attemptNo) + ' · 模型轮 ' + esc(r.modelRounds) + ' · 工具 ' + esc(r.toolCalls) + ' · 费用 ¥' + esc(Number(r.costCny || 0).toFixed(4)) + ' · 计入日限 ' + (r.counted ? '是' : '否') + '</div>' + (r.summary ? '<div class="muted" style="font-size:12px;margin-top:4px">' + esc(r.summary) + '</div>' : '') + (r.errorCode ? '<div class="muted" style="font-size:12px;margin-top:4px">' + esc(r.errorCode) + ' · ' + esc(r.errorMessage || '') + '</div>' : '') + '</div></div>').join('');
  const audit = (d.audit || []).slice(0, 24).map((a) => '<div class="list-item"><span>' + esc(fmtTime(Number(a.at))) + ' · ' + esc(a.event) + '</span><span class="muted" style="font-size:12px">' + esc(a.runId || '') + '</span></div>').join('');
  return '<div class="card" style="margin-top:12px"><div class="card-head"><h3>运行与审计</h3><span class="tag">' + esc(d.runs?.length || 0) + ' 次运行记录</span></div><div class="list">' + (runs || '<div class="list-item"><span class="muted">尚未执行。没有到期项或自动跟进未开启时不会唤醒模型。</span></div>') + '</div><div style="margin-top:10px"><b>最近操作记录</b></div><div class="list">' + (audit || '<div class="list-item"><span class="muted">暂无操作审计。</span></div>') + '</div></div>';
}

export async function renderWork(host) {
  const query = filterStatus ? '?status=' + encodeURIComponent(filterStatus) : '';
  const data = await api.get('/api/work' + query);
  const items = Array.isArray(data.items) ? data.items : [];
  const counts = data.counts || {};
  if (expandedId && !items.some((i) => i.id === expandedId)) { expandedId = ''; expandedData = null; }
  const total = STATUS_KEYS.reduce((n, k) => n + Number(counts[k] || 0), 0);
  host.innerHTML = `
    <section class="grid-3">
      <div class="card span-2">
        <div class="card-head"><h3>受托工作台账</h3><span class="pill ${data.enabled ? 'ok' : 'warn'}"><i></i>${data.enabled ? '到期推进已启用' : '到期推进未开启'}</span></div>
        <p class="muted">只记录你明确委托、且写清验收标准的工作。后台到期运行使用独立受限额度，不继承主人直聊的免预算，也不能在运行中向任何外部目标发送消息。模型自报完成不会改成“已完成”，必须有本轮受管产物并通过宿主回读校验或经宿主确认的回执；最后由你在此明确验收。</p>
        <p class="muted">新记录默认是待主人确认的草稿。勾选“同意自动跟进”或点击“同意跟进”，并设置到期时间后，才可能进入到期队列。自动推进受 ${esc(data.enabled ? '配置' : 'work.enabled 未开启')}、每日运行上限、费用预算、单实例锁与急停共同约束。</p>
      </div>
      <div class="card">
        <div class="card-head"><h3>工作概览</h3><span class="tag">共 ${esc(total)} 项</span></div>
        <div class="list">
          <div class="list-item"><span>待到期 / 等待重试</span><b>${esc((counts.open || 0) + (counts.retry_wait || 0))}</b></div>
          <div class="list-item"><span>执行中</span><b>${esc(counts.running || 0)}</b></div>
          <div class="list-item"><span>待你处理 / 验收</span><b>${esc(counts.waiting_owner || 0)}</b></div>
          <div class="list-item"><span>已完成</span><b>${esc(counts.done || 0)}</b></div>
        </div>
        <div class="row" style="margin-top:12px;gap:6px;flex-wrap:wrap"><button id="workReload" class="btn ghost sm" type="button">刷新</button><button id="workTick" class="btn ghost sm" type="button" ${data.running ? 'disabled' : ''}>${data.running ? '有运行进行中' : '检查到期项一次'}</button></div>
        <p class="muted" style="font-size:12px;margin-top:8px">“检查到期项一次”与自动到点走同一个执行器；未启用、无到期项或超预算时不会调用模型。</p>
      </div>
    </section>
    <section class="card">
      <div class="card-head"><h3>新建明确委托</h3><span class="tag">原始要求 + 验收标准</span></div>
      <form id="workCreateForm" autocomplete="off">
        <label>标题<input class="input" name="title" maxlength="160" required placeholder="例如：整理本周两项调研结果的最终对照表"></label>
        <label style="display:block;margin-top:8px">主人的原始要求<textarea class="input" name="sourceText" rows="3" maxlength="8000" required placeholder="保留原始委托，不要只写摘要"></textarea></label>
        <label style="display:block;margin-top:8px">验收标准（每行一条，最多 12 条）<textarea class="input" name="acceptanceCriteria" rows="3" required placeholder="给出可下载且经回读校验的 Excel 对照表"></textarea></label>
        <div class="row" style="flex-wrap:wrap;gap:10px;margin-top:8px">
          <label>下次具体动作<input class="input" name="nextStep" maxlength="500" placeholder="可选；到期时先做什么"></label>
          <label>到期检查时间（本机时间）<input class="input" type="datetime-local" name="nextCheckAt"></label>
          <label><input type="checkbox" name="autoFollowUp"> 同意自动跟进（到期与额度允许时唤醒模型；否则先等我确认）</label>
        </div>
        <div class="row" style="margin-top:10px"><button class="btn" type="submit">记录为工作项</button><span class="muted" style="font-size:12px">不勾选自动跟进时只保存为待你确认，不会自动运行。</span></div>
      </form>
    </section>
    <section class="card">
      <div class="card-head"><h3>工作项（${esc(items.length)}）</h3><div class="row" style="gap:4px;flex-wrap:wrap"><button type="button" class="btn ghost sm js-work-filter ${filterStatus === '' ? 'primary' : ''}" data-filter="">全部</button>${STATUS_KEYS.map((k) => '<button type="button" class="btn ghost sm js-work-filter" data-filter="' + k + '">' + esc(STATUS[k][0]) + '</button>').join('')}</div></div>
      ${items.length ? items.map((it) => {
        const canPause = ['open', 'waiting_owner', 'retry_wait', 'blocked', 'running'].includes(it.status);
        const canResume = it.status === 'paused';
        const canAccept = it.status === 'waiting_owner';
        const canAuthorize = it.status === 'waiting_owner' && it.autoFollowUp === false && Number(it.attempts || 0) === 0;
        const canCancel = !['done', 'cancelled'].includes(it.status);
        const criteria = (it.acceptanceCriteria || []).map((c) => '<li><b>' + esc(c.id) + '</b> · ' + esc(c.text) + '</li>').join('');
        const ev = (it.evidence || []).map((e) => '<li>' + esc(e.kind === 'artifact' ? ('受管产物 ' + e.artifactId + ' v' + e.version + ' · ' + e.sha256.slice(0, 16) + '…') : e.kind === 'owner_acceptance' ? ('主人验收：' + (e.note || '')) : e.kind) + '</li>').join('');
        return '<article class="card" style="margin-top:12px" data-id="' + esc(it.id) + '">' +
          '<div class="card-head"><h3>' + esc(it.title) + '</h3>' + statusPill(it.status) + '</div>' +
          '<div class="muted" style="font-size:12px;word-break:break-all">' + esc(it.id) + ' · 尝试 ' + esc(it.attempts) + ' 次 · 更新于 ' + esc(fmtTime(it.updatedAt)) + ' · ' + (it.autoFollowUp ? '已同意跟进' : '尚未同意自动跟进') + '</div>' +
          '<div class="list" style="margin-top:8px"><div class="list-item"><span>下一步</span><b>' + esc(it.nextStep || '尚无下一步') + '</b></div><div class="list-item"><span>下次检查</span><b>' + esc(it.nextCheckAt ? fmtTime(it.nextCheckAt) : '未排期') + '</b></div>' + (it.lastError ? '<div class="list-item"><span>最近错误</span><b>' + esc(it.lastError) + '</b></div>' : '') + '</div>' +
          '<details style="margin-top:8px"><summary>原始要求、验收标准与证据</summary><p style="white-space:pre-wrap">' + esc(it.sourceText) + '</p><ol>' + criteria + '</ol><p class="muted">验收用受管产物与已确认回执：</p><ul>' + (ev || '<li class="muted">尚无宿主核验的证据</li>') + '</ul>' + (it.resultSummary ? '<p><b>最近结果：</b>' + esc(it.resultSummary) + '</p>' : '') + '</details>' +
          '<div class="row" style="gap:6px;margin-top:10px;flex-wrap:wrap">' +
          (canAuthorize ? '<button type="button" class="btn sm js-work-action" data-action="authorize">同意跟进并现在排队</button>' : '') +
          (canAccept ? '<button type="button" class="btn sm js-work-action" data-action="accept">主人验收完成</button>' : '') +
          (canResume ? '<button type="button" class="btn sm js-work-action" data-action="resume">恢复</button>' : '') +
          (canPause ? '<button type="button" class="btn ghost sm js-work-action" data-action="pause">暂停</button>' : '') +
          (canCancel ? '<button type="button" class="btn ghost sm js-work-action" data-action="cancel">取消</button>' : '') +
          '<button type="button" class="btn ghost sm js-work-detail" data-id="' + esc(it.id) + '">' + (expandedId === it.id ? '收起运行记录' : '查看运行与审计') + '</button></div>' +
          (expandedId === it.id ? renderDetail(expandedData) : '') + '</article>';
      }).join('') : '<div class="list-item"><span class="muted">没有匹配的工作项。可以先从明确委托建立一条；普通聊天不会被自动记成任务。</span></div>'}
    </section>`;

  host.querySelector('#workReload')?.addEventListener('click', () => renderWork(host));
  host.querySelector('#workTick')?.addEventListener('click', async (ev) => {
    ev.currentTarget.disabled = true;
    try { const out = await api.post('/api/work/tick', {}); toast('到期检查已结束：' + (out.summary?.ran ? '执行了一项，请查看结果' : (out.summary?.reason || out.summary?.outcome || '无到期项'))); await renderWork(host); }
    catch (err) { toast(err?.message || '检查失败', true); ev.currentTarget.disabled = false; }
  });
  host.querySelector('#workCreateForm')?.addEventListener('submit', async (ev) => {
    ev.preventDefault(); const fd = new FormData(ev.currentTarget);
    const body = { title: String(fd.get('title') || '').trim(), sourceText: String(fd.get('sourceText') || '').trim(), acceptanceCriteria: String(fd.get('acceptanceCriteria') || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean), nextStep: String(fd.get('nextStep') || '').trim(), autoFollowUp: fd.get('autoFollowUp') === 'on' };
    const rawTime = String(fd.get('nextCheckAt') || '');
    if (rawTime) { const t = new Date(rawTime); if (!Number.isFinite(t.getTime())) return toast('到期时间格式无效', true); body.nextCheckAt = t.toISOString(); }
    if (!body.title || !body.sourceText || !body.acceptanceCriteria.length) return toast('请填写标题、原始要求和至少一条验收标准', true);
    if (body.autoFollowUp && !body.nextCheckAt) body.nextCheckAt = new Date().toISOString();
    const btn = ev.currentTarget.querySelector('button[type="submit"]'); btn.disabled = true;
    try { await api.post('/api/work', body); toast('工作项已记录'); await renderWork(host); }
    catch (err) { toast(err?.message || '创建失败', true); btn.disabled = false; }
  });
  host.querySelectorAll('.js-work-filter').forEach((b) => b.addEventListener('click', () => { filterStatus = b.dataset.filter || ''; expandedId = ''; expandedData = null; renderWork(host); }));
  host.querySelectorAll('.js-work-detail').forEach((b) => b.addEventListener('click', async () => {
    if (expandedId === b.dataset.id) { expandedId = ''; expandedData = null; return renderWork(host); }
    b.disabled = true;
    try { expandedData = await api.get('/api/work/' + encodeURIComponent(b.dataset.id)); expandedId = b.dataset.id; await renderWork(host); }
    catch (err) { toast(err?.message || '读取运行记录失败', true); b.disabled = false; }
  }));
  host.querySelectorAll('.js-work-action').forEach((b) => b.addEventListener('click', async () => {
    const id = b.closest('article')?.dataset.id; const action = b.dataset.action; if (!id) return;
    const ask = action === 'accept' ? { title: '确认这项受托工作已经验收？', message: '这会以你的名义记录“主人验收”并标记完成。自动验收只认宿主核验的受管产物或已确认回执；如结果不满意，请取消而不是验收。', confirmText: '确认验收' }
      : action === 'cancel' ? { title: '取消这个工作项？', message: '它不再到期执行；已产生的历史产物与审计会保留，不会删除。', confirmText: '确认取消', danger: true }
      : action === 'authorize' ? { title: '同意自动跟进并现在排队？', message: '只有 work.enabled 开启、额度允许且未急停时才会运行；你可以随时暂停或取消。', confirmText: '同意并排队' } : null;
    if (ask && !(await confirmDialog(ask))) return;
    b.disabled = true;
    try {
      if (action === 'authorize') await api.post('/api/work/' + encodeURIComponent(id) + '/update', { autoFollowUp: true, nextCheckAt: new Date().toISOString() });
      else if (action === 'accept' || action === 'cancel') await api.post('/api/work/' + encodeURIComponent(id) + '/' + action, { note: action === 'accept' ? '主人在控制台明确确认验收' : '主人在控制台取消' });
      else await api.post('/api/work/' + encodeURIComponent(id) + '/' + action, { note: '主人在控制台' + (action === 'pause' ? '暂停' : '恢复') });
      toast(action === 'accept' ? '已记录主人验收' : '工作状态已更新'); await renderWork(host);
    } catch (err) { toast(err?.message || '操作失败', true); b.disabled = false; }
  }));
}
