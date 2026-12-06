import { api } from '../api.js';
import { esc, toast } from '../ui.js';

export async function renderTools(host, { refreshStatusBar }) {
  const data = await api.get('/api/brain/tools');
  const categories = data.categories || [];
  let activeCat = 'all';
  const draftFrequent = new Set(data.frequent || []);
  const draftEnabled = new Map();
  const allTools = [];
  for (const c of categories) {
    for (const t of c.tools || []) {
      draftEnabled.set(t.name, Boolean(t.enabled));
      allTools.push({ ...t, catLabel: c.label });
    }
  }

  let dirty = false;

  function renderView() {
    const filteredCats = activeCat === 'all' ? categories : categories.filter((c) => c.id === activeCat);
    const freqCount = draftFrequent.size;

    host.innerHTML = `
      <section class="grid-4">
        <div class="stat-tile"><small>已注册工具总数</small><b>${esc(data.totalTools)}</b><span class="muted">不设上限（可扩展）</span></div>
        <div class="stat-tile"><small>常用工具列</small><b>${esc(freqCount)}</b><span class="muted">固定直喂给模型</span></div>
        <div class="stat-tile"><small>扩展工具（tool_use）</small><b>${esc(Math.max(0, data.totalTools - freqCount))}</b><span class="muted">按需查询与调用</span></div>
        <div class="stat-tile"><small>功能大类</small><b>${esc(categories.length)}</b><span class="muted">分层归档</span></div>
      </section>

      <section class="card">
        <div class="card-head">
          <div>
            <h3>分层工具管理与常用工具列</h3>
            <small class="muted">★ 固定到「常用工具列」会直暴露给模型；未固定的仍留在对应大类中，通过 tool_use 随时调用（如 QQ 大类包含 qzone 说说）</small>
          </div>
          <div class="row">
            <button id="tlSaveBtn" class="btn sm" type="button" ${dirty ? '' : 'disabled'}>保存工具编排</button>
          </div>
        </div>

        <div class="tool-cat-tabs" role="tablist">
          <button type="button" class="tab-chip ${activeCat === 'all' ? 'is-active' : ''} js-cat-tab" data-cat="all">全部大类 (${esc(data.totalTools)})</button>
          ${categories.map((c) => `
            <button type="button" class="tab-chip ${activeCat === c.id ? 'is-active' : ''} js-cat-tab" data-cat="${esc(c.id)}">${esc(c.label)} (${esc(c.tools.length)})</button>
          `).join('')}
        </div>

        <div class="tool-tree">
          ${filteredCats.map((c) => `
            <div class="tool-cat-block">
              <div class="tool-cat-head">
                <div>
                  <b>${esc(c.label)}</b> <span class="tag">${esc(c.id)}</span>
                  <small class="muted" style="margin-left:8px">${esc(c.desc || '')}</small>
                </div>
              </div>
              <div class="tool-card-grid">
                ${c.tools.map((t) => {
                  const isFreq = draftFrequent.has(t.name);
                  const isOn = draftEnabled.get(t.name) !== false;
                  return `
                    <article class="tool-card ${isOn ? '' : 'is-disabled'}">
                      <div class="tool-card-top">
                        <div>
                          <b>${esc(t.name)}</b>
                          <span class="tag">${esc(t.subLabel || t.subGroup)}</span>
                        </div>
                        <div class="row" style="gap:6px">
                          <button type="button" class="btn ${isFreq ? '' : 'ghost'} sm js-pin-tool" data-tool="${esc(t.name)}" ${t.core ? 'disabled title="核心调度工具常驻"' : ''}>${t.core ? '核心常驻' : (isFreq ? '★ 常用列' : '☆ 设常用')}</button>
                          <button type="button" class="btn ghost sm js-en-tool" data-tool="${esc(t.name)}" ${t.core ? 'disabled' : ''}>${isOn ? '已启用' : '已停用'}</button>
                        </div>
                      </div>
                      <p class="muted" style="margin:6px 0 8px;font-size:12.5px">${esc(t.description || t.overview)}</p>
                      <div class="row" style="gap:4px">
                        ${(t.actions || []).slice(0, 8).map((a) => `<span class="tag">${esc(a)}</span>`).join('')}
                        ${(t.actions || []).length > 8 ? `<span class="tag">+${t.actions.length - 8}</span>` : ''}
                      </div>
                    </article>`;
                }).join('')}
              </div>
            </div>
          `).join('')}
        </div>
      </section>

      <section class="card">
        <div class="card-head">
          <h3>工具直调测试台</h3>
          <small class="muted">以主人身份直接执行任意已注册工具（含常用与扩展工具）</small>
        </div>
        <div class="grid-3" style="margin-bottom:10px">
          <div class="field-stack">
            <label>选择工具</label>
            <select id="trToolSel">
              ${allTools.map((t) => `<option value="${esc(t.name)}">[${esc(t.catLabel)}] ${esc(t.name)}</option>`).join('')}
            </select>
          </div>
          <div class="field-stack">
            <label>常用动作快捷填充</label>
            <select id="trActSel"></select>
          </div>
          <div class="field-stack" style="justify-content:flex-end">
            <button id="trExecBtn" class="btn sm" type="button">立即执行</button>
          </div>
        </div>
        <div class="field-stack" style="margin-bottom:10px">
          <label>参数 JSON</label>
          <textarea id="trArgsInput" class="code" rows="3">{}</textarea>
        </div>
        <pre id="trOutBox" class="preview">执行结果将显示在这里…</pre>
      </section>`;

    host.querySelectorAll('.js-cat-tab').forEach((btn) => {
      btn.addEventListener('click', () => {
        activeCat = btn.dataset.cat || 'all';
        renderView();
      });
    });

    host.querySelectorAll('.js-pin-tool').forEach((btn) => {
      btn.addEventListener('click', () => {
        const name = btn.dataset.tool;
        if (!name || name === 'tool_help' || name === 'tool_use') return;
        if (draftFrequent.has(name)) draftFrequent.delete(name);
        else draftFrequent.add(name);
        dirty = true;
        renderView();
      });
    });

    host.querySelectorAll('.js-en-tool').forEach((btn) => {
      btn.addEventListener('click', () => {
        const name = btn.dataset.tool;
        if (!name || name === 'tool_help' || name === 'tool_use') return;
        draftEnabled.set(name, !(draftEnabled.get(name) !== false));
        dirty = true;
        renderView();
      });
    });

    document.getElementById('tlSaveBtn')?.addEventListener('click', async () => {
      try {
        const enabledObj = {};
        for (const [k, v] of draftEnabled.entries()) enabledObj[k] = v;
        await api.post('/api/brain/tools/frequent', { frequent: [...draftFrequent] });
        await api.post('/api/capabilities', {
          toolsEnabled: enabledObj,
          ...(Object.prototype.hasOwnProperty.call(enabledObj, 'town') ? { townEnabled: enabledObj.town } : {}),
        });
        toast('分层工具编排与常用工具列已保存');
        await refreshStatusBar();
        await renderTools(host, { refreshStatusBar });
      } catch (err) { toast(err.message, true); }
    });

    const toolSel = document.getElementById('trToolSel');
    const actSel = document.getElementById('trActSel');
    const argsBox = document.getElementById('trArgsInput');

    const syncActions = () => {
      const name = toolSel?.value || '';
      const spec = allTools.find((t) => t.name === name);
      const acts = spec?.actions?.length ? spec.actions : ['status'];
      if (actSel) {
        actSel.innerHTML = acts.map((a) => `<option value="${esc(a)}">${esc(a)}</option>`).join('');
      }
      if (argsBox) {
        if (spec?.name === 'tool_help') argsBox.value = '{"topic":"list"}';
        else if (spec?.name === 'tool_use') argsBox.value = '{"tool":"qzone","action":"profile","params":{}}';
        else argsBox.value = JSON.stringify({ action: acts[0] || '' }, null, 2);
      }
    };
    syncActions();
    toolSel?.addEventListener('change', syncActions);
    actSel?.addEventListener('change', () => {
      try {
        const cur = JSON.parse(argsBox.value || '{}');
        if (toolSel.value === 'tool_help') cur.topic = actSel.value;
        else cur.action = actSel.value;
        argsBox.value = JSON.stringify(cur, null, 2);
      } catch {
        argsBox.value = JSON.stringify({ action: actSel.value }, null, 2);
      }
    });

    document.getElementById('trExecBtn')?.addEventListener('click', async () => {
      const out = document.getElementById('trOutBox');
      try {
        const parsed = JSON.parse(argsBox?.value || '{}');
        const res = await api.post('/api/brain/tool-exec', { tool: toolSel?.value, args: parsed });
        if (out) out.textContent = JSON.stringify(res.result, null, 2);
        toast(`执行成功 · ${res.durationMs || 0}ms`);
      } catch (err) {
        if (out) out.textContent = `错误：${err.message}`;
        toast(err.message, true);
      }
    });
  }

  renderView();
}
