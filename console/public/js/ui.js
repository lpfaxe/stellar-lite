export function esc(str) {
  return String(str ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  }[c]));
}

export function fmtTime(ms) {
  const n = Number(ms);
  if (!n) return '—';
  try {
    return new Date(n).toLocaleString('zh-CN', { hour12: false });
  } catch {
    return '—';
  }
}

export function fmtBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

let toastTimer = null;
export function toast(msg, isError = false) {
  const el = document.getElementById('toast');
  if (!el) return;
  el.textContent = String(msg || '');
  el.style.borderColor = isError ? 'var(--danger)' : 'var(--accent)';
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, 3200);
}

/**
 * 轻量交互式二次确认弹窗（替代浏览器原生 confirm，防止误触高危动作）。
 */
export function confirmDialog({
  title = '确认操作',
  message = '',
  confirmText = '确认',
  cancelText = '取消',
  danger = false,
} = {}) {
  return new Promise((resolve) => {
    const backdrop = document.createElement('div');
    backdrop.className = 'modal-backdrop';
    backdrop.innerHTML = `
      <div class="modal-card" role="dialog" aria-modal="true" aria-labelledby="dlgTitle">
        <div class="modal-head">
          <h3 id="dlgTitle">${esc(title)}</h3>
        </div>
        <p class="modal-body">${esc(message)}</p>
        <div class="modal-actions">
          <button type="button" class="btn ghost sm js-dlg-cancel">${esc(cancelText)}</button>
          <button type="button" class="btn ${danger ? 'danger' : ''} sm js-dlg-ok">${esc(confirmText)}</button>
        </div>
      </div>`;

    const close = (val) => {
      document.removeEventListener('keydown', onKey);
      backdrop.remove();
      resolve(Boolean(val));
    };
    const onKey = (e) => {
      if (e.key === 'Escape') close(false);
    };
    document.addEventListener('keydown', onKey);
    backdrop.addEventListener('click', (e) => {
      if (e.target === backdrop) close(false);
    });
    backdrop.querySelector('.js-dlg-cancel')?.addEventListener('click', () => close(false));
    backdrop.querySelector('.js-dlg-ok')?.addEventListener('click', () => close(true));
    document.body.appendChild(backdrop);
    backdrop.querySelector(danger ? '.js-dlg-cancel' : '.js-dlg-ok')?.focus();
  });
}

/**
 * 原图灯箱预览（图片夹点击即开，支持 Esc / 点遮罩关闭）。
 */
export function openLightbox({ src = '', title = '', meta = '' } = {}) {
  if (!src) return;
  const wrap = document.createElement('div');
  wrap.className = 'modal-backdrop lightbox-backdrop';
  wrap.innerHTML = `
    <div class="lightbox-card" role="dialog" aria-modal="true" aria-label="${esc(title || '图片预览')}">
      <div class="lightbox-head">
        <div class="lightbox-title">
          <b>${esc(title || '图片预览')}</b>
          ${meta ? `<small class="muted">${esc(meta)}</small>` : ''}
        </div>
        <div class="row">
          <a href="${esc(src)}" target="_blank" rel="noopener" class="btn ghost sm" style="text-decoration:none">新标签打开</a>
          <button type="button" class="btn ghost sm js-lb-close">关闭</button>
        </div>
      </div>
      <div class="lightbox-body">
        <img src="${esc(src)}" alt="${esc(title || '图片')}">
      </div>
    </div>`;

  const close = () => {
    document.removeEventListener('keydown', onKey);
    wrap.remove();
  };
  const onKey = (e) => {
    if (e.key === 'Escape') close();
  };
  document.addEventListener('keydown', onKey);
  wrap.addEventListener('click', (e) => {
    if (e.target === wrap) close();
  });
  wrap.querySelector('.js-lb-close')?.addEventListener('click', close);
  document.body.appendChild(wrap);
}
