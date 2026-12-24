import { api } from '../api.js';
import { confirmDialog, esc, fmtBytes, fmtTime, toast } from '../ui.js';

const KIND_LABELS = {
  word: 'Word',
  excel: '表格',
  ppt: '演示',
  pdf: 'PDF',
  text: '文本',
  image: '图片',
  archive: '压缩包',
  other: '文件',
};

const DELIVERY_LABEL = { sending: '发送中', pending: '待核对', confirmed: '已确认送达', failed: '未确认送达' };
const DELIVERY_TONE = { sending: 'warn', pending: 'warn', confirmed: 'ok', failed: 'err' };
const DEFAULT_MAX_BYTES = 512 * 1024 * 1024;
const DEFAULT_DIRECT_LIMIT = 128 * 1024 * 1024;

function ratioText(u, max) {
  if (!max) return '0%';
  return `${Math.min(100, Math.round((u / max) * 100))}%`;
}

function fmtMiB(bytes) {
  const n = Number(bytes) || 0;
  return `${Math.round(n / (1024 * 1024))} MiB`;
}

function kindLabel(kind) {
  return KIND_LABELS[String(kind || 'other')] || '文件';
}

function renameDialog(currentName) {
  return new Promise((resolve) => {
    const backdrop = document.createElement('div');
    backdrop.className = 'modal-backdrop';
    backdrop.innerHTML = `
      <div class="modal-card" role="dialog" aria-modal="true" aria-labelledby="cabRenameTitle">
        <div class="modal-head">
          <h3 id="cabRenameTitle">重命名文件</h3>
        </div>
        <div class="modal-body">
          <p class="muted" style="margin:0 0 8px">原文件名：<b>${esc(currentName)}</b></p>
          <div class="field-stack">
            <label for="cabRenameInput">新文件名（不覆盖已有文件，不含路径或保留字符）</label>
            <input id="cabRenameInput" type="text" maxlength="120" autocomplete="off">
          </div>
        </div>
        <div class="modal-actions">
          <button type="button" class="btn ghost sm js-dlg-cancel">取消</button>
          <button type="button" class="btn sm js-dlg-ok">确认改名</button>
        </div>
      </div>`;

    const input = backdrop.querySelector('#cabRenameInput');
    if (input) input.value = String(currentName || '');

    const close = (val) => {
      document.removeEventListener('keydown', onKey);
      backdrop.remove();
      resolve(val);
    };
    const onKey = (e) => {
      if (e.key === 'Escape') close(null);
      if (e.key === 'Enter' && document.activeElement === input) close(input.value);
    };
    document.addEventListener('keydown', onKey);
    backdrop.addEventListener('click', (e) => {
      if (e.target === backdrop) close(null);
    });
    backdrop.querySelector('.js-dlg-cancel')?.addEventListener('click', () => close(null));
    backdrop.querySelector('.js-dlg-ok')?.addEventListener('click', () => close(input ? input.value : ''));
    document.body.appendChild(backdrop);
    input?.focus();
    input?.select();
  });
}

function uploadFileStream(file, targetName, { onProgress, onRegisterXhr }) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', `/api/cabinet/upload?name=${encodeURIComponent(targetName)}`, true);
    xhr.withCredentials = true;
    xhr.setRequestHeader('Content-Type', file.type || 'application/octet-stream');
    onRegisterXhr?.(xhr);

    xhr.upload.onprogress = (ev) => {
      if (ev.lengthComputable && typeof onProgress === 'function') {
        onProgress(ev.loaded, ev.total);
      }
    };
    xhr.onload = () => {
      onRegisterXhr?.(null);
      if (xhr.status === 401) {
        window.location.reload();
        reject(new Error('登录状态已过期'));
        return;
      }
      let data = null;
      try { data = JSON.parse(xhr.responseText || '{}'); } catch { data = null; }
      if (xhr.status >= 200 && xhr.status < 300 && data?.ok !== false) {
        resolve(data || { ok: true });
      } else {
        reject(new Error(data?.message || data?.error || `上传失败（HTTP ${xhr.status}）`));
      }
    };
    xhr.onerror = () => {
      onRegisterXhr?.(null);
      reject(new Error('上传连接中断，请检查网络或重试'));
    };
    xhr.onabort = () => {
      onRegisterXhr?.(null);
      reject(new Error('已取消上传'));
    };
    xhr.send(file);
  });
}

export async function renderCabinet(host, { getIdentity, isCurrent } = {}) {
  const selfName = getIdentity?.()?.selfName || 'AI';
  let activeXhr = null;
  let disposed = false;
  let searchQuery = '';
  let editorState = null; // { mode: 'edit'|'create', name, sha256, bytes, text }

  const alive = () => !disposed && (typeof isCurrent !== 'function' || isCurrent());

  let state = {
    files: [],
    usedBytes: 0,
    maxBytes: DEFAULT_MAX_BYTES,
    directSendLimit: DEFAULT_DIRECT_LIMIT,
    trash: [],
    trashCount: 0,
    trashError: '',
    skippedTrash: 0,
    deliveriesAvailable: false,
    deliveries: [],
    deliveriesMessage: '',
  };

  async function loadAll() {
    const [filesRes, trashRes, deliveriesRes] = await Promise.all([
      api.get('/api/cabinet/files'),
      api.get('/api/cabinet/trash').catch((err) => ({ ok: false, items: [], error: err?.message || '读取回收站失败' })),
      api.get('/api/cabinet/deliveries').catch((err) => ({ ok: false, available: false, deliveries: [], message: err?.message || '' })),
    ]);
    if (!alive()) return false;
    state = {
      files: Array.isArray(filesRes.files) ? filesRes.files : [],
      usedBytes: Number(filesRes.usedBytes) || 0,
      maxBytes: Number(filesRes.maxBytes) || DEFAULT_MAX_BYTES,
      directSendLimit: Number(filesRes.directSendLimit) || DEFAULT_DIRECT_LIMIT,
      trash: Array.isArray(trashRes.items) ? trashRes.items : (Array.isArray(trashRes.files) ? trashRes.files : (Array.isArray(trashRes.trash) ? trashRes.trash : [])),
      trashCount: Number(filesRes.trashCount) || (Array.isArray(trashRes.items) ? trashRes.items.length : 0),
      trashError: trashRes.ok === false ? (trashRes.error || '回收站不可用') : (filesRes.trashError || ''),
      skippedTrash: Number(trashRes.skippedCount) || 0,
      deliveriesAvailable: Boolean(deliveriesRes.available),
      deliveries: Array.isArray(deliveriesRes.deliveries) ? deliveriesRes.deliveries : [],
      deliveriesMessage: String(deliveriesRes.message || ''),
    };
    return true;
  }

  function renderFileRows() {
    const q = searchQuery.trim().toLowerCase();
    const list = q ? state.files.filter((f) => String(f.name || '').toLowerCase().includes(q)) : state.files;
    const countEl = host.querySelector('#cabMatchCount');
    if (countEl) countEl.textContent = q ? `匹配 ${list.length} / ${state.files.length}` : `共 ${state.files.length} 份`;
    const box = host.querySelector('#cabFileList');
    if (!box) return;
    if (!list.length) {
      box.innerHTML = `<div class="list-item"><span class="muted">${q ? '没有匹配该关键词的文件。' : '文件柜还是空的。你可以在上方流式上传文件或新建文本文件。'}</span></div>`;
      return;
    }
    box.innerHTML = list.map((f) => {
      const name = String(f.name || '');
      const dlUrl = `/api/cabinet/download?name=${encodeURIComponent(name)}`;
      return `
        <div class="list-item" style="align-items:center;gap:10px;flex-wrap:wrap">
          <div style="flex:1;min-width:220px;word-break:break-all">
            <div><b>${esc(name)}</b> <span class="tag">${esc(kindLabel(f.kind))}</span></div>
            <div class="muted" style="font-size:12px;margin-top:2px">${esc(fmtBytes(f.bytes))} · ${esc(fmtTime(f.at))}</div>
          </div>
          <div class="row" style="gap:6px;flex-wrap:wrap">
            <a class="btn ghost sm" href="${esc(dlUrl)}" download style="text-decoration:none">下载原件</a>
            <button type="button" class="btn ghost sm js-cab-edit" data-name="${esc(name)}">预览编辑</button>
            <button type="button" class="btn ghost sm js-cab-rename" data-name="${esc(name)}">改名</button>
            <button type="button" class="btn danger sm js-cab-trash" data-name="${esc(name)}">移入回收站</button>
          </div>
        </div>`;
    }).join('');
    bindFileRowEvents();
  }

  function renderEditorCard() {
    const card = host.querySelector('#cabEditorCard');
    if (!card) return;
    if (!editorState) {
      card.hidden = true;
      card.innerHTML = '';
      return;
    }
    const isCreate = editorState.mode === 'create';
    card.hidden = false;
    card.innerHTML = `
      <div class="card-head">
        <div>
          <h3>${isCreate ? '新建 UTF-8 文本文件' : `编辑文本：${esc(editorState.name)}`}</h3>
          <small class="muted">${isCreate
            ? '同名文件绝不覆盖；禁止隐藏名、索引、敏感文件与二进制内容。'
            : `UTF-8 · ${esc(fmtBytes(editorState.bytes))} · SHA-256 ${esc(String(editorState.sha256 || '').slice(0, 12))}…（保存时校验防并发覆盖）`}</small>
        </div>
        <div class="row">
          <button type="button" id="cabEditorClose" class="btn ghost sm">关闭</button>
          <button type="button" id="cabEditorSave" class="btn sm">${isCreate ? '创建并保存' : '保存修改'}</button>
        </div>
      </div>
      ${isCreate ? `
        <div class="field-stack" style="margin-bottom:8px">
          <label for="cabEditorName">文件名（如 note.txt）</label>
          <input id="cabEditorName" type="text" maxlength="120" autocomplete="off" placeholder="请输入文件名">
        </div>` : ''}
      <textarea id="cabEditorText" rows="12" style="width:100%;font-family:monospace;font-size:13px" placeholder="请输入 UTF-8 文本内容"></textarea>
      <p id="cabEditorHint" class="muted" style="margin:6px 0 0;font-size:12px"></p>
    `;
    const nameInput = card.querySelector('#cabEditorName');
    if (nameInput) nameInput.value = editorState.name || '';
    const textArea = card.querySelector('#cabEditorText');
    if (textArea) textArea.value = editorState.text || '';

    card.querySelector('#cabEditorClose')?.addEventListener('click', () => {
      editorState = null;
      renderEditorCard();
    });
    card.querySelector('#cabEditorSave')?.addEventListener('click', async () => {
      const saveBtn = card.querySelector('#cabEditorSave');
      const hintEl = card.querySelector('#cabEditorHint');
      const nextText = textArea ? textArea.value : '';
      const targetName = isCreate ? String(nameInput?.value || '') : editorState.name;
      if (!targetName) {
        if (hintEl) hintEl.textContent = '请输入文件名';
        return;
      }
      if (!nextText) {
        if (hintEl) hintEl.textContent = '文本内容不能为空（0 字节）';
        return;
      }
      if (saveBtn) saveBtn.disabled = true;
      try {
        const body = isCreate
          ? { name: targetName, text: nextText }
          : { name: targetName, text: nextText, expectedSha256: editorState.sha256 };
        const r = await api.post('/api/cabinet/save', body);
        if (!alive()) return;
        toast(isCreate ? `已创建 ${r.name}` : `已保存 ${r.name}`);
        editorState = {
          mode: 'edit',
          name: r.name,
          sha256: r.sha256,
          bytes: r.bytes,
          text: nextText,
        };
        await loadAll();
        if (alive()) renderView();
      } catch (err) {
        if (!alive()) return;
        if (hintEl) hintEl.textContent = err?.message || '保存失败';
        toast(err?.message || '保存失败', true);
        if (saveBtn) saveBtn.disabled = false;
      }
    });
  }

  function bindFileRowEvents() {
    host.querySelectorAll('.js-cab-edit').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const name = btn.dataset.name;
        btn.disabled = true;
        try {
          const r = await api.get(`/api/cabinet/preview?name=${encodeURIComponent(name)}`);
          if (!alive()) return;
          if (r.truncated !== false || !r.sha256) {
            toast('文件未完整返回，禁止在线编辑，请改为下载原件', true);
            return;
          }
          editorState = {
            mode: 'edit',
            name: r.name,
            sha256: r.sha256,
            bytes: r.bytes,
            text: String(r.text ?? ''),
          };
          renderEditorCard();
          host.querySelector('#cabEditorCard')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
        } catch (err) {
          if (alive()) toast(err?.message || '不支持在线预览，请改为下载原件', true);
        } finally {
          btn.disabled = false;
        }
      });
    });

    host.querySelectorAll('.js-cab-rename').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const oldName = btn.dataset.name;
        const nextName = await renameDialog(oldName);
        if (!alive() || nextName === null) return;
        if (nextName === oldName) {
          toast('文件名未变化');
          return;
        }
        btn.disabled = true;
        try {
          const r = await api.post('/api/cabinet/rename', { name: oldName, newName: nextName });
          if (!alive()) return;
          toast(`已改名为 ${r.name}`);
          if (editorState?.mode === 'edit' && editorState.name === oldName) {
            editorState.name = r.name;
          }
          await loadAll();
          if (alive()) renderView();
        } catch (err) {
          if (alive()) toast(err?.message || '改名失败', true);
          btn.disabled = false;
        }
      });
    });

    host.querySelectorAll('.js-cab-trash').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const name = btn.dataset.name;
        const ok = await confirmDialog({
          title: `移入回收站：${name}？`,
          message: '文件将移入隐藏回收站，不会永久删除，可随时从页面下方回收站恢复。',
          confirmText: '移入回收站',
          danger: true,
        });
        if (!ok || !alive()) return;
        btn.disabled = true;
        try {
          await api.post('/api/cabinet/trash', { name, confirmed: true });
          if (!alive()) return;
          toast(`已将 ${name} 移入回收站（可恢复）`);
          if (editorState?.mode === 'edit' && editorState.name === name) {
            editorState = null;
          }
          await loadAll();
          if (alive()) renderView();
        } catch (err) {
          if (alive()) toast(err?.message || '移入回收站失败', true);
          btn.disabled = false;
        }
      });
    });
  }

  function renderDeliverySection() {
    if (!state.deliveriesAvailable) {
      return `
        <section class="card">
          <div class="card-head"><h3>主人私聊发送记录</h3><span class="tag">由对话工具发起</span></div>
          <p class="muted">${esc(state.deliveriesMessage || '投递台账服务尚未接入当前实例，不影响文件柜的上传、下载、预览编辑、改名与回收站。')}</p>
        </section>`;
    }
    const pendingCount = state.deliveries.filter((d) => d.status === 'pending').length;
    return `
      <section class="card">
        <div class="card-head">
          <h3>主人私聊发送记录（${esc(state.deliveries.length)}）</h3>
          <span class="pill ${pendingCount ? 'warn' : 'ok'}"><i></i>${pendingCount ? `待核对 ${pendingCount}` : '无待核对记录'}</span>
        </div>
        <div class="list">
          ${state.deliveries.length ? state.deliveries.map((d) => {
            const pending = d.status === 'pending';
            return `
              <div class="list-item" style="align-items:flex-start;gap:12px;flex-wrap:wrap">
                <div style="flex:1;min-width:220px">
                  <div><b>${esc(d.sourceName || d.sendName || '')}</b> · <span class="pill ${DELIVERY_TONE[d.status] || ''}"><i></i>${esc(DELIVERY_LABEL[d.status] || d.status)}</span> ${d.compressed ? '<span class="tag">无损 ZIP</span>' : '<span class="tag">原件直发</span>'}</div>
                  <div class="muted" style="font-size:12px;margin-top:4px">${esc(fmtTime(d.updatedAt || d.createdAt))} · ${esc(fmtBytes(d.sendBytes || d.sourceBytes))} · ${esc(d.deliveryId || '')}</div>
                  ${d.receipt?.file_id ? `<div class="muted" style="font-size:12px;margin-top:2px">OneBot 回执 file_id：${esc(d.receipt.file_id)}</div>` : ''}
                  ${d.errorSummary ? `<div class="muted" style="font-size:12px;margin-top:2px">${esc(d.errorSummary)}</div>` : ''}
                  ${pending ? '<div class="muted" style="font-size:12px;margin-top:2px">结果未知时不会自动重发，请核对后选择处理。</div>' : ''}
                </div>
                ${pending ? `<div class="row" style="gap:6px;flex-wrap:wrap">
                  <button type="button" class="btn sm js-cab-resolve" data-id="${esc(d.deliveryId)}" data-decision="confirmed" data-name="${esc(d.sourceName || '')}">已收到，确认送达</button>
                  <button type="button" class="btn ghost sm js-cab-resolve" data-id="${esc(d.deliveryId)}" data-decision="failed" data-name="${esc(d.sourceName || '')}">没收到，标记失败</button>
                </div>` : ''}
              </div>`;
          }).join('') : '<div class="list-item"><span class="muted">暂无 QQ 私聊文件投递记录。</span></div>'}
        </div>
      </section>`;
  }

  function renderView() {
    const pct = state.maxBytes ? Math.min(100, (state.usedBytes / state.maxBytes) * 100) : 0;
    const over = state.maxBytes && state.usedBytes >= state.maxBytes;

    host.innerHTML = `
      <section class="grid-3">
        <div class="card">
          <div class="card-head">
            <h3>文件柜用量</h3>
            <span class="pill ${over ? 'err' : 'ok'}"><i></i>${esc(ratioText(state.usedBytes, state.maxBytes))}</span>
          </div>
          <div class="bar-track" style="margin:10px 0">
            <div class="bar-fill" style="width:${pct}%"></div>
          </div>
          <div class="list">
            <div class="list-item"><span>已存总大小</span><b>${esc(fmtBytes(state.usedBytes))}</b></div>
            <div class="list-item"><span>单文件上限</span><b>${esc(fmtMiB(state.maxBytes))}</b></div>
            <div class="list-item"><span>文件数 / 回收站</span><b>${esc(state.files.length)} / ${esc(state.trash.length)}</b></div>
          </div>
          <div class="row" style="margin-top:12px">
            <button id="cabReload" class="btn ghost sm" type="button">刷新</button>
            <button id="cabNewText" class="btn ghost sm" type="button">新建文本</button>
          </div>
        </div>
        <div class="card span-2">
          <div class="card-head">
            <h3>独立文件柜（当前角色专属）</h3>
            <span class="tag">无永久删除 · 可恢复回收站</span>
          </div>
          <p class="muted" style="margin-bottom:8px">
            文件仅保存在当前角色（${esc(selfName)}）的独立文件柜目录，绝不与其他角色共享。支持流式上传（单文件不超过 <b>${esc(fmtMiB(state.maxBytes))}</b>）、流式下载、完整 UTF-8 文本预览与编辑、改名防覆盖。
          </p>
          <p class="muted" style="margin-bottom:8px">
            <b>QQ 发送说明</b>：本页面不提供直接发送 QQ 按钮，需要发送文件时请在主人私聊中直接要求 ${esc(selfName)} 调用 QQ 对话工具发送。单文件直发上限为 <b>${esc(fmtMiB(state.directSendLimit))}</b>；超过 ${esc(fmtMiB(state.directSendLimit))} 且不超过 ${esc(fmtMiB(state.maxBytes))} 时会自动生成无损临时 ZIP，压缩后 ≤ ${esc(fmtMiB(state.directSendLimit))} 才允许发送（原件保持不变）。
          </p>
          <p class="muted" style="margin:0">
            <b>安全保护</b>：自动拒绝隐藏文件、索引、敏感配置、符号链接及非法路径；删除操作必须二次确认并移入隐藏回收站，不提供任何永久清除功能。
          </p>
        </div>
      </section>

      <section class="card">
        <div class="card-head">
          <h3>流式上传文件（上限 ${esc(fmtMiB(state.maxBytes))}）</h3>
          <span class="tag">同名自动加序号 · 不覆盖</span>
        </div>
        <div class="row" style="gap:8px;flex-wrap:wrap;align-items:center">
          <input id="cabUploadInput" type="file" style="flex:1;min-width:200px">
          <input id="cabUploadName" type="text" maxlength="120" placeholder="上传文件名（默认原文件名，严格校验）" style="flex:1;min-width:200px">
          <button id="cabUploadBtn" class="btn sm" type="button" style="flex-shrink:0">开始流式上传</button>
          <button id="cabUploadCancel" class="btn ghost sm" type="button" hidden>取消上传</button>
        </div>
        <div id="cabUploadProgressWrap" hidden style="margin-top:10px">
          <div class="bar-track"><div id="cabUploadProgressBar" class="bar-fill" style="width:0%"></div></div>
          <small id="cabUploadProgressText" class="muted"></small>
        </div>
      </section>

      <section class="card" id="cabEditorCard" hidden></section>

      <section class="card">
        <div class="card-head">
          <h3>文件列表</h3>
          <span class="tag" id="cabMatchCount">共 ${esc(state.files.length)} 份</span>
        </div>
        <div class="row" style="margin-bottom:10px;gap:8px;flex-wrap:wrap">
          <input id="cabSearch" type="search" placeholder="按文件名搜索（实时筛选全部文件）" style="flex:1;min-width:220px">
          <button id="cabSearchClear" class="btn ghost sm" type="button">清空搜索</button>
        </div>
        <div class="list" id="cabFileList"></div>
      </section>

      <section class="card">
        <div class="card-head">
          <h3>回收站（${esc(state.trash.length)}）</h3>
          <span class="tag">仅可恢复 · 无永久清除</span>
        </div>
        ${state.trashError ? `<p class="muted" style="color:var(--danger)">回收站读取异常：${esc(state.trashError)}</p>` : ''}
        ${state.skippedTrash ? `<p class="muted">已跳过 ${esc(state.skippedTrash)} 个损坏或非法回收站条目。</p>` : ''}
        <p class="muted" style="margin-bottom:10px">恢复时若与现有文件同名，会自动加序号绝不覆盖；系统不提供永久删除或清空回收站操作。</p>
        <div class="list">
          ${state.trash.length ? state.trash.map((it) => `
            <div class="list-item" style="align-items:center;gap:10px;flex-wrap:wrap">
              <div style="flex:1;min-width:220px;word-break:break-all">
                <div><b>${esc(it.originalName || it.name)}</b> <span class="tag">${esc(kindLabel(it.kind))}</span></div>
                <div class="muted" style="font-size:12px;margin-top:2px">${esc(fmtBytes(it.bytes))} · 移入于 ${esc(fmtTime(it.trashedAt))} · ${esc(it.id)}</div>
              </div>
              <button type="button" class="btn ghost sm js-cab-restore" data-id="${esc(it.id)}" data-name="${esc(it.originalName || it.name)}">恢复</button>
            </div>`).join('') : '<div class="list-item"><span class="muted">回收站是空的。</span></div>'}
        </div>
      </section>

      ${renderDeliverySection()}
    `;

    const searchInput = host.querySelector('#cabSearch');
    if (searchInput) {
      searchInput.value = searchQuery;
      searchInput.addEventListener('input', () => {
        searchQuery = searchInput.value;
        renderFileRows();
      });
    }
    host.querySelector('#cabSearchClear')?.addEventListener('click', () => {
      searchQuery = '';
      if (searchInput) searchInput.value = '';
      renderFileRows();
    });

    host.querySelector('#cabReload')?.addEventListener('click', async () => {
      try {
        await loadAll();
        if (alive()) {
          renderView();
          toast('文件柜已刷新');
        }
      } catch (err) {
        if (alive()) toast(err?.message || '刷新失败', true);
      }
    });

    host.querySelector('#cabNewText')?.addEventListener('click', () => {
      editorState = { mode: 'create', name: '', sha256: '', bytes: 0, text: '' };
      renderEditorCard();
      host.querySelector('#cabEditorCard')?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    });

    const uploadInput = host.querySelector('#cabUploadInput');
    const uploadName = host.querySelector('#cabUploadName');
    const uploadBtn = host.querySelector('#cabUploadBtn');
    const uploadCancel = host.querySelector('#cabUploadCancel');
    const progWrap = host.querySelector('#cabUploadProgressWrap');
    const progBar = host.querySelector('#cabUploadProgressBar');
    const progText = host.querySelector('#cabUploadProgressText');

    uploadInput?.addEventListener('change', () => {
      const f = uploadInput.files?.[0];
      if (f && uploadName) uploadName.value = f.name;
    });

    uploadCancel?.addEventListener('click', () => {
      if (activeXhr) activeXhr.abort();
    });

    uploadBtn?.addEventListener('click', async () => {
      const file = uploadInput?.files?.[0];
      if (!file) {
        toast('请先选择要上传的文件', true);
        return;
      }
      const targetName = String(uploadName?.value ?? file.name);
      if (!targetName) {
        toast('文件名不能为空', true);
        return;
      }
      if (file.size === 0) {
        toast('不能上传 0 字节空文件', true);
        return;
      }
      if (file.size > state.maxBytes) {
        toast(`文件超过单文件上限（${fmtMiB(state.maxBytes)}）`, true);
        return;
      }
      if (uploadBtn) uploadBtn.disabled = true;
      if (uploadCancel) uploadCancel.hidden = false;
      if (progWrap) progWrap.hidden = false;
      if (progBar) progBar.style.width = '0%';
      if (progText) progText.textContent = '准备上传…';
      try {
        const r = await uploadFileStream(file, targetName, {
          onRegisterXhr: (xhr) => { activeXhr = xhr; },
          onProgress: (loaded, total) => {
            const p = total ? Math.min(100, Math.round((loaded / total) * 100)) : 0;
            if (progBar) progBar.style.width = `${p}%`;
            if (progText) progText.textContent = `${fmtBytes(loaded)} / ${fmtBytes(total)}（${p}%）`;
          },
        });
        if (!alive()) return;
        toast(r.renamed ? `上传完成，为避免覆盖已存为 ${r.name}` : `上传完成：${r.name}`);
        await loadAll();
        if (alive()) renderView();
      } catch (err) {
        if (!alive()) return;
        toast(err?.message || '上传失败', true);
        if (uploadBtn) uploadBtn.disabled = false;
        if (uploadCancel) uploadCancel.hidden = true;
        if (progText) progText.textContent = err?.message || '上传失败';
      }
    });

    host.querySelectorAll('.js-cab-restore').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const id = btn.dataset.id;
        btn.disabled = true;
        try {
          const r = await api.post('/api/cabinet/restore', { id, trashId: id });
          if (!alive()) return;
          toast(r.renamed ? `已恢复为 ${r.name}（避免覆盖同名原件）` : `已恢复：${r.name}`);
          await loadAll();
          if (alive()) renderView();
        } catch (err) {
          if (alive()) toast(err?.message || '恢复失败', true);
          btn.disabled = false;
        }
      });
    });

    host.querySelectorAll('.js-cab-resolve').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const deliveryId = btn.dataset.id;
        const decision = btn.dataset.decision;
        const name = btn.dataset.name || '该文件';
        const confirmed = decision === 'confirmed';
        const ok = await confirmDialog({
          title: confirmed ? `确认已收到「${name}」？` : `确认未收到「${name}」？`,
          message: confirmed ? '仅记录你已核对收到，不会重发。' : '将本次投递标记为未确认送达，不会自动重发。',
          confirmText: confirmed ? '已收到' : '没收到',
          danger: !confirmed,
        });
        if (!ok || !alive()) return;
        btn.disabled = true;
        try {
          await api.post(`/api/cabinet/deliveries/${encodeURIComponent(deliveryId)}/resolve`, { decision });
          if (!alive()) return;
          toast('已记录核对结果');
          await loadAll();
          if (alive()) renderView();
        } catch (err) {
          if (alive()) toast(err?.message || '核对失败', true);
          btn.disabled = false;
        }
      });
    });

    renderFileRows();
    renderEditorCard();
  }

  const ok = await loadAll();
  if (ok && alive()) renderView();

  return () => {
    disposed = true;
    if (activeXhr) {
      try { activeXhr.abort(); } catch {}
      activeXhr = null;
    }
  };
}
