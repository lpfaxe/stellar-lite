import { api } from './api.js';
import { initTheme } from './theme.js';
import { esc, toast } from './ui.js';
import { renderOverview } from './pages/overview.js';
import { renderBrain } from './pages/brain.js';
import { renderChannels } from './pages/channels.js';
import { renderMemory } from './pages/memory.js';
import { renderOps } from './pages/ops.js';
import { renderAccess } from './pages/access.js';
import { renderTown } from './pages/town.js';
import { renderMedia } from './pages/media.js';
import { renderInbox } from './pages/inbox.js';

const PAGES = {
  overview: { title: '总览与运行', sub: '服务健康、今日花费、运行模式与生物钟计划', render: renderOverview },
  inbox: { title: '全端收件箱', sub: 'QQ / B站 / QQ 空间 / 鱼缸小镇统一入箱、10 分钟快照与夜间归档', render: renderInbox },
  brain: { title: '大脑与四件套', sub: '角色卡、安全边界、工具表与轻记忆索引预览', render: renderBrain },
  channels: { title: '通道与工具能力', sub: 'QQ / B站 / QQ 空间 / 鱼缸小镇 / 文件柜与能力开关', render: renderChannels },
  town: { title: '鱼缸小镇', sub: '真实接口状态、只读查询、动作提交与调用日志', render: renderTown },
  media: { title: '图片夹', sub: '图片目录用量、原图预览与清理（默认上限 256MB）', render: renderMedia },
  memory: { title: '记忆与记事本', sub: 'SQLite 分层记忆库、重要事实、人物侧写与主人记事本', render: renderMemory },
  ops: { title: '日志、备份与导入', sub: '结构化运行日志、快照回滚与旧版数据只读导入', render: renderOps },
  access: { title: '安全与访问控制', sub: '访问口令、一次性远控链接与可写 IP 白名单', render: renderAccess },
};

const PRIMARY_MOBILE_PAGES = new Set(['overview', 'inbox', 'channels', 'memory']);

let currentPage = 'overview';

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
      const who = qq.nickname ? `${esc(qq.nickname)}(${esc(qq.selfId || '')})` : esc(qq.selfId || qq.targetUin || '');
      if (qq.stale) return `<span class="pill err"><i></i>QQ 心跳超时</span>`;
      if (qq.loggedIn && qq.wsConnected) return `<span class="pill ok"><i></i>QQ 在线 · ${who}</span>`;
      if (qq.loggedIn && !qq.wsConnected) return `<span class="pill err"><i></i>QQ WS断线 · 重连${esc(qq.reconnects || 0)}</span>`;
      if (qq.wsConnected) return `<span class="pill warn"><i></i>QQ WS在连 · 待核验</span>`;
      return `<span class="pill err"><i></i>QQ 离线</span>`;
    })();

    const effortTag = s.model?.reasoningEffort ? ` · ${esc(s.model.reasoningEffort)}` : '';

    const list = [
      s.lastFailure
        ? `<span class="pill err" title="${esc(statusFailureTitle(s.lastFailure))}"><i></i>最近回合失败</span>`
        : `<span class="pill ${s.model?.apiKeySet ? 'ok' : 'warn'}"><i></i>${esc(s.model?.model || 'dsv4.1')}${effortTag}</span>`,
      qqPill,
      `<span class="pill ${s.bili?.enabled ? 'ok' : ''}"><i></i>B站 ${s.bili?.enabled ? '就绪' : '关闭'}</span>`,
      ...(s.inbox?.needsReview > 0
        ? [`<span class="pill err"><i></i>收件箱 复核${esc(s.inbox.needsReview)}</span>`]
        : (s.inbox?.pending > 0 ? [`<span class="pill warn"><i></i>收件箱 待处理${esc(s.inbox.pending)}</span>`] : [])),
      `<span class="pill ${s.peak ? 'warn' : 'ok'}"><i></i>今日 ¥${Number(s.costTodayCny || 0).toFixed(3)} ${s.peak ? '峰时×2' : '谷期×1'}</span>`,
    ];
    pills.innerHTML = list.join('');
    return s;
  } catch {
    return null;
  }
}

function statusFailureTitle(lastFailure) {
  return String(lastFailure?.error || '');
}

async function openPage(pageId) {
  if (!PAGES[pageId]) pageId = 'overview';
  currentPage = pageId;
  setDrawerOpen(false);
  syncNavActive(pageId);

  const meta = PAGES[pageId];
  document.getElementById('pageTitle').textContent = meta.title;
  document.getElementById('pageSub').textContent = meta.sub;
  const host = document.getElementById('pageHost');
  host.innerHTML = '<div class="card"><p class="muted">加载中…</p></div>';
  if (window.scrollY > 0) {
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }
  try {
    await meta.render(host, { refreshStatusBar });
  } catch (err) {
    host.innerHTML = `<div class="card"><h3>加载失败</h3><p class="muted">${esc(err?.message || String(err))}</p></div>`;
  }
}

initTheme(document.getElementById('themeToggle'));

document.querySelectorAll('[data-page]').forEach((btn) => {
  btn.addEventListener('click', () => openPage(btn.dataset.page));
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
    try {
      await api.post('/api/stop', { reason: '管理员在顶栏触发紧急停止' });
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
setInterval(refreshStatusBar, 15000);
