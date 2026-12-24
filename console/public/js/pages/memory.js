import {mountHealth} from './truth.js';
import { api } from '../api.js';
import { esc, fmtBytes, fmtTime, toast } from '../ui.js';

let activeTab = 'regions';

export async function renderMemory(host) {
  const [ov, topicsRes, pagesRes, scenesRes, fragsRes, factsRes, profRes, notesRes] = await Promise.all([
    api.get('/api/memory/overview'),
    api.get('/api/memory/topics?limit=24'),
    api.get('/api/memory/pages?limit=20'),
    api.get('/api/memory/scenes?limit=24'),
    api.get('/api/memory/fragments?limit=20'),
    api.get('/api/memory/facts'),
    api.get('/api/memory/profiles'),
    api.get('/api/notepad/list'),
  ]);

  const stats = ov.stats || {};
  const regions = ov.regions || [];
  const jobs = ov.jobs || [];
  const topics = topicsRes.topics || [];
  const pages = pagesRes.pages || [];
  const scenes = scenesRes.scenes || [];
  const fragments = fragsRes.fragments || [];
  const facts = factsRes.facts || [];
  const profiles = profRes.profiles || [];
  const notes = notesRes.notes || [];
  const backlog = typeof ov.backlog === 'number' ? ov.backlog : (ov.backlog?.pending || 0);

  const tabs = [ ['health','记忆健康'],
    ['regions', `分区与作业 (${regions.length})`],
    ['facts', `重要事实 (${facts.length})`],
    ['topics', `话题 (${topics.length})`],
    ['pages', `主体页 (${pages.length})`],
    ['scenes', `情景 (${scenes.length})`],
    ['profiles', `侧写与零碎 (${profiles.length}/${fragments.length})`],
    ['notepad', `主人记事本 (${notes.length})`],
  ];

  host.innerHTML = `
    <section class="card" style="margin-bottom:14px">
      <div class="card-head">
        <div>
          <h3>记忆工作区（Schema v9）</h3>
          <small class="muted">当前角色：<b>${esc(ov.characterId || 'deepseek')}</b> · 库路径：${esc(ov.dbFile || 'memory.db')}</small>
        </div>
        <div class="row">
          <button id="memMaint" class="btn ghost sm">切分维护</button>
          <button id="memDream" class="btn sm">立即做梦</button>
          <button id="memReview" class="btn ghost sm">复核晋升</button>
          <button id="memProf" class="btn ghost sm">更新侧写</button>
        </div>
      </div>
    </section>

    <section class="grid-4">
      <div class="stat-tile"><small>总话题 / 重要</small><b>${esc(stats.topics || 0)} / ${esc(stats.important || 0)}</b><span class="muted">待切分 ${esc(stats.cacheNew || 0)} 条</span></div>
      <div class="stat-tile"><small>情景 / 主体页</small><b>${esc(stats.scenes || 0)} / ${esc(stats.pages || 0)}</b><span class="muted">主体 ${esc(stats.subjects || 0)} 个</span></div>
      <div class="stat-tile"><small>重要事实 / 侧写</small><b>${esc(stats.facts || facts.length)} / ${esc(stats.profiles || 0)}</b><span class="muted">零碎 ${esc(stats.fragments || 0)} 条</span></div>
      <div class="stat-tile"><small>SQLite 库体积</small><b>${fmtBytes(stats.dbBytes || 0)}</b><span class="muted">未做梦积压 ${esc(backlog)}</span></div>
    </section>

    <section class="card">
      <div class="row" style="margin-bottom:12px;flex-wrap:wrap;gap:6px">
        ${tabs.map(([id, label]) => `<button class="btn sm ${activeTab === id ? '' : 'ghost'} js-mem-tab" data-tab="${esc(id)}">${esc(label)}</button>`).join('')}
      </div>

      <div id="memTabBody">
        ${activeTab==="health"?"正在核验…":renderTabBody({ activeTab, regions, jobs, facts, topics, pages, scenes, profiles, fragments, notes })}
      </div>
    </section>
  `;

  if(activeTab==='health')await mountHealth(host.querySelector('#memTabBody'));
  host.querySelectorAll('.js-mem-tab').forEach((btn) => {
    btn.addEventListener('click', () => {
      activeTab = btn.dataset.tab;
      renderMemory(host);
    });
  });

  document.getElementById('memMaint')?.addEventListener('click', async () => {
    const r = await api.post('/api/memory/maintenance', {});
    const n = typeof r.backlog === 'number' ? r.backlog : (r.backlog?.pending || 0);
    toast(`维护完成（待处理积压 ${n}）`);
    await renderMemory(host);
  });

  document.getElementById('memDream')?.addEventListener('click', async () => {
    try {
      const r = await api.post('/api/memory/dream', {});
      const n = typeof r.backlog === 'number' ? r.backlog : (r.backlog?.pending || 0);
      toast(`做梦整理完成（积压 ${n}）`);
      await renderMemory(host);
    } catch (err) { toast(err.message, true); }
  });

  document.getElementById('memReview')?.addEventListener('click', async () => {
    try {
      await api.post('/api/memory/review', {});
      toast('复核晋升已执行');
      await renderMemory(host);
    } catch (err) { toast(err.message, true); }
  });

  document.getElementById('memProf')?.addEventListener('click', async () => {
    try {
      await api.post('/api/memory/profiles/run', {});
      toast('人物侧写更新完成');
      await renderMemory(host);
    } catch (err) { toast(err.message, true); }
  });

  document.getElementById('fAdd')?.addEventListener('click', async () => {
    try {
      await api.post('/api/memory/facts', {
        ownerId: document.getElementById('fOwner').value.trim() || 'self',
        label: document.getElementById('fLabel').value.trim() || '记录',
        text: document.getElementById('fText').value.trim(),
        privacy: document.getElementById('fPriv').value,
      });
      toast('事实已保存');
      await renderMemory(host);
    } catch (err) { toast(err.message, true); }
  });

  host.querySelectorAll('.js-fact-del').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const r = await api.post('/api/memory/facts/delete', { id: Number(btn.dataset.id) });
      const extra = Array.isArray(r?.cascadedIds) && r.cascadedIds.length ? `（含 ${r.cascadedIds.length} 条补充）` : '';
      toast('已删除事实' + extra);
      await renderMemory(host);
    });
  });

  host.querySelectorAll('.js-fact-history').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const box = document.getElementById('factClaimHistory');
      if (!box) return;
      box.innerHTML = '<div class="card"><p class="muted">正在加载版本与更正历史…</p></div>';
      try {
        const r = await api.get(`/api/memory/claims/history?id=${encodeURIComponent(btn.dataset.id)}`);
        const c = r.claim || {};
        const revs = Array.isArray(r.revisions) ? r.revisions : [];
        const rels = Array.isArray(r.relations) ? r.relations : [];
        const fmtTime = (ts) => (ts ? new Date(Number(ts)).toLocaleString('zh-CN') : '');
        box.innerHTML = `
          <div class="card" style="margin-top:12px">
            <div class="card-head">
              <div>
                <h4>事实 #${esc(c.id)} [${esc(c.label || '')}] 更正历史</h4>
                <small class="muted">当前状态：${esc(c.status || 'active')} · v${esc(c.revision || 1)} · ${esc(c.ownerId || '')}</small>
              </div>
              <button class="btn ghost sm" type="button" id="closeClaimHistory">关闭</button>
            </div>
            <p><b>当前值：</b>${esc(c.text || '')}</p>
            <h5 style="margin:10px 0 6px">版本记录 (${revs.length})</h5>
            <div class="list">
              ${revs.map((rv) => `
                <div class="list-item">
                  <span>
                    <b>v${esc(rv.revision)}</b> <span class="tag">${esc(rv.status || '')}</span> <span class="tag">${esc(rv.relation || '')}</span>
                    ${esc(rv.text || '')}
                    <br><small class="muted">${esc(rv.actor || '')} · ${esc(fmtTime(rv.createdAt))}${rv.evidenceText ? ' · 原话：「' + esc(rv.evidenceText) + '」' : ''}</small>
                  </span>
                </div>`).join('') || '<p class="muted">暂无版本记录</p>'}
            </div>
            ${rels.length ? `
              <h5 style="margin:10px 0 6px">更正关系 (${rels.length})</h5>
              <div class="list">
                ${rels.map((rl) => `
                  <div class="list-item">
                    <span>
                      <span class="tag">${esc(rl.relation || '')}</span>
                      ${rl.oldValue ? esc(rl.oldValue) + ' → ' : ''}${esc(rl.newValue || '')}
                      <br><small class="muted">#${esc(rl.fromClaimId)} → #${esc(rl.toClaimId)} · ${esc(rl.actor || '')} · ${esc(fmtTime(rl.createdAt))}${rl.evidenceText ? ' · 原话：「' + esc(rl.evidenceText) + '」' : ''}</small>
                    </span>
                  </div>`).join('')}
              </div>` : ''}
          </div>`;
        document.getElementById('closeClaimHistory')?.addEventListener('click', () => { box.innerHTML = ''; });
      } catch (err) {
        box.innerHTML = `<div class="card" style="margin-top:12px"><p class="muted">加载失败：${esc(err.message)}</p></div>`;
      }
    });
  });

  document.getElementById('tSearchBtn')?.addEventListener('click', async () => {
    const q = document.getElementById('tSearch').value.trim();
    const region = document.getElementById('tRegionFilter')?.value || '';
    const url = q
      ? `/api/memory/topics?q=${encodeURIComponent(q)}&limit=20`
      : `/api/memory/topics?regionId=${encodeURIComponent(region)}&limit=24`;
    const res = await api.get(url);
    const list = res.topics || [];
    document.getElementById('topicList').innerHTML = list.length
      ? list.map((t) => `<div class="list-item"><span><b>${esc(t.title || t.body || t.ref_id)}</b><br><small class="muted">${esc(t.day_key || '')} · ${esc(t.region_id || '')}</small></span><span class="tag">${esc(t.id || t.ref_id)}</span></div>`).join('')
      : '<p class="muted">未检索到匹配结果</p>';
  });

  host.querySelectorAll('.js-topic-view').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        const r = await api.get(`/api/memory/topic?id=${encodeURIComponent(btn.dataset.id)}`);
        document.getElementById('topicDetailPre').textContent = r.topic?.formatted || JSON.stringify(r.topic, null, 2);
      } catch (err) { toast(err.message, true); }
    });
  });

  host.querySelectorAll('.js-topic-rename').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const nextTitle = prompt('输入新的话题标题（人工锁定不被覆盖）：', btn.dataset.title || '');
      if (!nextTitle || !nextTitle.trim()) return;
      try {
        await api.post('/api/memory/topics/title', { id: btn.dataset.id, title: nextTitle.trim() });
        toast('话题标题已更新并锁定');
        await renderMemory(host);
      } catch (err) { toast(err.message, true); }
    });
  });

  host.querySelectorAll('.js-topic-promote').forEach((btn) => {
    btn.addEventListener('click', async () => {
      await api.post('/api/memory/topics/promote', { id: btn.dataset.id });
      toast('话题已晋升为重要记忆');
      await renderMemory(host);
    });
  });

  document.getElementById('pgSaveBtn')?.addEventListener('click', async () => {
    try {
      await api.post('/api/memory/pages', {
        ownerId: document.getElementById('pgOwner').value.trim(),
        title: document.getElementById('pgTitle').value.trim(),
        body: document.getElementById('pgBody').value.trim(),
        privacy: document.getElementById('pgPriv').value,
      });
      toast('主体记忆页已保存');
      await renderMemory(host);
    } catch (err) { toast(err.message, true); }
  });

  host.querySelectorAll('.js-pg-view').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        const r = await api.get(`/api/memory/page?id=${encodeURIComponent(btn.dataset.id)}`);
        document.getElementById('pgTitle').value = r.page?.title || '';
        document.getElementById('pgBody').value = r.page?.body || '';
        document.getElementById('pgPriv').value = r.page?.privacy || 'private';
        document.getElementById('pgDetailPre').textContent = r.page?.formatted || '';
      } catch (err) { toast(err.message, true); }
    });
  });

  document.getElementById('scSaveBtn')?.addEventListener('click', async () => {
    try {
      await api.post('/api/memory/scenes', {
        ownerId: document.getElementById('scOwner').value.trim(),
        title: document.getElementById('scTitle').value.trim(),
        kind: document.getElementById('scKind').value,
        cues: document.getElementById('scCues').value.trim(),
        summary: document.getElementById('scSummary').value.trim(),
        responseHint: document.getElementById('scHint').value.trim(),
        privacy: document.getElementById('scPriv').value,
      });
      toast('情景记忆已保存');
      await renderMemory(host);
    } catch (err) { toast(err.message, true); }
  });

  host.querySelectorAll('.js-sc-view').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        const r = await api.get(`/api/memory/scene?id=${encodeURIComponent(btn.dataset.id)}`);
        const sc = r.scene;
        document.getElementById('scTitle').value = sc?.title || '';
        document.getElementById('scKind').value = sc?.kind || 'episode';
        document.getElementById('scCues').value = (sc?.cues || []).join(' ');
        document.getElementById('scSummary').value = sc?.summary || '';
        document.getElementById('scHint').value = sc?.response_hint || '';
        document.getElementById('scPriv').value = sc?.privacy || 'normal';
        const quotes = (sc?.quotes || []).map((q) => `· [${q.speaker || q.role}] ${q.text}`).join('\n');
        document.getElementById('scDetailPre').textContent = `${sc?.formatted || ''}${quotes ? '\n\n【高亮原话】\n' + quotes : ''}`;
      } catch (err) { toast(err.message, true); }
    });
  });

  host.querySelectorAll('.js-sc-forget').forEach((sel) => {
    sel.addEventListener('change', async () => {
      try {
        await api.post('/api/memory/scenes/forget', { id: sel.dataset.id, level: Number(sel.value) });
        toast(`已调整情景遗忘等级为 Lv${sel.value}`);
        await renderMemory(host);
      } catch (err) { toast(err.message, true); }
    });
  });

  document.getElementById('prSaveBtn')?.addEventListener('click', async () => {
    try {
      await api.post('/api/memory/profiles', {
        ownerId: document.getElementById('prOwner').value.trim(),
        persona: document.getElementById('prPersona').value.trim(),
        detail: document.getElementById('prDetail').value.trim(),
      });
      toast('人物侧写已保存');
      await renderMemory(host);
    } catch (err) { toast(err.message, true); }
  });

  document.getElementById('npNewBtn')?.addEventListener('click', () => {
    document.getElementById('npId').value = '';
    document.getElementById('npTitle').value = '';
    document.getElementById('npText').value = '';
  });

  document.getElementById('npSave')?.addEventListener('click', async () => {
    try {
      await api.post('/api/notepad/save', {
        id: document.getElementById('npId').value.trim() || undefined,
        title: document.getElementById('npTitle').value,
        text: document.getElementById('npText').value,
      });
      toast('记事本已保存');
      await renderMemory(host);
    } catch (err) { toast(err.message, true); }
  });

  host.querySelectorAll('.js-np-read').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        const r = await api.get(`/api/notepad/read?id=${encodeURIComponent(btn.dataset.id)}`);
        document.getElementById('npId').value = r.note?.id || '';
        document.getElementById('npTitle').value = r.note?.title || '';
        document.getElementById('npText').value = r.note?.text || '';
        toast(`已加载记事：${r.note?.title || ''}`);
      } catch (err) { toast(err.message, true); }
    });
  });

  host.querySelectorAll('.js-np-del').forEach((btn) => {
    btn.addEventListener('click', async () => {
      await api.post('/api/notepad/delete', { id: btn.dataset.id });
      toast('已删除记事');
      await renderMemory(host);
    });
  });
}

function renderTabBody({ activeTab: tab, regions, jobs, facts, topics, pages, scenes, profiles, fragments, notes }) {
  if (tab === 'regions') {
    return `
      <div class="grid-2">
        <div>
          <h4 style="margin-bottom:8px">五大记忆分区</h4>
          <div class="list">
            ${regions.map((r) => `
              <div class="list-item">
                <span><b>${esc(r.name)}</b> <small class="muted">(${esc(r.code)})</small><br><small class="muted">主体 ${esc(r.subjects)} · 记忆页 ${esc(r.pages)} · 见闻 ${esc(r.notes)}</small></span>
                <span class="tag">${esc(r.topics)} 话题</span>
              </div>`).join('') || '<p class="muted">暂无分区统计</p>'}
          </div>
        </div>
        <div>
          <h4 style="margin-bottom:8px">后台认知整理台账</h4>
          <div class="list">
            ${jobs.map((j) => `
              <div class="list-item">
                <span><b>${esc(j.name)}</b> <small class="muted">${j.day ? esc(j.day) : '尚未运行'}${j.lastRunAt ? ' · ' + fmtTime(j.lastRunAt) : ''}</small>${j.error ? `<br><small style="color:var(--warn)">${esc(j.error)}</small>` : ''}</span>
                <span class="tag">${esc(j.state || 'idle')}</span>
              </div>`).join('')}
          </div>
        </div>
      </div>
    `;
  }

  if (tab === 'facts') {
    return `
      <div class="row" style="margin-bottom:10px">
        <input id="fOwner" placeholder="ownerId（如主人QQ/self）" value="self" style="max-width:140px">
        <input id="fLabel" placeholder="标签（如 生日）" style="max-width:110px">
        <input id="fText" placeholder="事实内容（120字内）">
        <select id="fPriv" style="width:auto">
          <option value="normal">公开可用</option>
          <option value="private">仅本人</option>
          <option value="secret">绝密</option>
        </select>
        <button id="fAdd" class="btn sm" style="flex-shrink:0">添加</button>
      </div>
      <div class="list">
        ${facts.slice(0, 30).map((f) => `
          <div class="list-item">
            <span>
              <b>[${esc(f.label)}]</b> ${esc(f.text)}
              ${Number(f.claimRevision) > 1 ? `<span class="tag">v${esc(f.claimRevision)}</span>` : ''}
              ${f.claimStatus && f.claimStatus !== 'active' ? `<span class="tag">${esc(f.claimStatus)}</span>` : ''}
              <br><small class="muted">${esc(f.ownerId)} · ${esc(f.privacy)}</small>
            </span>
            <div class="row" style="gap:6px;flex-shrink:0">
              <button class="btn ghost sm js-fact-history" data-id="${esc(f.id)}">历史</button>
              <button class="btn danger sm js-fact-del" data-id="${esc(f.id)}">删除</button>
            </div>
          </div>`).join('') || '<p class="muted">暂无事实记录</p>'}
      </div>
      <div id="factClaimHistory"></div>
    `;
  }

  if (tab === 'topics') {
    return `
      <div class="row" style="margin-bottom:10px">
        <select id="tRegionFilter" style="width:auto">
          <option value="">全部分区</option>
          ${regions.map((r) => `<option value="${esc(r.code)}">${esc(r.name)}</option>`).join('')}
        </select>
        <input id="tSearch" placeholder="搜索话题关键词…">
        <button id="tSearchBtn" class="btn ghost sm" style="flex-shrink:0">筛选 / 搜索</button>
      </div>
      <div class="grid-2">
        <div id="topicList" class="list">
          ${topics.slice(0, 24).map((t) => `
            <div class="list-item">
              <span><b>${esc(t.title)}</b><br><small class="muted">${esc(t.day_key)} · ${esc(t.tier)} · ${esc(t.msg_count)} 条${t.region_id ? ' · ' + esc(t.region_id) : ''}</small></span>
              <div class="row">
                <button class="btn ghost sm js-topic-view" data-id="${esc(t.id)}">原文</button>
                <button class="btn ghost sm js-topic-rename" data-id="${esc(t.id)}" data-title="${esc(t.title)}">改标题</button>
                ${t.tier !== 'important' ? `<button class="btn ghost sm js-topic-promote" data-id="${esc(t.id)}">晋升</button>` : '<span class="tag static">important</span>'}
              </div>
            </div>`).join('') || '<p class="muted">暂无话题记录</p>'}
        </div>
        <pre id="topicDetailPre" class="preview" style="max-height:380px">点击左侧「原文」查看完整话题内容…</pre>
      </div>
    `;
  }

  if (tab === 'pages') {
    return `
      <div class="grid-2">
        <div>
          <div class="row" style="margin-bottom:8px">
            <input id="pgOwner" placeholder="归属 ownerId（留空默认主人）" style="max-width:170px">
            <input id="pgTitle" placeholder="记忆页标题">
            <select id="pgPriv" style="width:auto">
              <option value="private">private</option>
              <option value="normal">normal</option>
              <option value="secret">secret</option>
            </select>
          </div>
          <textarea id="pgBody" rows="4" placeholder="主体记忆页正文（同标题将自动递增版本并留档历史）" style="margin-bottom:8px"></textarea>
          <button id="pgSaveBtn" class="btn sm" style="margin-bottom:12px">保存 / 更新主体页</button>
          <pre id="pgDetailPre" class="preview" style="max-height:220px">点击右侧「查看」加载主体页详情与来源…</pre>
        </div>
        <div class="list">
          ${pages.map((p) => `
            <div class="list-item">
              <span><b>${esc(p.title)}</b> <small class="muted">v${esc(p.version)} · ${esc(p.privacy)} · ${esc(p.region_id)}</small><br><small class="muted">${esc(String(p.body || '').slice(0, 120))}</small></span>
              <button class="btn ghost sm js-pg-view" data-id="${esc(p.id)}">查看编辑</button>
            </div>`).join('') || '<p class="muted">暂无主体记忆页</p>'}
        </div>
      </div>
    `;
  }

  if (tab === 'scenes') {
    return `
      <div class="grid-2">
        <div>
          <div class="row" style="margin-bottom:8px">
            <input id="scOwner" placeholder="ownerId（留空默认主人）" style="max-width:150px">
            <input id="scTitle" placeholder="情景标题">
            <select id="scKind" style="width:auto">
              <option value="episode">episode</option>
              <option value="schema">schema</option>
            </select>
            <select id="scPriv" style="width:auto">
              <option value="normal">normal</option>
              <option value="private">private</option>
              <option value="secret">secret</option>
            </select>
          </div>
          <input id="scCues" placeholder="触发线索（空格或逗号分隔）" style="margin-bottom:8px">
          <textarea id="scSummary" rows="3" placeholder="情景摘要" style="margin-bottom:8px"></textarea>
          <input id="scHint" placeholder="回应提示（可选）" style="margin-bottom:8px">
          <button id="scSaveBtn" class="btn sm" style="margin-bottom:10px">保存 / 更新情景</button>
          <pre id="scDetailPre" class="preview" style="max-height:200px">点击右侧「详情」查看情景与高亮原话…</pre>
        </div>
        <div class="list">
          ${scenes.map((s) => `
            <div class="list-item">
              <span><b>[${esc(s.kind === 'schema' ? '模式' : '情景')}] ${esc(s.title)}</b> <small class="muted">激活=${esc(Number(s.activation || 0).toFixed(2))} · ${esc(s.privacy)}</small><br><small class="muted">${esc(String(s.summary || '').slice(0, 110))}</small></span>
              <div class="row">
                <select class="js-sc-forget" data-id="${esc(s.id)}" style="width:auto;padding:4px 6px">
                  ${[0, 1, 2, 3, 4].map((lv) => `<option value="${lv}" ${Number(s.forget_level || 0) === lv ? 'selected' : ''}>Lv${lv}</option>`).join('')}
                </select>
                <button class="btn ghost sm js-sc-view" data-id="${esc(s.id)}">详情</button>
              </div>
            </div>`).join('') || '<p class="muted">暂无情景记忆</p>'}
        </div>
      </div>
    `;
  }

  if (tab === 'profiles') {
    return `
      <div class="grid-2">
        <div>
          <h4 style="margin-bottom:8px">人物侧写（手工保存立即生效）</h4>
          <div class="row" style="margin-bottom:8px">
            <input id="prOwner" placeholder="ownerId（如主人QQ）" style="max-width:150px">
            <input id="prPersona" placeholder="≤50字侧写">
          </div>
          <div class="row" style="margin-bottom:10px">
            <input id="prDetail" placeholder="补充细节（可选）">
            <button id="prSaveBtn" class="btn sm" style="flex-shrink:0">保存侧写</button>
          </div>
          <div class="list">
            ${profiles.map((p) => `
              <div class="list-item">
                <span><b>${esc(p.owner_id)}</b><br><small class="muted">${esc(p.persona || p.detail || '')}</small></span>
                <span class="tag">${esc(p.source || 'auto')}</span>
              </div>`).join('') || '<p class="muted">暂无人物侧写</p>'}
          </div>
        </div>
        <div>
          <h4 style="margin-bottom:8px">零碎收件箱</h4>
          <div class="list">
            ${fragments.map((f) => `
              <div class="list-item">
                <span>${esc(f.text)}<br><small class="muted">${esc(f.day_key)} · ${esc(f.owner_id)}</small></span>
                <span class="tag">${esc(f.status || 'inbox')}</span>
              </div>`).join('') || '<p class="muted">暂无零碎记忆</p>'}
          </div>
        </div>
      </div>
    `;
  }

  return `
    <div class="grid-2">
      <div>
        <input id="npId" type="hidden">
        <div class="field-stack"><label>标题</label><input id="npTitle" placeholder="例如：请假流程 / 服务器清单"></div>
        <div class="field-stack"><label>正文</label><textarea id="npText" rows="6" placeholder="可存长文本设定/流程模板"></textarea></div>
        <div class="row">
          <button id="npSave" class="btn sm">保存 / 更新记事</button>
          <button id="npNewBtn" class="btn ghost sm">清空新建</button>
        </div>
      </div>
      <div class="list">
        ${notes.slice(0, 14).map((n) => `
          <div class="list-item">
            <span><b>${esc(n.title)}</b><br><small class="muted">${esc(n.chars)} 字 · ${esc(n.id)}</small></span>
            <div class="row">
              <button class="btn ghost sm js-np-read" data-id="${esc(n.id)}">读取编辑</button>
              <button class="btn danger sm js-np-del" data-id="${esc(n.id)}">删除</button>
            </div>
          </div>`).join('') || '<p class="muted">记事本为空</p>'}
      </div>
    </div>
  `;
}
