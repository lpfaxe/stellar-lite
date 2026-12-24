import { api } from '../api.js';
import { budgetFigures } from '../budget-view.js';
import { confirmDialog, esc, fmtTime, toast } from '../ui.js';

function fmtUptime(sec) {
  const s = Math.max(0, Number(sec) || 0);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  return h ? `${h}h ${m}m` : `${m}m ${r}s`;
}

function wireInteractiveChart(host, hourly = []) {
  const readout = document.getElementById('chartReadout');
  const cols = host.querySelectorAll('.chart-col');
  if (!cols.length || !readout) return;
  const selectCol = (col) => {
    cols.forEach((c) => c.classList.remove('is-selected'));
    col.classList.add('is-selected');
    const hr = Number(col.dataset.hour || 0);
    const val = Number(col.dataset.cost || 0);
    const turns = Number(col.dataset.turns || 0);
    const isPeak = hr < 8;
    readout.textContent = `${String(hr).padStart(2, '0')}:00 · ¥${val.toFixed(4)} · ${turns} 次${isPeak ? '（谷期 ×1）' : '（平峰）'}`;
  };
  cols.forEach((col) => {
    col.addEventListener('click', () => selectCol(col));
    col.addEventListener('mouseenter', () => selectCol(col));
  });
}

export async function renderOverview(host, { refreshStatusBar, openPage, isDevMode, setDevMode, getIdentity }) {
  const devMode = typeof isDevMode === 'function' ? isDevMode() : false;
  const [status, cost, tasksData, outbox, svc, toolsRes] = await Promise.all([
    api.get('/api/status'),
    api.get('/api/cost'),
    api.get('/api/daily-tasks'),
    api.get('/api/outbox'),
    api.get('/api/ops/service').catch(() => ({})),
    api.get('/api/brain/tools').catch(() => ({ totalTools: 11, frequentCount: 7 })),
  ]);
  const selfName = status.instance?.selfName || getIdentity?.()?.selfName || 'AI';

  const hourly = cost.hourly || [];
  const maxHour = Math.max(0.001, ...hourly.map((h) => Number(h.costCny) || 0));
  const peakHour = hourly.reduce((best, h) => ((Number(h.costCny) || 0) > (Number(best?.costCny) || 0) ? h : best), null);
  const barsHtml = hourly.map((h) => {
    const val = Number(h.costCny) || 0;
    const pct = Math.max(4, Math.round((val / maxHour) * 100));
    const isPeak = Boolean(peakHour && val > 0 && h.hour === peakHour.hour);
    return `<button type="button" class="chart-col${isPeak ? ' is-peak is-selected' : ''}" data-hour="${esc(h.hour)}" data-cost="${esc(val)}" data-turns="${esc(h.turns || 0)}" style="height:${pct}%" title="${esc(h.hour)}:00 · ¥${val.toFixed(4)}" aria-label="${esc(h.hour)}时 ¥${val.toFixed(4)}"></button>`;
  }).join('');

  const budget = budgetFigures(cost);
  const pctBudget = budget.pct;
  const currentEffort = String(status.model?.reasoningEffort || 'high');
  const alerts = [];
  const busyHtml = (status.activeTurns || []).filter(t => t.elapsedMs >= 10000 || t.waiting > 0 || t.foregroundChat).map(t => {
    const labels = {clip:'截取视频',video:'分析视频',pdf:'读取 PDF',other:'执行工具'};
    const steps = t.tools.map(x => (labels[x.kind] || '执行工具') + ' ' + fmtUptime(x.elapsedMs / 1000));
    return '<p class="muted">本轮已用 ' + fmtUptime(t.elapsedMs / 1000) + ' · ' + (steps.join('、') || '处理中') + (t.foregroundChat ? ' · 正在回复新消息' : '') + ' · 同会话排队 ' + Number(t.waiting) + ' 条</p>';
  }).join('');
  if (status.lastFailure) {
    alerts.push(`最近回合失败 [${esc(status.lastFailure.code || 'error')}]（${fmtTime(status.lastFailure.at)}）：${esc(status.lastFailure.error || '')} · 建议：${esc(status.lastFailure.hint || '检查接口后重试')}`);
  }
  if (status.qq?.enabled && status.qq?.snowlumaEnabled && (status.qq?.stale || !status.qq?.wsConnected)) {
    alerts.push(`QQ WebSocket 异常：${status.qq?.stale ? '心跳超时' : '已断线'}（重连 ${esc(status.qq?.reconnects || 0)} 次${status.qq?.lastCloseReason ? `，原因：${esc(status.qq.lastCloseReason)}` : ''}）`);
  }
  if (status.health?.outbox?.lastFlushError) {
    alerts.push(`Outbox 补发异常：${esc(status.health.outbox.lastFlushError)}`);
  }
  const alertHtml = alerts.length
    ? `<section class="banner-danger">${alerts.map((a) => `<div>${a}</div>`).join('')}</section>`
    : '';

  const inboxPending = Number(status.inbox?.pending || 0) + Number(status.inbox?.needsReview || 0);
  const qqOnline = Boolean(status.qq?.loggedIn && status.qq?.wsConnected);
  const town = status.town || null;
  const townBadge = town?.running
    ? (town.connected ? `自动答回合 · 已答 ${esc(town.answered || 0)} 轮` : '连接中')
    : (town?.enabled ? '自动答回合未跑' : '自动答回合已关');
  const townDesc = town?.townName
    ? `${esc(town.townName)}${town.lastTurn ? ` · 最近回合 ${esc(town.lastTurn.kind || '')}${town.lastTurnAt ? ` (${fmtTime(town.lastTurnAt)})` : ''}` : ' · 点击查看位置、聊天、鲸遇与地图'}`
    : `查看 ${esc(selfName)} 在鱼缸岛的位置、串门聊天、鲸遇与周边地图`;

  if (!devMode) {
    const userEfforts = [
      ['low', '轻聊省钱'],
      ['high', '日常均衡'],
      ['max', '深度推理'],
    ];
    host.innerHTML = `
      ${alertHtml}
      <section class="card hero-card">
        <div class="hero-top">
          <div class="hero-identity">
            <span class="live-dot ${qqOnline ? 'is-online' : 'is-warn'}" aria-hidden="true"></span>
            <div>
              ${busyHtml}
              <h3>${esc(status.qq?.nickname || selfName)} ${qqOnline ? '在线值守中' : '等待 QQ 连接'}</h3>
              <p class="muted">${status.lastActivity ? `最近动态：${esc(status.lastActivity.summary)}（${fmtTime(status.lastActivity.at)}）` : '当前安静待命中，随时可以找她聊两句'}</p>
            </div>
          </div>
          <button type="button" class="btn sm js-go-page" data-target="chat">发起对话</button>
        </div>
        <div class="hero-kpis">
          <div class="hero-kpi"><small>今日花费</small><b>¥${budget.total.toFixed(3)}</b><span class="muted" title="主人直接聊天只记录花费，不占用每日限额">计入限额 ¥${budget.limited.toFixed(3)} / ¥${esc(budget.limit)} · 主人聊天 ¥${budget.ownerChat.toFixed(3)} 仅记账</span></div>
          <div class="hero-kpi"><small>记忆话题</small><b>${esc(status.memory?.topics || 0)}</b><span class="muted">待归档 ${esc(status.memory?.cacheNew || 0)} 条</span></div>
          <div class="hero-kpi"><small>可用能力</small><b>${esc(toolsRes.totalTools || 11)} 项</b><span class="muted">常用列 ${esc(toolsRes.frequentCount || 7)} 项</span></div>
        </div>
      </section>

      <section class="quick-grid" aria-label="常用入口">
        <button type="button" class="quick-tile js-go-page" data-target="chat">
          <b>和 ${esc(selfName)} 对话</b>
          <span class="muted">不打扰 QQ 好友，随时问答与测试新工具</span>
        </button>
        <button type="button" class="quick-tile js-go-page" data-target="inbox">
          <b>收件箱 ${inboxPending > 0 ? `<span class="tag">${esc(inboxPending)} 待办</span>` : ''}</b>
          <span class="muted">查看 QQ / B站 / 空间 / 小镇统一事件流</span>
        </button>
        <button type="button" class="quick-tile js-go-page" data-target="memory">
          <b>记忆与人设</b>
          <span class="muted">搜索历史话题、事实记忆与主人记事本</span>
        </button>
        <button type="button" class="quick-tile js-go-page" data-target="connect">
          <b>连接与工具大类</b>
          <span class="muted">B站扫码、通道状态与分层能力总览</span>
        </button>
        <button type="button" class="quick-tile js-go-page" data-target="town">
          <b>鱼缸小镇 <span class="tag">${townBadge}</span></b>
          <span class="muted">${townDesc}</span>
        </button>
      </section>

      <section class="grid-2">
        <div class="card">
          <div class="card-head">
            <div>
              <h3>今日互动节奏（点击柱条查看详情）</h3>
              <small id="chartReadout" class="muted">${peakHour ? `${String(peakHour.hour).padStart(2, '0')}:00 · ¥${Number(peakHour.costCny || 0).toFixed(4)} · 高峰时段` : '暂无今日花费记录'}</small>
            </div>
            <span class="tag">${cost.peak ? '高峰 ×2' : '谷期 ×1'}</span>
          </div>
          <div class="bar-track" style="margin-bottom:10px"><div class="bar-fill" style="width:${pctBudget}%"></div></div>
          <div class="chart-bars">${barsHtml}</div>
          <div class="chart-axis" aria-hidden="true"><span>00:00</span><span>06:00</span><span>12:00</span><span>18:00</span><span>23:00</span></div>
        </div>

        <div class="card">
          <div class="card-head">
            <div>
              <h3>回复思考深度</h3>
              <small class="muted">按当前需要单选切换，无杂乱开关</small>
            </div>
            <span class="tag">${esc(currentEffort || '默认')}</span>
          </div>
          <div class="seg-control" style="margin-bottom:14px">
            ${userEfforts.map(([val, label]) => `<button type="button" class="seg-btn ${currentEffort === val ? 'is-active' : ''} js-effort" data-effort="${esc(val)}">${esc(label)}</button>`).join('')}
          </div>
          <div class="list">
            <div class="list-item"><span>QQ 通道</span><b>${qqOnline ? '在线正常' : '离线 / 待连'}</b></div>
            <div class="list-item"><span>鱼缸小镇</span><b>${town?.running ? `运行中（已答 ${esc(town.answered || 0)} 轮）` : '桥接未开启'}</b></div>
            <div class="list-item"><span>工具系统</span><b>不设上限 · 常用列 ${esc(toolsRes.frequentCount || 7)} / ${esc(toolsRes.totalTools || 11)}</b></div>
          </div>
          <div class="row" style="margin-top:12px;justify-content:flex-end">
            <button id="ovOpenDevPanel" class="btn ghost sm" type="button">打开开发者面板（全部高级开关）</button>
          </div>
        </div>
      </section>
    `;

    wireInteractiveChart(host, hourly);
    host.querySelectorAll('.js-go-page').forEach((btn) => {
      btn.addEventListener('click', () => openPage?.(btn.dataset.target));
    });
    document.getElementById('ovOpenDevPanel')?.addEventListener('click', () => setDevMode?.(true));
    host.querySelectorAll('.js-effort').forEach((btn) => {
      btn.addEventListener('click', async () => {
        try {
          const effort = btn.dataset.effort || '';
          await api.post('/api/brain/config', { patch: { model: { reasoningEffort: effort } } });
          toast(`思考强度已切换为：${effort || '默认'}`);
          await refreshStatusBar();
          await renderOverview(host, { refreshStatusBar, openPage, isDevMode, setDevMode });
        } catch (err) { toast(err.message, true); }
      });
    });
    return;
  }

  // Developer Mode full operational dashboard
  const autostartOn = Boolean(svc.autostart?.installed);
  const effortOptions = [
    ['', '默认'],
    ['none', '关闭(none)'],
    ['low', '低(low)'],
    ['medium', '中(medium)'],
    ['high', '高(high)'],
    ['max', '极高(max)'],
  ];

  const recent7d = cost.recent7d || null;
  const r7Hit = recent7d ? `${Math.round((recent7d.cacheHitRate || 0) * 100)}%` : '-';
  const r7TopHtml = (recent7d?.topSessions || []).slice(0, 6).map((s) => `
    <div class="list-item">
      <span><b>${esc(s.sessionKey)}</b><br><small class="muted">${esc(s.calls)} 次 · 命中 ${Math.round((s.cacheHitRate || 0) * 100)}% · 输出 ${esc(s.output || 0)} tok</small></span>
      <span class="tag">¥${Number(s.costCny || 0).toFixed(4)}</span>
    </div>`).join('');

  host.innerHTML = `
    ${alertHtml}
    <section class="grid-4">
      <div class="stat-tile"><small>今日累计花费</small><b>¥${budget.total.toFixed(3)}</b><span class="muted" title="主人直接聊天只记录花费，不占用每日限额">计入限额 ¥${budget.limited.toFixed(3)} / ¥${esc(budget.limit)}（${pctBudget}%）· 主人聊天 ¥${budget.ownerChat.toFixed(3)} 仅记账</span></div>
      <div class="stat-tile"><small>缓存命中率</small><b>${Math.round((cost.cacheHitRate || 0) * 100)}%</b><span class="muted">今日 ${esc(cost.turns || 0)} 次${recent7d ? ` · 近7日 ${r7Hit}（¥${Number(recent7d.costCny || 0).toFixed(2)}）` : ''}</span></div>
      <div class="stat-tile"><small>记忆库话题</small><b>${esc(status.memory?.topics || 0)}</b><span class="muted">待切分消息 ${esc(status.memory?.cacheNew || 0)} 条</span></div>
      <div class="stat-tile"><small>QQ 登录态 / 补发</small><b>${status.qq?.loggedIn ? esc(status.qq.nickname || status.qq.selfId) : (status.qq?.snowlumaEnabled ? '未登录' : '未启用')}</b><span class="muted">${status.qq?.selfId ? `${esc(status.qq.selfId)} · ` : ''}HTTP ${status.qq?.httpOnline ? '通' : '断'} / WS ${status.qq?.wsConnected ? '通' : '断'} · 待发 ${esc((outbox.items || []).length)}</span></div>
    </section>

    <section class="card">
      <div class="card-head">
        <div>
          <h3>系统进程与后台托管状态（开发者运维）</h3>
          <small class="muted">PID ${esc(svc.pid || '-')} · 运行 ${fmtUptime(svc.uptimeSec)} · 内存 ${esc(svc.memoryMb || '-')} MB · 端口 ${esc(svc.port || 3400)}</small>
        </div>
        <div class="row">
          <span class="tag ${svc.managedByWatchdog ? 'static' : 'dynamic'}">${svc.managedByWatchdog ? `系统守护中 (watchdog ${esc(svc.watchdogPid || '')})` : 'systemd / 直接运行'}</span>
          <span class="tag ${autostartOn ? 'static' : ''}">${autostartOn ? '开机自启：已安装' : '开机自启：未安装'}</span>
        </div>
      </div>
      <div class="row">
        <button id="ovRestartSvc" class="btn sm" type="button">重启服务</button>
        <button id="ovReloadCfg" class="btn ghost sm" type="button">热重载配置</button>
        <button id="ovToggleAutostart" class="btn ghost sm" type="button">${autostartOn ? '卸载 Windows 开机自启' : '安装 Windows 开机自启'}</button>
        <button id="ovFlush" class="btn ghost sm" type="button">立即补发队列</button>
        <button id="ovProbeQq" class="btn ghost sm" type="button">探测 SnowLuma</button>
      </div>
    </section>

    <section class="grid-2">
      <div class="card">
        <div class="card-head">
          ${busyHtml}
              <h3>运行模式与活动</h3>
          <span class="tag">${esc(status.runMode)}</span>
        </div>
        <div class="row" style="margin-bottom:14px">
          <button class="btn ${status.runMode === 'normal' ? '' : 'ghost'} sm js-mode" data-mode="normal" type="button">正常模式</button>
          <button class="btn ${status.runMode === 'idle' ? '' : 'ghost'} sm js-mode" data-mode="idle" type="button">摸鱼模式</button>
          <button class="btn ${status.runMode === 'minimal' ? '' : 'ghost'} sm js-mode" data-mode="minimal" type="button">最低限度（仅回消息）</button>
        </div>
        <div style="margin-top:8px">
          <div class="row" style="justify-content:space-between;margin-bottom:6px">
            <small class="muted">思考强度（Reasoning Effort）</small>
            <span class="tag">${esc(currentEffort || '默认')}</span>
          </div>
          <div class="row" style="gap:6px;flex-wrap:wrap">
            ${effortOptions.map(([val, label]) => `<button class="btn ${currentEffort === val ? '' : 'ghost'} sm js-effort" data-effort="${esc(val)}" type="button">${esc(label)}</button>`).join('')}
          </div>
        </div>
        <p class="muted" style="margin-top:12px">最近活动：${status.lastActivity ? `${esc(status.lastActivity.sessionKey)} · ${esc(status.lastActivity.summary)}（${fmtTime(status.lastActivity.at)}）` : '暂无唤醒记录'}</p>
      </div>

      <div class="card">
        <div class="card-head">
          <div>
            <h3>今日花费构成与 24h 分布</h3>
            <small id="chartReadout" class="muted">${peakHour ? `${String(peakHour.hour).padStart(2, '0')}:00 · ¥${Number(peakHour.costCny || 0).toFixed(4)}` : '点击柱条查看小时消费'}</small>
          </div>
          <span class="tag">${cost.peak ? '高峰时段 ×2' : '谷期时段 ×1'}</span>
        </div>
        <div class="bar-track" style="margin-bottom:10px"><div class="bar-fill" style="width:${pctBudget}%"></div></div>
        <div class="row" style="margin-bottom:10px">
          <span class="tag">QQ ¥${Number(cost.byCategory?.qq || 0).toFixed(4)}</span>
          <span class="tag">B站 ¥${Number(cost.byCategory?.bili || 0).toFixed(4)}</span>
          <span class="tag">其它 ¥${Number(cost.byCategory?.other || 0).toFixed(4)}</span>
        </div>
        <div class="chart-bars">${barsHtml}</div>
        <div class="chart-axis" aria-hidden="true"><span>00:00</span><span>06:00</span><span>12:00</span><span>18:00</span><span>23:00</span></div>
        <p class="muted" style="margin-top:8px">${esc(cost.peakNote || '')}</p>
      </div>
    </section>

    ${recent7d ? `
    <section class="card">
      <div class="card-head">
        <div>
          <h3>近 7 天 KV-Cache 命中与会话开销排行</h3>
          <small class="muted">近 ${esc(recent7d.days || 7)} 天共 ${esc(recent7d.calls || 0)} 次请求 · 命中率 ${r7Hit} · 累计 ¥${Number(recent7d.costCny || 0).toFixed(4)}</small>
        </div>
        <span class="tag">${esc(r7Hit)}</span>
      </div>
      <div class="list">${r7TopHtml || '<p class="muted">暂无近 7 天统计</p>'}</div>
    </section>` : ''}

    <section>
      <div class="card">
        <div class="card-head"><h3>系统任务状态</h3></div>
        <div class="list">
          ${(tasksData.tasks || []).map((t) => `
            <div class="list-item">
              <span><b>${esc(t.title)}</b><br><small class="muted">${esc(t.progress)}</small></span>
              <span class="tag">${esc(t.status)}</span>
            </div>`).join('')}
        </div>
      </div>
    </section>
  `;

  wireInteractiveChart(host, hourly);

  document.getElementById('ovRestartSvc')?.addEventListener('click', async () => {
    const ok = await confirmDialog({
      title: '重启 Stellar Lite 服务？',
      message: '重启期间页面将短暂断开约 2~3 秒。',
      confirmText: '确认重启',
      danger: true,
    });
    if (!ok) return;
    try {
      await api.post('/api/ops/service/restart', {});
      toast('已下发系统守护重启指令，3 秒后自动刷新…');
      setTimeout(() => {
        refreshStatusBar();
        renderOverview(host, { refreshStatusBar, openPage, isDevMode, setDevMode });
      }, 3200);
    } catch (err) { toast(err.message, true); }
  });

  document.getElementById('ovReloadCfg')?.addEventListener('click', async () => {
    try {
      const r = await api.post('/api/ops/service/reload', {});
      toast(`配置已热重载（角色：${r.characterId}，模型：${r.model}）`);
      await refreshStatusBar();
      await renderOverview(host, { refreshStatusBar, openPage, isDevMode, setDevMode });
    } catch (err) { toast(err.message, true); }
  });

  document.getElementById('ovToggleAutostart')?.addEventListener('click', async () => {
    try {
      const r = await api.post('/api/ops/service/autostart', { enabled: !autostartOn });
      toast(r.autostart?.installed ? '已安装 Windows 开机自启保活' : '已卸载 Windows 开机自启');
      await renderOverview(host, { refreshStatusBar, openPage, isDevMode, setDevMode });
    } catch (err) { toast(err.message, true); }
  });

  host.querySelectorAll('.js-mode').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        await api.post('/api/run-mode', { mode: btn.dataset.mode });
        toast('运行模式已切换');
        await refreshStatusBar();
        await renderOverview(host, { refreshStatusBar, openPage, isDevMode, setDevMode });
      } catch (err) { toast(err.message, true); }
    });
  });

  host.querySelectorAll('.js-effort').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        const effort = btn.dataset.effort || '';
        await api.post('/api/brain/config', { patch: { model: { reasoningEffort: effort } } });
        toast(`思考强度已切换为：${effort || '默认'}`);
        await refreshStatusBar();
        await renderOverview(host, { refreshStatusBar, openPage, isDevMode, setDevMode });
      } catch (err) { toast(err.message, true); }
    });
  });

  document.getElementById('ovFlush')?.addEventListener('click', async () => {
    try {
      const r = await api.post('/api/outbox/flush', {});
      toast(`补发完成：成功 ${r.sent}，剩余 ${r.remaining}`);
      await renderOverview(host, { refreshStatusBar, openPage, isDevMode, setDevMode });
    } catch (err) { toast(err.message, true); }
  });

  document.getElementById('ovProbeQq')?.addEventListener('click', async () => {
    try {
      const r = await api.post('/api/onebot/probe', {});
      toast(`SnowLuma: ${r.endpoint?.httpUrl || ''} (${r.endpoint?.uin || '未识别号'})`);
    } catch (err) { toast(err.message, true); }
  });
}
