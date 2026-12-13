import { api } from '../api.js';
import { esc, fmtBytes, fmtTime, toast } from '../ui.js';

function sizeLine(note) {
  return (Number(note.bytes || 0) / 1024).toFixed(1) + ' KB';
}

export async function renderNotes(host) {
  let stats;
  let list;
  try {
    [stats, list] = await Promise.all([
      api.get('/api/notes/stats'),
      api.get('/api/notes?limit=200'),
    ]);
  } catch (err) {
    host.innerHTML = '<section class="card"><h3>笔记加载失败</h3><p class="muted">' + esc(err.message || String(err)) + '</p><button id="notesRetry" class="btn sm">重试</button></section>';
    document.getElementById('notesRetry')?.addEventListener('click', () => renderNotes(host));
    return;
  }

  const notes = Array.isArray(list.notes) ? list.notes : [];
  host.innerHTML = '' +
    '<section class="card" style="margin-bottom:14px">' +
      '<div class="card-head"><div><h3>Cetus 笔记</h3><small class="muted">她自己记的东西；这里只读，不替她改。</small></div><div class="row"><span class="tag">' + esc(String(stats.count || 0)) + ' 条</span><span class="tag">' + fmtBytes(stats.totalBytes || 0) + ' / ' + fmtBytes(stats.maxBytes || 0) + '</span><button id="notesRefresh" class="btn ghost sm">刷新</button></div></div>' +
      '<div class="row" style="margin-top:10px"><input id="notesQuery" placeholder="按标题/正文筛选…" style="max-width:320px"><button id="notesSearch" class="btn sm">筛选</button></div>' +
    '</section>' +
    '<section class="grid-2">' +
      '<div class="card"><div class="card-head"><h3>目录</h3><span class="muted">点一条看正文</span></div><div class="list" id="notesList">' +
        (notes.length ? notes.map((n) => '<button class="list-item js-note-open" data-id="' + esc(n.id) + '" type="button" style="width:100%;text-align:left"><span><b>' + esc(n.title) + '</b><br><small class="muted">' + esc(sizeLine(n)) + ' · ' + esc(fmtTime(n.updatedAt)) + '</small></span><span class="tag">' + esc(n.id) + '</span></button>').join('') : '<p class="muted">还没有笔记</p>') +
      '</div></div>' +
      '<div class="card"><div class="card-head"><h3 id="noteDetailTitle">选择一条笔记</h3><span class="muted" id="noteDetailMeta">—</span></div><pre id="noteDetailBody" class="preview" style="min-height:220px;white-space:pre-wrap">—</pre><div class="row"><button id="noteLoadMore" class="btn ghost sm" hidden>加载更多</button></div></div>' +
    '</section>';

  let current = null;
  const setDetail = (note, body, truncated) => {
    document.getElementById('noteDetailTitle').textContent = note.title || note.id;
    document.getElementById('noteDetailMeta').textContent = (note.bytes / 1024).toFixed(1) + ' KB · ' + fmtTime(note.updatedAt) + ' · ' + note.id;
    const pre = document.getElementById('noteDetailBody');
    pre.textContent = body || '（空笔记）';
    const more = document.getElementById('noteLoadMore');
    if (more) more.hidden = !truncated;
  };

  const openNote = async (id, offset = 0, append = false) => {
    try {
      const r = await api.get('/api/notes/detail?id=' + encodeURIComponent(id) + '&offset=' + offset + '&maxChars=200000');
      if (!r.ok) throw new Error(r.message || '读取失败');
      current = r.note;
      if (append) {
        document.getElementById('noteDetailBody').textContent += r.body || '';
      } else {
        setDetail(r.note, r.body || '', r.truncated);
      }
      const more = document.getElementById('noteLoadMore');
      if (more) more.hidden = !r.truncated;
      more?.setAttribute('data-offset', String(offset + (r.body || '').length));
    } catch (err) { toast(err.message, true); }
  };

  host.querySelectorAll('.js-note-open').forEach((btn) => {
    btn.addEventListener('click', () => openNote(btn.dataset.id));
  });
  document.getElementById('notesRefresh')?.addEventListener('click', () => renderNotes(host));
  document.getElementById('notesSearch')?.addEventListener('click', async () => {
    const q = document.getElementById('notesQuery').value.trim();
    try {
      const r = await api.get('/api/notes?limit=200&query=' + encodeURIComponent(q));
      const box = document.getElementById('notesList');
      const rows = Array.isArray(r.notes) ? r.notes : [];
      box.innerHTML = rows.length ? rows.map((n) => '<button class="list-item js-note-open" data-id="' + esc(n.id) + '" type="button" style="width:100%;text-align:left"><span><b>' + esc(n.title) + '</b><br><small class="muted">' + esc(sizeLine(n)) + ' · ' + esc(fmtTime(n.updatedAt)) + '</small></span><span class="tag">' + esc(n.id) + '</span></button>').join('') : '<p class="muted">没有匹配的笔记</p>';
      box.querySelectorAll('.js-note-open').forEach((btn) => btn.addEventListener('click', () => openNote(btn.dataset.id)));
    } catch (err) { toast(err.message, true); }
  });
  document.getElementById('noteLoadMore')?.addEventListener('click', async (ev) => {
    if (!current) return;
    const offset = Number(ev.currentTarget.dataset.offset || 0);
    await openNote(current.id, offset, true);
  });
}
