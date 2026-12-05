import { api } from '../api.js';
import { esc, fmtTime, toast } from '../ui.js';

export async function renderAccess(host) {
  const sec = await api.get('/api/security');
  const sessions = sec.sessions || [];

  host.innerHTML = `
    <section class="grid-2">
      <div class="card">
        <div class="card-head"><h3>控制台访问口令（支持 8~64 位）</h3><span class="tag">当前 ${esc(sec.passphraseLength)} 位</span></div>
        <div class="field-stack">
          <label>新口令（字母 / 数字 / . _ -，8~64 位）</label>
          <input id="newPass" type="password" maxlength="64" placeholder="输入新口令">
        </div>
        <button id="savePass" class="btn sm">更新口令</button>
      </div>

      <div class="card">
        <div class="card-head"><h3>一次性快捷登录码与远程访问</h3><span class="tag">${esc(sec.scope)} · ${esc(sec.clientIp || '')}</span></div>
        <p class="muted">当前写入权限：<b>${sec.canWrite ? '可写（管理员）' : '只读'}</b>。一次性登录码 10 分钟内有效。</p>
        <div class="row" style="margin:12px 0">
          <button id="genCode" class="btn sm">生成一次性登录链接</button>
          <button id="addCurIp" class="btn ghost sm">一键放行当前来源 IP</button>
        </div>
        <pre id="codeOut" class="preview" style="display:none"></pre>
      </div>
    </section>

    <section class="grid-2">
      <div class="card">
        <div class="card-head">
          <h3>活跃登录会话（${esc(sessions.length)}）</h3>
          <button id="revokeOthers" class="btn danger sm">踢出其他全部会话</button>
        </div>
        <div class="list">
          ${sessions.map((s) => `
            <div class="list-item">
              <span><b>${esc(s.idPrefix)}…</b> ${s.current ? '<span class="tag static">当前会话</span>' : ''}<br><small class="muted">IP ${esc(s.ip)} · 登录于 ${fmtTime(s.createdAt)} · 过期 ${fmtTime(s.expiresAt)}</small></span>
              <button class="btn danger sm js-sess-kick" data-prefix="${esc(s.idPrefix)}">踢出</button>
            </div>`).join('') || '<p class="muted">暂无活跃会话</p>'}
        </div>
      </div>

      <div class="card">
        <div class="card-head"><h3>公网/局域网可写 IP 前缀白名单</h3></div>
        <p class="muted" style="margin-bottom:10px">除回环地址（127.0.0.1 / ::1）外，公网或转发来源默认只读；仅命中下列前缀时放开修改接口。每行一个前缀。</p>
        <textarea id="allowText" rows="5" class="code">${esc((sec.remoteAllowed || []).join('\n'))}</textarea>
        <div style="margin-top:10px">
          <button id="saveAllow" class="btn sm">保存白名单</button>
        </div>
      </div>
    </section>
  `;

  document.getElementById('savePass')?.addEventListener('click', async () => {
    try {
      await api.post('/api/passphrase', { passphrase: document.getElementById('newPass').value });
      document.getElementById('newPass').value = '';
      toast('口令已更新');
      await renderAccess(host);
    } catch (err) { toast(err.message, true); }
  });

  document.getElementById('genCode')?.addEventListener('click', async () => {
    try {
      const r = await api.post('/api/remote-link', { code: true });
      const out = document.getElementById('codeOut');
      out.style.display = 'block';
      out.textContent = `一次性登录链接：${r.loginUrl}\n（有效期至：${fmtTime(Date.now() + 600000)}）`;
    } catch (err) { toast(err.message, true); }
  });

  document.getElementById('addCurIp')?.addEventListener('click', async () => {
    try {
      const r = await api.post('/api/remote-allow/add-current', {});
      toast(`已放行当前 IP：${r.added}`);
      await renderAccess(host);
    } catch (err) { toast(err.message, true); }
  });

  document.getElementById('revokeOthers')?.addEventListener('click', async () => {
    try {
      const r = await api.post('/api/sessions/revoke', { allOthers: true });
      toast(`已踢出 ${r.removed} 个其他会话`);
      await renderAccess(host);
    } catch (err) { toast(err.message, true); }
  });

  host.querySelectorAll('.js-sess-kick').forEach((btn) => {
    btn.addEventListener('click', async () => {
      await api.post('/api/sessions/revoke', { idPrefix: btn.dataset.prefix });
      toast('已踢出该会话');
      await renderAccess(host);
    });
  });

  document.getElementById('saveAllow')?.addEventListener('click', async () => {
    try {
      const prefixes = document.getElementById('allowText').value.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
      await api.post('/api/remote-allow', { prefixes });
      toast('远程可写白名单已保存');
    } catch (err) { toast(err.message, true); }
  });
}
