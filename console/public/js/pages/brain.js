import { api } from '../api.js';
import { esc, fmtBytes, fmtTime, toast } from '../ui.js';

export async function renderBrain(host, { refreshStatusBar }) {
  const [ctx, persona, safety, cfgRes, tracesRes, charsRes, sessRes] = await Promise.all([
    api.get('/api/brain/context?sessionKey=owner:private'),
    api.get('/api/brain/persona'),
    api.get('/api/brain/safety'),
    api.get('/api/brain/config'),
    api.get('/api/brain/traces?limit=12'),
    api.get('/api/brain/characters'),
    api.get('/api/brain/sessions'),
  ]);
  const cfg = cfgRes.config || {};
  const effort = String(cfg.model?.reasoningEffort || '');
  const enabledTools = cfg.tools?.enabled || {};
  const traces = tracesRes.traces || [];
  const characters = charsRes.characters || [];
  const sessions = sessRes.sessions || [];
  const toolNames = Object.keys(enabledTools).length
    ? Object.keys(enabledTools)
    : ['tool_help', 'tool_use', 'qq', 'bili', 'qzone', 'memory', 'notepad', 'media', 'web', 'town', 'rss'];

  host.innerHTML = `
    <section class="card">
      <div class="card-head">
        <h3>角色切换与新建（当前：${esc(charsRes.current || 'cetus')}）</h3>
        <span class="muted">切换角色会同时切换其专属 persona.md 与独立 memory.db</span>
      </div>
      <div class="row" style="margin-bottom:10px">
        <select id="charSelect" style="max-width:260px">
          ${characters.map((c) => `<option value="${esc(c.id)}" ${c.active ? 'selected' : ''}>${esc(c.id)} · ${esc(c.name)} (${fmtBytes(c.dbBytes)})</option>`).join('')}
        </select>
        <button id="charSwitchBtn" class="btn sm">切换到所选角色</button>
        <input id="charNewId" placeholder="新角色 ID（如 nova）" style="max-width:160px">
        <input id="charNewName" placeholder="展示昵称（如 Nova）" style="max-width:160px">
        <button id="charCreateBtn" class="btn ghost sm">新建并切换</button>
      </div>
    </section>

    <section class="card">
      <div class="card-head">
        <h3>四件套上下文实时构成（总估算 ${esc(ctx.totalEstTokens)} tokens）</h3>
        <div class="row">
          <select id="ctxSessionSelect" style="width:auto">
            <option value="owner:private">owner:private（主人私聊视角）</option>
            <option value="console:chat">console:chat（控制台沙箱）</option>
            <option value="bili:main">bili:main（B站事件）</option>
            <option value="qq:group:demo">qq:group:demo（群聊隔离视角）</option>
          </select>
          <button id="ctxRefresh" class="btn ghost sm">刷新估算</button>
        </div>
      </div>
      <div class="grid-3" id="ctxSegments">
        ${(ctx.segments || []).map((s) => `
          <div class="stat-tile">
            <div class="row" style="justify-content:space-between">
              <small>${esc(s.label)}</small>
              <span class="tag ${s.mode === 'static' ? 'static' : 'dynamic'}">${s.mode === 'static' ? '常驻缓存' : '按需动态'}</span>
            </div>
            <b>~${esc(s.estTokens)} tok</b>
            <span class="muted">${esc(s.chars)} 字符</span>
          </div>`).join('')}
      </div>
      <details style="margin-top:12px">
        <summary class="muted" style="cursor:pointer">展开实际注入给模型的 System 前缀 &amp; User 动态载荷预览</summary>
        <div class="grid-2" style="margin-top:10px">
          <div>
            <p class="muted">System 前缀（角色卡 + 安全边界 + 工具总览）</p>
            <pre id="sysPreview" class="preview">${esc(ctx.systemPrefixPreview || '')}</pre>
          </div>
          <div>
            <p class="muted">User 载荷（轻记忆索引 + 当前事件）</p>
            <pre id="userPreview" class="preview">${esc(ctx.userTurnPreview || '')}</pre>
          </div>
        </div>
      </details>
    </section>

    <section class="grid-2">
      <div class="card">
        <div class="card-head"><h3>1. 角色卡（常驻系统前缀 · 保存前自动备份）</h3></div>
        <textarea id="personaEdit" class="code" rows="12">${esc(persona.core || '')}</textarea>
        <div class="row" style="margin-top:10px;justify-content:space-between">
          <span class="muted">${esc(persona.file || '')}</span>
          <button id="savePersona" class="btn sm">保存角色卡</button>
        </div>
      </div>

      <div class="card">
        <div class="card-head"><h3>2. 安全边界（常驻系统前缀 · 防误删不变量保护）</h3></div>
        <textarea id="safetyEdit" class="code" rows="12">${esc(safety.content || '')}</textarea>
        <div class="row" style="margin-top:10px;justify-content:space-between">
          <span class="muted">含无本地执行 / 防泄露 / owner 等核心条款</span>
          <button id="saveSafety" class="btn sm">保存安全边界</button>
        </div>
      </div>
    </section>

    <section class="grid-2">
      <div class="card">
        <div class="card-head"><h3>3. 模型、上下文预算与工具表全权配置</h3></div>
        <div class="grid-2">
          <div class="field-stack"><label>模型名</label><input id="mModel" value="${esc(cfg.model?.model || 'dsv4.1')}"></div>
          <div class="field-stack"><label>Base URL（OpenAI 兼容）</label><input id="mBaseUrl" value="${esc(cfg.model?.baseUrl || '')}"></div>
          <div class="field-stack"><label>API Key（留空不改）</label><input id="mApiKey" type="password" placeholder="${cfg.model?.apiKeySet ? '已设置（' + esc(cfg.model?.apiKey) + '）' : '未设置，填入新 Key'}"></div>
          <div class="field-stack"><label>每日预算上限（元）</label><input id="mDailyCny" type="number" step="0.5" value="${esc(cfg.budget?.dailyCny ?? 15)}"></div>
          <div class="field-stack"><label>Temperature</label><input id="mTemp" type="number" step="0.05" min="0" max="2" value="${esc(cfg.model?.temperature ?? 0.7)}"></div>
          <div class="field-stack">
            <label>思考强度（Reasoning Effort）</label>
            <select id="mReasoningEffort">
              <option value="" ${!effort ? 'selected' : ''}>默认（不传参数，跟随模型默认）</option>
              <option value="none" ${effort === 'none' ? 'selected' : ''}>关闭思考（none · 最快，temperature 生效）</option>
              <option value="low" ${effort === 'low' ? 'selected' : ''}>低（low · DeepSeek 推荐降档）</option>
              <option value="medium" ${effort === 'medium' ? 'selected' : ''}>中（medium · DeepSeek 会映射为 high）</option>
              <option value="high" ${effort === 'high' ? 'selected' : ''}>高（high · DeepSeek 默认）</option>
              <option value="max" ${effort === 'max' ? 'selected' : ''}>极高（max · 最深思考）</option>
            </select>
          </div>
          <div class="field-stack"><label>Max Tokens</label><input id="mMaxTok" type="number" step="128" value="${esc(cfg.model?.maxTokens ?? 2048)}"></div>
          <div class="field-stack"><label>Max Tool Rounds</label><input id="mMaxRounds" type="number" min="1" max="20" value="${esc(cfg.model?.maxToolRounds ?? 10)}"></div>
          <div class="field-stack"><label>请求超时（ms）</label><input id="mTimeout" type="number" step="1000" value="${esc(cfg.model?.timeoutMs ?? 90000)}"></div>
          <div class="field-stack"><label>轻记忆索引上限（字符）</label><input id="mMemChars" type="number" step="50" value="${esc(cfg.context?.memoryIndexMaxChars ?? 600)}"></div>
          <div class="field-stack"><label>水桶压缩阈值（高/低水位）</label><div class="row"><input id="mHighWater" type="number" value="${esc(cfg.context?.highWaterMsgs ?? 40)}" style="max-width:90px"><input id="mLowWater" type="number" value="${esc(cfg.context?.lowWaterMsgs ?? 14)}" style="max-width:90px"></div></div>
        </div>
        <div class="grid-3" style="margin:10px 0 12px">
          ${Object.entries(enabledTools).map(([k, v]) => `
            <label class="switch-row">
              <span>${esc(k)}</span>
              <input type="checkbox" class="js-tool-toggle" data-tool="${esc(k)}" ${v !== false ? 'checked' : ''}>
            </label>`).join('')}
        </div>
        <div class="row" style="justify-content:space-between;align-items:center">
          <button id="saveBrainCfg" class="btn sm">保存全部大脑与工具配置</button>
          <small class="muted">DeepSeek 原生档位为 none / low / high / max，保存后立即热生效，无需重启。</small>
        </div>
      </div>

      <div class="card">
        <div class="card-head">
          <h3>4. 大脑直连测试沙箱</h3>
          <div class="row">
            <select id="chatSessSelect" style="width:auto">
              <option value="console:chat">console:chat</option>
              <option value="owner:private">owner:private</option>
            </select>
            <button id="resetChatSess" class="btn ghost sm">重置对话</button>
          </div>
        </div>
        <div id="chatBox" class="chat-box" style="margin-bottom:10px">
          <div class="muted">在这里直接向当前角色发送测试消息（支持回车发送），验证四件套与工具调用。</div>
        </div>
        <div class="row" style="margin-bottom:14px">
          <input id="chatInput" placeholder="输入测试对话，按 Enter 发送…">
          <button id="chatSend" class="btn sm" style="flex-shrink:0">发送测试</button>
        </div>

        <div class="card-head" style="margin-top:8px"><h3>5. 10 网关工具直调调试台（主人权限）</h3></div>
        <div class="row" style="margin-bottom:8px">
          <select id="toolExecName" style="max-width:150px">
            ${toolNames.map((t) => `<option value="${esc(t)}">${esc(t)}</option>`).join('')}
          </select>
          <input id="toolExecArgs" value='{"action":"regions"}' placeholder='JSON 参数，如 {"action":"status"}'>
          <button id="toolExecBtn" class="btn sm" style="flex-shrink:0">执行</button>
        </div>
        <pre id="toolExecOut" class="preview" style="max-height:170px">等待执行…</pre>
      </div>
    </section>

    <section class="card">
      <div class="card-head"><h3>6. 全部磁盘会话历史管理（${esc(sessions.length)} 个）</h3></div>
      <div class="grid-2">
        <div class="list">
          ${sessions.map((s) => `
            <div class="list-item">
              <span><b>${esc(s.sessionKey)}</b><br><small class="muted">${esc(s.messageCount)} 条 · 已压缩 ${esc(s.compactedCount)} · ${s.updatedAt ? fmtTime(s.updatedAt) : '-'}</small></span>
              <div class="row">
                <button class="btn ghost sm js-sess-view" data-key="${esc(s.sessionKey)}">查看</button>
                <button class="btn danger sm js-sess-reset" data-key="${esc(s.sessionKey)}">清空</button>
              </div>
            </div>`).join('') || '<p class="muted">暂无会话文件</p>'}
        </div>
        <div>
          <pre id="sessPreview" class="preview" style="max-height:260px">点击左侧「查看」加载该会话历史与前情摘要…</pre>
        </div>
      </div>
    </section>

    <section class="card">
      <div class="card-head">
        <h3>7. 单次唤醒 Token 漏斗与工具回放（最近 ${esc(traces.length)} 次）</h3>
        <button id="refreshTraces" class="btn ghost sm">刷新回放</button>
      </div>
      <div class="list" id="traceList">
        ${traces.length ? traces.map((t) => {
          const hitPct = Math.round((t.cacheHitRate || 0) * 100);
          const toolsSummary = (t.tools || []).map((x) => `${x.tool}.${x.action || '-'} (${x.resultChars}字/${x.durationMs}ms)`).join(' · ') || '无工具调用';
          return `
            <div class="list-item" style="align-items:flex-start">
              <div style="flex:1;min-width:0">
                <div><b>${esc(t.sessionKey)}</b> <span class="tag">${esc(t.eventType)}</span> <span class="tag">${esc(t.model)}</span> <small class="muted">${fmtTime(t.at)}</small></div>
                <div class="muted" style="margin-top:4px">缓存命中 <b>${hitPct}%</b>（命中 ${esc(t.totalUsage?.cacheHit || 0)} / 未命中 ${esc(t.totalUsage?.cacheMiss || 0)} / 输出 ${esc(t.totalUsage?.output || 0)}） · 共 ${esc((t.rounds || []).length)} 轮</div>
                <div class="muted" style="margin-top:3px">工具链路：${esc(toolsSummary)}${t.heaviestTool ? ` ｜ 最占字数：${esc(t.heaviestTool.tool)} (${esc(t.heaviestTool.chars)}字)` : ''}</div>
              </div>
              <span class="tag static">¥${Number(t.totalCostCny || 0).toFixed(4)}</span>
            </div>`;
        }).join('') : '<p class="muted">暂无唤醒回放记录。</p>'}
      </div>
    </section>
  `;

  document.getElementById('charSwitchBtn')?.addEventListener('click', async () => {
    try {
      const characterId = document.getElementById('charSelect').value;
      await api.post('/api/brain/characters/switch', { characterId });
      toast(`已切换到角色：${characterId}`);
      await refreshStatusBar();
      await renderBrain(host, { refreshStatusBar });
    } catch (err) { toast(err.message, true); }
  });

  document.getElementById('charCreateBtn')?.addEventListener('click', async () => {
    try {
      const characterId = document.getElementById('charNewId').value.trim();
      const selfName = document.getElementById('charNewName').value.trim();
      await api.post('/api/brain/characters/switch', { characterId, selfName });
      toast(`已创建并切换到角色：${characterId}`);
      await refreshStatusBar();
      await renderBrain(host, { refreshStatusBar });
    } catch (err) { toast(err.message, true); }
  });

  document.getElementById('ctxRefresh')?.addEventListener('click', async () => {
    const sk = document.getElementById('ctxSessionSelect').value;
    const next = await api.get(`/api/brain/context?sessionKey=${encodeURIComponent(sk)}`);
    document.getElementById('sysPreview').textContent = next.systemPrefixPreview || '';
    document.getElementById('userPreview').textContent = next.userTurnPreview || '';
    toast(`已刷新 ${sk} 估算：~${next.totalEstTokens} tokens`);
  });

  document.getElementById('savePersona')?.addEventListener('click', async () => {
    try {
      await api.post('/api/brain/persona', { content: document.getElementById('personaEdit').value });
      toast('角色卡已保存（旧版已自动备份）');
    } catch (err) { toast(err.message, true); }
  });

  document.getElementById('saveSafety')?.addEventListener('click', async () => {
    try {
      await api.post('/api/brain/safety', { content: document.getElementById('safetyEdit').value });
      toast('安全边界已保存（旧版已自动备份）');
    } catch (err) { toast(err.message, true); }
  });

  document.getElementById('saveBrainCfg')?.addEventListener('click', async () => {
    try {
      const toolsEnabled = {};
      host.querySelectorAll('.js-tool-toggle').forEach((el) => { toolsEnabled[el.dataset.tool] = el.checked; });
      const patch = {
        model: {
          model: document.getElementById('mModel').value.trim() || 'dsv4.1',
          baseUrl: document.getElementById('mBaseUrl').value.trim(),
          temperature: Number(document.getElementById('mTemp').value),
          reasoningEffort: document.getElementById('mReasoningEffort').value,
          maxTokens: Number(document.getElementById('mMaxTok').value) || 2048,
          maxToolRounds: Number(document.getElementById('mMaxRounds').value) || 10,
          timeoutMs: Number(document.getElementById('mTimeout').value) || 90000,
        },
        context: {
          memoryIndexMaxChars: Number(document.getElementById('mMemChars').value) || 600,
          highWaterMsgs: Number(document.getElementById('mHighWater').value) || 40,
          lowWaterMsgs: Number(document.getElementById('mLowWater').value) || 14,
        },
        budget: { dailyCny: Number(document.getElementById('mDailyCny').value) || 15 },
        tools: { enabled: toolsEnabled },
      };
      const apiKey = document.getElementById('mApiKey').value.trim();
      if (apiKey) patch.model.apiKey = apiKey;
      await api.post('/api/brain/config', { patch });
      toast('大脑与工具配置已保存');
      await refreshStatusBar();
    } catch (err) { toast(err.message, true); }
  });

  const chatBox = document.getElementById('chatBox');
  const appendMsg = (role, text) => {
    const div = document.createElement('div');
    div.className = `chat-msg ${role}`;
    div.textContent = text;
    chatBox.appendChild(div);
    chatBox.scrollTop = chatBox.scrollHeight;
  };

  const sendChat = async () => {
    const input = document.getElementById('chatInput');
    const txt = input.value.trim();
    if (!txt) return;
    const sessionKey = document.getElementById('chatSessSelect').value;
    input.value = '';
    appendMsg('user', txt);
    try {
      const r = await api.post('/api/brain/chat', { sessionKey, message: txt });
      const toolTag = r.toolTrace?.length ? `\n\n[工具调用: ${r.toolTrace.map((t) => `${t.tool}.${t.args?.action || ''}`).join(', ')} | ¥${r.costCny}]` : `\n\n[花费 ¥${r.costCny}]`;
      appendMsg('assistant', (r.replyText || '（模型仅执行了工具，无文本输出）') + toolTag);
      await refreshStatusBar();
    } catch (err) {
      appendMsg('assistant', `执行失败：${err.message}`);
    }
  };

  document.getElementById('chatSend')?.addEventListener('click', sendChat);
  document.getElementById('chatInput')?.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter' && !ev.shiftKey) {
      ev.preventDefault();
      sendChat();
    }
  });

  document.getElementById('resetChatSess')?.addEventListener('click', async () => {
    const sessionKey = document.getElementById('chatSessSelect').value;
    await api.post('/api/brain/sessions/reset', { sessionKey });
    chatBox.innerHTML = `<div class="muted">${esc(sessionKey)} 会话已重置。</div>`;
    toast(`已清空 ${sessionKey} 会话历史`);
  });

  document.getElementById('toolExecBtn')?.addEventListener('click', async () => {
    const out = document.getElementById('toolExecOut');
    try {
      const tool = document.getElementById('toolExecName').value;
      const argsText = document.getElementById('toolExecArgs').value.trim() || '{}';
      const args = JSON.parse(argsText);
      out.textContent = '执行中…';
      const r = await api.post('/api/brain/tool-exec', { tool, args });
      out.textContent = JSON.stringify(r, null, 2);
    } catch (err) {
      out.textContent = `错误：${err.message}`;
      toast(err.message, true);
    }
  });

  host.querySelectorAll('.js-sess-view').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        const r = await api.get(`/api/brain/session?key=${encodeURIComponent(btn.dataset.key)}`);
        document.getElementById('sessPreview').textContent = JSON.stringify(r.session, null, 2);
      } catch (err) { toast(err.message, true); }
    });
  });

  host.querySelectorAll('.js-sess-reset').forEach((btn) => {
    btn.addEventListener('click', async () => {
      if (!confirm(`确定清空会话 ${btn.dataset.key} 的上下文历史？`)) return;
      await api.post('/api/brain/sessions/reset', { sessionKey: btn.dataset.key });
      toast(`已清空 ${btn.dataset.key}`);
      await renderBrain(host, { refreshStatusBar });
    });
  });

  document.getElementById('refreshTraces')?.addEventListener('click', async () => {
    await renderBrain(host, { refreshStatusBar });
  });
}
