import { api } from './api.js';
import { budgetFigures } from './budget-view.js';
import { initTheme } from './theme.js';
import { confirmDialog, esc, toast } from './ui.js';
import { renderOverview } from './pages/overview.js';
import { renderChat } from './pages/chat.js';
import { renderConnect } from './pages/connect.js';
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
import { renderArtifacts } from './pages/artifacts.js';
import { renderWork } from './pages/work.js';
import { renderInitiative } from './pages/initiative.js';
import { renderInbox } from './pages/inbox.js';
import { renderBiliToday } from './pages/bili.js';

const PAGES = {
  overview: { title: '首页', sub: 'Cetus 状态、今日概况与快捷互动', render: renderOverview },
  chat: { title: '对话', sub: '与 Cetus 直接对话（独立沙箱或主人私聊视角）', render: renderChat },
  bili: { title: 'B站今日', sub: '今天刷过的视频：标题、封面、点赞与评论状态（当天留、跨天自动清）', render: renderBiliToday },
  inbox: { title: '收件箱', sub: 'QQ / B站 / QQ 空间 / 鱼缸小镇统一消息流与待办核对', render: renderInbox },
  memory: { title: '记忆与人设', sub: '分层记忆检索、重要事实、人物侧写与主人记事本', render: renderMemory },
  connect: { title: '连接与能力', sub: 'QQ / B站 / 小镇连接状态、能力分层与思考深度偏好', render: renderConnect },
  media: { title: '图片夹', sub: '图片预览、目录用量与清理（默认上限 256MB）', render: renderMedia },
  artifacts: { title: '办公成果', sub: '受管的 Excel、Word、PowerPoint 产物、历史版本与交付核对', render: renderArtifacts },
  work: { title: '工作台账', sub: '主人明确委托、验收标准、到期跟进与宿主核验的证据', render: renderWork },
  initiative: { title: '自主总闸与新鲜事', sub: '统一治理到期工作与公开来源候选箱影子模式，绝不自动外发', render: renderInitiative },
  tools: { title: '分层工具中心', sub: '工具数不设上限 · 常用工具列固定管理与大类分级测试台', dev: true, render: renderTools },
  channels: { title: '高级通道与策略', sub: '全量防误触开关面板、OneBot 连接与白名单底层配置', dev: true, render: renderChannels },
  brain: { title: '大脑与四件套', sub: '角色卡、安全边界、上下文 Token 构成、模型参数与 Traces', dev: true, render: renderBrain },
  mind: { title: '心智与自主发起', sub: '情绪、自我叙事、schema、习惯、意图与自主发起控制', dev: true, render: renderMind },
  notes: { title: 'Cetus 笔记', sub: '她自己记的笔记，只读查看', dev: true, render: renderNotes },
  town: { title: '鱼缸小镇', sub: 'Cetus 在鱼缸岛的位置、资产、串门聊天、鲸遇动态、周边地图与收藏', render: renderTown },
  ops: { title: '日志、备份与导入', sub: '结构化运行日志、快照回滚与旧版数据只读导入', dev: true, render: renderOps },
  access: { title: '安全与访问控制', sub: '访问口令、一次性远控链接与可写 IP 白名单', dev: true, render: renderAccess },
};

const PRIMARY_MOBILE_PAGES = new Set(['overview', 'chat', 'inbox', 'memory']);

let currentPage = 'overview';
let currentCleanup = null;
let devMode = false;

try {
  devMode = localStorage.getItem('sl_ui_mode') === 'dev';
} catch {}

function applyDevModeUi() {
  document.body.classList.toggle('dev-mode', devMode);
  const sub = document.getElementById('brandSubtitle');
  if (sub) sub.textContent = devMode ? 'Cetus 开发者面板' : 'Cetus 陪伴台';
  document.querySelectorAll('.js-dev-toggle').forEach((btn) => {
    btn.textContent = devMode ? '返回简洁模式' : '开发者面板';
    btn.classList.toggle('is-dev-on', devMode);
  });
}

function setDevMode(next, { navigateIfNeeded = true } = {}) {
  devMode = Boolean(next);
  try { localStorage.setItem('sl_ui_mode', devMode ? 'dev' : 'user'); } catch {}
  applyDevModeUi();
  if (!devMode && PAGES[currentPage]?.dev && navigateIfNeeded) {
    openPage('overview');
  } else {
    openPage(currentPage);
  }
}

function setDrawerOpen(open) {
  const drawer = document.getElementById('mobileDrawer');
  const backdrop = document.getElementById('mobileBackdrop');
  const menuBtn = document.getElementById('mobileMenuBtn');
  const moreTab = document.getElementById('mobileMoreTab');
  if (!drawer || !backdrop) return;
  const next = Boolean(open);
  drawer.hidden = !next;
  backdrop.hidden = !next;
  document.body.classList.toggle('drawer-open', next);
  menuBtn?.setAttribute('aria-expanded', next ? 'true' : 'false');
  moreTab?.setAttribute('aria-expanded', next ? 'true' : 'false');
}

function syncNavActive(pageId) {
  document.querySelectorAll('[data-page]').forEach((btn) => {
    btn.classList.toggle('is-active', btn.dataset.page === pageId);
  });
  const moreTab = document.getElementById('mobileMoreTab');
  if (moreTab) {
    moreTab.classList.toggle('is-active', !PRIMARY_MOBILE_PAGES.has(pageId));
  }
}

async function refreshStatusBar() {
  try {
    const s = await api.get('/api/status');
    const pills = document.getElementById('statusPills');
    const stopAlert = document.getElementById('stopAlert');

    const stopped = Boolean(s.stop?.stopped);
    if (stopAlert) stopAlert.hidden = !stopped;
    document.querySelectorAll('.js-btn-stop').forEach((el) => { el.hidden = stopped; });
    document.querySelectorAll('.js-btn-resume').forEach((el) => { el.hidden = !stopped; });

    const inboxBadge = document.getElementById('mobileInboxBadge');
    if (inboxBadge) {
      const reviewCount = Number(s.inbox?.needsReview || 0);
      const pendingCount = Number(s.inbox?.pending || 0);
      const badgeCount = reviewCount + pendingCount;
      if (badgeCount > 0) {
        inboxBadge.textContent = badgeCount > 99 ? '99+' : String(badgeCount);
        inboxBadge.classList.toggle('is-alert', reviewCount > 0);
        inboxBadge.hidden = false;
      } else {
        inboxBadge.hidden = true;
      }
    }

    const qqPill = (() => {
      const qq = s.qq || {};
      if (!qq.snowlumaEnabled || !qq.enabled) return `<span class="pill"><i></i>QQ 未启用</span>`;
      const who = qq.nickname ? `${esc(qq.nickname)}` : esc(qq.selfId || qq.targetUin || '');
      if (qq.stale) return `<span class="pill err"><i></i>QQ 心跳超时</span>`;
      if (qq.loggedIn && qq.wsConnected) return `<span class="pill ok"><i></i>QQ 在线 · ${who}</span>`;
      if (qq.loggedIn && !qq.wsConnected) return `<span class="pill err"><i></i>QQ WS断线</span>`;
      if (qq.wsConnected) return `<span class="pill warn"><i></i>QQ WS在连</span>`;
      return `<span class="pill err"><i></i>QQ 离线</span>`;
    })();

    const effortTag = s.model?.reasoningEffort ? ` · ${esc(s.model.reasoningEffort)}` : '';

    const townPill = (() => {
      const t = s.town;
      if (t?.running && t?.connected) {
        return `<span class="pill ok" data-go-page="town" style="cursor:pointer" title="点击进入鱼缸小镇"><i></i>小镇 ${esc(t.townName || '在线')} · 答${esc(t.answered || 0)}</span>`;
      }
      if (t?.enabled) {
        return `<span class="pill warn" data-go-page="town" style="cursor:pointer" title="点击进入鱼缸小镇"><i></i>小镇 连接中</span>`;
      }
      return `<span class="pill" data-go-page="town" style="cursor:pointer" title="点击进入鱼缸小镇"><i></i>小镇 待机</span>`;
    })();

    const list = [
      s.lastFailure
        ? `<span class="pill err" title="${esc(String(s.lastFailure?.error || ''))}"><i></i>最近回合失败</span>`
        : `<span class="pill ${s.model?.apiKeySet ? 'ok' : 'warn'}"><i></i>${esc(s.model?.model || 'dsv4.1')}${effortTag}</span>`,
      qqPill,
      `<span class="pill ${s.bili?.enabled ? 'ok' : ''}"><i></i>B站 ${s.bili?.enabled ? '就绪' : '关闭'}</span>`,
      townPill,
      ...(s.inbox?.needsReview > 0
        ? [`<span class="pill err"><i></i>收件箱 复核${esc(s.inbox.needsReview)}</span>`]
        : (s.inbox?.pending > 0 ? [`<span class="pill warn"><i></i>收件箱 ${esc(s.inbox.pending)}</span>`] : [])),
      (() => {
        const b = budgetFigures(s);
        return `<span class="pill ${s.peak ? 'warn' : 'ok'}" title="总花费包含主人聊天 ¥${b.ownerChat.toFixed(3)}（仅记账，不设上限）；计入限额 ¥${b.limited.toFixed(3)} / ¥${b.limit}"><i></i>今日 ¥${b.total.toFixed(3)}</span>`;
      })(),
    ];
    pills.innerHTML = list.join('');
    return s;
  } catch {
    return null;
  }
}

async function openPage(pageId) {
  if (!PAGES[pageId]) pageId = 'overview';
  if (PAGES[pageId].dev && !devMode) {
    devMode = true;
    try { localStorage.setItem('sl_ui_mode', 'dev'); } catch {}
    applyDevModeUi();
  }
  currentPage = pageId;
  setDrawerOpen(false);
  syncNavActive(pageId);

  const meta = PAGES[pageId];
  document.getElementById('pageTitle').textContent = meta.title;
  document.getElementById('pageSub').textContent = meta.sub;
  const host = document.getElementById('pageHost');
  if (typeof currentCleanup === 'function') {
    try { currentCleanup(); } catch {}
    currentCleanup = null;
  }
  host.innerHTML = '<div class="card"><p class="muted">加载中…</p></div>';
  if (window.scrollY > 0) {
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }
  try {
    const maybeCleanup = await meta.render(host, {
      refreshStatusBar,
      openPage,
      isDevMode: () => devMode,
      setDevMode: (v) => setDevMode(v),
    });
    if (typeof maybeCleanup === 'function') currentCleanup = maybeCleanup;
  } catch (err) {
    host.innerHTML = `<div class="card"><h3>加载失败</h3><p class="muted">${esc(err?.message || String(err))}</p></div>`;
  }
}

initTheme(document.getElementById('themeToggle'));
applyDevModeUi();

document.querySelectorAll('[data-page]').forEach((btn) => {
  btn.addEventListener('click', () => openPage(btn.dataset.page));
});

document.getElementById('statusPills')?.addEventListener('click', (e) => {
  const pill = e.target.closest?.('[data-go-page]');
  if (pill?.dataset?.goPage) openPage(pill.dataset.goPage);
});

document.querySelectorAll('.js-dev-toggle').forEach((btn) => {
  btn.addEventListener('click', () => {
    setDevMode(!devMode);
    toast(devMode ? '已打开开发者面板' : '已切换回简洁模式');
  });
});

document.getElementById('mobileMenuBtn')?.addEventListener('click', () => {
  const drawer = document.getElementById('mobileDrawer');
  setDrawerOpen(drawer ? drawer.hidden : true);
});

document.getElementById('mobileMoreTab')?.addEventListener('click', () => {
  const drawer = document.getElementById('mobileDrawer');
  setDrawerOpen(drawer ? drawer.hidden : true);
});

document.getElementById('mobileDrawerClose')?.addEventListener('click', () => setDrawerOpen(false));
document.getElementById('mobileBackdrop')?.addEventListener('click', () => setDrawerOpen(false));

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') setDrawerOpen(false);
});

document.querySelectorAll('.js-btn-stop').forEach((btn) => {
  btn.addEventListener('click', async () => {
    const ok = await confirmDialog({
      title: '确认紧急停止？',
      message: '启用紧急停止后，Cetus 将暂停响应一切 QQ 消息、定时任务与主动唤醒，直到你手动点击「恢复运行」。',
      confirmText: '确认停止',
      danger: true,
    });
    if (!ok) return;
    try {
      await api.post('/api/stop', { reason: '管理员在开发者面板触发紧急停止' });
      toast('已紧急停止全部运行');
      setDrawerOpen(false);
      await refreshStatusBar();
    } catch (err) { toast(err.message, true); }
  });
});

document.querySelectorAll('.js-btn-resume').forEach((btn) => {
  btn.addEventListener('click', async () => {
    try {
      await api.post('/api/resume', {});
      toast('已恢复运行');
      setDrawerOpen(false);
      await refreshStatusBar();
    } catch (err) { toast(err.message, true); }
  });
});

document.querySelectorAll('.js-btn-logout').forEach((btn) => {
  btn.addEventListener('click', async () => {
    await api.post('/api/logout', {});
    window.location.reload();
  });
});

refreshStatusBar();
openPage(currentPage);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') refreshStatusBar();
});
setInterval(() => {
  if (document.visibilityState === 'visible') refreshStatusBar();
}, 15000);
