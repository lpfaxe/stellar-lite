import { esc } from '../ui.js';

// E-stage optional v2 read/write contract lives here so backend field names can be adjusted in one place.
// GET /api/life (optional): drives[], lastSelection|selectionAudit, interests[].timeline|updates, evidenceRefs, works.
// POST /api/life: pause = existing {action:'interest',id,status:'paused'}; restore = existing undoMotivation when possible;
// new actions expected: {action:'restorePreference',projectId?} and {action:'notRecommend',projectId}. No optimistic writes.
export const LIFE_V2_ACTION_URL = '/api/life';
export const DRIVE_DEFS = Object.freeze([
  { key: 'curiosity', label: '好奇', baseline: 50, halfLifeHours: 12, aliases: ['好奇', '好奇心'] },
  { key: 'exploration', label: '探索', baseline: 50, halfLifeHours: 18, aliases: ['探索', '探索欲'] },
  { key: 'knowledge', label: '求知', baseline: 50, halfLifeHours: 48, aliases: ['求知', '求知欲', 'inquiry'] },
  { key: 'creation', label: '创作', baseline: 50, halfLifeHours: 36, aliases: ['创作', '创作欲', 'creativity'] },
  { key: 'expression', label: '表达', baseline: 50, halfLifeHours: 12, aliases: ['表达', '表达欲'] },
  { key: 'completion', label: '完成', baseline: 50, halfLifeHours: 24, aliases: ['完成', '完成欲'] },
  { key: 'organization', label: '整理', baseline: 50, halfLifeHours: 24, aliases: ['整理', '整理欲', 'organisation', 'order'] },
  { key: 'social', label: '社交', baseline: 20, halfLifeHours: 4, aliases: ['社交', '交流意愿', '交流', 'sociality'] },
]);
export const DRIVE_KEYS = Object.freeze(DRIVE_DEFS.map((d) => d.key));
const DRIVE_BY_KEY = Object.fromEntries(DRIVE_DEFS.map((d) => [d.key, d]));

function num(value) {
  if (value === null || value === undefined || value === '' || typeof value === 'boolean' || typeof value === 'object') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}
function cleanText(value, max = 120) {
  if (value === null || value === undefined || typeof value === 'object') return '';
  return String(value).replace(/\s+/g, ' ').trim().slice(0, max);
}
function toMs(value) {
  if (value === null || value === undefined || value === '') return 0;
  const n = Number(value);
  if (Number.isFinite(n)) { if (n <= 0) return 0; return n < 1e11 ? Math.round(n * 1000) : Math.round(n); }
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}
export function formatStamp(value) {
  const ms = toMs(value);
  if (!ms) return '—';
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
}
function normalizeDriveKey(value) {
  const raw = cleanText(value, 40).toLowerCase();
  if (!raw) return '';
  const hit = DRIVE_DEFS.find((d) => d.key === raw || d.aliases.some((a) => a.toLowerCase() === raw) || d.label === raw);
  return hit ? hit.key : '';
}
function positive(value) { const n = num(value); return n !== null && n > 0 ? n : null; }
function normalizeEvents(raw) {
  let arr = raw;
  if (arr && !Array.isArray(arr) && typeof arr === 'object') arr = ('delta' in arr || 'amount' in arr || 'reason' in arr || 'reasonLabel' in arr) ? [arr] : Object.values(arr);
  if (!Array.isArray(arr)) arr = [];
  const out = [];
  for (const item of arr) {
    if (out.length >= 4) break;
    if (item === null || item === undefined) continue;
    if (typeof item === 'number') { if (Number.isFinite(item)) out.push({ delta: item, reason: '', at: 0 }); continue; }
    if (typeof item !== 'object') continue;
    const delta = num(item.delta ?? item.amount ?? item.points ?? item.change);
    const reason = cleanText(item.reasonLabel ?? item.label ?? item.reason ?? item.kind ?? item.type ?? item.code ?? item.source, 64);
    if (delta === null && !reason) continue;
    out.push({ delta, reason, at: toMs(item.at ?? item.updatedAt ?? item.createdAt ?? item.ts) });
  }
  return out;
}
export function normalizeDrives(raw) {
  let src = raw;
  if (src && !Array.isArray(src) && typeof src === 'object') {
    if (Array.isArray(src.dimensions)) src = src.dimensions;
    else if (Array.isArray(src.drives)) src = src.drives;
    else if (Array.isArray(src.states)) src = src.states;
    else if (Array.isArray(src.items)) src = src.items;
  }
  const found = new Map();
  if (Array.isArray(src)) {
    for (const item of src) {
      if (!item || typeof item !== 'object') continue;
      const key = normalizeDriveKey(item.key ?? item.id ?? item.dimension ?? item.name ?? item.label ?? item.code);
      if (key && !found.has(key)) found.set(key, item);
    }
  } else if (src && typeof src === 'object') {
    for (const [key, value] of Object.entries(src)) {
      const k = normalizeDriveKey(key); if (!k) continue;
      if (value && typeof value === 'object' && !Array.isArray(value)) found.set(k, value);
      else if (num(value) !== null) found.set(k, { value });
    }
  }
  return DRIVE_DEFS.map((def) => {
    const item = found.get(def.key) || {};
    const value = num(item.value ?? item.current ?? item.score ?? item.v);
    const baseline = num(item.baseline ?? item.base ?? item.b ?? item.baselineValue) ?? def.baseline;
    const hoursRaw = positive(item.halfLifeHours ?? item.halfLifeH ?? item.halfLife ?? item.decayHours);
    const msRaw = positive(item.halfLifeMs);
    const halfLifeHours = hoursRaw ?? (msRaw !== null ? Math.round((msRaw / 3600000) * 100) / 100 : def.halfLifeHours);
    const ruleVersion = cleanText(item.ruleVersion ?? item.rulesVersion ?? item.version, 24);
    const lastDelta = num(item.lastDelta ?? item.lastEventDelta ?? item.delta ?? item.lastChange?.delta ?? item.lastEvent?.delta);
    const events = normalizeEvents(item.events ?? item.recentEvents ?? item.changes ?? item.history);
    return { key: def.key, label: def.label, value, baseline, halfLifeHours, ruleVersion, lastDelta, events, updatedAt: toMs(item.updatedAt ?? item.updated_at ?? item.at ?? item.updated), present: value !== null };
  });
}
function signed(value, digits = 4) {
  const n = num(value); if (n === null) return '—';
  return (n > 0 ? '+' : '') + n.toFixed(digits);
}
function scoreText(value) { const n = num(value); return n === null ? '—' : n.toFixed(4); }
function fmtNum(value) { const n = num(value); return n === null ? '—' : String(n); }

export function renderDrivesSection(raw, options = {}) {
  const items = normalizeDrives(raw); const any = items.some((d) => d.present);
  const cards = items.map((d) => {
    const value = d.present ? Math.max(0, Math.min(100, Math.round(d.value))) : null;
    const width = value === null ? 0 : value;
    let change = '';
    if (!d.present) change = '<span class="muted">尚无该维状态，等待后端 drives</span>';
    else if (d.events.length) change = '<ul class="life-drive-events">' + d.events.map((e) => '<li><b>' + (e.delta === null ? '' : esc(signed(e.delta, 2))) + '</b>' + (e.reason ? ' ' + esc(e.reason) : '') + (e.at ? ' <time>' + esc(formatStamp(e.at)) + '</time>' : '') + '</li>').join('') + '</ul>';
    else if (d.lastDelta !== null) change = '<span class="life-drive-change">最近变化 ' + esc(signed(d.lastDelta, 2)) + '</span>';
    else { const diff = d.value - d.baseline; change = '<span class="life-drive-change">' + (Math.abs(diff) >= 0.5 ? '当前较基线 ' + esc(signed(diff, 1)) : '暂无近期变化记录') + '</span>'; }
    const meta = '<div class="life-drive-meta"><span>基线 ' + esc(fmtNum(Math.round(d.baseline))) + '</span><span>半衰期 ' + esc(fmtNum(d.halfLifeHours)) + ' 小时</span><span>更新于 ' + (d.present ? esc(formatStamp(d.updatedAt)) : '—') + '</span>' + (d.present && d.ruleVersion ? '<span>规则 ' + esc(/^v/i.test(d.ruleVersion) ? d.ruleVersion : 'v' + d.ruleVersion) + '</span>' : '') + '</div>';
    return '<article class="life-drive' + (d.present ? '' : ' is-missing') + '" data-drive="' + d.key + '" data-present="' + (d.present ? 'true' : 'false') + '"><div class="life-drive-top"><b>' + esc(d.label) + '</b><span class="life-drive-value">' + (value === null ? '—' : esc(String(value))) + '<small>' + (value === null ? '' : '/100') + '</small></span></div><div class="life-drive-bar" aria-hidden="true"><i style="width:' + width + '%"></i></div>' + meta + '<div class="life-drive-foot">' + change + '</div></article>';
  }).join('');
  return '<section class="card life-v2-section life-drives" data-life-section="drives" data-empty="' + (any ? 'false' : 'true') + '"><div class="life-v2-head"><div><h3>八维动机 · 此刻更想做什么</h3><p class="muted">点击上方维度可查看变化原因。没有新事件时，数值会逐渐回到各自基线。</p></div><span class="tag">' + (any ? '短期状态' : '规则占位') + '</span></div>' + (any ? '' : '<p class="muted life-v2-placeholder" data-empty-placeholder="drives">暂时无法读取动机数据。下方仅列出默认规则，尚未观测到实际变化。</p>') + '<div class="life-drive-grid">' + cards + '</div></section>';
}

const REASON_LABELS = { below_threshold: '低于阈值', budget: '预算不足', budget_exhausted: '预算不足', budget_wait: '预算等待', duplicate: '重复证据', duplicate_evidence: '重复证据', same_source: '同源重复', not_independent: '并非独立来源', cooldown: '冷却中', project_cooldown: '项目冷却', not_due: '尚未到检查时间', no_new_evidence: '没有新证据', no_second_source: '没有第二来源', insufficient_materials: '材料未齐备', missing_materials: '材料未齐备', no_drive_gain: '没有动机增量', drive_not_enough: '动机增量不足以反超', preference: '主人偏好降权', outranked: '被更高分候选超过', tie_lost: '同分但排序靠后', completed: '已经完成', paused: '已暂停', disabled: '已关闭', eliminated: '已淘汰', selected: '入选', chosen: '入选', would_run: '影子仅记录，不真正执行', waited: '等待，不派发', rested: '休息，不派发', none: '无动作', no_action: '无动作', skipped: '跳过' };
const ACTION_LABELS = { dispatched: '已派发执行', dispatch: '已派发执行', executed: '已派发执行', selected: '已选择', would_run: '影子只记录，未执行', shadow: '影子观察，未执行', waited: '等待，不派发', wait: '等待，不派发', rested: '休息，不派发', rest: '休息，不派发', none: '无动作', no_action: '无动作', skipped: '跳过', failed: '执行失败', error: '执行失败' };
const MODE_LABELS = { legacy: '旧规则排序', old: '旧规则排序', shadow: '影子对照（旧规则实际执行）', new: '新规则排序', candidate: '候选排序', active: '新规则执行' };
function labelFrom(map, value, max = 80) {
  const raw = cleanText(value, max); if (!raw) return '';
  const key = raw.toLowerCase().replace(/[\s-]+/g, '_');
  return map[key] || raw.replace(/_/g, ' ');
}

function normalizeSources(raw) {
  let arr = raw;
  if (arr && !Array.isArray(arr) && typeof arr === 'object') {
    if ('delta' in arr || 'adjustment' in arr || 'drive' in arr || 'key' in arr) arr = [arr];
    else arr = Object.entries(arr).map(([drive, value]) => value && typeof value === 'object' && !Array.isArray(value) ? { drive, ...value } : { drive, delta: value });
  }
  if (!Array.isArray(arr)) return [];
  const out = [];
  for (const item of arr) {
    if (item === null || item === undefined) continue;
    if (typeof item === 'number') { if (Number.isFinite(item)) out.push({ driveKey: '', driveLabel: '动机调整', delta: item, reason: '' }); continue; }
    if (typeof item !== 'object') continue;
    const key = normalizeDriveKey(item.drive ?? item.key ?? item.dimension ?? item.kind ?? item.source);
    const driveLabel = DRIVE_BY_KEY[key]?.label || cleanText(item.driveLabel ?? item.label ?? item.name, 24) || '动机项';
    const delta = num(item.delta ?? item.adjustment ?? item.points ?? item.change ?? item.value);
    const reason = cleanText(item.reasonLabel ?? item.reason ?? item.note ?? item.detail ?? item.explanation, 90);
    if (delta === null && !reason) continue;
    out.push({ driveKey: key, driveLabel, delta: delta ?? 0, reason });
  }
  return out.slice(0, 8);
}
function normalizeDeductions(raw) {
  let arr = raw;
  if (arr && !Array.isArray(arr) && typeof arr === 'object') {
    if ('points' in arr || 'amount' in arr || 'label' in arr || 'value' in arr || 'penalty' in arr) arr = [arr];
    else arr = Object.entries(arr).map(([label, value]) => ({ label, points: value }));
  }
  if (num(arr) !== null) arr = [{ label: '规则扣分', points: num(arr) }];
  if (!Array.isArray(arr)) return [];
  const out = [];
  for (const item of arr) {
    if (item === null || item === undefined) continue;
    if (typeof item === 'number') { if (Number.isFinite(item) && item !== 0) out.push({ label: '规则扣分', points: item }); continue; }
    if (typeof item !== 'object') continue;
    const points = num(item.points ?? item.amount ?? item.value ?? item.delta ?? item.score ?? item.penalty);
    const label = cleanText(item.label ?? item.name ?? item.reason ?? item.kind ?? item.type, 48) || '规则扣分';
    if (points === null && !cleanText(item.label ?? item.reason, 48)) continue;
    out.push({ label, points: points ?? 0 });
  }
  return out.slice(0, 8);
}
function unwrapSelection(raw) {
  let value = raw;
  if (Array.isArray(value)) value = value[value.length - 1];
  for (let i = 0; i < 3 && value && typeof value === 'object'; i++) {
    if (Array.isArray(value.rounds)) value = value.rounds[value.rounds.length - 1];
    else if (Array.isArray(value.history)) value = value.history[value.history.length - 1];
    else if (value.lastSelection && typeof value.lastSelection === 'object') value = value.lastSelection;
    else if (value.selection && typeof value.selection === 'object') value = value.selection;
    else if (value.explore && typeof value.explore === 'object') value = value.explore;
    else break;
  }
  return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
}
export function pickSelectionRaw(life = {}, summary = {}) {
  const candidates = [life?.lastSelection, life?.selectionAudit, life?.lastTick?.explore, life?.lastTick?.selection, life?.autonomy?.lastTick?.explore, summary?.lastSelection, summary?.selectionAudit, summary?.lastTick?.explore, summary?.lastTick?.selection, summary?.autonomy?.lastTick?.explore, summary?.journal?.lastSelection, summary?.journal?.lastTick?.explore];
  for (const value of candidates) { if (value !== null && value !== undefined) return unwrapSelection(value); }
  return null;
}
export function normalizeSelectionAudit(rawInput) {
  const raw = unwrapSelection(rawInput);
  if (!raw || !Object.keys(raw).length) return { hasAudit: false, at: 0, mode: '', actualAction: '', chosenProjectId: '', chosenTitle: '', baseScore: null, driveAdjustment: null, preferenceAdjustment: null, deductions: [], finalScore: null, summary: '', restorePreferenceId: '', candidates: [] };
  const chosenIdHint = cleanText(raw.chosenProjectId ?? raw.selectedProjectId ?? raw.winnerProjectId ?? raw.projectId, 120);
  let rawList = raw.candidates ?? raw.top3 ?? raw.top ?? raw.ranking ?? raw.evaluations ?? raw.explanations;
  if (!Array.isArray(rawList)) rawList = [];
  rawList = rawList.slice(0, 3);
  if (!rawList.length && (raw.projectId || raw.title || raw.finalScore !== undefined || raw.score !== undefined)) rawList = [raw];
  const candidates = [];
  for (const c of rawList) {
    if (!c || typeof c !== 'object') continue;
    const projectId = cleanText(c.projectId ?? c.project_id ?? c.id ?? c.project?.id, 120);
    const sources = normalizeSources(c.adjustmentSources ?? c.adjustmentBreakdown ?? c.sources ?? c.driveSources ?? c.deltas ?? c.driveAdjustments);
    const deductions = normalizeDeductions(c.deductions ?? c.penalties ?? c.penaltyBreakdown);
    const selected = c.selected === true || c.chosen === true || c.winner === true || Boolean(chosenIdHint && projectId === chosenIdHint);
    let driveAdjustment = num(c.driveAdjustment ?? c.driveDelta ?? c.driveBonus ?? c.motivationDelta ?? c.D);
    if (driveAdjustment === null && sources.length) driveAdjustment = sources.reduce((sum, s) => sum + (Number(s.delta) || 0), 0);
    const reasonRaw = c.eliminatedReason ?? c.eliminationReason ?? c.eliminated ?? c.rejectedReason ?? c.excludeReason ?? c.dropReason ?? c.statusReason ?? c.reason;
    const reason = typeof reasonRaw === 'boolean' ? (reasonRaw ? '已淘汰' : '') : labelFrom(REASON_LABELS, reasonRaw, 120);
    const rawAction = c.actualAction ?? c.action ?? c.decision ?? c.outcome ?? '';
    const action = labelFrom(ACTION_LABELS, rawAction, 48);
    candidates.push({ rank: candidates.length + 1, projectId, title: cleanText(c.title ?? c.projectTitle ?? c.project?.title ?? c.name, 120) || projectId || '未命名候选', baseScore: num(c.baseScore ?? c.base ?? c.rawScore ?? c.baseRuleScore ?? c.originalScore), driveAdjustment, preferenceAdjustment: num(c.preferenceAdjustment ?? c.preferenceDelta ?? c.preferenceBonus ?? c.preference?.delta), deductions, finalScore: num(c.finalScore ?? c.final ?? c.adjustedScore ?? c.scoreAfter ?? c.score), sources, selected, eliminated: c.eliminated === true || c.rejected === true || Boolean(!selected && reason && reason !== '入选'), reason, reasonKind: labelFrom(REASON_LABELS, reasonRaw, 80), action, eligible: c.eligible !== false && c.passed !== false });
  }
  let chosen = candidates.find((c) => c.selected) || null;
  if (!chosen && chosenIdHint) chosen = candidates.find((c) => c.projectId === chosenIdHint) || null;
  if (chosen) chosen.selected = true;
  const chosenProjectId = chosen?.projectId || chosenIdHint || '';
  let deductions = normalizeDeductions(raw.deductions ?? raw.penalties ?? raw.penaltyBreakdown ?? raw.deductionTotal ?? raw.deduction);
  if (!deductions.length && chosen?.deductions?.length) deductions = chosen.deductions;
  let driveAdjustment = num(raw.driveAdjustment ?? raw.driveDelta ?? raw.driveBonus ?? raw.motivationDelta ?? raw.D);
  if (driveAdjustment === null && chosen) driveAdjustment = chosen.driveAdjustment;
  const actualAction = labelFrom(ACTION_LABELS, raw.actualAction ?? raw.actual_action ?? raw.action ?? raw.actual ?? raw.dispatchedAction ?? raw.outcome ?? raw.decision ?? chosen?.action, 56) || (chosen ? '已选择' : '—');
  const mode = labelFrom(MODE_LABELS, raw.mode ?? raw.ruleMode ?? raw.rankingMode ?? raw.strategy ?? raw.engine, 60);
  return {
    hasAudit: true, at: toMs(raw.at ?? raw.createdAt ?? raw.selectedAt ?? raw.timestamp ?? raw.lastTickAt), mode, actualAction,
    chosenProjectId, chosenTitle: cleanText(raw.chosenTitle ?? raw.selectedTitle ?? raw.title ?? chosen?.title, 120) || chosen?.title || chosenProjectId,
    baseScore: num(raw.baseScore ?? raw.base ?? raw.baseRuleScore ?? chosen?.baseScore),
    driveAdjustment, preferenceAdjustment: num(raw.preferenceAdjustment ?? raw.preferenceDelta ?? chosen?.preferenceAdjustment),
    deductions, finalScore: num(raw.finalScore ?? raw.final ?? raw.score ?? chosen?.finalScore),
    summary: cleanText(raw.summaryText ?? raw.summary ?? raw.explanationSummary, 300),
    restorePreferenceId: cleanText(raw.restorePreferenceId ?? raw.preferenceUndoId ?? raw.preferenceHistoryId ?? raw.restorePreference?.undoId ?? raw.preference?.undoId ?? raw.preference?.historyId, 120),
    candidates, chosen,
  };
}

function deductionTotal(ds) { return ds.reduce((sum, d) => sum + Math.abs(Number(d.points) || 0), 0); }
function penaltyText(value) { const n = num(value); if (n === null) return '—'; const a = Math.abs(n); return a === 0 ? '0.0000' : '-' + a.toFixed(4); }

export function renderSelectionSection(selection, options = {}) {
  const sel = selection && selection.hasAudit ? selection : normalizeSelectionAudit(null);
  const empty = !sel.hasAudit;
  const candidates = empty ? [] : (Array.isArray(sel.candidates) ? sel.candidates.slice(0, 3) : []);
  const chosen = empty ? null : (candidates.find((c) => c.selected) || sel.chosen || null);
  const history = Array.isArray(options.history) ? options.history : [];
  const canRestore = Boolean(sel.restorePreferenceId || latestActivePreference(history));
  const hasProject = Boolean(sel.chosenProjectId);
  const dis = (ok) => ok ? '' : ' disabled';
  const cards = candidates.map((c) => {
    const secs = c.sources.length ? '<ul class="life-candidate-list life-candidate-sources">' + c.sources.map((s) => '<li><b>' + esc(s.driveLabel) + ' ' + esc(signed(s.delta, 4)) + '</b>' + (s.reason ? '<span>' + esc(s.reason) + '</span>' : '') + '</li>').join('') + '</ul>' : '<span class="muted life-candidate-none">无额外变化来源</span>';
    const decs = c.deductions.length ? '<ul class="life-candidate-list life-candidate-deductions">' + c.deductions.map((d) => '<li><b>' + esc(d.label) + '</b><span>' + esc(penaltyText(d.points)) + '</span></li>').join('') + '</ul>' : '<span class="muted life-candidate-none">无近期扣分</span>';
    const reasonLabel = c.selected ? '入选原因 / 状态' : '淘汰原因';
    const reasonText = c.reason || (c.selected ? '入选并参与本轮决策' : (c.eligible ? '—' : '未通过硬门禁'));
    const actionText = c.selected ? sel.actualAction : (c.action || c.reason || '—');
    return '<article class="life-candidate' + (c.selected ? ' is-selected' : ' is-eliminated') + '" data-candidate-rank="' + c.rank + '" data-project-id="' + esc(c.projectId) + '"><div class="life-candidate-head"><span class="life-candidate-rank">#' + c.rank + '</span><h4>' + esc(c.title) + '</h4>' + (c.selected ? '<span class="pill ok">本轮入选</span>' : '<span class="pill">候选</span>') + '</div>' +
      '<div class="life-candidate-scores"><div class="life-score-row" data-score="base"><small>基础分（旧规则）</small><b>' + esc(scoreText(c.baseScore)) + '</b></div><div class="life-score-row" data-score="drive"><small>动机变化源 D</small><b>' + esc(signed(c.driveAdjustment, 4)) + '</b></div><div class="life-score-row" data-score="preference"><small>偏好调整</small><b>' + esc(signed(c.preferenceAdjustment, 4)) + '</b></div><div class="life-score-row" data-score="deductions"><small>扣分</small><b>' + (c.deductions.length ? esc(penaltyText(deductionTotal(c.deductions))) : '无') + '</b></div><div class="life-score-row life-score-final" data-score="final"><small>最终分</small><b>' + esc(scoreText(c.finalScore)) + '</b></div></div>' +
      '<div class="life-candidate-detail"><small>变化来源</small>' + secs + '</div><div class="life-candidate-detail"><small>扣分项</small>' + decs + '</div><div class="life-candidate-reason"><div><small>' + reasonLabel + '</small><span>' + esc(reasonText) + '</span></div><div><small>实际动作</small><span>' + esc(actionText) + '</span></div></div></article>';
  }).join('');
  let meta = ''; let body = ''; let why = '';
  if (empty) {
    body = '<p class="muted life-v2-placeholder" data-empty-placeholder="selection">尚无候选解释记录。等后端在 /api/life 返回 lastSelection / selectionAudit，或 autonomy summary 暴露 lastTick.explore 后，这里显示每轮前三候选的基础分、动机变化、扣分、最终分、淘汰原因与实际动作；没有记录时不伪造解释。</p>';
    why = '尚无候选解释记录，暂时不能回答为什么选它。';
  } else {
    meta = '<div class="life-selection-meta"><div><small>实际动作</small><b data-selection-field="actualAction">' + esc(sel.actualAction) + '</b></div><div><small>本轮选择</small><b data-selection-field="chosen">' + esc(sel.chosenTitle || '未选择候选') + '</b></div><div><small>规则 / 模式</small><b>' + esc(sel.mode || '规则排序') + '</b></div><div><small>记录时间</small><b>' + esc(formatStamp(sel.at)) + '</b></div></div>';
    body = '<div class="life-candidate-grid">' + (cards || '<p class="muted life-v2-placeholder">本轮审计没有可展开的候选记录。</p>') + '</div>';
    if (chosen) {
      const srcText = chosen.sources.length ? '变化来源：' + chosen.sources.map((s) => s.driveLabel + ' ' + signed(s.delta, 4) + (s.reason ? '（' + s.reason + '）' : '')).join('；') + '。' : '没有额外动机变化来源。';
      const decText = chosen.deductions.length ? '扣分：' + chosen.deductions.map((d) => d.label + ' ' + penaltyText(d.points)).join('；') + '。' : '没有近期扣分。';
      why = '本轮首选「' + chosen.title + '」：旧规则基础分 ' + scoreText(chosen.baseScore) + '，动机调整 ' + signed(chosen.driveAdjustment, 4) + '，偏好调整 ' + signed(chosen.preferenceAdjustment, 4) + '，最终分 ' + scoreText(chosen.finalScore) + '。' + srcText + decText + (chosen.reason ? '状态说明：' + chosen.reason + '。' : '') + '以上数值来自后端选择审计，本页不自行改分。';
    } else { why = '本轮没有执行候选，实际动作为「' + (sel.actualAction || '—') + '」' + (sel.summary ? '。' + sel.summary : '。') + '等待、休息或影子观察都不等同于已派发。'; }
  }
  return '<section class="card life-v2-section life-selection" data-life-section="selection" data-empty="' + (empty ? 'true' : 'false') + '"><div class="life-v2-head"><div><h3>候选解释与选择审计</h3><p class="muted">按规则展示最近一轮前三候选；分数越高排序越前，不会因为某一维高就凭空生成任务或跳过门禁。</p></div><span class="tag">' + (empty ? '暂无记录' : '前三候选') + '</span></div>' + meta + (sel.summary && !empty ? '<p class="life-selection-summary">' + esc(sel.summary) + '</p>' : '') + body + '<div class="life-selection-actions" role="group" aria-label="候选解释与操作"><button type="button" class="btn sm" data-op="whyChosen" aria-controls="lifeWhyPanel" aria-expanded="false"' + dis(!empty) + '>为什么选它</button><button type="button" class="btn ghost sm" data-op="restorePreference" data-id="' + esc(sel.chosenProjectId) + '"' + dis(canRestore) + '>恢复偏好</button><button type="button" class="btn ghost sm" data-op="pauseSelection" data-id="' + esc(sel.chosenProjectId) + '"' + dis(hasProject) + '>暂停此题</button><button type="button" class="btn ghost sm" data-op="notRecommend" data-id="' + esc(sel.chosenProjectId) + '"' + dis(hasProject) + '>不再推荐</button></div><div id="lifeWhyPanel" class="life-why-panel" data-life-section="why-chosen" hidden><h4>为什么选它</h4><p>' + esc(why) + '</p></div></section>';
}

export const LIFE_V2_ACTIONS = Object.freeze(['pauseSelection', 'restorePreference', 'notRecommend']);
export function latestActivePreference(history) {
  if (!Array.isArray(history)) return null;
  for (let i = history.length - 1; i >= 0; i--) { const h = history[i]; if (h && !h.undoneAt && (h.kind === 'label' || h.kind === 'feedback')) return h; }
  return null;
}
function safeId(value) { if (typeof value !== 'string' && typeof value !== 'number') return ''; const s = String(value).trim(); return s && s.length <= 160 ? s : ''; }
export function buildLifeAction(intent, context = {}) {
  const projectId = safeId(context.projectId);
  if (intent === 'pauseSelection') return projectId ? { method: 'POST', url: LIFE_V2_ACTION_URL, body: { action: 'interest', id: projectId, status: 'paused' } } : null;
  if (intent === 'notRecommend') return projectId ? { method: 'POST', url: LIFE_V2_ACTION_URL, body: { action: 'notRecommend', projectId } } : null;
  if (intent === 'restorePreference') {
    const restoreId = safeId(context.restorePreferenceId) || safeId(latestActivePreference(context.history)?.id);
    if (restoreId) return { method: 'POST', url: LIFE_V2_ACTION_URL, body: { action: 'undoMotivation', id: restoreId } };
    const body = { action: 'restorePreference' }; if (projectId) body.projectId = projectId;
    return { method: 'POST', url: LIFE_V2_ACTION_URL, body };
  }
  return null;
}

const KIND_LABELS = { idea: '想法', progress: '进展', decision: '决定', evidence: '证据', work: '作品', artifact: '作品', timeline: '记录', pace: '节奏调整' };
export function normalizeTimeline(project = {}) {
  const src = Array.isArray(project.timeline) && project.timeline.length ? project.timeline : (Array.isArray(project.updates) ? project.updates : []);
  const out = [];
  for (const item of src) {
    if (!item || typeof item !== 'object') continue;
    const text = cleanText(item.title ?? item.summary ?? item.text ?? item.reason ?? item.note ?? item.detail, 240); if (!text) continue;
    out.push({ at: toMs(item.at ?? item.updatedAt ?? item.createdAt), kind: labelFrom(KIND_LABELS, item.kind ?? item.type ?? item.stage ?? 'timeline', 30), verified: item.verified === true, text });
  }
  return out.sort((a, b) => b.at - a.at).slice(0, 12);
}
export function normalizeEvidence(project = {}) {
  let src = project.evidenceRefs ?? project.evidence ?? project.evidenceItems ?? [];
  if (src && !Array.isArray(src) && typeof src === 'object') src = Object.values(src);
  if (!Array.isArray(src)) return [];
  const out = [];
  for (const item of src) {
    if (item === null || item === undefined) continue;
    if (typeof item === 'string' || typeof item === 'number') { const text = cleanText(item, 160); if (text) out.push({ title: text, detail: '', kind: '证据引用', at: 0, verified: false }); continue; }
    if (typeof item !== 'object') continue;
    const title = cleanText(item.title ?? item.name ?? item.label ?? item.ref ?? item.id ?? item.evidenceId, 140) || '未命名证据';
    const detail = cleanText(item.summary ?? item.description ?? item.note ?? item.snippet ?? item.detail, 220);
    out.push({ title, detail, kind: cleanText(item.kind ?? item.type, 24) || '证据引用', at: toMs(item.at ?? item.createdAt ?? item.updatedAt), verified: item.verified === true });
  }
  return out.slice(0, 10);
}
export function normalizeWorks(project = {}) {
  let src = project.works ?? project.outputs ?? project.artifacts ?? project.deliverables ?? [];
  if (src && !Array.isArray(src) && typeof src === 'object') src = Object.values(src);
  if (!Array.isArray(src)) return [];
  const out = [];
  for (const item of src) {
    if (item === null || item === undefined) continue;
    if (typeof item === 'string' || typeof item === 'number') { const text = cleanText(item, 140); if (text) out.push({ title: text, detail: '', kind: '作品', at: 0, verified: false }); continue; }
    if (typeof item !== 'object') continue;
    out.push({ title: cleanText(item.title ?? item.name ?? item.label ?? item.summary, 140) || '未命名作品', detail: cleanText(item.summary ?? item.description ?? item.note ?? item.detail, 220), kind: cleanText(item.kind ?? item.type ?? item.format, 24) || '作品', at: toMs(item.at ?? item.savedAt ?? item.createdAt ?? item.updatedAt), verified: item.verified === true });
  }
  return out.slice(0, 10);
}
export function renderProjectDevelopment(project = {}) {
  const timeline = normalizeTimeline(project), evidence = normalizeEvidence(project), works = normalizeWorks(project);
  const tl = timeline.length ? '<ol class="life-timeline-list">' + timeline.map((x) => '<li><time>' + esc(formatStamp(x.at)) + '</time><span class="life-timeline-kind">' + esc(x.kind) + '</span>' + (x.verified ? '<span class="pill ok">已核验</span>' : '') + '<span>' + esc(x.text) + '</span></li>').join('') + '</ol>' : '<p class="muted life-dev-empty">暂无项目时间线记录</p>';
  const ev = evidence.length ? '<ul class="life-plain-list">' + evidence.map((x) => '<li><div><b>' + esc(x.title) + '</b>' + (x.verified ? ' <span class="pill ok">已核验</span>' : '') + '</div><small>' + esc(x.kind) + (x.at ? ' · ' + esc(formatStamp(x.at)) : '') + '</small>' + (x.detail ? '<p>' + esc(x.detail) + '</p>' : '') + '</li>').join('') + '</ul>' : '<p class="muted life-dev-empty">暂无证据引用</p>';
  const wk = works.length ? '<ul class="life-plain-list">' + works.map((x) => '<li><div><b>' + esc(x.title) + '</b>' + (x.verified ? ' <span class="pill ok">已核验</span>' : '') + '</div><small>' + esc(x.kind) + (x.at ? ' · ' + esc(formatStamp(x.at)) : '') + '</small>' + (x.detail ? '<p>' + esc(x.detail) + '</p>' : '') + '</li>').join('') + '</ul>' : '<p class="muted life-dev-empty">暂无已保存作品</p>';
  return '<div class="life-project-dev" data-project-part="development"><div data-project-part="timeline"><h5>项目时间线</h5>' + tl + '</div><div class="life-dev-grid"><div class="life-dev-box" data-project-part="evidence"><h5>证据</h5>' + ev + '</div><div class="life-dev-box" data-project-part="works"><h5>作品</h5>' + wk + '</div></div></div>';
}
