import { updateSpend } from './pages/spend.js';
import { api } from './api.js';
import { budgetFigures } from './budget-view.js';
import { resolveInstanceHref } from './instance-link.js';
import { initTheme } from './theme.js';
import { confirmDialog, esc, toast } from './ui.js';
import { NAV_GROUPS, GROUP_BY_ID, MOBILE_PRIMARY, resolveRoute, visiblePanels, navIconSvg, createViewGate } from './navigation.js';
import { renderHome } from './pages/home.js';
import { renderModes } from './pages/modes.js';
import { renderConnections } from './pages/connections.js';
import { renderRunCost } from './pages/run-cost.js';
import { renderCollab } from './pages/collab.js';
import { renderChat } from './pages/chat.js';
import { renderTools } from './pages/tools.js';
import { renderBrain } from './pages/brain.js';
import { renderMind } from './pages/mind.js';
import { renderNotes } from './pages/notes.js';
import { renderChannels } from './pages/channels.js';
import { renderMemory } from './pages/memory.js';
import { renderOps } from './pages/ops.js';
import { renderAccess } from './pages/access.js';
import { renderTown } from './pages/town.js';
import { renderMedia } from './pages/media.js';
import { renderAudioWorkbench } from './pages/audio-workbench.js';
import { renderArtifacts } from './pages/artifacts.js';
import { renderCabinet } from './pages/cabinet.js';
import { renderWork } from './pages/work.js';
import { renderInitiative } from './pages/initiative.js';
import { renderInbox } from './pages/inbox.js';
import { renderBiliToday } from './pages/bili.js';
import { renderTieba } from './pages/tieba.js';
import { renderReminders } from './pages/reminders.js';
import { renderAgents } from './pages/agents.js';
import { renderHealth } from './pages/health.js';
import { renderMemoryLinks } from './pages/memory-links.js';
import { renderLife } from './pages/life.js';

// 每个承接页只注册一次。旧 ID 的别名由 navigation.js 统一解析，不在壳里复制按钮。
const RENDERERS = {
  home: renderHome, chat: renderChat, inbox: renderInbox, studio: renderCollab,
  life: renderLife, modes: renderModes, initiative: renderInitiative, mind: renderMind,
  reminders: renderReminders, work: renderWork, artifacts: renderArtifacts, cabinet: renderCabinet, media: renderMedia, audio: renderAudioWorkbench,
  memory: renderMemory, memoryLinks: renderMemoryLinks, notes: renderNotes,
  agents: renderAgents, brain: renderBrain, connections: renderConnections,
  channels: renderChannels, bili: renderBiliToday, town: renderTown, tieba: renderTieba,
  'run-cost': renderRunCost, health: renderHealth, tools: renderTools, ops: renderOps, access: renderAccess,
};

let currentRoute = resolveRoute('overview');
let currentRequestId = 'overview';
let currentCleanup = null;
let currentAbort = null;
const viewGate = createViewGate();
let devMode = false;
let statusLoaded = false;
let activeIdentity = { id: 'cetus', characterId: 'deepseek', selfName: 'AI', accent: '#3694e0', qqUin: '', port: 0 };
let lastInstancesProbeAt = 0;
try { devMode = localStorage.getItem('sl_ui_mode') === 'dev'; } catch {}

const identityKey = (it) => [it?.id || '', it?.characterId || '', it?.port || '', it?.qqUinMasked || ''].join('|');
const panelRoute = (panel) => panel.legacy || panel.page;
const groupForRoute = () => GROUP_BY_ID[currentRoute.groupId] || NAV_GROUPS[0];

// URL routing is additive: the navigation registry stays the single source of truth. Unknown fragments are ignored, and a dev-only route never enables devMode by itself.
function routeIdFromLocation() {
  const legal = (value) => { const token = String(value || '').trim(); return /^[a-z0-9_-]{1,40}$/i.test(token) && resolveRoute(token).known ? token : ''; };
  const fromRaw = (raw) => {
    let value = String(raw || '').trim(); if (!value) return '';
    try { value = decodeURIComponent(value); } catch {}
    value = value.replace(/^#/, '').replace(/^\/+/, '');
    if (!value) return '';
    if (value.includes('=')) {
      const params = new URLSearchParams(value.includes('?') ? value.slice(value.indexOf('?') + 1) : value);
      const picked = params.get('page') || params.get('route') || params.get('id');
      if (picked) return legal(picked);
    }
    if (value.includes('?')) value = value.slice(0, value.indexOf('?'));
    return legal(value);
  };
  try {
    const fromHash = fromRaw(window.location.hash); if (fromHash) return fromHash;
    const query = new URLSearchParams(window.location.search || '');
    return legal(query.get('page') || query.get('route') || '');
  } catch { return ''; }
}

function rememberRoute(routeId, { replace = false } = {}) {
  const token = String(routeId || 'overview');
  const next = '#/' + encodeURIComponent(token);
  if (window.location.hash === next) return;
  try { (replace ? history.replaceState : history.pushState).call(history, { stellarRoute: token }, '', next); } catch {}
}

function applyDevModeUi() {
  document.body.classList.toggle('dev-mode', devMode);
  document.querySelectorAll('.js-dev-toggle').forEach((btn) => {
    btn.textContent = devMode ? '返回简洁模式' : '开发者面板';
    btn.classList.toggle('is-dev-on', devMode);
  });
  applyIdentityUi(activeIdentity);
}

function applyIdentityUi(inst) {
  if (inst && typeof inst === 'object') activeIdentity = { ...activeIdentity, ...inst };
  const name = String(activeIdentity.selfName || activeIdentity.characterId || 'AI');
  const accent = /^#[0-9a-fA-F]{6}$/.test(String(activeIdentity.accent || '')) ? activeIdentity.accent : '#3694e0';
  document.documentElement.style.setProperty('--agent-accent', accent);
  const dot = document.getElementById('brandAccentDot');
  if (dot) dot.setAttribute('fill', accent);
  document.title = name + ' · Stellar Lite 控制台';
  const sub = document.getElementById('brandSubtitle');
  if (sub) sub.textContent = devMode ? name + ' 开发者面板' : name + ' 陪伴台';
  const titleEl = document.getElementById('pageTitle');
  const subEl = document.getElementById('pageSub');
  if (titleEl) titleEl.textContent = currentRoute.restricted ? '需要开发者权限' : currentRoute.groupLabel;
  if (subEl) subEl.textContent = currentRoute.restricted ? '高级维护入口默认隐藏，不会因旧链接自动打开' : currentRoute.panelLabel + ' · ' + currentRoute.groupDescription;
  document.querySelectorAll('[data-nav-route="notes"] .nav-label').forEach((el) => { el.textContent = name + ' 笔记'; });
  document.querySelectorAll('[data-nav-route="chat"] .nav-label').forEach((el) => { el.textContent = '和 ' + name + ' 说话'; });
}

function renderSwitcherBoxes(data) {
  const cur = data?.current || activeIdentity;
  const list = Array.isArray(data?.instances) ? data.instances : [];
  const currentEntry = list.find((x) => x.isCurrent) || null;
  const conflictBadge = data?.isolation && !data.isolation.ok ? '<span class="pill err" style="padding:1px 6px;font-size:11px">冲突</span>' : '';
  const html = '<div class="agent-current"><span class="agent-current-name"><span class="agent-dot" style="background:' + esc(cur.accent || activeIdentity.accent) + '"></span><span>' + esc(cur.selfName || activeIdentity.selfName) + '</span></span><span class="muted">' + esc(cur.qqUinMasked || (':' + (cur.port || ''))) + ' ' + conflictBadge + '</span></div>' +
    (list.length ? '<div class="agent-pills">' + list.map((it) => it.isCurrent
      ? '<span class="agent-pill is-current" title="当前控制台"><span class="agent-dot" style="background:' + esc(it.accent || '#3694e0') + '"></span>' + esc(it.name || it.id) + '</span>'
      : '<a class="agent-pill" href="' + esc(resolveInstanceHref(it, { currentInstance: currentEntry }) || it.consoleUrl) + '" target="_blank" rel="noopener" title="在新标签页打开 ' + esc(it.name || it.id) + ' 独立控制台"><span class="agent-dot" style="background:' + esc(it.accent || '#3694e0') + '"></span>' + esc(it.name || it.id) + ' ↗</a>').join('') + '</div>' : '');
  for (const id of ['agentSwitcher', 'mobileAgentSwitcher']) { const el = document.getElementById(id); if (el) el.innerHTML = html; }
}

async function refreshAgentSwitcher({ forceProbe = false } = {}) {
  try {
    const now = Date.now();
    const probe = forceProbe || now - lastInstancesProbeAt > 60000 ? 1 : 0;
    const data = await api.get('/api/instances?probe=' + probe);
    if (probe) lastInstancesProbeAt = now;
    renderSwitcherBoxes(data);
  } catch {}
}

function renderNavigation() {
  const desk = document.getElementById('mainNav');
  if (desk) desk.innerHTML = NAV_GROUPS.map((g) => '<button type="button" class="nav-entry" data-nav-group="' + g.id + '" title="' + esc(g.description) + '">' + navIconSvg(g.id) + '<span class="nav-copy"><b class="nav-label">' + esc(g.label) + '</b><small>' + esc(g.en) + '</small></span></button>').join('');
  const tabbar = document.getElementById('mobileTabbar');
  if (tabbar) {
    tabbar.innerHTML = MOBILE_PRIMARY.map((id) => {
      const g = GROUP_BY_ID[id];
      return '<button class="tab-btn" type="button" data-nav-group="' + g.id + '" aria-label="' + esc(g.label) + '">' + navIconSvg(g.id) + (g.id === 'messages' ? '<span class="tab-badge" id="mobileInboxBadge" hidden></span>' : '') + '<span>' + esc(g.label) + '</span></button>';
    }).join('') + '<button class="tab-btn" id="mobileMoreTab" type="button" aria-expanded="false" aria-controls="mobileDrawer"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><circle cx="5" cy="12" r="1.5"/><circle cx="12" cy="12" r="1.5"/><circle cx="19" cy="12" r="1.5"/></svg><span>更多</span></button>';
    document.getElementById('mobileMoreTab')?.addEventListener('click', () => { const d = document.getElementById('mobileDrawer'); setDrawerOpen(d ? d.hidden : true); });
  }
  const drawer = document.getElementById('drawerNav');
  if (drawer) drawer.innerHTML = NAV_GROUPS.filter((g) => !MOBILE_PRIMARY.includes(g.id)).map((g) => '<button type="button" class="drawer-nav-btn" data-nav-group="' + g.id + '">' + navIconSvg(g.id) + '<span class="nav-copy"><b>' + esc(g.label) + '</b><small>' + esc(g.description) + '</small></span></button>').join('');
  syncNavActive();
}

function syncNavActive() {
  document.querySelectorAll('[data-nav-group]').forEach((btn) => {
    const on = btn.dataset.navGroup === currentRoute.groupId;
    btn.classList.toggle('is-active', on);
    if (on) btn.setAttribute('aria-current', 'page'); else btn.removeAttribute('aria-current');
  });
  const moreTab = document.getElementById('mobileMoreTab');
  if (moreTab) { const on = !MOBILE_PRIMARY.includes(currentRoute.groupId); moreTab.classList.toggle('is-active', on); if (on) moreTab.setAttribute('aria-current', 'page'); else moreTab.removeAttribute('aria-current'); }
}

function applyDevModeUiOnly() {
  document.body.classList.toggle('dev-mode', devMode);
  document.querySelectorAll('.js-dev-toggle').forEach((btn) => { btn.textContent = devMode ? '返回简洁模式' : '开发者面板'; btn.classList.toggle('is-dev-on', devMode); });
  applyIdentityUi(activeIdentity);
}

function setDevMode(next) {
  devMode = Boolean(next);
  try { localStorage.setItem('sl_ui_mode', devMode ? 'dev' : 'user'); } catch {}
  applyDevModeUiOnly();
  // 只由用户点按开发者开关才改变模式；关闭时从受限页回到该分组的安全默认页。
  if (!devMode && currentRoute.dev) openPage(currentRoute.groupId); else openPage(currentRequestId);
}

function setDrawerOpen(open) {
  const drawer = document.getElementById('mobileDrawer');
  const backdrop = document.getElementById('mobileBackdrop');
  const menuBtn = document.getElementById('mobileMenuBtn');
  const moreTab = document.getElementById('mobileMoreTab');
  if (!drawer || !backdrop) return;
  const next = Boolean(open);
  drawer.hidden = !next; backdrop.hidden = !next;
  document.body.classList.toggle('drawer-open', next);
  menuBtn?.setAttribute('aria-expanded', next ? 'true' : 'false');
  moreTab?.setAttribute('aria-expanded', next ? 'true' : 'false');
  if (next) drawer.querySelector('button, a, input, select')?.focus({ preventScroll: true });
}

function disposeCurrent() {
  if (typeof currentCleanup === 'function') { try { currentCleanup(); } catch {} }
  currentCleanup = null;
  if (currentAbort) { const pending = currentAbort; currentAbort = null; try { pending.abort(); } catch {} }
}

// 角色或实例身份真的变化时：清掉浏览器里的临时输入状态，并让旧视图的异步结果失效。
function resetRoleScopedUi() {
  viewGate.reset();
  disposeCurrent();
  try { sessionStorage.clear(); } catch {}
  const host = document.getElementById('pageHost');
  if (host) host.innerHTML = '<div class="card"><p class="muted">角色已切换，正在重新载入当前角色的工作区…</p></div>';
}

async function refreshStatusBar(options = {}) {
  try {
    const s = await api.get('/api/status');
    if (typeof options?.isCurrent === 'function' && !options.isCurrent()) return null;
    if (s.instance) {
      const before = identityKey(activeIdentity);
      const changed = statusLoaded && before !== identityKey({ ...activeIdentity, ...s.instance });
      applyIdentityUi(s.instance);
      refreshAgentSwitcher();
      if (changed) { resetRoleScopedUi(); void openPage(currentRequestId); return s; }
      statusLoaded = true;
    }
    const pills = document.getElementById('statusPills');
    const stopAlert = document.getElementById('stopAlert');
    const stopped = Boolean(s.stop?.stopped);
    if (stopAlert) stopAlert.hidden = !stopped;
    document.querySelectorAll('.js-btn-stop').forEach((el) => { el.hidden = stopped; });
    document.querySelectorAll('.js-btn-resume').forEach((el) => { el.hidden = !stopped; });

    const inboxBadge = document.getElementById('mobileInboxBadge');
    if (inboxBadge) {
      const reviewCount = Number(s.inbox?.needsReview || 0); const pendingCount = Number(s.inbox?.pending || 0); const badgeCount = reviewCount + pendingCount;
      if (badgeCount > 0) { inboxBadge.textContent = badgeCount > 99 ? '99+' : String(badgeCount); inboxBadge.classList.toggle('is-alert', reviewCount > 0); inboxBadge.hidden = false; } else { inboxBadge.hidden = true; }
    }
    const qqPill = (() => {
      const qq = s.qq || {};
      if (!qq.snowlumaEnabled || !qq.enabled) return '<span class="pill"><i></i>QQ 未启用</span>';
      const who = qq.nickname ? esc(qq.nickname) : esc(qq.selfId || qq.targetUin || '');
      if (qq.stale) return '<span class="pill err"><i></i>QQ 心跳超时</span>';
      if (qq.loggedIn && qq.wsConnected) return '<span class="pill ok"><i></i>QQ 在线' + (who ? ' · ' + who : '') + '</span>';
      if (qq.loggedIn && !qq.wsConnected) return '<span class="pill err"><i></i>QQ WS断线</span>';
      if (qq.wsConnected) return '<span class="pill warn"><i></i>QQ WS在连</span>';
      return '<span class="pill err"><i></i>QQ 离线</span>';
    })();
    const effortTag = s.model?.reasoningEffort ? ' · ' + esc(s.model.reasoningEffort) : '';
    const townPill = (() => {
      const t = s.town;
      const attrs = 'data-go-page="town" title="点击查看鱼缸小镇"';
      if (t?.running && t?.connected) return '<span class="pill ok" ' + attrs + '><i></i>小镇在线</span>';
      if (t?.enabled) return '<span class="pill warn" ' + attrs + '><i></i>小镇连接中</span>';
      return '<span class="pill" ' + attrs + '><i></i>小镇待机</span>';
    })();
    const list = [
      s.autonomy?.conflict ? '<span class="pill err" data-go-page="modes"><i></i>自主调度冲突</span>' : '',
      s.lastFailure ? '<span class="pill err" title="' + esc(String(s.lastFailure?.error || '')) + '"><i></i>最近回合失败</span>' : '<span class="pill ' + (s.model?.apiKeySet ? 'ok' : 'warn') + '"><i></i>' + esc(s.model?.model || '模型') + effortTag + '</span>',
      qqPill,
      '<span class="pill ' + (s.bili?.enabled ? 'ok' : '') + '"><i></i>B站 ' + (s.bili?.enabled ? '就绪' : '关闭') + '</span>',
      townPill,
      ...(s.inbox?.needsReview > 0 ? ['<span class="pill err"><i></i>待复核 ' + esc(s.inbox.needsReview) + '</span>'] : (s.inbox?.pending > 0 ? ['<span class="pill warn"><i></i>待办 ' + esc(s.inbox.pending) + '</span>'] : [])),
      (() => { const b = budgetFigures(s); return '<span class="pill ' + (s.peak ? 'warn' : 'ok') + '" title="总花费含主人聊天 ¥' + b.ownerChat.toFixed(3) + '；计入限额 ¥' + b.limited.toFixed(3) + ' / ¥' + b.limit + '"><i></i>今日 ¥' + b.total.toFixed(3) + '</span>'; })(),
    ];
    updateSpend(document, s);
    if (pills) pills.innerHTML = list.join('');
    return s;
  } catch { return null; }
}

function renderHubFrame(host, route) {
  if (route.groupId === 'home' || route.restricted) return host;
  const panels = visiblePanels(route.groupId, { devMode });
  let bar = '';
  if (route.groupId === 'admin') {
    const sections = [...new Set(panels.map((p) => p.section || '其他'))];
    const activeSection = route.section || panels[0]?.section || '其他';
    const inSection = panels.filter((p) => (p.section || '其他') === activeSection);
    bar = '<div class="hub-sections" role="navigation" aria-label="管理分类">' + sections.map((sec) => {
      const first = panels.find((p) => (p.section || '其他') === sec);
      return '<button type="button" class="hub-section ' + (sec === activeSection ? 'is-active' : '') + '" data-open-panel="' + esc(panelRoute(first)) + '"' + (sec === activeSection ? ' aria-current="true"' : '') + '>' + esc(sec) + '</button>';
    }).join('') + '</div><div class="hub-tabs" role="navigation" aria-label="' + esc(activeSection) + '">' + inSection.map((p) => {
      const on = p.key === route.panelKey;
      return '<button type="button" class="hub-tab ' + (on ? 'is-active' : '') + '" data-open-panel="' + esc(panelRoute(p)) + '"' + (on ? ' aria-current="page"' : '') + '>' + esc(p.label) + '</button>';
    }).join('') + '</div>';
  } else if (panels.length > 1) {
    bar = '<div class="hub-tabs" role="navigation" aria-label="' + esc(route.groupLabel) + '子页">' + panels.map((p) => {
      const on = p.key === route.panelKey;
      return '<button type="button" class="hub-tab ' + (on ? 'is-active' : '') + '" data-open-panel="' + esc(panelRoute(p)) + '"' + (on ? ' aria-current="page"' : '') + '>' + esc(p.label) + '</button>';
    }).join('') + '</div>';
  }
  if (!bar) return host;
  host.innerHTML = '<div class="hub-shell">' + bar + '<div id="hubView" class="hub-view"></div></div>';
  return host.querySelector('#hubView');
}

async function openPage(pageId, { replaceHistory = false } = {}) {
  const ticket = viewGate.begin();
  const requested = String(pageId || 'overview');
  const route = resolveRoute(requested, { devMode });
  currentRequestId = route.known ? requested : 'overview';
  currentRoute = route;
  rememberRoute(route.routeId, { replace: replaceHistory || !route.known });
  disposeCurrent(); // 切页先清理旧页面的计时器、事件、订阅
  setDrawerOpen(false);
  syncNavActive();
  const titleEl = document.getElementById('pageTitle'); const subEl = document.getElementById('pageSub');
  if (titleEl) titleEl.textContent = route.restricted ? '需要开发者权限' : route.groupLabel;
  if (subEl) subEl.textContent = route.restricted ? '高级维护入口默认隐藏，不会因旧链接自动打开' : route.panelLabel + ' · ' + route.groupDescription;
  const host = document.getElementById('pageHost');
  if (window.scrollY > 0) window.scrollTo({ top: 0, behavior: 'smooth' });

  if (route.restricted) {
    host.innerHTML = '<section class="card restricted-card"><span class="eyebrow">高级维护 · 默认折叠</span><h3>' + esc(route.panelLabel) + ' 需要显式打开开发者模式</h3><p class="muted">旧书签、旧链接不会替你打开高权限界面；服务端鉴权、可写来源与业务权限保持原样。如果你确实要维护，请手动开启后再进入。</p><button id="restrictedDevBtn" type="button" class="btn">我了解，显式打开开发者模式</button></section>';
    host.querySelector('#restrictedDevBtn')?.addEventListener('click', () => setDevMode(true));
    return;
  }
  const controller = new AbortController();
  currentAbort = controller;
  const view = renderHubFrame(host, route);
  view.innerHTML = '<div class="card"><p class="muted">正在加载 ' + esc(route.panelLabel) + '…</p></div>';
  try {
    const maybeCleanup = await RENDERERS[route.page](view, {
      refreshStatusBar, openPage,
      isDevMode: () => devMode,
      setDevMode: (v) => setDevMode(v),
      getIdentity: () => activeIdentity,
      isCurrent: () => ticket.isCurrent() && !controller.signal.aborted,
      signal: controller.signal,
      ticket,
    });
    if (!ticket.isCurrent()) {
      // 慢响应晚到：旧页面已被替换或角色已切换，立即释放它可能创建的计时器，不再挂到当前视图。
      if (typeof maybeCleanup === 'function') { try { maybeCleanup(); } catch {} }
      return;
    }
    currentCleanup = typeof maybeCleanup === 'function' ? maybeCleanup : null;
  } catch (err) {
    if (!ticket.isCurrent()) return;
    view.innerHTML = '<div class="card"><h3>加载失败</h3><p class="muted">' + esc(err?.message || String(err)) + '</p><button type="button" class="btn ghost sm" id="retryView">重试</button></div>';
    view.querySelector('#retryView')?.addEventListener('click', () => openPage(currentRequestId));
  }
}

initTheme(document.getElementById('themeToggle'));
applyDevModeUiOnly();
renderNavigation();

// 所有导航标签（桌面、手机底栏、抽屉、页内子页标签）用事件委托，重绘后不丢监听且不会重复绑定。
document.addEventListener('click', (e) => {
  const nav = e.target.closest?.('[data-nav-group]');
  if (nav?.dataset?.navGroup) { openPage(nav.dataset.navGroup); return; }
  const tab = e.target.closest?.('[data-open-panel]');
  if (tab?.dataset?.openPanel) { openPage(tab.dataset.openPanel); return; }
  const pill = e.target.closest?.('[data-go-page]');
  if (pill?.dataset?.goPage) openPage(pill.dataset.goPage);
});

document.querySelectorAll('.js-dev-toggle').forEach((btn) => btn.addEventListener('click', () => { setDevMode(!devMode); toast(devMode ? '已打开开发者面板' : '已切换回简洁模式'); }));
document.getElementById('mobileMenuBtn')?.addEventListener('click', () => { const d = document.getElementById('mobileDrawer'); setDrawerOpen(d ? d.hidden : true); });
document.getElementById('mobileDrawerClose')?.addEventListener('click', () => setDrawerOpen(false));
document.getElementById('mobileBackdrop')?.addEventListener('click', () => setDrawerOpen(false));
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') { const d = document.getElementById('mobileDrawer'); if (d && !d.hidden) setDrawerOpen(false); } });

document.querySelectorAll('.js-btn-stop').forEach((btn) => btn.addEventListener('click', async () => {
  const ok = await confirmDialog({ title: '确认紧急停止？', message: '启用紧急停止后，' + (activeIdentity.selfName || '当前角色') + ' 将暂停响应一切 QQ 消息、定时任务与主动唤醒，直到你手动点击「恢复运行」。', confirmText: '确认停止', danger: true });
  if (!ok) return;
  try { await api.post('/api/stop', { reason: '管理员在控制台触发紧急停止' }); toast('已紧急停止全部运行'); setDrawerOpen(false); await refreshStatusBar(); } catch (err) { toast(err.message, true); }
}));
document.querySelectorAll('.js-btn-resume').forEach((btn) => btn.addEventListener('click', async () => {
  try { await api.post('/api/resume', {}); toast('已恢复运行'); setDrawerOpen(false); await refreshStatusBar(); } catch (err) { toast(err.message, true); }
}));
document.querySelectorAll('.js-btn-logout').forEach((btn) => btn.addEventListener('click', async () => { await api.post('/api/logout', {}); window.location.reload(); }));

refreshStatusBar();
const initialLocationRoute = routeIdFromLocation();
if (initialLocationRoute) currentRequestId = initialLocationRoute;
openPage(currentRequestId, { replaceHistory: true });
function openPageFromLocation() {
  const id = routeIdFromLocation(); if (!id) return;
  const target = resolveRoute(id, { devMode });
  if (target.routeId === currentRoute.routeId && id === currentRequestId) return;
  void openPage(id, { replaceHistory: true });
}
window.addEventListener('popstate', openPageFromLocation);
window.addEventListener('hashchange', openPageFromLocation);
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') refreshStatusBar(); });
setInterval(() => { if (document.visibilityState === 'visible') refreshStatusBar(); }, 15000);
