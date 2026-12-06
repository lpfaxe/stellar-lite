import { api } from '../api.js';
import { confirmDialog, esc, toast } from '../ui.js';

const STARTERS = [
  '今天过得怎么样？',
  '帮我总结一下今天的收件箱',
  '你现在常用哪些工具？',
  '最近记忆库里记了哪些有意思的事？',
];

function renderBubbles(box, messages = []) {
  const list = messages.filter((m) => m.role === 'user' || m.role === 'assistant');
  if (!list.length) {
    box.innerHTML = '<div class="chat-empty"><p class="muted">还没有对话记录。可以直接发一句问候，或点击下方快捷问题。</p></div>';
    return;
  }
  box.innerHTML = list.map((m) => {
    const mine = m.role === 'user';
    const raw = typeof m.content === 'string' ? m.content : JSON.stringify(m.content || '');
    const calls = Array.isArray(m.tool_calls) && m.tool_calls.length
      ? `<div class="chat-tools">调用：${m.tool_calls.map((t) => `<span>${esc(t)}</span>`).join('')}</div>`
      : '';
    return `
      <div class="chat-row ${mine ? 'is-user' : 'is-ai'}">
        <div class="chat-avatar">${mine ? '我' : 'C'}</div>
        <div class="chat-bubble">
          ${calls}
          <div class="chat-text">${esc(raw)}</div>
        </div>
      </div>`;
  }).join('');
  box.scrollTop = box.scrollHeight;
}

export async function renderChat(host, { refreshStatusBar }) {
  let activeKey = 'console:chat';
  try {
    activeKey = sessionStorage.getItem('sl_chat_sess') || 'console:chat';
  } catch {}

  const sessRes = await api.get(`/api/brain/session?key=${encodeURIComponent(activeKey)}`);
  const messages = sessRes.session?.messages || [];

  host.innerHTML = `
    <section class="card chat-shell">
      <div class="card-head">
        <div>
          <h3>和 Cetus 对话</h3>
          <small class="muted">不会向真实 QQ 发送消息；支持随时问记忆、查资料、看 B站视频</small>
        </div>
        <div class="row">
          <select id="uChatSess" style="width:auto">
            <option value="console:chat" ${activeKey === 'console:chat' ? 'selected' : ''}>独立沙箱对话</option>
            <option value="owner:private" ${activeKey === 'owner:private' ? 'selected' : ''}>主人私聊视角</option>
          </select>
          <button id="uChatReset" class="btn ghost sm" type="button">清空会话</button>
        </div>
      </div>

      <div id="uChatBox" class="chat-feed"></div>

      <div class="chip-row" aria-label="快捷开场">
        ${STARTERS.map((q) => `<button type="button" class="chip-btn js-starter" data-q="${esc(q)}">${esc(q)}</button>`).join('')}
      </div>

      <div class="chat-composer">
        <textarea id="uChatInput" rows="2" placeholder="输入想对 Cetus 说的话…（Enter 发送，Shift+Enter 换行）"></textarea>
        <button id="uChatSend" class="btn" type="button">发送</button>
      </div>
    </section>`;

  const box = document.getElementById('uChatBox');
  const input = document.getElementById('uChatInput');
  const sendBtn = document.getElementById('uChatSend');
  renderBubbles(box, messages);

  let sending = false;
  async function sendText(rawText) {
    const text = String(rawText ?? input?.value ?? '').trim();
    if (!text || sending) return;
    sending = true;
    if (sendBtn) {
      sendBtn.disabled = true;
      sendBtn.textContent = '思考中…';
    }
    if (input && rawText === undefined) input.value = '';

    const tempRow = document.createElement('div');
    tempRow.className = 'chat-row is-user';
    tempRow.innerHTML = `<div class="chat-avatar">我</div><div class="chat-bubble"><div class="chat-text">${esc(text)}</div></div>`;
    const emptyEl = box.querySelector('.chat-empty');
    if (emptyEl) emptyEl.remove();
    box.appendChild(tempRow);

    const typingRow = document.createElement('div');
    typingRow.className = 'chat-row is-ai';
    typingRow.innerHTML = `<div class="chat-avatar">C</div><div class="chat-bubble"><div class="typing-dots" aria-label="思考中"><span></span><span></span><span></span></div></div>`;
    box.appendChild(typingRow);
    box.scrollTop = box.scrollHeight;

    try {
      const r = await api.post('/api/brain/chat', { sessionKey: activeKey, message: text });
      typingRow.remove();
      const refreshed = await api.get(`/api/brain/session?key=${encodeURIComponent(activeKey)}`);
      renderBubbles(box, refreshed.session?.messages || []);
      if (r.costCny) toast(`本轮 ¥${Number(r.costCny).toFixed(4)} · 用时 ${r.durationMs || 0}ms`);
      await refreshStatusBar();
    } catch (err) {
      typingRow.remove();
      toast(err.message, true);
    } finally {
      sending = false;
      if (sendBtn) {
        sendBtn.disabled = false;
        sendBtn.textContent = '发送';
      }
      input?.focus();
    }
  }

  sendBtn?.addEventListener('click', () => sendText());
  input?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      sendText();
    }
  });

  host.querySelectorAll('.js-starter').forEach((btn) => {
    btn.addEventListener('click', () => sendText(btn.dataset.q || ''));
  });

  document.getElementById('uChatSess')?.addEventListener('change', (e) => {
    const next = e.target.value;
    try { sessionStorage.setItem('sl_chat_sess', next); } catch {}
    renderChat(host, { refreshStatusBar });
  });

  document.getElementById('uChatReset')?.addEventListener('click', async () => {
    const ok = await confirmDialog({
      title: '清空当前对话上下文？',
      message: '清空后只会重置该临时会话消息，不会删除长期记忆库。',
      confirmText: '确认清空',
    });
    if (!ok) return;
    try {
      await api.post('/api/brain/sessions/reset', { sessionKey: activeKey });
      toast('会话已清空');
      await renderChat(host, { refreshStatusBar });
    } catch (err) { toast(err.message, true); }
  });
}
