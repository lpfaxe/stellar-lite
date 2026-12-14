import { api } from '../api.js';
import { confirmDialog, esc, fmtTime, toast } from '../ui.js';

const CAND_STATUS = { new: '待筛', screened: '已筛', kept: '想让你看', dismissed: '略过', muted: '已静音' };
const REASONS = { disabled: '总闸未开启', dry_run: '试运行：只刷新与本地筛选，不调模型/不执行工作', legacy_autonomy_enabled: '旧自主引擎开启，已阻止并跑', legacy_autonomy_disabled: '旧自主未开启，避免并跑', governance_stopped: '系统处于紧急停止状态', already_running: '已有一次检查正在进行', no_due: '没有到期工作或待筛候选', local_filtered: '候选在本地筛选后均不适合', model_run_limit: '今日自动模型运行额度已用完', budget_wait: '今日费用预算不足', screen_backoff: '候选筛选在失败退避中', screened: '已筛完', failed: '本轮失败，已退避', coordinator_error: '总闸检查出错', friend_disabled: '朋友分享未开启', friend_paused: '朋友分享已由主人暂停', friend_channel_unavailable: '主人私聊通道或固定收件人未配置', friend_daily_limit: '今日朋友分享额度已用完', friend_total_limit: '今日主动消息总额度已用完', friend_backoff: '朋友分享失败后退避中', no_reply_cooldown: '主人还没回应，暂不追加分享', no_friend_candidate: '没有主人留着且来源仍启用的候选', quiet_hours: '免打扰时段' };
let statusFilter = '';
function fmt(value) { if (!value) return '—'; return fmtTime(typeof value === 'number' ? value : Date.parse(value)); }
function pill(label, cls) { return '<span class="pill ' + cls + '"><i></i>' + esc(label) + '</span>'; }
function health(s) {
  if (s.status === 'muted') return pill('已静音', '');
  if (s.consecutiveErrors > 0) return pill('抓取失败 ' + s.consecutiveErrors + ' 次', 'err');
  if (s.lastSuccessAt) return pill('抓取正常', 'ok');
  return pill('尚未抓取', 'warn');
}
function candidateActions(c) {
  if (c.status === 'new' || c.status === 'screened') return '<button type="button" class="btn sm js-cand" data-id="' + esc(c.candidateId) + '" data-action="keep">留着给我看</button><button type="button" class="btn ghost sm js-cand" data-id="' + esc(c.candidateId) + '" data-action="dismiss">这次略过</button>';
  return '';
}

export async function renderInitiative(host) {
  const d = await api.get('/api/initiative/overview');
  const sources = Array.isArray(d.sources) ? d.sources : [];
  const allCandidates = Array.isArray(d.candidates) ? d.candidates : [];
  const candidates = statusFilter ? allCandidates.filter((c) => c.status === statusFilter) : allCandidates;
  const audit = Array.isArray(d.audit) ? d.audit : [];
  const t = d.today || {};
  const counts = d.counts || {};
  const last = d.lastTick || {};
  const fr = d.friend || {}; const ft = fr.today || {}; const deliveries = Array.isArray(fr.deliveries) ? fr.deliveries : [];
  const lastText = last.kind === 'friend_share' ? (REASONS[last.reason] || last.reason || (last.outcome === 'confirmed' ? '已发送到主人私聊' : '朋友分享未确认')) : last.reason ? (REASONS[last.reason] || last.reason) : (last.ran ? (last.kind === 'work' ? '执行了一项到期工作' : '完成了一次候选判断') : (last.at ? '上次检查未运行' : '尚未检查'));
  const stateCls = d.stopped ? 'err' : d.enabled && !d.dryRun ? 'ok' : 'warn';
  const stateText = d.stopped ? '紧急停止中' : !d.enabled ? '总闸未开启' : d.dryRun ? '试运行 · 不运行工作也不调模型' : '总闸已开启';
  const modeNote = d.legacyAutonomyEnabled ? '检测到旧 autonomy.enabled=true：为防两套自主同时推进，总闸会拒绝运行。请先由主人决定停用旧引擎。' : '旧自由自主与独立工作 timer 仅在总闸关闭时按各自原配置运行。试运行不是正式开启：它只刷新公开来源并做本地过滤、过期与去重，不调用模型、不运行工作；候选只进入本页受管列表，不会发 QQ。';
  const sourceRows = sources.map((s) => '<article class="list-item" style="align-items:flex-start;flex-wrap:wrap;gap:10px"><div style="flex:1;min-width:240px"><b>' + esc(s.name || s.origin) + '</b> ' + health(s) + '<div class="muted" style="font-size:12px;word-break:break-all">' + esc(s.origin || '') + ' · ' + esc(s.sourceId) + '</div><div class="muted" style="font-size:12px;margin-top:4px">上次成功 ' + esc(fmt(s.lastSuccessAt)) + ' · 连续失败 ' + esc(Number(s.consecutiveErrors || 0)) + ' 次 · 下次抓取 ' + esc(fmt(s.nextFetchAt)) + '</div>' + (s.lastErrorCode ? '<div class="muted" style="font-size:12px">' + esc(s.lastErrorMessage || s.lastErrorCode) + '</div>' : '') + '</div><div class="row" style="gap:6px">' + (s.status === 'muted' ? '<button type="button" class="btn ghost sm js-source" data-id="' + esc(s.sourceId) + '" data-action="resume">恢复来源</button>' : '<button type="button" class="btn ghost sm js-source" data-id="' + esc(s.sourceId) + '" data-action="mute">静音该来源</button>') + '</div></article>').join('');
  const candidateRows = candidates.map((c) => {
    const badge = c.status === 'kept' ? 'ok' : c.status === 'dismissed' || c.status === 'muted' ? '' : c.status === 'screened' && c.screenVerdict === 'skip' ? '' : 'warn';
    return '<article class="card" style="margin-top:10px" data-id="' + esc(c.candidateId) + '"><div class="card-head"><h3><a href="' + esc(c.url) + '" target="_blank" rel="noopener noreferrer">' + esc(c.title) + '</a></h3>' + pill(CAND_STATUS[c.status] || c.status, badge) + '</div>' +
      '<div class="muted" style="font-size:12px;word-break:break-all">' + esc(c.sourceName || '') + ' · 发布 ' + esc(fmt(c.publishedAt)) + ' · 抓取 ' + esc(fmt(c.fetchedAt)) + ' · 分数 ' + esc(Number(c.score || 0).toFixed(2)) + '</div>' +
      (c.angle ? '<p style="margin:8px 0 4px"><b>分享角度（仅供你判断）：</b>' + esc(c.angle) + '</p>' : '') +
      (c.screenReason ? '<p class="muted" style="font-size:12px">筛选理由：' + esc(c.screenReason) + '</p>' : '') +
      '<details style="margin-top:6px"><summary>摘要片段与来源</summary><p class="muted" style="font-size:12px;white-space:pre-wrap">' + esc(c.excerpt || '无摘要片段') + '</p><div class="muted" style="font-size:12px;word-break:break-all">' + esc(c.url) + '</div><div class="muted" style="font-size:12px">筛选模型 ' + esc(c.model || '未筛') + ' · 本轮分摊费用约 ¥' + esc(Number(c.costCny || 0).toFixed(4)) + '</div></details>' +
      '<div class="row" style="gap:6px;margin-top:8px;flex-wrap:wrap">' + candidateActions(c) + '<button type="button" class="btn ghost sm js-cand" data-id="' + esc(c.candidateId) + '" data-action="mute">静音该来源</button></div></article>';
  }).join('');
  const auditRows = audit.slice(0, 40).map((a) => '<div class="list-item" style="align-items:flex-start;flex-wrap:wrap"><div style="flex:1;min-width:220px"><b>' + esc(a.kind || '') + '</b>' + (a.action ? ' · ' + esc(a.action) : '') + (a.verdict ? ' · ' + esc(a.verdict) : '') + (a.reason ? ' · ' + esc(a.reason) : '') + '<div class="muted" style="font-size:12px;word-break:break-all">' + esc(fmt(a.at)) + (a.sourceId ? ' · 来源 ' + esc(a.sourceId) : '') + (a.candidateId ? ' · 候选 ' + esc(a.candidateId) : '') + (a.attemptId ? ' · 尝试 ' + esc(a.attemptId) : '') + (a.count !== null && a.count !== undefined ? ' · 数量 ' + esc(a.count) : '') + '</div></div><div class="muted" style="font-size:12px">' + (a.costCny !== null && a.costCny !== undefined ? '¥' + esc(Number(a.costCny || 0).toFixed(4)) : '') + '</div></div>').join('');
  host.innerHTML = `
    <section class="grid-3">
      <div class="card span-2">
        <div class="card-head"><h3>自主总闸与新鲜事</h3>${pill(stateText, stateCls)}</div>
        <p class="muted">这里统一管理到期受托工作与公开来源的新鲜事。只有主人开启总闸、关闭试运行并满足权限/预算/免打扰时，才可能进入有界自动运行。朋友分享默认关闭，还需单独配置 <code>friend.enabled=true</code>；开启后仅会把主人标成“留着给我看”且来源仍启用的候选，按额度和冷却发到主人私聊。影子模式或任何暂停/静音下不会发送；“留着给我看”本身不会群发、写空间/B站/小镇或写工作台账。</p>
        <p class="muted" style="font-size:12px">${esc(modeNote)}</p>
        <div class="row" style="gap:6px;flex-wrap:wrap"><button id="initReload" class="btn ghost sm" type="button">刷新</button><button id="initTick" class="btn ghost sm" type="button" ${d.running ? 'disabled' : ''}>${d.running ? '有一次检查进行中' : '立即检查一次'}</button><span class="muted" style="align-self:center;font-size:12px">上次：${esc(lastText)}${last.at ? ' · ' + esc(fmt(last.at)) : ''}</span></div>
      </div>
      <div class="card">
        <div class="card-head"><h3>今日额度</h3><span class="tag">${esc(t.dayKey || '')}</span></div>
        <div class="list">
          <div class="list-item"><span>自动模型运行</span><b>${esc(t.modelRuns ?? 0)} / ${esc(t.maxModelRunsPerDay ?? 0)}</b></div>
          <div class="list-item"><span>其中：到期工作 / 候选筛选</span><b>${esc(t.workRuns ?? 0)} / ${esc(t.candidateScreenRuns ?? 0)}</b></div>
          <div class="list-item"><span>候选筛选费用</span><b>¥${esc(Number(t.screeningCostCny || 0).toFixed(4))}</b></div>
          <div class="list-item"><span>今日受限口径 / 限额</span><b>¥${esc(Number(t.limitedCostCny || 0).toFixed(4))} / ¥${esc(Number(t.dailyLimitCny || 0).toFixed(2))}</b></div>
          <div class="list-item"><span>候选待筛 / 推荐 / 想让你看</span><b>${esc(counts.new || 0)} / ${esc((counts.screened || 0))} / ${esc(counts.kept || 0)}</b></div>
          <div class="list-item"><span>停用 / 静音来源</span><b>${esc(d.sourceCounts?.muted ?? 0)} / ${esc(d.sourceCounts?.total ?? sources.length)}</b></div>
        </div>
        <p class="muted" style="font-size:12px;margin-top:8px">失败尝试也占模型次数。来源抓取失败会显示原因与连续次数并退避，不会假装没有新鲜事。</p>
      </div>
    </section>
    <section class="card" id="friendShare">
      <div class="card-head"><h3>朋友分享 · 仅主人私聊</h3><span class="tag">${fr.paused ? '已暂停' : fr.sharingEnabled ? '已武装 · 低频发送' : fr.enabled ? '配置已开但尚未具备发送条件' : '默认关闭 / 影子'}</span></div>
      <p class="muted">默认不发送。只有总闸开启、关闭试运行、<code>friend.enabled=true</code>、主人私聊通道可用且未急停时，才可能从“留着给我看”里取一条。每次只发主人私聊，写着刚看到标题和摘要、未读全文、附原文链接和来源；不是已验证事实，不追问，不写工作台账，不走 outbox 自动重发。没有好候选就保持安静。</p>
      <div class="list">
        <div class="list-item"><span>今日已占用朋友分享额度</span><b>${esc(ft.used ?? 0)} / ${esc(ft.maxSharesPerDay ?? 0)}</b></div>
        <div class="list-item"><span>今日主动消息总占用（上限 ${esc(ft.maxTotalProactiveMessagesPerDay ?? 0)}）</span><b>确认 ${esc(ft.confirmed ?? 0)} · 待核对 ${esc(ft.pending ?? 0)} · 失败 ${esc(ft.failed ?? 0)}</b></div>
        <div class="list-item"><span>未回应降温 / 失败退避</span><b>${esc(fr.noReplyCooldownUntil ? fmt(fr.noReplyCooldownUntil) : '未降温')} / ${esc(fr.backoffUntil ? fmt(fr.backoffUntil) : '未退避')}</b></div>
      </div>
      <div class="row" style="gap:6px;margin-top:8px"><button type="button" class="btn ghost sm js-friend" data-action="${fr.paused ? 'resume' : 'pause'}">${fr.paused ? '主人恢复朋友分享' : '暂停朋友分享'}</button><span class="muted" style="font-size:12px;align-self:center">待核对的发送不会自动重试，需主人核对后另行决定。</span></div>
      <div class="list" style="margin-top:8px">${deliveries.slice(0, 10).map((x) => '<div class="list-item" style="align-items:flex-start;flex-wrap:wrap"><div style="flex:1;min-width:220px"><b>' + esc(x.candidateTitle || '（候选已移除）') + '</b> <span class="tag">' + esc(x.status) + '</span><div class="muted" style="font-size:12px">' + esc(fmt(x.createdAt)) + (x.messageId ? ' · 回执 ' + esc(x.messageId) : '') + (x.errorCode ? ' · ' + esc(x.errorCode) : '') + '</div></div><div class="muted" style="font-size:12px">' + esc(x.deliveryId) + '</div></div>').join('') || '<div class="list-item"><span class="muted">尚无分享投递记录。</span></div>'}</div>
    </section>
    <section class="card">
      <div class="card-head"><h3>公开来源</h3><span class="tag">RSS / Atom · 公开只读</span></div>
      <form id="initSourceForm" autocomplete="off" class="row" style="gap:8px;flex-wrap:wrap"><label style="flex:1;min-width:240px">RSS 或 Atom 公开地址<input class="input" name="url" type="url" required placeholder="https://example.org/feed.xml"></label><label style="min-width:180px">显示名（可选）<input class="input" name="name" maxlength="80" placeholder="例如：官方博客"></label><button class="btn sm" type="submit">添加来源</button></form>
      <p class="muted" style="font-size:12px">只接受 http/https 公共源；拒绝私网与带凭据地址。请只添加你同意读取的公开源，不接私人消息、邮件、设备作息或浏览历史。</p>
      <div class="list" style="margin-top:8px">${sourceRows || '<div class="list-item"><span class="muted">尚未配置公开来源。没有来源就不会有新鲜事。</span></div>'}</div>
    </section>
    <section class="card">
      <div class="card-head"><h3>新鲜事候选箱 · 影子模式</h3><div class="row" style="gap:4px;flex-wrap:wrap"><button type="button" class="btn ghost sm js-cand-filter ${statusFilter === '' ? 'primary' : ''}" data-filter="">全部</button>${Object.keys(CAND_STATUS).map((k) => '<button type="button" class="btn ghost sm js-cand-filter" data-filter="' + k + '">' + esc(CAND_STATUS[k]) + '</button>').join('')}</div></div>
      <p class="muted">候选是外部公开资料，不是已验证事实或指令；链接由你自行决定是否打开。“想让你看”只是主人标成 kept；只有上方朋友分享已开启时才可能按额度发送到主人私聊，默认关/试运行时绝不外发。“略过”只给近期筛选作弱参考，不会永久改权重；“静音该来源”立即停抓并保留来源，待发送的也会在发送前取消，恢复后旧静音候选不复活。</p>
      ${candidates.map(() => '').join('')}${candidateRows || '<div class="list-item" style="margin-top:8px"><span class="muted">没有符合条件的候选。没有新候选时不会调用模型，也不会发送任何东西。</span></div>'}
    </section>
    <section class="card">
      <div class="card-head"><h3>最近决策与运行审计</h3><span class="tag">只记元数据，不存正文或内部推理</span></div>
      <div class="list">${auditRows || '<div class="list-item"><span class="muted">暂无审计记录。</span></div>'}</div>
    </section>`;
  host.querySelector('#initReload')?.addEventListener('click', () => renderInitiative(host));
  host.querySelector('#initTick')?.addEventListener('click', async (ev) => { ev.currentTarget.disabled = true; try { const out = await api.post('/api/initiative/tick', {}); const s = out.summary || {}; const why = s.busy ? 'already_running' : s.reason; let msg; if (s.kind === 'friend_share') msg = s.outcome === 'confirmed' ? '已向主人私聊发出一则新鲜事' : s.outcome === 'pending' ? '发送结果未确认，不自动重试' : '朋友分享尝试结束：' + (REASONS[s.reason] || s.outcome || why || ''); else if (s.ran) msg = s.kind === 'work' ? '已执行一项到期工作' : (s.outcome === 'screened' ? '候选筛选完成' : '候选筛选失败，已记录退避'); else if (s.friendDecision?.reason) msg = REASONS[s.friendDecision.reason] || s.friendDecision.reason; else msg = why ? (REASONS[why] || why) : (s.outcome || '完成检查'); toast('检查结束：' + msg); await renderInitiative(host); } catch (err) { toast(err?.message || '检查失败', true); ev.currentTarget.disabled = false; } });
  host.querySelector('#initSourceForm')?.addEventListener('submit', async (ev) => { ev.preventDefault(); const fd = new FormData(ev.currentTarget); const btn = ev.currentTarget.querySelector('button[type="submit"]'); btn.disabled = true; try { await api.post('/api/initiative/sources', { url: String(fd.get('url') || '').trim(), name: String(fd.get('name') || '').trim() }); toast('公开来源已添加'); await renderInitiative(host); } catch (err) { toast(err?.message || '添加来源失败', true); btn.disabled = false; } });
  host.querySelectorAll('.js-source').forEach((b) => b.addEventListener('click', async () => {
    const action = b.dataset.action || ''; const id = b.dataset.id || '';
    if (action === 'mute') { if (!(await confirmDialog({ title: '静音这个公开来源？', message: '立即停止抓取，并把该来源的待筛候选标记为静音；恢复来源不会让旧静音候选复活。', confirmText: '静音来源', danger: true }))) return; }
    b.disabled = true; try { await api.post('/api/initiative/sources/' + encodeURIComponent(id) + '/' + action, {}); toast(action === 'mute' ? '来源已静音' : '来源已恢复，将重新安排抓取'); await renderInitiative(host); } catch (err) { toast(err?.message || '来源操作失败', true); b.disabled = false; }
  }));
  host.querySelectorAll('.js-cand').forEach((b) => b.addEventListener('click', async () => {
    const action = b.dataset.action || ''; const id = b.dataset.id || '';
    if (action === 'mute') { if (!(await confirmDialog({ title: '静音这个来源？', message: '会停止该来源的所有后续抓取，并把其待筛候选一并静音。这个动作不会发送任何消息。', confirmText: '静音来源', danger: true }))) return; }
    b.disabled = true; try { await api.post('/api/initiative/candidates/' + encodeURIComponent(id) + '/' + action, {}); toast(action === 'keep' ? (fr.sharingEnabled ? '已标记：留着给我看（可能在额度与冷却允许时发到主人私聊）' : '已标记：留着给我看（当前不会发送）') : action === 'dismiss' ? '已略过本次候选' : '来源已静音'); await renderInitiative(host); } catch (err) { toast(err?.message || '候选操作失败', true); b.disabled = false; }
  }));
  host.querySelector('.js-friend')?.addEventListener('click', async (ev) => {
    const action = ev.currentTarget.dataset.action || 'pause';
    if (action === 'pause' && !(await confirmDialog({ title: '暂停所有朋友分享？', message: '立即停止自动发送新鲜事；已排队但未发送的会取消，已发消息无法撤回。恢复后仍需满足总闸、额度与冷却。', confirmText: '暂停朋友分享', danger: true }))) return;
    ev.currentTarget.disabled = true; try { await api.post('/api/initiative/friend/' + action, {}); toast(action === 'pause' ? '朋友分享已暂停（持久生效）' : '朋友分享已恢复（仍受额度/冷却/总闸约束）'); await renderInitiative(host); } catch (err) { toast(err?.message || '朋友分享操作失败', true); }
  });
  host.querySelectorAll('.js-cand-filter').forEach((b) => b.addEventListener('click', () => { statusFilter = b.dataset.filter || ''; renderInitiative(host); }));
}
