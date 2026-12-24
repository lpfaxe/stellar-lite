import { api } from '../api.js';
import { esc, toast } from '../ui.js';

const numText = v => Number.isFinite(Number(v)) ? String(Number(v)) : '';
const checked = v => v === true ? 'checked' : '';
const selected = (a, b) => a === b ? 'selected' : '';
const fmtTime = at => { if (!at) return '—'; const d = new Date(Number(at)); return Number.isNaN(d.getTime()) ? '—' : d.toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }); };

const isObj = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const cleanVal = (v, max = 160) => v === null || v === undefined || typeof v === 'object' ? '' : String(v).replace(/\s+/g, ' ').trim().slice(0, max);
function displayValue(v, max = 180) {
  if (v === null || v === undefined || v === '') return '';
  if (typeof v === 'boolean') return v ? '是' : '否';
  if (typeof v === 'string' || typeof v === 'number') return cleanVal(v, max);
  if (Array.isArray(v)) return v.filter((x) => typeof x === 'string' || typeof x === 'number' || typeof x === 'boolean').slice(0, 5).map((x) => displayValue(x, 48)).join(' / ');
  if (isObj(v)) return Object.entries(v).filter(([k, val]) => /^(label|name|state|mode|engine|summary|detail|active|enabled|paused|dryRun|exploreWhenIdle|coordinatorEnabled|autonomyEnabled|configured|reason|status|ok|message|code|nextEligibleAt|until|running)$/.test(k) && ['string', 'number', 'boolean'].includes(typeof val)).slice(0, 8).map(([k, val]) => k + ': ' + displayValue(val, 48)).join(' · ');
  return '';
}
const LIMIT_LABELS = { maxModelRunsPerDay: '每日模型上限', total: '每日总上限', totalRuns: '每日总回合', free: '每日自由额度', freeCapAtNow: '此刻可用自由', freeTurns: '今日自由回合', maxFreeTurnsPerDay: '每日自由上限', workReserve: '工作预留', workMax: '工作上上限', screenMax: '筛选用上限', contactMax: '主动联系上限', maxNoProject: '无项目探索上限', noProjectTries: '已用无项目探索', noProjectExplorations: '已用无项目探索', contactAttempts: '发送前尝试', contactRuns: '主动联系席位', outboundConfirmed: '已确认外发', inFlight: '在途预留', reserved: '在途预留', tickMinutes: '实际 tick（分钟）', maxIdleTickMinutes: '最大空闲 tick（分钟）', tickIntervalMs: 'tick 间隔（毫秒）', maxCandidatesPerScreen: '每次筛选候选上限', maxSourceFetchesPerTick: '每次取源上限', maxSharesPerDay: '每日分享上限', maxTotalProactiveMessagesPerDay: '每日主动消息上限', noReplyCooldownHours: '未回复冷却（小时）', maxRunsPerDay: '每日工作上限' };
const BLOCK_LABELS = { daily_limit: '已达每日上限', daily_budget: '预算额度不足', budget: '预算不足', budget_wait: '预算不足等待', budget_exhausted: '预算已用尽', quiet: '安静时段', quiet_hours: '安静时段', busy: '前台占用 / 正在忙', foreground: '前台对话占用', foreground_busy: '前台对话占用', screen_backoff: '筛选取源退避', failed: '上次失败后退避', last_failure: '上次失败后退避', cooldown: '冷却中', project_cooldown: '项目冷却', paused: '预算账本异常，后台暂停', budget_paused: '预算账本异常，后台暂停', waiting_update: '等待新资料', no_candidate: '还没有自己的方向', stopped: '已急停', disabled: '自主探索已关闭', conflict: '调度冲突', no_due: '暂无到期事项' };
function runtimeAt(v) { if (v === null || v === undefined || v === '') return 0; const n = Number(v); if (Number.isFinite(n)) return n > 0 ? n : 0; const p = Date.parse(String(v)); return Number.isFinite(p) ? p : 0; }
function renderKv(obj, labels, emptyText) {
  if (!isObj(obj)) return '<p class="muted mode-v2-placeholder">' + esc(emptyText) + '</p>';
  const entries = Object.entries(obj).filter(([k, v]) => /^[a-zA-Z_][a-zA-Z0-9_]{0,60}$/.test(k) && !/secret|token|password|passwd|prompt|message|content|text|private|chat/i.test(k) && ((typeof v === 'number' && Number.isFinite(v)) || typeof v === 'boolean' || (typeof v === 'string' && v.length <= 80)));
  if (!entries.length) return '<p class="muted mode-v2-placeholder">已返回对象，但暂无数值项可展示。</p>';
  entries.sort((a, b) => { const ai = Object.prototype.hasOwnProperty.call(labels, a[0]) ? 0 : 1; const bi = Object.prototype.hasOwnProperty.call(labels, b[0]) ? 0 : 1; return ai - bi; });
  return '<div class="mode-v2-kv-grid">' + entries.slice(0, 28).map(([k, v]) => '<span class="mode-v2-kv" data-kv="' + esc(k) + '"><small>' + esc(labels[k] || k) + '</small><b>' + esc(typeof v === 'boolean' ? (v ? '是' : '否') : String(v)) + '</b></span>').join('') + '</div>';
}

// Read contract: summary.runtime / summary.schedule {desired,effective,pending,lastError,nextEligibleAt}, summary.budget {counts,limits,blocks}; legacy summary fields are used only as labelled fallback, never to pretend a stopped runtime is active.
export function runtimeView(summary = {}, cfg = {}) {
  const s = isObj(summary) ? summary : {}; const c = isObj(cfg) ? cfg : {};
  const t = [s.runtime, s.schedule, s.coordinatorRuntime, s.reconcile, s.coordinator?.runtime].find(isObj) || {};
  const co = isObj(c.coordinator) ? c.coordinator : {}; const ac = isObj(c.autonomy) ? c.autonomy : {};
  let desired = displayValue(s.desired) || displayValue(t.desired) || displayValue(s.desiredState);
  let desiredSource = '后端 desired';
  if (!desired) {
    desiredSource = '由已保存配置推导的期望（后端未返回 desired）';
    if (co.enabled === true && ac.enabled === true) desired = '冲突：协调器与旧自主同时启用，应只保留一套';
    else if (co.enabled === true) desired = '协调器启用 · 空闲探索 ' + cleanVal(co.exploreWhenIdle || 'off', 16) + (co.dryRun !== false ? ' · 试运行' : ' · 正式运行');
    else if (ac.enabled === true) desired = '旧自由自主启用 · ' + cleanVal(ac.mode || 'free', 20);
    else desired = '未启用自主调度';
  }
  let effective = displayValue(s.effective) || displayValue(t.effective);
  let effectiveSource = '后端 effective';
  if (!effective) { effectiveSource = '旧字段回退（stateLabel / state）'; effective = cleanVal(s.stateLabel || s.state, 120); }
  if (!effective) effective = '—（后端尚未返回 effective）';
  const pendingRaw = s.pending ?? t.pending ?? s.coordinator?.pending ?? s.journal?.pending;
  const pending = pendingRaw === null || pendingRaw === undefined ? '—（后端尚未返回 pending）' : (displayValue(pendingRaw) || '—');
  const budget = [s.budget, s.backgroundBudget, s.budgetStatus, t.budget, s.background?.budget].find(isObj) || null;
  const errorRaw = [s.lastError, t.lastError, budget?.lastError, s.coordinator?.lastError, s.coordinatorRuntime?.lastError].find((v) => displayValue(v, 220));
  const lastError = displayValue(errorRaw, 220) || '无';
  const directNext = runtimeAt(s.nextEligibleAt) || runtimeAt(t.nextEligibleAt);
  const legacyNext = directNext ? 0 : [runtimeAt(s.nextActualAt), runtimeAt(s.nextCheckAt), runtimeAt(t.nextCheckAt), runtimeAt(s.journal?.lastDispatch?.nextEligibleAt)].find((x) => x > 0) || 0;
  const nextAt = directNext || legacyNext;
  const nextEligibleAt = nextAt ? fmtTime(nextAt) : '—（暂无确定时间）';
  const nextSource = directNext ? '后端 nextEligibleAt' : (legacyNext ? '旧字段回退（下次唤回/检查/上次排程）' : '暂无契约');
  const filled = (v) => isObj(v) && Object.keys(v).length > 0;
  let limits = [s.limits, budget?.limits, t.limits, s.coordinator?.limits].find(filled) || null;
  let counts = [budget?.counts, s.counts, t.counts, s.reservation?.counts, s.background?.counts].find(filled) || null;
  let blocksRaw = budget?.blocks ?? s.blocks ?? t.blocks ?? null;
  let blocks = Array.isArray(blocksRaw) ? blocksRaw : (isObj(blocksRaw) ? Object.values(blocksRaw) : null);
  const paused = budget?.paused === true || s.budgetPaused === true;
  return { desired, desiredSource, effective, effectiveSource, pending, lastError, nextEligibleAt, nextSource, limits, counts, blocks, paused, hasBudget: Boolean(budget || isObj(s.limits) || isObj(t.limits) || isObj(s.counts) || isObj(t.counts) || blocksRaw != null) };
}
export function runtimeHtml(vm) {
  const field = (key, label, value, source = '') => '<div class="mode-v2-field" data-runtime-field="' + key + '"><small>' + esc(label) + '</small><b>' + esc(value || '—') + '</b>' + (source ? '<span class="mode-v2-source">' + esc(source) + '</span>' : '') + '</div>';
  const nextFields = [
    field('desired', 'desired · 期望', vm.desired, vm.desiredSource),
    field('effective', 'effective · 实际生效', vm.effective, vm.effectiveSource),
    field('pending', 'pending · 待处理切换/在途', vm.pending),
    field('lastError', 'lastError · 最近调度错误', vm.lastError),
    field('nextEligibleAt', 'nextEligibleAt · 最早可行动时间', vm.nextEligibleAt, vm.nextSource),
  ].join('');
  let blocksHtml = '';
  if (vm.blocks === null) blocksHtml = '<p class="muted mode-v2-placeholder" data-empty-placeholder="blocks">尚无预算阻断记录契约（等待后端返回 budget.blocks）。</p>';
  else if (!vm.blocks.length) blocksHtml = '<p class="mode-v2-ok" data-empty-placeholder="blocks">当前没有生效中的阻断记录。</p>';
  else blocksHtml = '<ul class="mode-v2-blocks">' + vm.blocks.filter((b) => b && typeof b === 'object').slice(0, 12).map((b) => {
    const code = cleanVal(b.reason || b.code || '', 60); const label = BLOCK_LABELS[code] || cleanVal(b.label || b.reason || b.code || '未知原因', 90);
    const since = runtimeAt(b.since ?? b.at); const until = runtimeAt(b.until);
    const untilText = until ? fmtTime(until) : (code === 'waiting_update' ? '有新来源时再评估' : (b.until === null || b.until === undefined || b.until === 0 ? '条件解除后' : '—'));
    const detail = cleanVal(b.detailText ?? b.message ?? b.detail ?? '', 140);
    return '<li data-block-reason="' + esc(code) + '"><b>' + esc(label) + '</b><span>自 ' + esc(since ? fmtTime(since) : '—') + ' · 至 ' + esc(untilText) + ' · 已阻断 ' + esc(String(Number(b.blockedCount || b.count || 0))) + ' 次</span>' + (detail ? '<p>' + esc(detail) + '</p>' : '') + '</li>';
  }).join('') + '</ul>';
  const budgetNote = vm.paused ? '<p class="mode-warning"><b>预算账本处于暂停状态：</b>后台不会派发，先检查预算状态文件的读写错误。</p>' : '';
  return '<section class="card mode-runtime-card" id="modeRuntime" data-mode-section="runtime" data-mode-contract="runtime"><div class="card-head"><div><h3>真实调度运行态</h3><small class="muted">以服务端对账结果为准；等待、安静时段和预算阻断都不等于故障，也不会伪造确定时间。</small></div><span class="tag">desired / effective / pending</span></div>' + budgetNote + '<div class="mode-v2-runtime-grid">' + nextFields + '</div><div id="modeBudget" class="mode-v2-budget" data-mode-section="budget" data-mode-contract="budget"><h4>上限、预算计数与阻断</h4>' + (vm.hasBudget ? '' : '<p class="muted mode-v2-placeholder" data-empty-placeholder="budget">后端尚未返回预算账本契约；下方均为占位，不把空白当成零消耗。</p>') + '<div class="mode-v2-budget-grid"><div id="modeLimits" data-mode-section="limits" data-mode-contract="limits"><h5>limits · 上限</h5>' + renderKv(vm.limits, LIMIT_LABELS, '尚无 limits 契约数据（等待后端返回 limits）。') + '</div><div id="modeBudgetCounts" data-mode-budget="counts" data-mode-contract="counts"><h5>counts · 今日账本</h5>' + renderKv(vm.counts, LIMIT_LABELS, '尚无 counts 契约数据（等待后端返回 budget.counts）。') + '</div><div id="modeBudgetBlocks" data-mode-budget="blocks" data-mode-contract="blocks"><h5>blocks · 当前阻断</h5>' + blocksHtml + '</div></div></div></section>';
}

// 自主模式的唯一可写入口。一次保存同时提交协调器与旧自主两节，避免两个表单互相覆盖。
export async function renderModes(host, ctx = {}) {
  let cfg = {}; let summary = {}; let epoch = 0; let alive = true; let disposed = false; let loadSeq = 0;
  const view = document.createElement('div'); view.className = 'modes-view'; view.setAttribute('data-modes-view', 'true'); host.replaceChildren(view);
  async function load() {
    const seq = ++loadSeq;
    const [c, s] = await Promise.all([api.get('/api/brain/config'), api.get('/api/autonomy/summary')]);
    if (!alive || disposed || seq !== loadSeq) return;
    if (typeof ctx.isCurrent === 'function' && !ctx.isCurrent()) return;
    cfg = c?.config || {}; summary = s || {};
    if (!alive || disposed || seq !== loadSeq) return;
    render();
  }
  function render() {
    if (!alive || disposed) return;
    const co = cfg.coordinator || {}; const ac = cfg.autonomy || {};
    const j = summary.journal || {}; const today = j.today || {};
    const state = summary.conflict ? '冲突 · 两套都停下' : summary.stopped ? '已急停' : (summary.coordinatorEnabled ? (summary.exploreMode === 'on' ? '协调器 · 空闲探索开启' : summary.exploreMode === 'shadow' ? '协调器 · 影子观察' : '协调器 · 仅安排工作') : (summary.autonomyEnabled ? '旧自主模式接管' : '未启用自主调度'));
    view.innerHTML = `
      <section class="card mode-summary">
        <div class="card-head"><div><span class="eyebrow">当前生效</span><h3>${esc(summary.headline || state)}</h3></div><span class="pill ${summary.conflict ? 'err' : summary.stopped ? 'warn' : (summary.active ? 'ok' : '')}"><i></i>${esc(state)}</span></div>
        <div class="mode-facts"><div><small>最近决定</small><b>${esc(j.latest?.decision || '还没有记录')}</b></div><div><small>上次结果</small><b>${esc(j.latest?.outcome || '—')}</b></div><div><small>下次最早</small><b>${esc(fmtTime(j.lastDispatch?.nextEligibleAt))}</b></div><div><small>今日模型调用</small><b>${Number(today.modelCalls || 0)} 轮</b></div></div>
        ${summary.conflict ? '<p class="mode-warning"><b>两套引擎不能同时开启。</b>旧自由自主和协调器都检测到开启，为防重复消耗与并发写，两套派发都被拦下。请在下面只保留一套。</p>' : ''}
        ${summary.quiet ? '<p class="mode-note">当前处于安静时段：不会派发，只会保留你的设置。</p>' : ''}
      </section>
      ${runtimeHtml(runtimeView(summary, cfg))}
      <form id="modeForm" class="card mode-form" novalidate>
        <div class="card-head"><div><h3>这一套节奏只在这里修改</h3><small class="muted">其他地方只显示状态；保存后返回最新生效状态，不需要重启进程。</small></div></div>
        <fieldset class="mode-block"><legend>协调器 <span class="tag">工作优先、统一门禁</span></legend>
          <label class="check-row"><input type="checkbox" id="coEnabled" ${checked(co.enabled === true)}><span><b>启用协调器</b><small>把到期工作与自主行动排到一个队列里，由同一套急停、预算、安静时段、日上限和在途锁约束。</small></span></label>
          <div class="mode-grid">
            <label class="field"><span>空闲时怎么探索</span><select id="exploreMode"><option value="off" ${selected(co.exploreWhenIdle || 'off', 'off')}>关闭 · 只处理已有工作</option><option value="shadow" ${selected(co.exploreWhenIdle || 'off', 'shadow')}>影子观察 · 只本地判断，不调用模型、不执行工具</option><option value="on" ${selected(co.exploreWhenIdle || 'off', 'on')}>开启 · 没工作也没到期来源时，沿兴趣派一个有边界的自由回合</option></select><small>观察一段时间再开启也来得及；开启不改变唤醒间隔，只填补本来就要空转的空闲槽。</small></label>
            <label class="field"><span>每天最多真实模型回合</span><input id="coMaxRuns" type="number" min="0" max="200" step="1" value="${esc(numText(co.maxModelRunsPerDay ?? 6))}" inputmode="numeric"><small>这是上限，不是目标；达到后只记录等待，不派发。</small></label>
          </div>
          <label class="check-row"><input type="checkbox" id="coDryRun" ${checked(co.dryRun !== false)}><span><b>协调器试运行</b><small>只刷新公开来源并做本地筛选，不执行工作或自由活动；不产生模型费用。正式运行前请取消勾选。</small></span></label>
        </fieldset>
        <fieldset class="mode-block legacy-block"><legend>旧自由自主 <span class="tag">传统节奏</span></legend>
          <p class="muted">适合继续保留 Vela 的自由节奏。若协调器已开启，这一套必须关闭；两套同时开启不会“更自主”，而是互相拦停。</p>
          <label class="check-row"><input type="checkbox" id="acEnabled" ${checked(ac.enabled === true)}><span><b>启用旧自由自主</b><small>在自己的空闲计时到点时按旧规则评估，不使用协调器队列。</small></span></label>
          <div class="mode-grid">
            <label class="field"><span>活动方式</span><select id="acMode"><option value="free" ${selected(ac.mode || 'free', 'free')}>自由活动 · 自己选择工具</option><option value="contact" ${selected(ac.mode || 'free', 'contact')}>联系优先 · 原有规则</option></select><small>角色的人格与兴趣来自各自的数据，不靠两套不同底层的代码。</small></label>
            <label class="field"><span>空闲多少分钟后才考虑</span><input id="acIdle" type="number" min="1" max="1440" step="1" value="${esc(numText(ac.idleMinutes ?? 90))}" inputmode="numeric"><small>单位：分钟。</small></label>
            <label class="field"><span>每天总发起上限</span><input id="acTotal" type="number" min="0" max="200" step="1" value="${esc(numText(ac.maxTotalPerDay ?? 5))}" inputmode="numeric"><small>跨日重置；进展会清零退避，失败会拉长等待。</small></label>
            <label class="field"><span>单人每日上限</span><input id="acPerPerson" type="number" min="0" max="200" step="1" value="${esc(numText(ac.maxPerPersonPerDay ?? 5))}" inputmode="numeric"><small>只影响旧模式主动联系，不用于工作回合。</small></label>
            <label class="field span-2"><span>安静时段（开始、结束）</span><div class="inline-inputs"><input id="acQuietStart" type="time" value="${esc((ac.quietHours || ['23:30','08:30'])[0])}" aria-label="安静时段开始"><input id="acQuietEnd" type="time" value="${esc((ac.quietHours || ['23:30','08:30'])[1])}" aria-label="安静时段结束"></div><small>安静时段内一律不派发；可以跨午夜。</small></label>
          </div>
          <label class="check-row"><input type="checkbox" id="acDryRun" ${checked(ac.dryRun !== false)}><span><b>旧自主试运行</b><small>只试算并记录决定，不实际发消息、不执行真实动作。</small></span></label>
        </fieldset>
        <p id="modeError" class="mode-error" role="alert" hidden></p>
        <div class="mode-actions"><button id="modeSave" class="btn" type="submit">保存这一套节奏</button><button id="modeReload" class="btn ghost" type="button">放弃未保存修改</button><span class="muted">保存会留下审计记录，不会自动开启试运行之外的任何模式。</span></div>
      </form>`;
    const form = view.querySelector('#modeForm'); const btn = view.querySelector('#modeSave'); const errBox = view.querySelector('#modeError'); let saving = false;
    const showError = (msg) => { errBox.textContent = msg; errBox.hidden = !msg; };
    const readInt = (id, label, min, max) => { const raw = view.querySelector('#' + id).value.trim(); const v = Number(raw); if (raw === '' || !Number.isInteger(v) || v < min || v > max) throw new Error(`${label} 需为 ${min}–${max} 的整数`); return v; };
    form.addEventListener('submit', async (ev) => {
      ev.preventDefault(); if (saving) return; showError('');
      try {
        const coordinatorEnabled = view.querySelector('#coEnabled').checked; const autonomyEnabled = view.querySelector('#acEnabled').checked;
        if (coordinatorEnabled && autonomyEnabled) throw new Error('两套自主不能同时开启：请先关掉其中一套，再保存。');
        const patch = {
          coordinator: { enabled: coordinatorEnabled, exploreWhenIdle: view.querySelector('#exploreMode').value, dryRun: view.querySelector('#coDryRun').checked, maxModelRunsPerDay: readInt('coMaxRuns', '每天最多真实模型回合', 0, 200) },
          autonomy: { enabled: autonomyEnabled, dryRun: view.querySelector('#acDryRun').checked, mode: view.querySelector('#acMode').value, idleMinutes: readInt('acIdle', '空闲分钟数', 1, 1440), maxTotalPerDay: readInt('acTotal', '每天总发起上限', 0, 200), maxPerPersonPerDay: readInt('acPerPerson', '单人每日上限', 0, 200), quietHours: [view.querySelector('#acQuietStart').value, view.querySelector('#acQuietEnd').value] },
        };
        if (!/^\d{2}:\d{2}$/.test(patch.autonomy.quietHours[0]) || !/^\d{2}:\d{2}$/.test(patch.autonomy.quietHours[1])) throw new Error('请填写完整的安静时段开始与结束时间。');
        saving = true; btn.disabled = true; btn.setAttribute('aria-busy', 'true'); btn.textContent = '正在保存…';
        const my = ++epoch;
        const saved = await api.post('/api/brain/config', { patch });
        if (my !== epoch || !alive || disposed) return;
        cfg = saved.config || { ...cfg, ...patch }; if (!alive || disposed) return;
        toast('节奏已保存'); await load(); if (alive && !disposed) ctx.refreshStatusBar?.();
      } catch (err) { if (alive && !disposed) showError(err?.message || String(err)); }
      finally { saving = false; btn.disabled = false; btn.removeAttribute('aria-busy'); btn.textContent = '保存这一套节奏'; }
    });
    view.querySelector('#modeReload').addEventListener('click', () => { if (saving || !alive || disposed) return; load().catch(err => { if (alive && !disposed) showError(err.message); }); });
  }
  try { await load(); } catch (err) { if (alive && !disposed) throw err; }
  return () => { if (!alive) return; alive = false; disposed = true; epoch++; loadSeq++; };
}