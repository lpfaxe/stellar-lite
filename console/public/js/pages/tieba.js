import { api } from '../api.js';
import { esc, fmtTime, toast, confirmDialog } from '../ui.js';

const LOGIN_LABELS = {
  logged_out: '未登录', waiting_qr: '等待扫码', verifying: '验证中',
  logged_in: '已登录', expired: '已过期', error: '错误', disabled: '已停用',
};
const GRANT_LABELS = { unused: '未使用', used: '已使用', revoked: '已撤销', expired: '已过期' };
const WHITELIST_STATUS = { ok: '可用', unavailable: '不可用', error: '读取失败' };
const SIGN_STATE_LABELS = { success: '今日已签到', failed: '今日签到失败', unknown: '签到结果未知', not_followed: '未关注，未签到' };

function pad2(n) { return String(Math.max(0, Math.floor(Number(n) || 0))).padStart(2, '0'); }
function fmtCountdown(ms) {
  const total = Math.max(0, Math.ceil(Number(ms || 0) / 1000));
  return pad2(Math.floor(total / 60)) + ':' + pad2(total % 60);
}
function fmtClock(ms) {
  const d = new Date(Number(ms));
  if (!Number.isFinite(d.getTime())) return '—';
  return pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds());
}
function threadHref(threadId) {
  const id = String(threadId ?? '');
  return /^\d{1,20}$/.test(id) ? 'https://tieba.baidu.com/p/' + id : '#';
}
function loginPillClass(state) {
  if (state === 'logged_in') return 'ok';
  if (state === 'waiting_qr' || state === 'verifying') return 'warn';
  if (state === 'logged_out') return '';
  return 'err';
}
function grantPillClass(state) {
  if (state === 'unused') return 'ok';
  if (state === 'expired' || state === 'revoked') return 'warn';
  return '';
}

export async function renderTieba(host, { getIdentity } = {}) {
  const selfName = getIdentity?.()?.selfName || 'AI';
  host.innerHTML = '<section class="card"><p class="muted">正在加载贴吧控制台…</p></section>';
  let data = null;
  let activity = null;
  try {
    data = await api.get('/api/tieba');
    if (data.enabled) {
      try { activity = await api.get('/api/tieba/activity'); }
      catch (err) { activity = { day: '', stats: {}, activity: [], _error: err?.message || String(err) }; }
    }
  } catch (err) {
    host.innerHTML = '<section class="card"><h3>贴吧控制台加载失败</h3><p class="muted">' + esc(err?.message || String(err)) + '</p><button id="tiebaRetryLoad" class="btn sm" type="button">重试</button></section>';
    host.querySelector('#tiebaRetryLoad')?.addEventListener('click', () => renderTieba(host), { once: true });
    return;
  }
  if (!data.enabled) {
    host.innerHTML = '<section class="card"><div class="card-head"><div><h3>贴吧只读功能未启用</h3><small class="muted">默认关闭；本页不会自动启用它。</small></div><button id="tiebaDisabledRefresh" class="btn ghost sm" type="button">刷新</button></div>' +
      '<p class="muted">要启用，需要主人同时配置 tieba.enabled=true 与 tools.enabled.tieba=true（并确认本机 Python 环境已安装固定版本的 aiotieba 与 playwright），然后重启对应主实例。未启用时 ' + esc(selfName) + ' 的 tieba 工具保持停用，控制台其余能力不受影响。</p>' +
      '<p class="muted">能力范围：贴吧白名单吧内公开帖子读取、一次性授权的全吧搜索；每个白名单吧每天首次进入时由服务端自动处理一次签到。没有发帖、回复、点赞、自动关注或任意 URL 抓取。</p></section>';
    host.querySelector('#tiebaDisabledRefresh')?.addEventListener('click', () => renderTieba(host), { once: true });
    return;
  }

  host.innerHTML = [
    '<section class="card" style="margin-bottom:14px">',
      '<div class="card-head"><div><h3>贴吧登录</h3><small class="muted">贴吧白名单公开内容与主人一次性授权的全吧搜索；每个白名单吧每天首次进入由服务端自动处理一次签到。</small></div><button type="button" class="btn ghost sm" data-tieba="refresh">刷新</button></div>',
      '<div id="tiebaLoginBox"></div>',
    '</section>',
    '<div class="grid-2" style="margin-bottom:14px">',
      '<section class="card" style="margin-bottom:0">',
        '<div class="card-head"><div><h3>贴吧白名单</h3><small class="muted">只有这里列出的贴吧下的帖子能被 ' + esc(selfName) + ' 读取；按吧添加，不再逐个登记主题帖。</small></div><span id="tiebaForumsCount" class="tag"></span></div>',
        '<form data-tieba-form="forum-add" class="row" style="gap:8px;align-items:center">',
          '<input id="tiebaForumInput" name="input" type="text" maxlength="500" placeholder="贴吧链接（/f?kw=… 或 /wxf/…?kw=…）、吧名或数字 fid" style="flex:1;min-width:220px" autocomplete="off">',
          '<button type="submit" class="btn sm">添加贴吧</button>',
        '</form>',
        '<small class="muted" style="display:block;margin-top:6px">添加前用已登录账号只读校验并取真实 fid/吧名；首次进入已关注吧时服务端自动尝试当天一次签到，未关注不签到，失败或结果未知当天不重试。</small>',
        '<div id="tiebaForumsList" class="list" style="margin-top:10px"></div>',
      '</section>',
      '<section class="card" style="margin-bottom:0">',
        '<div class="card-head"><div><h3>一次性搜索授权</h3><small class="muted">只绑定一个规范化查询词，只能使用一次。</small></div></div>',
        '<form data-tieba-form="grant-issue" class="row" style="gap:8px;align-items:center">',
          '<input id="tiebaGrantInput" name="query" type="text" maxlength="100" placeholder="要授权的搜索词，例如：摄影" style="flex:1;min-width:200px" autocomplete="off" required>',
          '<button type="submit" class="btn sm">授权一次</button>',
        '</form>',
        '<small class="muted" style="display:block;margin-top:6px">默认 5 分钟有效（服务端上限 30 分钟），新授权会作废旧未用授权；' + esc(selfName) + ' 只能用该查询词搜索一次，失败不补发。未加入白名单的吧内帖子仍不能打开。</small>',
        '<div id="tiebaGrantBox" style="margin-top:10px"></div>',
      '</section>',
    '</div>',
    '<section class="card" style="margin-bottom:0">',
      '<div class="card-head"><div><h3>今日轨迹</h3><small class="muted">本地日界；记录读吧/看帖、搜索与每日首次签到状态，不保存整帖正文。</small></div><span id="tiebaActivityStats" class="muted"></span></div>',
      '<div id="tiebaActivityBox" class="list"></div>',
    '</section>',
  ].join('');

  let disposed = false;
  let uiTimer = null;
  let modal = null;
  let pollBusy = false;
  let lastPollAt = 0;
  let serverOffset = 0;
  let cancelBusy = false;

  function syncServerOffset() {
    const n = Number(data.serverNow);
    if (Number.isFinite(n) && n > 0) serverOffset = n - Date.now();
  }

  function renderLogin() {
    const box = host.querySelector('#tiebaLoginBox');
    if (!box) return;
    const l = data.login || {};
    const state = String(l.state || 'logged_out');
    let actions = '';
    if (state === 'waiting_qr' || state === 'verifying') {
      actions = '<button type="button" class="btn ghost sm" data-tieba="login-show-qr">显示二维码</button> <button type="button" class="btn ghost sm" data-tieba="login-cancel">取消登录</button>';
    } else {
      actions = '<button type="button" class="btn sm" data-tieba="login-start">' + (state === 'logged_out' ? '扫码登录' : '重新扫码登录') + '</button>';
      if (state === 'logged_in') actions += ' <button type="button" class="btn ghost sm" data-tieba="login-logout">退出登录</button>';
    }
    const saved = l.savedAt ? '<small class="muted"> · 本地会话保存时间 ' + esc(fmtTime(l.savedAt)) + '</small>' : '';
    box.innerHTML =
      '<div class="row" style="justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap">' +
        '<div><span class="pill ' + loginPillClass(state) + '">' + esc(LOGIN_LABELS[state] || state) + '</span> <span class="muted">' + esc(l.message || '') + '</span>' + saved + '</div>' +
        '<div class="row" style="gap:6px;flex-wrap:wrap">' + actions + '</div>' +
      '</div>' +
      '<p class="muted" style="margin:8px 0 0;font-size:12px">二维码只能在已登录控制台的本次弹窗内获取；登录会话仅保存在本机（权限 0600），不进入模型上下文、日志、备份或接口 JSON。</p>';
  }

  function renderForums() {
    const listBox = host.querySelector('#tiebaForumsList');
    const countEl = host.querySelector('#tiebaForumsCount');
    if (!listBox) return;
    const items = Array.isArray(data.forums) ? data.forums : [];
    if (countEl) countEl.textContent = items.length + ' / ' + (Number(data.maxForums) || 20);
    if (!items.length) {
      listBox.innerHTML = '<p class="muted">贴吧白名单为空。添加一个贴吧链接、吧名或数字 fid 后，' + esc(selfName) + ' 才能读取该吧的公开帖子。</p>';
      return;
    }
    listBox.innerHTML = items.map(function (item) {
      const fid = String(item.fid || '');
      const name = String(item.name || item.kw || ('吧 ' + fid));
      const href = /^https:\/\/tieba\.baidu\.com\//.test(String(item.url || '')) ? String(item.url) : ('https://tieba.baidu.com/f?kw=' + encodeURIComponent(name));
      const st = String(item.status || 'ok');
      const label = WHITELIST_STATUS[st] || st;
      const cls = st === 'ok' ? 'ok' : (st === 'unavailable' ? 'warn' : 'err');
      const sign = item.todaySign || null;
      let signLine = '<div class="muted" style="font-size:12px;margin-top:2px">今日签到：<span class="pill">尚未进入该吧</span></div>';
      if (sign) {
        const ss = String(sign.state || 'unknown');
        const sl = SIGN_STATE_LABELS[ss] || ss;
        const sc = ss === 'success' ? 'ok' : ((ss === 'unknown' || ss === 'not_followed') ? 'warn' : 'err');
        const bits = [];
        if (sign.attemptedAt) bits.push('尝试 ' + fmtTime(sign.attemptedAt));
        if (sign.successAt) bits.push('成功 ' + fmtTime(sign.successAt));
        if (sign.errorCode && sign.errorCode !== 'not_followed') bits.push('错误码 ' + sign.errorCode);
        if (sign.message) bits.push(sign.message);
        signLine = '<div class="muted" style="font-size:12px;margin-top:2px">今日签到：<span class="pill ' + sc + '">' + esc(sl) + '</span>' + (bits.length ? ' · ' + esc(bits.join(' · ')) : '') + '</div>';
      }
      const msg = item.statusMessage ? ' · ' + esc(String(item.statusMessage)) : '';
      return '<div class="list-item" style="display:flex;justify-content:space-between;gap:10px;align-items:flex-start">' +
        '<div style="min-width:0;flex:1">' +
          '<div><a href="' + esc(href) + '" target="_blank" rel="noopener noreferrer" style="font-weight:600">' + esc(name) + '吧</a> <span class="pill ' + cls + '">' + esc(label) + '</span></div>' +
          '<div class="muted" style="font-size:12px;word-break:break-all">' + esc(href) + ' · fid ' + esc(fid) + '</div>' +
          '<small class="muted">最近进入 ' + esc(item.lastEnterAt ? fmtTime(item.lastEnterAt) : '尚未进入') + msg + '</small>' +
          signLine +
        '</div>' +
        '<button type="button" class="btn ghost sm" data-tieba="forum-remove" data-fid="' + esc(fid) + '">删除</button>' +
      '</div>';
    }).join('');
  }

  function renderGrant() {
    const box = host.querySelector('#tiebaGrantBox');
    if (!box) return;
    const g = data.searchGrant;
    if (!g) {
      box.innerHTML = '<p class="muted">当前没有搜索授权。需要时在下面输入查询词并点击「授权一次」。</p>';
      return;
    }
    let state = String(g.state || 'unused');
    if (state === 'unused' && Number(g.expiresAt) <= Date.now() + serverOffset) state = 'expired';
    let meta = '签发 ' + esc(fmtTime(g.issuedAt)) + ' · 到期 ' + esc(fmtTime(g.expiresAt));
    if (g.usedAt) meta += ' · 使用 ' + esc(fmtTime(g.usedAt));
    if (g.revokedAt) meta += ' · 撤销 ' + esc(fmtTime(g.revokedAt));
    const remaining = state === 'unused'
      ? '<div style="font-size:12px;margin-top:4px">剩余有效期：<b id="tiebaGrantRemaining">' + esc(fmtCountdown(Number(g.expiresAt) - (Date.now() + serverOffset))) + '</b></div>'
      : '';
    box.innerHTML = '<div class="row" style="justify-content:space-between;gap:10px;align-items:center;flex-wrap:wrap">' +
      '<div><span class="muted">当前查询词：</span><b>' + esc(g.query || '') + '</b> <span class="pill ' + grantPillClass(state) + '">' + esc(GRANT_LABELS[state] || state) + '</span>' +
        '<div class="muted" style="font-size:12px;margin-top:4px">' + meta + '</div>' + remaining +
      '</div>' +
      (state === 'unused' ? '<button type="button" class="btn ghost sm" data-tieba="grant-revoke">撤销授权</button>' : '') +
    '</div>';
  }

  function renderActivity() {
    const box = host.querySelector('#tiebaActivityBox');
    const statsEl = host.querySelector('#tiebaActivityStats');
    if (!box) return;
    if (statsEl) {
      const st = (activity && activity.stats) || {};
      statsEl.textContent = '今日 ' + (Number(st.total) || 0) + ' 条 · 浏览 ' + (Number(st.browse) || 0) + ' · 搜索 ' + (Number(st.search) || 0) + ' · 吧内列表 ' + (Number(st.forum) || 0) + ' · 签到 ' + (Number(st.sign) || 0) + ' · 成功 ' + (Number(st.okCount) || 0) + ' · 失败 ' + (Number(st.failed) || 0);
    }
    if (activity && activity._error) {
      box.innerHTML = '<p class="muted">今日轨迹加载失败：' + esc(activity._error) + '</p>';
      return;
    }
    const rows = Array.isArray(activity && activity.activity) ? activity.activity : [];
    if (!rows.length) {
      box.innerHTML = '<p class="muted">今天还没有贴吧读取、搜索或签到记录。</p>';
      return;
    }
    box.innerHTML = rows.map(function (a) {
      const isSearch = a.kind === 'search';
      const isSign = a.kind === 'sign';
      const isForum = a.kind === 'forum';
      const ok = a.code === 'ok';
      let target = '';
      if (isSearch) target = '<span>搜索词：<b>' + esc(a.target || '') + '</b></span>';
      else if (isSign) target = '<span>签到：<b>' + esc(a.target || '') + '</b></span>';
      else if (isForum) target = '<span>贴吧列表：<b>' + esc(a.target || '') + '</b></span>';
      else {
        const href = threadHref(a.target);
        target = '<span>主题：' + (href === '#' ? esc(a.target || '') : '<a href="' + esc(href) + '" target="_blank" rel="noopener noreferrer">' + esc(a.target || '') + '</a>') + '</span>';
      }
      const kindLabel = isSearch ? '搜索' : isSign ? '签到' : isForum ? '读吧' : '看帖';
      const badge = ok ? '成功' : (a.code === 'not_followed' ? '未关注' : String(a.code || '失败'));
      const count = isSign ? '' : ' <span class="muted">结果 ' + esc(String(Number(a.resultCount) || 0)) + ' 条</span>';
      return '<div class="list-item" style="display:flex;gap:8px;align-items:flex-start;flex-wrap:wrap">' +
        '<span class="muted" style="font-family:monospace">' + esc(fmtClock(a.at)) + '</span>' +
        '<span class="tag">' + kindLabel + '</span>' +
        '<div style="flex:1;min-width:200px">' +
          '<div>' + target + ' <span class="pill ' + (ok ? 'ok' : (a.code === 'not_followed' ? 'warn' : 'err')) + '">' + esc(badge) + '</span>' + count + '</div>' +
          '<small class="muted" style="word-break:break-word">' + esc(a.summary || '—') + '</small>' +
        '</div>' +
      '</div>';
    }).join('');
  }

  function renderAll() { renderLogin(); renderForums(); renderGrant(); renderActivity(); }

  function updateGrantCountdown() {
    const el = host.querySelector('#tiebaGrantRemaining');
    const g = data.searchGrant;
    if (!el || !g || g.state !== 'unused') return;
    const ms = Number(g.expiresAt) - (Date.now() + serverOffset);
    el.textContent = ms > 0 ? fmtCountdown(ms) : '已到期（等待服务端确认）';
  }

  function closeModal() {
    if (modal) {
      try { modal.remove(); } catch {}
      modal = null;
    }
  }

  function updateLoginCountdown() {
    if (!modal) return;
    const el = modal.querySelector('#tiebaModalCountdown');
    if (!el) return;
    const exp = Number(data.login && data.login.expiresAt);
    if (!exp) { el.textContent = ''; return; }
    const sec = Math.max(0, Math.ceil((exp - (Date.now() + serverOffset)) / 1000));
    el.textContent = sec > 0 ? '剩余有效期 ' + fmtCountdown(sec * 1000) : '二维码等待已到期，正在确认服务端状态…';
  }

  function createModal() {
    closeModal();
    const overlay = document.createElement('div');
    overlay.className = 'modal-backdrop';
    overlay.setAttribute('data-tieba-modal', 'qr');
    overlay.innerHTML = [
      '<div class="modal-card" role="dialog" aria-modal="true" aria-labelledby="tiebaQrTitle" style="max-width:min(400px,95vw);max-height:90dvh;overflow:auto">',
        '<div class="modal-head"><h3 id="tiebaQrTitle">贴吧扫码登录</h3></div>',
        '<div class="modal-body" style="text-align:center">',
          '<p id="tiebaModalState">请用手机百度贴吧扫描二维码。</p>',
          '<div id="tiebaModalQrWrap" style="margin:10px auto"><img id="tiebaModalQr" alt="贴吧登录二维码" style="width:240px;max-width:100%;height:auto;background:#fff;padding:8px;border-radius:8px" hidden></div>',
          '<p class="muted" style="font-size:12px">请用手机百度贴吧扫描二维码并在手机上确认。登录会话仅保存在本机，不进入模型上下文、日志或备份。</p>',
          '<p id="tiebaModalCountdown" class="muted" style="font-variant-numeric:tabular-nums"></p>',
        '</div>',
        '<div class="modal-actions"><button type="button" class="btn ghost sm" data-tieba="login-cancel">取消登录</button></div>',
      '</div>',
    ].join('');
    overlay.addEventListener('click', function (ev) {
      const btn = ev.target && ev.target.closest ? ev.target.closest('[data-tieba="login-cancel"]') : null;
      if (!btn) return;
      ev.preventDefault();
      void cancelLoginFlow();
    });
    const img = overlay.querySelector('#tiebaModalQr');
    let retries=0;
    img?.addEventListener('load',()=>{retries=0;});
    img?.addEventListener('error', function () {
      if (disposed) return;
      const st = overlay.querySelector('#tiebaModalState');
      if(!img.getAttribute('src'))return;
      if(++retries<=3){
        img.removeAttribute('src');
        img.hidden=true;
        if(st)st.textContent='二维码加载失败，正在重试…';
      }else{
        img.dataset.failed='1';
        if(st)st.textContent='二维码加载失败，请取消后重新发起登录。';
      }
    });
    document.body.appendChild(overlay);
    modal = overlay;
    lastPollAt = 0;
  }

  function renderModal(l) {
    if (!modal) return;
    const st = modal.querySelector('#tiebaModalState');
    const img = modal.querySelector('#tiebaModalQr');
    const verifying = l.state === 'verifying';
    if (st) st.textContent = verifying ? '已扫码，正在验证新登录会话…' : (l.qrReady ? '请用手机百度贴吧扫描二维码并在手机上确认。' : '正在生成二维码…');
    if (img) {
      if (!verifying && l.state === 'waiting_qr' && l.qrReady && l.attemptId) {
        if(img.dataset.failed){img.hidden=true;if(st)st.textContent='二维码加载失败，请取消后重新发起登录。';return;}
        const src = '/api/tieba/login/qr?id=' + encodeURIComponent(l.attemptId);
        if (img.getAttribute('src') !== src) img.src = src;
        img.hidden = false;
      } else {
        img.hidden = true;
        img.removeAttribute('src');
      }
    }
    updateLoginCountdown();
  }

  function syncModal() {
    const l = data.login || {};
    const active = Boolean(l.attemptId) && (l.state === 'waiting_qr' || l.state === 'verifying');
    if (!active) { closeModal(); return; }
    if (!modal) createModal();
    renderModal(l);
  }

  async function reloadAll() {
    try {
      const d = await api.get('/api/tieba');
      if (disposed) return false;
      if (!d.enabled) {
        cleanup();
        host.innerHTML = '<section class="card"><div class="card-head"><div><h3>贴吧只读功能已停用</h3><small class="muted">当前页面停止轮询与操作。</small></div><button id="tiebaReloadDisabled" class="btn ghost sm" type="button">刷新</button></div><p class="muted">贴吧只读功能已被关闭。默认关闭；需要时由主人同时配置 tieba.enabled 与 tools.enabled.tieba 后重启主实例。</p></section>';
        host.querySelector('#tiebaReloadDisabled')?.addEventListener('click', () => renderTieba(host), { once: true });
        return false;
      }
      const a = await api.get('/api/tieba/activity');
      if (disposed) return false;
      data = d;
      activity = a;
      syncServerOffset();
      renderAll();
      syncModal();
      return true;
    } catch (err) {
      if (!disposed) toast(err?.message || String(err), true);
      return false;
    }
  }

  async function pollLoginOnce() {
    if (disposed || pollBusy) return;
    const cur = data.login || {};
    if (!cur.attemptId || (cur.state !== 'waiting_qr' && cur.state !== 'verifying')) return;
    pollBusy = true;
    try {
      const r = await api.get('/api/tieba/login/status');
      if (disposed) return;
      const nl = r.login || {};
      data.login = nl;
      if (!nl.attemptId || (nl.state !== 'waiting_qr' && nl.state !== 'verifying')) {
        closeModal();
        renderLogin();
        if (nl.state === 'logged_in') toast('贴吧已登录。');
        else toast(nl.message || '扫码登录已结束。', nl.state === 'error' || nl.state === 'expired');
        await reloadAll();
        return;
      }
      renderLogin();
      renderModal(nl);
    } catch (err) {
      // 保留弹窗与最后一次状态；下一次 tick 再查询，不刷错误提示。
    } finally {
      pollBusy = false;
    }
  }

  function ensureTimer() {
    if (uiTimer || disposed) return;
    uiTimer = setInterval(function () {
      if (disposed) return;
      updateGrantCountdown();
      if (!modal) return;
      updateLoginCountdown();
      if (!pollBusy && Date.now() - lastPollAt >= 1200) {
        lastPollAt = Date.now();
        void pollLoginOnce();
      }
    }, 500);
  }

  async function cancelLoginFlow() {
    if (disposed || cancelBusy) return;
    cancelBusy = true;
    try {
      const r = await api.post('/api/tieba/login/cancel', {});
      if (disposed) return;
      data.login = r.login || data.login;
      closeModal();
      renderLogin();
      toast('已取消扫码登录。');
      await reloadAll();
    } catch (err) {
      if (!disposed) toast(err?.message || String(err), true);
    } finally {
      cancelBusy = false;
    }
  }

  async function handleClick(ev) {
    const target = ev.target && ev.target.closest ? ev.target.closest('[data-tieba]') : null;
    if (!target || !host.contains(target)) return;
    const action = target.dataset.tieba;
    if (action === 'refresh') {
      const ok = await reloadAll();
      if (ok && !disposed) toast('已刷新贴吧状态。');
      return;
    }
    if (action === 'login-start') {
      if (target.disabled) return;
      target.disabled = true;
      try {
        const r = await api.post('/api/tieba/login/start', {});
        if (disposed) return;
        data.login = r.login || data.login;
        renderLogin();
        syncModal();
        toast('已开始扫码登录，请查看弹窗二维码。');
      } catch (err) { if (!disposed) toast(err?.message || String(err), true); }
      finally { target.disabled = false; }
      return;
    }
    if (action === 'login-show-qr') { syncModal(); if (!modal) await reloadAll(); return; }
    if (action === 'login-cancel') { await cancelLoginFlow(); return; }
    if (action === 'login-logout') {
      const ok = await confirmDialog({ title: '退出贴吧登录？', message: '只会删除本机保存的贴吧登录会话文件，不会影响百度账号本身。', confirmText: '退出登录', danger: true });
      if (!ok || disposed) return;
      try {
        const r = await api.post('/api/tieba/login/logout', {});
        if (disposed) return;
        data.login = r.login || data.login;
        closeModal();
        renderLogin();
        toast(r.removed ? '已退出贴吧登录（本机会话已删除）。' : '当前没有已保存的贴吧会话。');
        await reloadAll();
      } catch (err) { if (!disposed) toast(err?.message || String(err), true); }
      return;
    }
    if (action === 'forum-remove') {
      const fid = String(target.dataset.fid || '');
      const item = (Array.isArray(data.forums) ? data.forums : []).find(function (x) { return String(x.fid) === fid; });
      const name = item ? (item.name || item.kw || fid) : fid;
      const ok = await confirmDialog({ title: '从贴吧白名单移除？', message: '将移除「' + name + '」吧。移除后 ' + selfName + ' 不能再读取该吧内帖子，也不会再触发该吧每日签到。', confirmText: '移除', danger: true });
      if (!ok || disposed) return;
      try {
        const r = await api.post('/api/tieba/forums/remove', { fid });
        if (disposed) return;
        toast(r.removed ? '已从贴吧白名单移除。' : '该贴吧已不在白名单中。');
        await reloadAll();
      } catch (err) { if (!disposed) toast(err?.message || String(err), true); }
      return;
    }
    if (action === 'grant-revoke') {
      const ok = await confirmDialog({ title: '撤销这次搜索授权？', message: '撤销后 ' + selfName + ' 不能再使用该查询词搜索；需要搜索时要重新授权。', confirmText: '撤销授权', danger: true });
      if (!ok || disposed) return;
      try {
        const r = await api.post('/api/tieba/search-grant/revoke', {});
        if (disposed) return;
        data.searchGrant = r.searchGrant || null;
        renderGrant();
        toast(r.revoked ? '已撤销搜索授权。' : '没有未使用的搜索授权可撤销。');
      } catch (err) { if (!disposed) toast(err?.message || String(err), true); }
    }
  }

  async function handleSubmit(ev) {
    const form = ev.target && ev.target.closest ? ev.target.closest('form[data-tieba-form]') : null;
    if (!form || !host.contains(form)) return;
    ev.preventDefault();
    if (disposed) return;
    const kind = form.dataset.tiebaForm;
    const btn = form.querySelector('button[type="submit"]');
    if (kind === 'forum-add') {
      const input = form.querySelector('#tiebaForumInput');
      const value = String(input?.value || '').trim();
      if (!value) { toast('请输入贴吧链接、吧名或数字 fid。', true); input?.focus(); return; }
      if (btn?.disabled) return;
      const oldText = btn ? btn.textContent : '';
      if (btn) { btn.disabled = true; btn.textContent = '验证中…'; }
      try {
        const r = await api.post('/api/tieba/forums/add', { input: value });
        if (disposed) return;
        if (input) input.value = '';
        toast('已加入贴吧白名单：' + String(r.item?.name || r.item?.kw || value));
        await reloadAll();
      } catch (err) { if (!disposed) toast(err?.message || String(err), true); }
      finally { if (btn) { btn.disabled = false; btn.textContent = oldText; } }
    } else if (kind === 'grant-issue') {
      const input = form.querySelector('#tiebaGrantInput');
      const value = String(input?.value || '').trim();
      if (!value) { toast('请输入要授权的搜索词。', true); input?.focus(); return; }
      if (btn?.disabled) return;
      const oldText = btn ? btn.textContent : '';
      if (btn) { btn.disabled = true; btn.textContent = '签发中…'; }
      try {
        const r = await api.post('/api/tieba/search-grant', { query: value });
        if (disposed) return;
        data.searchGrant = r.searchGrant || null;
        if (input) input.value = '';
        renderGrant();
        toast('已授权一次搜索，查询词：' + String(r.searchGrant?.query || value));
      } catch (err) { if (!disposed) toast(err?.message || String(err), true); }
      finally { if (btn) { btn.disabled = false; btn.textContent = oldText; } }
    }
  }

  function cleanup() {
    if (disposed) return;
    disposed = true;
    if (uiTimer) { clearInterval(uiTimer); uiTimer = null; }
    closeModal();
    host.removeEventListener('click', handleClick);
    host.removeEventListener('submit', handleSubmit);
  }

  host.addEventListener('click', handleClick);
  host.addEventListener('submit', handleSubmit);
  syncServerOffset();
  renderAll();
  syncModal();
  ensureTimer();
  return cleanup;
}
