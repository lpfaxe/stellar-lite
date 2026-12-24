import { api } from '../api.js';
import { resolveInstanceHref } from '../instance-link.js';
import { confirmDialog, esc, toast } from '../ui.js';

function statusBadge(inst) {
  if (inst.isCurrent) {
    return '<span class="pill ok"><i></i>当前实例</span>';
  }
  if (inst.online === true) {
    return '<span class="pill ok"><i></i>控制台在线</span>';
  }
  if (inst.online === false) {
    return `<span class="pill warn" title="${esc(inst.probeError || '未启动或离线')}"><i></i>离线 / 未启动</span>`;
  }
  return '<span class="pill"><i></i>未探测</span>';
}

function qqBadge(inst) {
  const qq = inst.meta?.qq;
  if (!qq) {
    return inst.qqUinMasked ? `QQ ${esc(inst.qqUinMasked)}` : '未登记 QQ';
  }
  if (!qq.snowlumaEnabled || !qq.enabled) {
    return `QQ 待机（${esc(qq.targetUinMasked || inst.qqUinMasked || '未绑定')}）`;
  }
  return qq.wsConnected
    ? `QQ 在线（${esc(qq.targetUinMasked || inst.qqUinMasked || '')}）`
    : `QQ WS未连（${esc(qq.targetUinMasked || inst.qqUinMasked || '')}）`;
}

export async function renderAgents(host, { refreshStatusBar } = {}) {
  const data = await api.get('/api/instances');
  const current = data.current || {};
  const instances = Array.isArray(data.instances) ? data.instances : [];
  const currentEntry = instances.find((x) => x.isCurrent) || null;
  const isolation = data.isolation || { ok: true, errors: [], warnings: [] };
  const errors = isolation.errors || [];
  const warnings = isolation.warnings || [];

  host.innerHTML = `
    <section class="card isolation-box ${isolation.ok ? 'is-ok' : 'is-err'}">
      <div class="card-head">
        <div>
          <h3>多角色防串台隔离体检</h3>
          <small class="muted">每个 AI 角色独占独立进程、独立数据目录、独立端口与独立 Cookie（<code>${esc(current.cookieName || 'sl_sess')}</code>），绝不共用会话或记忆库</small>
        </div>
        <div class="row">
          <span class="pill ${isolation.ok ? 'ok' : 'err'}"><i></i>${isolation.ok ? '零串台风险 · 物理隔离正常' : `发现 ${errors.length} 项冲突`}</span>
          <button id="agentsRefresh" class="btn ghost sm" type="button">重新探测</button>
        </div>
      </div>
      ${errors.length ? `<div class="banner-danger" style="margin-top:8px">${errors.map((e) => `<div><b>[冲突]</b> ${esc(e.message)}</div>`).join('')}</div>` : ''}
      ${warnings.length ? `<div class="list" style="margin-top:8px">${warnings.map((w) => `<div class="list-item"><span><b>[提醒]</b> ${esc(w.message)}</span><span class="tag">${esc(w.code)}</span></div>`).join('')}</div>` : ''}
      ${!errors.length && !warnings.length ? '<p class="muted" style="margin:6px 0 0">已校验实例 ID、控制台端口、数据目录、QQ 账号与防互聊名单（botPeers），均无冲突。</p>' : ''}
    </section>

    <section class="agents-grid" aria-label="全部 AI 角色实例">
      ${instances.map((inst) => {
        const targetHref = resolveInstanceHref(inst, { currentInstance: currentEntry }) || inst.consoleUrl;
        return `
        <article class="card agent-card ${inst.isCurrent ? 'is-current' : ''}" style="--card-accent:${esc(inst.accent || '#3694e0')}">
          <div class="agent-card-bar"></div>
          <div class="card-head" style="margin-bottom:8px">
            <div class="row" style="gap:8px;align-items:center">
              <span class="agent-dot" style="background:${esc(inst.accent || '#3694e0')}"></span>
              <div>
                <h3 style="margin:0">${esc(inst.name || inst.id)}</h3>
                <small class="muted">ID: <code>${esc(inst.id)}</code>${inst.role ? ` · ${esc(inst.role)}` : ''}</small>
              </div>
            </div>
            ${statusBadge(inst)}
          </div>
          <div class="list" style="margin-bottom:12px">
            <div class="list-item"><span>QQ 通道</span><b>${qqBadge(inst)}</b></div>
            <div class="list-item"><span>控制台地址</span><code>${esc(inst.consoleUrl)}</code></div>
            ${inst.remoteUrl ? `<div class="list-item"><span>远端/Tailscale 地址</span><code>${esc(inst.remoteUrl)}</code></div>` : ''}
            ${inst.probeUrl && inst.probeUrl !== inst.consoleUrl ? `<div class="list-item"><span>互探内网地址</span><code>${esc(inst.probeUrl)}</code></div>` : ''}
            <div class="list-item"><span>数据目录</span><code>${esc(inst.dataDir || (inst.isCurrent ? current.dataDirName : '—'))}</code></div>
            ${inst.meta?.memory ? `<div class="list-item"><span>记忆话题</span><b>${esc(inst.meta.memory.topics)}</b></div>` : ''}
            ${inst.note ? `<div class="list-item"><span>备注</span><span class="muted">${esc(inst.note)}</span></div>` : ''}
          </div>
          <div class="row" style="margin-top:auto;justify-content:space-between">
            ${inst.isCurrent
              ? '<span class="tag static">正在浏览此角色</span>'
              : `<a class="btn sm" href="${esc(targetHref)}" target="_blank" rel="noopener" style="text-decoration:none">打开此角色控制台</a>`}
            <div class="row" style="gap:6px">
              <button type="button" class="btn ghost sm js-agent-fill"
                data-id="${esc(inst.id)}"
                data-name="${esc(inst.name)}"
                data-url="${esc(inst.consoleUrl)}"
                data-remote="${esc(inst.remoteUrl || '')}"
                data-probe="${esc(inst.probeUrl || '')}"
                data-qq="${esc(inst.qqUin || '')}"
                data-accent="${esc(inst.accent || '#3694e0')}"
                data-dir="${esc(inst.dataDir || '')}"
                data-role="${esc(inst.role || '')}"
                data-note="${esc(inst.note || '')}">编辑</button>
              ${inst.isCurrent ? '' : `<button type="button" class="btn ghost sm js-agent-remove" data-id="${esc(inst.id)}" data-name="${esc(inst.name)}">移除书签</button>`}
            </div>
          </div>
        </article>
      `;
      }).join('')}
    </section>

    <section class="card">
      <div class="card-head">
        <div>
          <h3>登记 / 更新 AI 角色书签</h3>
          <small class="muted">注册表文件：<code>${esc(data.instancesFile || 'instances.json')}</code> · 仅记录导航书签与防串台体检，绝不会删除或改动任何角色数据</small>
        </div>
      </div>
      <form id="agentUpsertForm" class="grid-3">
        <div class="field-stack"><label>实例 ID（英文/数字）</label><input id="agId" placeholder="例如 vela" required></div>
        <div class="field-stack"><label>显示名称</label><input id="agName" placeholder="例如 Vela" required></div>
        <div class="field-stack"><label>控制台地址（独立端口）</label><input id="agUrl" placeholder="http://127.0.0.1:3410" required></div>
        <div class="field-stack"><label>远端/Tailscale 地址（可选，如 http://stellar-lite:3410）</label><input id="agRemote" placeholder="http://stellar-lite:3410"></div>
        <div class="field-stack"><label>绑定 QQ 号（防重检）</label><input id="agQq" placeholder="例如 900000002"></div>
        <div class="field-stack"><label>数据目录名</label><input id="agDir" placeholder="例如 data-vela"></div>
        <div class="field-stack"><label>角色主题色（Hex）</label><input id="agAccent" value="#e85d75" placeholder="#e85d75"></div>
        <div class="field-stack"><label>定位标签</label><input id="agRole" placeholder="例如 原版迁移待机"></div>
        <div class="field-stack"><label>互探内网地址（可选，ECS 填本机端口）</label><input id="agProbe" placeholder="留空默认同控制台地址，如 http://127.0.0.1:3410"></div>
        <div class="field-stack"><label>备注</label><input id="agNote" placeholder="例如 独立 data-vela 目录，SnowLuma 3000/3001"></div>
        <div class="row" style="grid-column:1 / -1">
          <button type="submit" class="btn sm">保存角色书签</button>
        </div>
      </form>
    </section>
  `;

  document.getElementById('agentsRefresh')?.addEventListener('click', () => renderAgents(host, { refreshStatusBar }));

  host.querySelectorAll('.js-agent-fill').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.getElementById('agId').value = btn.dataset.id || '';
      document.getElementById('agName').value = btn.dataset.name || '';
      document.getElementById('agUrl').value = btn.dataset.url || '';
      document.getElementById('agRemote').value = btn.dataset.remote || '';
      document.getElementById('agProbe').value = btn.dataset.probe || '';
      document.getElementById('agQq').value = btn.dataset.qq || '';
      document.getElementById('agAccent').value = btn.dataset.accent || '#3694e0';
      document.getElementById('agDir').value = btn.dataset.dir || '';
      document.getElementById('agRole').value = btn.dataset.role || '';
      document.getElementById('agNote').value = btn.dataset.note || '';
      document.getElementById('agId')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    });
  });

  host.querySelectorAll('.js-agent-remove').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const id = btn.dataset.id;
      const name = btn.dataset.name || id;
      const ok = await confirmDialog({
        title: `移除书签「${name}」？`,
        message: '仅从多角色导航列表中移除书签，不会删除该角色的 data 目录、记忆库或配置。',
        confirmText: '确认移除',
        danger: true,
      });
      if (!ok) return;
      try {
        await api.post('/api/instances/remove', { id });
        toast(`已移除书签 ${name}`);
        await refreshStatusBar?.();
        await renderAgents(host, { refreshStatusBar });
      } catch (err) {
        toast(err.message, true);
      }
    });
  });

  document.getElementById('agentUpsertForm')?.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    try {
      await api.post('/api/instances/upsert', {
        id: document.getElementById('agId').value.trim(),
        name: document.getElementById('agName').value.trim(),
        consoleUrl: document.getElementById('agUrl').value.trim(),
        remoteUrl: document.getElementById('agRemote').value.trim(),
        probeUrl: document.getElementById('agProbe').value.trim(),
        qqUin: document.getElementById('agQq').value.trim(),
        dataDir: document.getElementById('agDir').value.trim(),
        accent: document.getElementById('agAccent').value.trim(),
        role: document.getElementById('agRole').value.trim(),
        note: document.getElementById('agNote').value.trim(),
      });
      toast('角色书签已保存');
      await refreshStatusBar?.();
      await renderAgents(host, { refreshStatusBar });
    } catch (err) {
      toast(err.message, true);
    }
  });
}
