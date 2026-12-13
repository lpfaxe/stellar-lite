import { api } from '../api.js';
import { esc, toast } from '../ui.js';

function num(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function pct(value) {
  return Math.round(Math.max(0, Math.min(1, num(value))) * 100) + '%';
}

function bar(value, color = 'var(--accent)') {
  return '<div style="height:6px;background:var(--border);border-radius:99px;overflow:hidden;margin-top:6px"><span style="display:block;height:100%;width:' + pct(value) + ';background:' + color + '"></span></div>';
}

function timeText(ms) {
  if (!ms) return '—';
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleString('zh-CN', { hour12: false });
}

function resultText(result) {
  if (!result) return '—';
  const target = result.target?.key || result.targetKey || '';
  return [result.action || result.reason || '—', target, result.thought || ''].filter(Boolean).join(' · ');
}

function safeJson(value) {
  try { return JSON.stringify(value, null, 2); } catch { return String(value); }
}

function listDiff(currList, prevList) {
  const c = Array.isArray(currList) ? currList : [];
  const p = Array.isArray(prevList) ? prevList : [];
  const cSet = new Set(c);
  const pSet = new Set(p);
  return {
    added: c.filter((x) => !pSet.has(x)),
    removed: p.filter((x) => !cSet.has(x)),
  };
}

export function diffReflections(curr, prev) {
  const c = curr || {};
  const p = prev || {};
  const focus = listDiff(c.recentFocus, p.recentFocus);
  const wishes = listDiff(c.wishes, p.wishes);
  const threads = listDiff(c.openThreads, p.openThreads);
  const currMood = String(c.moodTone || '');
  const prevMood = String(p.moodTone || '');
  const currStyle = String(c.styleDrift || '');
  const prevStyle = String(p.styleDrift || '');
  return {
    moodChanged: Boolean(prev && currMood !== prevMood),
    prevMood,
    currMood,
    styleChanged: Boolean(prev && currStyle !== prevStyle),
    prevStyle,
    currStyle,
    focusAdded: focus.added,
    focusRemoved: focus.removed,
    wishesAdded: wishes.added,
    wishesRemoved: wishes.removed,
    threadsAdded: threads.added,
    threadsRemoved: threads.removed,
  };
}

function sourceLabel(src) {
  if (src === 'dream') return '凌晨沉淀';
  if (src === 'manual') return '手动沉淀';
  if (src === 'rollback') return '回滚/重置';
  return '演化';
}

function hasSnapshotContent(r) {
  return Boolean(r && (r.moodTone || r.styleDrift || r.recentFocus?.length || r.openThreads?.length || r.wishes?.length));
}

function renderDiffChips(diff) {
  const chips = [];
  if (diff.moodChanged) {
    chips.push('<span class="tag" style="border-color:var(--accent);color:var(--accent)">~ 心境：' + esc(diff.prevMood || '无') + ' → ' + esc(diff.currMood || '无') + '</span>');
  }
  if (diff.styleChanged) {
    chips.push('<span class="tag" style="border-color:var(--accent);color:var(--accent)">~ 口吻：' + esc(diff.prevStyle || '默认') + ' → ' + esc(diff.currStyle || '默认') + '</span>');
  }
  for (const x of diff.focusAdded) chips.push('<span class="tag" style="background:rgba(34,197,94,0.12);border-color:rgba(34,197,94,0.4)">+ 关注：' + esc(x) + '</span>');
  for (const x of diff.wishesAdded) chips.push('<span class="tag" style="background:rgba(245,158,11,0.14);border-color:rgba(245,158,11,0.45)">+ 心愿：' + esc(x) + '</span>');
  for (const x of diff.threadsAdded) chips.push('<span class="tag" style="background:rgba(34,197,94,0.12);border-color:rgba(34,197,94,0.4)">+ 念头：' + esc(x) + '</span>');
  for (const x of diff.focusRemoved) chips.push('<span class="tag muted" style="opacity:0.7">- 淡出：' + esc(x) + '</span>');
  for (const x of diff.wishesRemoved) chips.push('<span class="tag muted" style="opacity:0.7">- 移出心愿：' + esc(x) + '</span>');
  for (const x of diff.threadsRemoved) chips.push('<span class="tag muted" style="opacity:0.7">- 放下念头：' + esc(x) + '</span>');
  return chips.length ? '<div class="row" style="flex-wrap:wrap;gap:6px;margin-top:6px">' + chips.join('') + '</div>' : '';
}

export async function renderMind(host, { refreshStatusBar }) {
  let mind;
  let auto;
  try {
    [mind, auto] = await Promise.all([
      api.get('/api/brain/mind'),
      api.get('/api/brain/autonomy'),
    ]);
  } catch (err) {
    host.innerHTML = '<section class="card"><div class="card-head"><h3>心智层加载失败</h3></div><p class="muted">' + esc(err.message || String(err)) + '</p><button id="mindRetry" class="btn sm">重试</button></section>';
    document.getElementById('mindRetry')?.addEventListener('click', () => renderMind(host, { refreshStatusBar }));
    return;
  }

  const cfg = auto.config || {};
  const store = auto.store || {};
  const affect = mind.affect || {};
  const self = mind.self || {};
  const schemas = Array.isArray(mind.schemas) ? mind.schemas : [];
  const habits = Array.isArray(mind.habits) ? mind.habits : [];
  const intentions = Array.isArray(mind.intentions) ? mind.intentions : [];
  const appraisals = Array.isArray(mind.appraisals) ? mind.appraisals : [];
  const reflection = mind.reflection || null;
  const reflectionHistory = Array.isArray(mind.reflectionHistory) ? mind.reflectionHistory : [];
  const history = Array.isArray(store.history) ? store.history.slice(-12).reverse() : [];
  const quiet = Array.isArray(cfg.quietHours) ? cfg.quietHours : ['23:30', '08:30'];
  const total = num(store.total);
  const maxTotal = num(cfg.maxTotalPerDay, 5);
  const wishes = Array.isArray(reflection?.wishes) ? reflection.wishes : [];
  const focusList = Array.isArray(reflection?.recentFocus) ? reflection.recentFocus : [];
  const threadList = Array.isArray(reflection?.openThreads) ? reflection.openThreads : [];

  const timelineItems = reflectionHistory.map((item, idx) => {
    const prev = idx > 0 ? reflectionHistory[idx - 1] : null;
    const diff = diffReflections(item, prev);
    const canRollback = hasSnapshotContent(item);
    return (
      '<div class="list-item" style="align-items:flex-start;gap:12px">' +
        '<div style="flex:1;min-width:0">' +
          '<div class="row" style="gap:6px;flex-wrap:wrap">' +
            '<span class="tag">' + esc(sourceLabel(item.source)) + '</span>' +
            '<b>' + esc(item.day || '—') + '</b>' +
            '<small class="muted">' + esc(timeText(item.at)) + '</small>' +
          '</div>' +
          '<p style="margin:6px 0 0">' + esc(item.deltaNote || item.moodTone || '状态更新') + '</p>' +
          (item.styleDrift ? '<small class="muted">口吻微调：' + esc(item.styleDrift) + '</small>' : '') +
          renderDiffChips(diff) +
        '</div>' +
        (canRollback ? '<button class="btn ghost sm" data-rb-id="' + esc(item.id) + '">回滚到此版</button>' : '') +
      '</div>'
    );
  }).reverse().join('');

  host.innerHTML = '' +
    '<section class="card" style="margin-bottom:14px">' +
      '<div class="card-head"><div><h3>心智与自主发起</h3><small class="muted">自然语言自我沉淀、风格微调、萌生心愿与自主节奏，都在这里可视化追踪。</small></div><div class="row"><span class="tag">' + (cfg.enabled ? '自主开' : '自主关') + '</span><span class="tag">' + (cfg.dryRun ? 'dry-run' : '真实发起') + '</span><button id="mindRefresh" class="btn ghost sm">刷新</button></div></div>' +
      '<div class="grid-4">' +
        '<div class="stat-tile"><small>当前心境</small><b>' + esc(reflection?.moodTone || mind.affectLabel || '—') + '</b><span class="muted">' + (reflection?.day ? '沉淀日 ' + esc(reflection.day) : 'mood ' + num(affect.mood).toFixed(2) + ' · arousal ' + num(affect.arousal).toFixed(2)) + '</span></div>' +
        '<div class="stat-tile"><small>演化快照 / 小心愿</small><b>' + reflectionHistory.length + ' / ' + wishes.length + '</b><span class="muted">关注 ' + focusList.length + ' 项 · 念头 ' + threadList.length + ' 条</span></div>' +
        '<div class="stat-tile"><small>今日主动</small><b>' + total + ' / ' + maxTotal + '</b><span class="muted">最近 ' + esc(resultText(auto.lastResult)) + '</span></div>' +
        '<div class="stat-tile"><small>冷却 / 静默</small><b>' + esc(String(cfg.minGapMinutes ?? 120)) + ' 分钟</b><span class="muted">' + esc(quiet[0] || '') + '–' + esc(quiet[1] || '') + '</span></div>' +
      '</div>' +
    '</section>' +
    '<section class="card" style="margin-bottom:14px">' +
      '<div class="card-head">' +
        '<div><h3>自然语言心智沉淀（当前生效）</h3><small class="muted">每天做梦整理后自动微调，绝不改写静态核心人设卡；可随时手动触发或一键清空回到初始底色。</small></div>' +
        '<div class="row"><button id="mindReflectNow" class="btn sm">立即沉淀一次</button><button id="mindResetDyn" class="btn ghost sm">清空动态层</button></div>' +
      '</div>' +
      (hasSnapshotContent(reflection)
        ? '<div class="grid-2" style="gap:12px">' +
            '<div>' +
              '<div style="border-left:3px solid var(--accent);padding:6px 10px;background:rgba(125,125,125,0.06);border-radius:4px;margin-bottom:10px">' +
                '<small class="muted">近期心境</small><div style="margin-top:2px"><b>' + esc(reflection.moodTone || '—') + '</b></div>' +
                '<small class="muted" style="display:block;margin-top:8px">说话与性格微调</small><div style="margin-top:2px">' + esc(reflection.styleDrift || '（保持默认清冷松弛口吻）') + '</div>' +
              '</div>' +
              '<small class="muted">最近在琢磨</small>' +
              '<div class="row" style="flex-wrap:wrap;gap:6px;margin:6px 0 10px">' + (focusList.length ? focusList.map((f) => '<span class="tag">' + esc(f) + '</span>').join('') : '<span class="muted">暂无</span>') + '</div>' +
              (reflection.deltaNote ? '<p class="muted" style="margin:0">本次变化：' + esc(reflection.deltaNote) + '</p>' : '') +
            '</div>' +
            '<div>' +
              '<small class="muted">未完小念头（空白时间优先续接）</small>' +
              '<div class="list" style="margin:6px 0 10px">' + (threadList.length ? threadList.map((t) => '<div class="list-item"><span>' + esc(t) + '</span></div>').join('') : '<p class="muted">暂时没有挂念的事</p>') + '</div>' +
              '<small class="muted">萌生的小心愿（想装的功能 / 插件想法）</small>' +
              '<div class="list" style="margin-top:6px">' + (wishes.length ? wishes.map((w) => '<div class="list-item" style="border-left:3px solid #f59e0b;padding-left:8px"><span>' + esc(w) + '</span></div>').join('') : '<p class="muted">暂未萌生特别想装的新功能</p>') + '</div>' +
            '</div>' +
          '</div>'
        : '<p class="muted">还没有生成自然语言沉淀（当前回退显示基础情绪与叙事）。可以点右上角「立即沉淀一次」试看效果。</p>') +
      '<details style="margin-top:10px"><summary class="muted" style="cursor:pointer">查看实际注入提示词预览（私聊/空白时间 vs 群聊隐私脱敏）</summary>' +
        '<div class="grid-2" style="margin-top:8px">' +
          '<div><small class="muted">主人私聊 / 空白时间注入</small><pre class="preview" style="margin-top:4px">' + esc(mind.promptPreviewOwner || '（空）') + '</pre></div>' +
          '<div><small class="muted">群聊注入（已屏蔽关注/念头/心愿/反刍）</small><pre class="preview" style="margin-top:4px">' + esc(mind.promptPreviewGroup || '（空）') + '</pre></div>' +
        '</div>' +
      '</details>' +
    '</section>' +
    '<section class="card" style="margin-bottom:14px">' +
      '<div class="card-head"><div><h3>演化时间线 & 变化对比</h3><small class="muted">最近 ' + reflectionHistory.length + ' 次沉淀轨迹，可直接看到每一步新增、淡出或口吻偏移，支持回滚。</small></div></div>' +
      '<div class="list">' + (timelineItems || '<p class="muted">还没有演化轨迹，沉淀一次后这里会出现记录。</p>') + '</div>' +
    '</section>' +
    '<section class="grid-2">' +
      '<div class="card"><div class="card-head"><h3>自我叙事</h3><span class="muted">稳定底色 + 可变承诺</span></div>' +
        '<p>' + esc(self.narrative || '（尚无自我叙事）') + '</p>' +
        '<div class="list">' + ((self.commitments || []).length ? (self.commitments || []).map((c) => '<div class="list-item"><span>' + esc(c) + '</span></div>').join('') : '<p class="muted">还没有形成明确承诺</p>') + '</div>' +
      '</div>' +
      '<div class="card"><div class="card-head"><h3>最近反刍</h3><span class="muted">来自近期记忆主题</span></div>' +
        '<p>' + esc(mind.lastRumination || '（还没有反刍记录）') + '</p>' +
        '<p class="muted">最近 appraisal：' + (appraisals.length ? appraisals.slice(-3).map((a) => esc(a.emotion || 'calm') + ' / ' + esc(String(a.text || '').slice(0, 40))).join('；') : '—') + '</p>' +
      '</div>' +
    '</section>' +
    '<section class="grid-2">' +
      '<div class="card"><div class="card-head"><h3>自主发起控制</h3><span class="muted">保存后立即生效，无需重启</span></div>' +
        '<div class="grid-2">' +
          '<div class="field-stack"><label>模式</label><select id="mindMode"><option value="free"' + (cfg.mode !== 'contact' ? ' selected' : '') + '>自由活动（工具自己选）</option><option value="contact"' + (cfg.mode === 'contact' ? ' selected' : '') + '>联系人模式</option></select></div>' +
          '<div class="field-stack"><label>启用自主发起</label><select id="mindEnabled"><option value="false"' + (!cfg.enabled ? ' selected' : '') + '>关闭</option><option value="true"' + (cfg.enabled ? ' selected' : '') + '>开启</option></select></div>' +
          '<div class="field-stack"><label>运行方式</label><select id="mindDryRun"><option value="true"' + (cfg.dryRun ? ' selected' : '') + '>dry-run（只记录）</option><option value="false"' + (!cfg.dryRun ? ' selected' : '') + '>真实发起</option></select></div>' +
          '<div class="field-stack"><label>每人每天上限</label><input id="mindPerPerson" type="number" min="1" max="50" value="' + esc(String(cfg.maxPerPersonPerDay ?? 5)) + '"></div>' +
          '<div class="field-stack"><label>全局每天上限</label><input id="mindTotal" type="number" min="1" max="50" value="' + esc(String(cfg.maxTotalPerDay ?? 5)) + '"></div>' +
          '<div class="field-stack"><label>空闲分钟</label><input id="mindIdle" type="number" min="0" max="1440" value="' + esc(String(cfg.idleMinutes ?? 90)) + '"></div>' +
          '<div class="field-stack"><label>冷却分钟</label><input id="mindGap" type="number" min="0" max="1440" value="' + esc(String(cfg.minGapMinutes ?? 120)) + '"></div>' +
          '<div class="field-stack"><label>静默开始</label><input id="mindQuietStart" value="' + esc(quiet[0] || '23:30') + '" placeholder="23:30"></div>' +
          '<div class="field-stack"><label>静默结束</label><input id="mindQuietEnd" value="' + esc(quiet[1] || '08:30') + '" placeholder="08:30"></div>' +
        '</div>' +
        '<div class="row" style="margin-top:10px"><button id="mindSave" class="btn sm">保存配置</button><button id="mindDryRunBtn" class="btn ghost sm">手动 dry-run</button></div>' +
        '<pre id="mindRunOut" class="preview">点“手动 dry-run”看一次决策，不会发 QQ。</pre>' +
      '</div>' +
      '<div class="card"><div class="card-head"><h3>反馈测试</h3><span class="muted">夸奖 / 斥责会更新 mood 与承诺</span></div>' +
        '<div class="field-stack"><label>类型</label><select id="mindFbKind"><option value="reprimand">斥责</option><option value="praise">夸奖</option><option value="ignore">忽略</option></select></div>' +
        '<div class="field-stack"><label>原话</label><input id="mindFbText" placeholder="例如：别学猫娘说话"></div>' +
        '<div class="field-stack"><label>行为标识（可选）</label><input id="mindFbBehavior" placeholder="catgirl_speech"></div>' +
        '<button id="mindFbSubmit" class="btn sm">提交反馈</button>' +
        '<pre id="mindFbOut" class="preview">提交后会显示新的 mood / 承诺 / 习惯。</pre>' +
      '</div>' +
    '</section>' +
    '<section class="grid-2">' +
      '<div class="card"><div class="card-head"><h3>Schema / 偏好</h3><span class="muted">重复出现会增强，冲突会降低</span></div><div class="list">' +
        (schemas.length ? schemas.map((s) => '<div class="list-item"><span><b>' + esc(s.label) + '</b><br><small class="muted">valence ' + num(s.valence).toFixed(2) + ' · evidence ' + esc(String(s.evidence || 0)) + '</small></span><span class="tag">' + pct(s.strength) + '</span></div>' + bar(s.strength)).join('') : '<p class="muted">还没有形成 schema</p>') +
      '</div></div>' +
      '<div class="card"><div class="card-head"><h3>习惯</h3><span class="muted">强度越高越容易重复，抑制越高越不容易做</span></div><div class="list">' +
        (habits.length ? habits.map((h) => '<div class="list-item"><span><b>' + esc(h.behavior) + '</b><br><small class="muted">strength ' + num(h.strength).toFixed(2) + ' · inhibition ' + num(h.inhibition).toFixed(2) + '</small></span><span class="tag">p=' + pct(h.probability) + '</span></div>' + bar(h.probability, 'var(--warn)')).join('') : '<p class="muted">还没有习惯记录</p>') +
      '</div></div>' +
    '</section>' +
    '<section class="grid-2">' +
      '<div class="card"><div class="card-head"><h3>未完成意图</h3><span class="muted">自主发起会优先看这里</span></div><div class="list">' +
        (intentions.length ? intentions.map((it) => '<div class="list-item"><span><b>' + esc(it.goal) + '</b><br><small class="muted">' + esc(it.need || '') + ' · priority ' + num(it.priority).toFixed(2) + '</small></span><span class="tag">' + esc(it.status || 'open') + '</span></div>').join('') : '<p class="muted">暂无未完成意图</p>') +
      '</div></div>' +
      '<div class="card"><div class="card-head"><h3>最近 appraisal</h3><span class="muted">情绪不是标签，是评价结果</span></div><div class="list">' +
        (appraisals.length ? appraisals.slice(-8).reverse().map((a) => '<div class="list-item"><span><b>' + esc(a.emotion || 'calm') + '</b><br><small class="muted">' + timeText(a.at) + ' · valence ' + num(a.valence).toFixed(2) + '</small></span><span class="tag">' + esc(String(a.text || '').slice(0, 28)) + '</span></div>').join('') : '<p class="muted">暂无 appraisal</p>') +
      '</div></div>' +
    '</section>' +
    '<section class="card"><div class="card-head"><h3>自主发起历史</h3><span class="muted">dry-run 也会记录，真实发起才占配额</span></div><div class="list">' +
      (history.length ? history.map((h) => '<div class="list-item"><span><b>' + esc(h.status || '—') + '</b> ' + esc(h.targetKey || '') + '<br><small class="muted">' + timeText(h.at) + ' · ' + esc(h.thought || h.reason || '') + '</small></span><span class="tag">' + esc(h.intent || '') + '</span></div>').join('') : '<p class="muted">还没有自主记录</p>') +
    '</div></section>';

  document.getElementById('mindRefresh')?.addEventListener('click', () => renderMind(host, { refreshStatusBar }));
  document.getElementById('mindReflectNow')?.addEventListener('click', async () => {
    const btn = document.getElementById('mindReflectNow');
    if (btn) { btn.disabled = true; btn.textContent = '沉淀中…'; }
    try {
      await api.post('/api/brain/mind/reflect', {});
      toast('已完成一次自然语言自我沉淀');
      await renderMind(host, { refreshStatusBar });
    } catch (err) {
      toast(err.message, true);
      if (btn) { btn.disabled = false; btn.textContent = '立即沉淀一次'; }
    }
  });
  document.getElementById('mindResetDyn')?.addEventListener('click', async () => {
    if (!window.confirm('确认清空动态演化层，回归核心底色吗？历史轨迹仍会保留在时间线中。')) return;
    try {
      await api.post('/api/brain/mind/rollback', { id: '__reset__' });
      toast('动态演化层已清空，回归核心底色');
      await renderMind(host, { refreshStatusBar });
    } catch (err) { toast(err.message, true); }
  });
  for (const btn of host.querySelectorAll('[data-rb-id]')) {
    btn.addEventListener('click', async () => {
      const id = btn.getAttribute('data-rb-id');
      if (!id) return;
      try {
        await api.post('/api/brain/mind/rollback', { id });
        toast('已回滚到该演化快照');
        await renderMind(host, { refreshStatusBar });
      } catch (err) { toast(err.message, true); }
    });
  }
  document.getElementById('mindSave')?.addEventListener('click', async () => {
    const patch = {
      enabled: document.getElementById('mindEnabled').value === 'true',
      mode: document.getElementById('mindMode').value,
      dryRun: document.getElementById('mindDryRun').value === 'true',
      maxPerPersonPerDay: num(document.getElementById('mindPerPerson').value, 5),
      maxTotalPerDay: num(document.getElementById('mindTotal').value, 5),
      idleMinutes: num(document.getElementById('mindIdle').value, 90),
      minGapMinutes: num(document.getElementById('mindGap').value, 120),
      quietHours: [document.getElementById('mindQuietStart').value.trim(), document.getElementById('mindQuietEnd').value.trim()],
    };
    try {
      await api.post('/api/brain/autonomy', patch);
      toast('自主发起配置已保存');
      await refreshStatusBar();
      await renderMind(host, { refreshStatusBar });
    } catch (err) { toast(err.message, true); }
  });
  document.getElementById('mindDryRunBtn')?.addEventListener('click', async () => {
    const out = document.getElementById('mindRunOut');
    out.textContent = '正在让她想一次…';
    try {
      const result = await api.post('/api/brain/autonomy/run', { dryRun: true });
      out.textContent = safeJson(result);
      toast(result.action === 'no_action' ? '这次她不想说话' : '已生成一次 dry-run');
      await refreshStatusBar();
    } catch (err) {
      out.textContent = '执行失败：' + err.message;
      toast(err.message, true);
    }
  });
  document.getElementById('mindFbSubmit')?.addEventListener('click', async () => {
    const out = document.getElementById('mindFbOut');
    out.textContent = '提交中…';
    try {
      const result = await api.post('/api/brain/mind/feedback', {
        kind: document.getElementById('mindFbKind').value,
        text: document.getElementById('mindFbText').value.trim(),
        behavior: document.getElementById('mindFbBehavior').value.trim(),
      });
      out.textContent = safeJson(result.status || result);
      toast('反馈已写入心智状态');
    } catch (err) {
      out.textContent = '提交失败：' + err.message;
      toast(err.message, true);
    }
  });
}
