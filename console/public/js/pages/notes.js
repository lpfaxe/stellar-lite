import { api } from '../api.js';
import { esc, fmtBytes, fmtTime, toast } from '../ui.js';

export function renderNoteMetrics(metrics) {
  const count = n => Number.isSafeInteger(n) && n>=0 ? n : 0;
  const rows = [['search','全文搜索','片段'],['recall','摘要检索','摘要']].map(([key,label,unit])=>{
    const x=metrics?.[key];
    const calls=count(x?.calls), hits=Math.min(calls,count(x?.matchedCalls));
    const value=calls ? hits+' / '+calls+' 次命中（'+(100*hits/calls).toFixed(1)+'%） · 返回 '+count(x.returned)+' 条 · '+unit+' '+count(x.chars)+' 字符' : '暂无样本';
    return '<div><b>'+label+'</b>　'+value+'</div>';
  });
  return '<details style="margin-top:12px"><summary>笔记检索统计</summary><div style="line-height:1.9;margin:8px 0">'+rows.join('')+'</div><small class="muted">只统计启用统计后角色工具成功执行的非空查询。一次返回多条只算一次命中。字符数按返回内容计算，未核实模型实际用量。</small></details>';
}

function sizeLine(note) {
  return (Number(note.bytes || 0) / 1024).toFixed(1) + ' KB';
}

export async function renderNotes(host, { getIdentity } = {}) {
  const selfName = getIdentity?.()?.selfName || 'AI';
  let stats;
  let list;
  let orgStatus = { enabled: false, applyEnabled: false };
  try {
    [stats, list, orgStatus] = await Promise.all([
      api.get('/api/notes/stats'),
      api.get('/api/notes?limit=200'),
      api.get('/api/notes/organize/status').catch(() => ({ enabled: false, applyEnabled: false })),
    ]);
  } catch (err) {
    host.innerHTML = '<section class="card"><h3>笔记加载失败</h3><p class="muted">' + esc(err.message || String(err)) + '</p><button id="notesRetry" class="btn sm">重试</button></section>';
    document.getElementById('notesRetry')?.addEventListener('click', () => renderNotes(host));
    return;
  }

  const notes = Array.isArray(list.notes) ? list.notes : [];
  host.innerHTML = '' +
    '<section class="card" style="margin-bottom:14px">' +
      '<div class="card-head"><div><h3>' + esc(selfName) + ' 笔记</h3><small class="muted">她自己记的东西；这里只读，不替她改。</small></div><div class="row"><span class="tag">' + esc(String(stats.count || 0)) + ' 条</span><span class="tag">' + fmtBytes(stats.totalBytes || 0) + ' / ' + fmtBytes(stats.maxBytes || 0) + '</span><button id="notesRefresh" class="btn ghost sm">刷新</button></div></div>' +
      (orgStatus?.toolMetrics ? renderNoteMetrics(orgStatus.toolMetrics) : '') +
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

  // 整理区只在开关开启时出现。任何写入都先预览，再由用户明确确认。
  const anchor = host.querySelector('.grid-2');
  if (orgStatus && orgStatus.enabled) {
    const panel = document.createElement('section');
    panel.className = 'card';
    panel.id = 'notesOrganizer';
    panel.style.marginBottom = '14px';
    panel.innerHTML = '<div class="card-head"><div><h3>笔记整理（预览后确认）</h3><small class="muted">仅整理自有普通笔记；原稿进入可撤销归档，不参与检索。归档不会自动清空。</small></div><div class="row"><button id="notesOrgPlan" class="btn sm">手动生成周预案（只读预览 · 不会自动运行）</button><button id="notesOrgArchiveRefresh" class="btn ghost sm">刷新归档</button></div></div>' +
      '<p class="muted" style="margin:8px 0">逻辑笔记 ' + esc(String(orgStatus.logicalNotes || 0)) + ' 条 · 可整理重复簇 ' + esc(String(orgStatus.duplicateClusters || 0)) + ' · 未解冲突 ' + esc(String((orgStatus.conflicts || []).length)) + ' · 归档原稿 ' + esc(String(orgStatus.archivedSourceDrafts || 0)) + ' · 旧ID跳转 ' + esc(String(orgStatus.redirects || 0)) + (orgStatus.applyEnabled ? ' · 写入开关已开启（仍需逐次确认）' : ' · 写入开关关闭（只能预览）') + '</p>' +
      '<p id="notesOrgStatus" class="muted">尚未生成预案。整理不会在后台自动运行：只有主人点击按钮才生成候选供预览，且不改写。确认合并时会绑定此次预案、所选分组与正文版本。</p>' +
      '<div id="notesOrgPlanList"></div><div id="notesOrgReview"></div><div id="notesOrgArchive"></div>';
    host.insertBefore(panel, anchor || null);
    let planState = null;
    const setOrgStatus = (text) => { const el = document.getElementById('notesOrgStatus'); if (el) el.textContent = text; };

    const refreshArchive = async () => {
      const box = document.getElementById('notesOrgArchive');
      if (!box) return;
      try {
        const r = await api.get('/api/notes/organize/archive');
        const items = Array.isArray(r.items) ? r.items : [];
        box.innerHTML = '<h4>撤销归档</h4>' + (items.length ? items.map((it) => '<div class="list-item" style="margin-bottom:8px"><div><b>' + esc(it.id) + '</b> · ' + esc(it.status === 'committed' ? '合并已提交，可预览撤销' : it.status === 'restored' ? '已撤销（归档保留）' : String(it.status || '')) + '<br><small class="muted">原稿：' + esc((it.sourceIds || []).join('、')) + ' → 新笔记：' + esc(it.newId || '') + '</small></div><div class="row"><button class="btn ghost sm js-notes-archive-view" data-archive-id="' + esc(it.id) + '" type="button">查看归档</button>' + (it.status === 'committed' ? '<button class="btn sm js-notes-restore" data-archive-id="' + esc(it.id) + '" type="button">预览撤销</button>' : '') + '</div></div>').join('') : '<p class="muted">还没有整理归档。</p>');
        box.querySelectorAll('.js-notes-archive-view').forEach((btn) => btn.addEventListener('click', async () => {
          try {
            const d = await api.get('/api/notes/organize/archive?archiveId=' + encodeURIComponent(btn.dataset.archiveId));
            const a = d.archive || {};
            toast('归档 ' + a.id + '：保留原稿 ' + ((a.sources || []).length) + ' 份，状态 ' + a.status, false);
            box.insertAdjacentHTML('beforeend', '<details style="margin:8px 0"><summary>归档 ' + esc(a.id) + ' 的原稿与合并结果</summary>' + (a.sources || []).map((s) => '<p><b>原稿 ' + esc(s.entry && s.entry.id) + '</b></p><pre class="preview" style="white-space:pre-wrap">' + esc(s.body) + '</pre>').join('') + '<p><b>合并结果</b></p><pre class="preview" style="white-space:pre-wrap">' + esc(a.merged && a.merged.body) + '</pre></details>');
          } catch (err) { toast(err.message, true); }
        }));
        box.querySelectorAll('.js-notes-restore').forEach((btn) => btn.addEventListener('click', async () => {
          try {
            const archiveId = btn.dataset.archiveId;
            const preview = await api.post('/api/notes/organize/restore', { archiveId });
            setOrgStatus('只读预览：' + ((preview.message || '').replace(/^(只读预览[：:]\s*)+/, '') || '尚未恢复。需要确认后才写入。'));
            if (!window.confirm('确认撤销这份合并？将恢复原稿 ' + (preview.sourceIds || []).length + ' 条，并把归档标为已撤销（归档仍保留，不自动清空）。')) return;
            const done = await api.post('/api/notes/organize/restore', { archiveId, confirm: true, restoreVersion: preview.restoreVersion });
            toast('已撤销并恢复原稿：' + ((done.restoredIds || []).length) + ' 条', false);
            await renderNotes(host);
          } catch (err) { toast(err.message, true); }
        }));
      } catch (err) { box.innerHTML = '<p class="muted">归档加载失败：' + esc(err.message || String(err)) + '</p>'; }
    };

    const previewApply = async (groupId) => {
      if (!planState) return;
      try {
        const preview = await api.post('/api/notes/organize/apply', { planId: planState.planId, groupIds: [groupId] });
        setOrgStatus('只读预览：' + ((preview.message || '').replace(/^(只读预览[：:]\s*)+/, '') || '尚未写入。确认后才会合并。') + ' 确认绑定：' + String(preview.planVersion || '').slice(0, 12) + ' / ' + String(preview.selectionVersion || '').slice(0, 12));
        if (!orgStatus.applyEnabled) { toast('写入开关关闭：只能查看预览。', true); return; }
        if (!window.confirm('确认应用这一组？原稿会进入可撤销归档；已纠正、冲突或受保护的资料不会进入预案。')) return;
        const result = await api.post('/api/notes/organize/apply', { planId: planState.planId, groupIds: [groupId], confirm: true, planVersion: preview.planVersion, selectionVersion: preview.selectionVersion });
        toast('已合并 ' + ((result.applied || []).length) + ' 组，可随时在归档中预览并撤销。', false);
        await renderNotes(host);
      } catch (err) { toast(err.message, true); }
    };

    const showReview = async (groupId) => {
      const box = document.getElementById('notesOrgReview');
      if (!planState || !box) return;
      try {
        const r = await api.get('/api/notes/organize/review?planId=' + encodeURIComponent(planState.planId));
        const g = (r.groups || []).find((x) => x.id === groupId);
        if (!g) { box.innerHTML = '<p class="muted">这组目前无法读取来源。</p>'; return; }
        const src = (g.sources || []).map((s) => '<details style="margin:6px 0"><summary><b>' + esc(s.id) + '</b> · ' + esc(s.title) + ' · 保留来源：' + esc((s.sourceRefs || []).join('、') || '（无外部引用）') + '</summary><pre class="preview" style="white-space:pre-wrap">' + esc(s.body) + '</pre></details>').join('');
        const diff = g.diff || { addedLines: [], removedLines: [] };
        const added = (diff.addedLines || []).map((x) => '+ ' + esc(x)).join('\n') || '（无新增行）';
        const removed = (diff.removedLines || []).map((x) => '- ' + esc(x)).join('\n') || '（无移除行）';
        box.innerHTML = '<div class="list-item" style="display:block"><h4>合并预览：' + esc(g.title) + '</h4><p><b>保留的来源原稿</b></p>' + src + '<p><b>拟合并正文</b></p><pre class="preview" style="white-space:pre-wrap">' + esc(g.proposed ? g.proposed.text : '') + '</pre><p><b>差异（标题变化：' + esc(diff.titleChanged ? '有' : '无') + '）</b></p><pre class="preview" style="white-space:pre-wrap">' + added + '\n' + removed + '</pre><button class="btn sm js-notes-apply" data-group-id="' + esc(g.id) + '" type="button">只读预览并申请确认</button></div>';
        box.querySelector('.js-notes-apply')?.addEventListener('click', () => previewApply(g.id));
      } catch (err) { toast(err.message, true); }
    };

    document.getElementById('notesOrgPlan')?.addEventListener('click', async () => {
      try {
        const p = await api.post('/api/notes/organize/plan', {});
        planState = p;
        const groups = Array.isArray(p.groups) ? p.groups : [];
        select: {
          if (!groups.length) { document.getElementById('notesOrgPlanList').innerHTML = '<p class="muted">本周没有可安全合并的笔记。</p>'; document.getElementById('notesOrgReview').innerHTML = ''; break select; }
          document.getElementById('notesOrgPlanList').innerHTML = '<p class="muted">周预案 ' + esc(p.planId) + ' · ' + esc(p.weekKey || '') + ' · 本次候选 ' + groups.length + ' 组 · 每周上限 ' + esc(String(p.maxGroupsPerWeek)) + ' 组</p>' + groups.map((g) => '<div class="list-item" style="margin-bottom:8px"><div><b>' + esc(g.title) + '</b> <span class="tag">' + esc(g.kind) + '</span><br><small class="muted">' + esc((g.reasons || []).join('；')) + '</small><br><small class="muted">来源 ID：' + esc((g.sourceIds || []).join('、')) + '</small></div><button class="btn ghost sm js-notes-review" data-group-id="' + esc(g.id) + '" type="button">查看差异与来源</button></div>').join('');
          document.querySelectorAll('.js-notes-review').forEach((btn) => btn.addEventListener('click', () => showReview(btn.dataset.groupId)));
        }
        setOrgStatus('周预案仅预览：还没有改写任何笔记。这是主人手动生成的一次性预览，未安排后台自动运行。选择一组查看差异与保留来源。');
      } catch (err) { toast(err.message, true); }
    });
    document.getElementById('notesOrgArchiveRefresh')?.addEventListener('click', refreshArchive);
    refreshArchive();
  }
}
