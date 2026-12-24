import { api } from '../api.js';
import { confirmDialog, esc, toast } from '../ui.js';

export async function renderConnect(host, { refreshStatusBar, openPage, setDevMode, getIdentity }) {
  const [status, caps, qqLogin, bili, toolsRes] = await Promise.all([
    api.get('/api/status'),
    api.get('/api/capabilities'),
    api.get('/api/qq/login/status'),
    api.get('/api/bili/summary'),
    api.get('/api/brain/tools').catch(() => ({ categories: [], totalTools: 0, frequentCount: 0 })),
  ]);
  const selfName = status.instance?.selfName || getIdentity?.()?.selfName || 'AI';

  const ql = qqLogin.login || {};
  const qws = qqLogin.ws || {};
  const qcfg = qqLogin.config || {};
  const effort = String(status.model?.reasoningEffort || 'high');
  const townOn = Boolean(caps.townEnabled);
  const categories = toolsRes.categories || [];

  const effortModes = [
    { val: 'low', label: '轻聊省钱', desc: '响应更快，日常闲聊推荐' },
    { val: 'high', label: '日常均衡', desc: '默认思考深度，适合大多数对话' },
    { val: 'max', label: '深度推理', desc: '复杂问题与长文档仔细思考' },
  ];

  host.innerHTML = `
    <section class="grid-3">
      <div class="card connect-card">
        <div class="card-head">
          <h3>QQ 账号</h3>
          <span class="pill ${ql.loggedIn && qws.connected ? 'ok' : (qcfg.snowlumaEnabled ? 'warn' : '')}"><i></i>${ql.loggedIn && qws.connected ? '在线' : (qcfg.snowlumaEnabled ? '待连接' : '未启用')}</span>
        </div>
        <p class="muted">${ql.uin ? `${esc(ql.nickname || selfName)}（${esc(ql.uin)}）` : '暂未检测到登录'}</p>
        <p class="muted">HTTP ${ql.online ? '通' : '断'} · WebSocket ${qws.connected ? '已连' : '断开'}</p>
        <div class="row" style="margin-top:auto">
          <button id="ucRefreshQq" class="btn ghost sm" type="button">刷新状态</button>
          <button id="ucReconQq" class="btn ghost sm" type="button">重连通道</button>
        </div>
      </div>

      <div class="card connect-card">
        <div class="card-head">
          <h3>B站账号</h3>
          <span class="pill ${bili.status?.loggedIn ? 'ok' : ''}"><i></i>${bili.status?.loggedIn ? '已登录' : '未登录'}</span>
        </div>
        <p class="muted">${bili.status?.account ? `${esc(bili.status.account.name)} · mid ${esc(bili.status.account.mid)}` : '当前以游客只读模式看视频与字幕'}</p>
        <div id="ucBiliQrBox" hidden style="margin:8px 0">
          <img id="ucBiliQrImg" alt="B站登录二维码" style="width:148px;height:148px;border-radius:10px;background:#fff;padding:4px;border:1px solid var(--border)">
        </div>
        <div class="row" style="margin-top:auto">
          <button id="ucBiliQrStart" class="btn sm" type="button">扫码登录</button>
          <button id="ucBiliVerify" class="btn ghost sm" type="button">核查连接</button>
          <button id="ucBiliCancel" class="btn ghost sm" type="button" hidden>取消</button>
        </div>
        <small id="ucBiliMsg" class="muted"></small>
      </div>

      <div class="card connect-card">
        <div class="card-head">
          <h3>鱼缸小镇</h3>
          <span class="pill ${townOn ? 'ok' : ''}"><i></i>${townOn ? '已加入' : '已关闭'}</span>
        </div>
        <p class="muted">可选的小镇文字世界与牌桌互动（关闭时完全零后台唤醒）。</p>
        <div class="row" style="margin-top:auto">
          <button id="ucToggleTown" class="btn ${townOn ? 'ghost' : ''} sm" type="button">${townOn ? '关闭鱼缸小镇' : '开启鱼缸小镇'}</button>
        </div>
      </div>
    </section>

    <section class="card">
      <div class="card-head">
        <div>
          <h3>思考深度偏好</h3>
          <small class="muted">单选切换，即时生效（无需调整底层模型参数）</small>
        </div>
        <span class="tag">${esc(effort || 'high')}</span>
      </div>
      <div class="seg-grid">
        ${effortModes.map((m) => `
          <button type="button" class="seg-card ${effort === m.val ? 'is-active' : ''} js-u-effort" data-effort="${esc(m.val)}">
            <b>${esc(m.label)}</b>
            <small class="muted">${esc(m.desc)}</small>
          </button>`).join('')}
      </div>
    </section>

    <section class="card">
      <div class="card-head">
        <div>
          <h3>${esc(selfName)} 工具大类总览（共 ${esc(toolsRes.totalTools || 0)} 项 · 不设总数上限）</h3>
          <small class="muted">常用 ${esc(toolsRes.frequentCount || 0)} 项固定在常用列直接调用；QQ 说说已归类到 QQ 工具大类下</small>
        </div>
        <button id="ucGoDevTools" class="btn ghost sm" type="button">在开发者面板管理</button>
      </div>
      <div class="grid-3">
        ${categories.map((cat) => `
          <div class="card soft-card">
            <div class="row" style="justify-content:space-between;margin-bottom:6px">
              <b>${esc(cat.label)}</b>
              <span class="tag">${esc(cat.tools.length)} 项</span>
            </div>
            <p class="muted" style="margin:0 0 10px;font-size:12.5px">${esc(cat.desc || '')}</p>
            <div class="row" style="gap:6px">
              ${cat.tools.map((t) => `<span class="tag ${t.frequent ? 'static' : ''}" title="${esc(t.subLabel)}">${esc(t.name)}${t.frequent ? ' ★' : ''}</span>`).join('')}
            </div>
          </div>`).join('')}
      </div>
    </section>

    <section class="card soft-card">
      <div class="row" style="justify-content:space-between">
        <div>
          <b>需要底层网络白名单、开关总闸或模型参数？</b>
          <div class="muted" style="font-size:12.5px">为防止日常浏览误触，底层开关已集中收进开发者面板的加锁编辑区。</div>
        </div>
        <button id="ucEnterDev" class="btn ghost sm" type="button">进入开发者面板</button>
      </div>
    </section>`;

  document.getElementById('ucRefreshQq')?.addEventListener('click', () => renderConnect(host, { refreshStatusBar, openPage, setDevMode }));
  document.getElementById('ucReconQq')?.addEventListener('click', async () => {
    try {
      await api.post('/api/qq/login/reconnect', {});
      toast('已发起 QQ 通道重连');
      setTimeout(() => { refreshStatusBar(); renderConnect(host, { refreshStatusBar, openPage, setDevMode }); }, 1000);
    } catch (err) { toast(err.message, true); }
  });

  let qrTimer = null;
  let qrSessionId = '';
  const stopQr = () => {
    if (qrTimer) clearInterval(qrTimer);
    qrTimer = null;
    const cancelBtn = document.getElementById('ucBiliCancel');
    if (cancelBtn) cancelBtn.hidden = true;
  };

  document.getElementById('ucBiliQrStart')?.addEventListener('click', async () => {
    const msg = document.getElementById('ucBiliMsg');
    const box = document.getElementById('ucBiliQrBox');
    const img = document.getElementById('ucBiliQrImg');
    const cancelBtn = document.getElementById('ucBiliCancel');
    try {
      stopQr();
      const r = await api.post('/api/bili/login/start', {});
      qrSessionId = r.sessionId || '';
      if (img && r.svg) img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(r.svg);
      if (box) box.hidden = false;
      if (cancelBtn) cancelBtn.hidden = false;
      if (msg) msg.textContent = '请用手机 B站客户端扫码并确认';
      qrTimer = setInterval(async () => {
        try {
          const p = await api.get(`/api/bili/login/poll?sessionId=${encodeURIComponent(qrSessionId)}`);
          if (p.state === 'success') {
            stopQr();
            if (box) box.hidden = true;
            toast(`B站已登录：${p.account?.name || p.account?.mid || ''}`);
            await refreshStatusBar();
            await renderConnect(host, { refreshStatusBar, openPage, setDevMode });
          } else if (p.state === 'expired' || p.state === 'not_found') {
            stopQr();
            if (msg) msg.textContent = p.message || '二维码已过期，请重扫';
          } else if (msg && (p.message || p.state)) {
            msg.textContent = p.message || p.state;
          }
        } catch {}
      }, 2000);
    } catch (err) { toast(err.message, true); }
  });

  document.getElementById('ucBiliCancel')?.addEventListener('click', async () => {
    stopQr();
    if (qrSessionId) await api.post('/api/bili/login/cancel', { sessionId: qrSessionId }).catch(() => {});
    const box = document.getElementById('ucBiliQrBox');
    if (box) box.hidden = true;
  });

  document.getElementById('ucBiliVerify')?.addEventListener('click', async () => {
    try {
      const r = await api.post('/api/bili/login/verify', {});
      toast(r.ok ? `B站正常：${r.account?.name || r.account?.mid || ''}` : (r.message || 'B站未登录或会话过期'), !r.ok);
      await renderConnect(host, { refreshStatusBar, openPage, setDevMode });
    } catch (err) { toast(err.message, true); }
  });

  document.getElementById('ucToggleTown')?.addEventListener('click', async () => {
    const next = !townOn;
    const ok = await confirmDialog({
      title: next ? '开启鱼缸小镇？' : '关闭鱼缸小镇？',
      message: next ? '开启后可在开发者面板的小镇页面或工具中使用小镇接口。' : '关闭后将停止小镇工具及后台回合响应，不影响 QQ 聊天。',
      confirmText: next ? '确认开启' : '确认关闭',
    });
    if (!ok) return;
    try {
      await api.post('/api/capabilities', { townEnabled: next, toolsEnabled: { town: next } });
      toast(next ? '已开启鱼缸小镇' : '已关闭鱼缸小镇');
      await refreshStatusBar();
      await renderConnect(host, { refreshStatusBar, openPage, setDevMode });
    } catch (err) { toast(err.message, true); }
  });

  host.querySelectorAll('.js-u-effort').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        await api.post('/api/brain/config', { patch: { model: { reasoningEffort: btn.dataset.effort } } });
        toast('思考深度已切换');
        await refreshStatusBar();
        await renderConnect(host, { refreshStatusBar, openPage, setDevMode });
      } catch (err) { toast(err.message, true); }
    });
  });

  document.getElementById('ucGoDevTools')?.addEventListener('click', () => {
    if (setDevMode) setDevMode(true);
    openPage?.('tools');
  });
  document.getElementById('ucEnterDev')?.addEventListener('click', () => {
    setDevMode?.(true);
  });
}
