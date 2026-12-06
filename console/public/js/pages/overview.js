import { api } from '../api.js';
import { esc, fmtTime, toast } from '../ui.js';

function fmtUptime(sec) {
  const s = Math.max(0, Number(sec) || 0);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  return h ? `${h}h ${m}m` : `${m}m ${r}s`;
}

export async function renderOverview(host, { refreshStatusBar }) {
  const [status, cost, planData, tasksData, outbox, svc] = await Promise.all([
    api.get('/api/status'),
    api.get('/api/cost'),
    api.get('/api/daily-plan'),
    api.get('/api/daily-tasks'),
    api.get('/api/outbox'),
    api.get('/api/ops/service').catch(() => ({})),
  ]);

  const maxHour = Math.max(0.001, ...(cost.hourly || []).map((h) => Number(h.costCny) || 0));
  const peakHour = (cost.hourly || []).reduce((best, h) => ((Number(h.costCny) || 0) > (Number(best?.costCny) || 0) ? h : best), null);
  const barsHtml = (cost.hourly || []).map((h) => {
    const val = Number(h.costCny) || 0;
    const pct = Math.max(4, Math.round((val / maxHour) * 100));
    const isPeak = Boolean(peakHour && val > 0 && h.hour === peakHour.hour);
    return `<div class="chart-col${isPeak ? ' is-peak' : ''}" style="height:${pct}%" title="${h.hour}:00 · ¥${val.toFixed(4)}"></div>`;
  }).join('');

  const pctBudget = Math.min(100, Math.round((cost.ratio || 0) * 100));
  const slots = planData.plan?.slots || [];
  const autostartOn = Boolean(svc.autostart?.installed);
  const currentEffort = String(status.model?.reasoningEffort || '');
  const effortOptions = [
    ['', '默认'],
    ['none', '关闭(none)'],
    ['low', '低(low)'],
    ['medium', '中(medium)'],
    ['high', '高(high)'],
    ['max', '极高(max)'],
  ];
  const alerts = [];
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

  host.innerHTML = `
    ${alertHtml}
    <section class="grid-4">
      <div class="stat-tile"><small>今日累计花费</small><b>¥${Number(cost.totalCostCny || 0).toFixed(3)}</b><span class="muted">上限 ¥${esc(cost.dailyLimitCny)}（${pctBudget}%）</span></div>
      <div class="stat-tile"><small>缓存命中率</small><b>${Math.round((cost.cacheHitRate || 0) * 100)}%</b><span class="muted">今日共 ${esc(cost.turns || 0)} 次模型往返</span></div>
      <div class="stat-tile"><small>记忆库话题</small><b>${esc(status.memory?.topics || 0)}</b><span class="muted">待切分消息 ${esc(status.memory?.cacheNew || 0)} 条</span></div>
      <div class="stat-tile"><small>QQ 登录态 / 补发</small><b>${status.qq?.loggedIn ? esc(status.qq.nickname || status.qq.selfId) : (status.qq?.snowlumaEnabled ? '未登录' : '未启用')}</b><span class="muted">${status.qq?.selfId ? `${esc(status.qq.selfId)} · ` : ''}HTTP ${status.qq?.httpOnline ? '通' : '断'} / WS ${status.qq?.wsConnected ? '通' : '断'} · 待发 ${esc((outbox.items || []).length)}</span></div>
    </section>

    <section class="card">
      <div class="card-head">
        <div>
          <h3>系统进程与后台托管状态</h3>
          <small class="muted">PID ${esc(svc.pid || '-')} · 运行 ${fmtUptime(svc.uptimeSec)} · 内存 ${esc(svc.memoryMb || '-')} MB · 端口 ${esc(svc.port || 3400)}</small>
        </div>
        <div class="row">
          <span class="tag ${svc.managedByWatchdog ? 'static' : 'dynamic'}">${svc.managedByWatchdog ? `系统守护中 (watchdog ${esc(svc.watchdogPid || '')})` : '非守护直接启动'}</span>
          <span class="tag ${autostartOn ? 'static' : ''}">${autostartOn ? '开机自启：已安装' : '开机自启：未安装'}</span>
        </div>
      </div>
      <div class="row">
        <button id="ovRestartSvc" class="btn sm">重启服务（移交系统守护）</button>
        <button id="ovReloadCfg" class="btn ghost sm">热重载配置</button>
        <button id="ovToggleAutostart" class="btn ghost sm">${autostartOn ? '卸载 Windows 开机自启' : '安装 Windows 开机自启'}</button>
        <button id="ovReplan" class="btn ghost sm">刷新今日计划</button>
        <button id="ovFlush" class="btn ghost sm">立即补发队列</button>
        <button id="ovProbeQq" class="btn ghost sm">探测 SnowLuma</button>
      </div>
    </section>

    <section class="grid-2">
      <div class="card">
        <div class="card-head">
          <h3>运行模式与活动</h3>
          <span class="tag">${esc(status.runMode)}</span>
        </div>
        <div class="row" style="margin-bottom:14px">
          <button class="btn ${status.runMode === 'normal' ? '' : 'ghost'} sm js-mode" data-mode="normal">正常模式</button>
          <button class="btn ${status.runMode === 'idle' ? '' : 'ghost'} sm js-mode" data-mode="idle">摸鱼模式</button>
          <button class="btn ${status.runMode === 'minimal' ? '' : 'ghost'} sm js-mode" data-mode="minimal">最低限度（仅回消息）</button>
        </div>
        <div style="margin-top:8px">
          <div class="row" style="justify-content:space-between;margin-bottom:6px">
            <small class="muted">思考强度（Reasoning Effort）</small>
            <span class="tag">${esc(currentEffort || '默认')}</span>
          </div>
          <div class="row" style="gap:6px;flex-wrap:wrap">
            ${effortOptions.map(([val, label]) => `<button class="btn ${currentEffort === val ? '' : 'ghost'} sm js-effort" data-effort="${esc(val)}">${esc(label)}</button>`).join('')}
          </div>
          <small class="muted" style="display:block;margin-top:6px">DeepSeek 原生档位为 none / low / high / max（medium 会映射为 high），降档建议选 low；切换后立即生效。</small>
        </div>
        <p class="muted" style="margin-top:12px">最近活动：${status.lastActivity ? `${esc(status.lastActivity.sessionKey)} · ${esc(status.lastActivity.summary)}（${fmtTime(status.lastActivity.at)}）` : '暂无唤醒记录'}</p>
      </div>

      <div class="card">
        <div class="card-head">
          <h3>今日花费构成与 24h 分布</h3>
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

    <section class="grid-2">
      <div class="card">
        <div class="card-head"><h3>今日定时巡航计划</h3><span class="muted">${esc(planData.plan?.day || '')}</span></div>
        <div class="list">
          ${(planData.plan?.disabled || !slots.length)
            ? '<p class="muted">已关闭自动巡航任务（仅主人明确要求时执行）</p>'
            : slots.map((s) => `
            <div class="list-item">
              <span><b>${esc(s.time)}</b> · ${esc(s.id)}</span>
              <span class="tag">${esc(s.status === 'pending' ? '待触发' : '已触发')}</span>
            </div>`).join('')}
        </div>
      </div>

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

  document.getElementById('ovRestartSvc')?.addEventListener('click', async () => {
    if (!confirm('确定重启 Stellar Lite 后台服务？重启期间页面将短暂断开约 2~3 秒。')) return;
    try {
      await api.post('/api/ops/service/restart', {});
      toast('已下发系统守护重启指令，3 秒后自动刷新…');
      setTimeout(() => {
        refreshStatusBar();
        renderOverview(host, { refreshStatusBar });
      }, 3200);
    } catch (err) { toast(err.message, true); }
  });

  document.getElementById('ovReloadCfg')?.addEventListener('click', async () => {
    try {
      const r = await api.post('/api/ops/service/reload', {});
      toast(`配置已热重载（角色：${r.characterId}，模型：${r.model}）`);
      await refreshStatusBar();
      await renderOverview(host, { refreshStatusBar });
    } catch (err) { toast(err.message, true); }
  });

  document.getElementById('ovToggleAutostart')?.addEventListener('click', async () => {
    try {
      const r = await api.post('/api/ops/service/autostart', { enabled: !autostartOn });
      toast(r.autostart?.installed ? '已安装 Windows 开机自启保活' : '已卸载 Windows 开机自启');
      await renderOverview(host, { refreshStatusBar });
    } catch (err) { toast(err.message, true); }
  });

  host.querySelectorAll('.js-mode').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        await api.post('/api/run-mode', { mode: btn.dataset.mode });
        toast('运行模式已切换');
        await refreshStatusBar();
        await renderOverview(host, { refreshStatusBar });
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
        await renderOverview(host, { refreshStatusBar });
      } catch (err) { toast(err.message, true); }
    });
  });

  document.getElementById('ovReplan')?.addEventListener('click', async () => {
    try {
      await api.post('/api/daily-plan/replan', {});
      toast('已刷新今日计划');
      await renderOverview(host, { refreshStatusBar });
    } catch (err) { toast(err.message, true); }
  });

  document.getElementById('ovFlush')?.addEventListener('click', async () => {
    try {
      const r = await api.post('/api/outbox/flush', {});
      toast(`补发完成：成功 ${r.sent}，剩余 ${r.remaining}`);
      await renderOverview(host, { refreshStatusBar });
    } catch (err) { toast(err.message, true); }
  });

  document.getElementById('ovProbeQq')?.addEventListener('click', async () => {
    try {
      const r = await api.post('/api/onebot/probe', {});
      toast(`SnowLuma: ${r.endpoint?.httpUrl || ''} (${r.endpoint?.uin || '未识别号'})`);
    } catch (err) { toast(err.message, true); }
  });
}
