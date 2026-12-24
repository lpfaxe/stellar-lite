// 自主动机二期 D：角色八维短期动机。纯本地、确定性、可重放；不训练、不调用模型、不代表真实情绪。
// 规则：读时按半衰期衰减；同刻先合并后加 delta；每维每组限 ±20；离线只趋向基线，不累计事件。
const HOUR_MS = 3600_000;
const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
const hasOwn = (object, key) => Object.prototype.hasOwnProperty.call(object, key);

export const DRIVE_RULE_VERSION = 1;
export const DRIVE_KEYS = Object.freeze(['好奇', '探索', '求知', '创作', '表达', '完成', '整理', '社交']);
export const DRIVE_BASELINES = Object.freeze({ 好奇: 50, 探索: 50, 求知: 50, 创作: 50, 表达: 50, 完成: 50, 整理: 50, 社交: 20 });
export const DRIVE_HALF_LIVES_HOURS = Object.freeze({ 好奇: 12, 探索: 18, 求知: 48, 创作: 36, 表达: 12, 完成: 24, 整理: 24, 社交: 12 });
export const DRIVE_MIN = 0;
export const DRIVE_MAX = 100;
export const DRIVE_GROUP_DELTA_LIMIT = 20;
export const DRIVE_EVENT_INDEX_LIMIT = 512;
export const DRIVE_SCORE_COEFFICIENT = 0.12;
export const DRIVE_SCORE_MAX_ADJUSTMENT = 0.12;
export const DRIVE_SCORE_GAP_DIVISOR = 50;
export const DRIVE_SCORE_WEIGHTS = Object.freeze([0.7, 0.3]);

// 事件的 delta 由规则表决定，调用方只能给事件类型与回执字段，不能自报分值。
// 是否“首次/已核验/独立/近期明确正向”等事实由上游可信回执判定；本模块只接收已经合格的宿主事件。
// 社交事件只影响已通过硬门禁的下一步排序，不提供任何发送、联系或唤醒资格。
const RULE_ROWS = [
  ['first_sourced_phenomenon', '好奇', 15, '首次遇见有来源的新现象；需宿主确认首次与来源，重复扫描或模型自问不算'],
  ['answerable_question_formed', '好奇', -10, '已形成可查问题'],
  ['route_proven_blocked', '探索', 10, '当前路线被证实走不通'],
  ['new_channel_valid_material', '探索', -14, '获得新渠道的有效材料'],
  ['knowledge_gap_verified', '求知', 18, '核实到具体知识缺口；必须带 gapKey、materialRef、unfinishedCondition，且同一 gapKey 最多加一次'],
  ['independent_evidence_contradiction', '求知', 12, '独立证据矛盾；同源转载不算'],
  ['gap_solved', '求知', -20, '解决一个知识缺口'],
  ['creation_materials_first_ready', '创作', 12, '作品所需材料首次齐备'],
  ['new_version_passed_check', '创作', -18, '新版本通过检查'],
  ['explainable_difference_found', '表达', 10, '发现值得解释的差异'],
  ['clear_draft_formed', '表达', -12, '已形成清晰草稿'],
  ['final_acceptance_item_left', '完成', 16, '只剩最后一个验收项'],
  ['completion_verified', '完成', -20, '核验完成'],
  ['uncategorized_evidence_first_three', '整理', 12, '未分类证据首次达到 3 份'],
  ['index_completed', '整理', -15, '完成索引'],
  ['recent_explicit_positive_interaction', '社交', 8, '近期获明确的正向互动；主人没回复或泛泛聊天不算，且本事件不创建主动发送资格'],
  ['already_responded', '社交', -10, '已回应'],
];
export const DRIVE_EVENT_RULES = Object.freeze(Object.fromEntries(RULE_ROWS.map(([type, dimension, delta, description]) => [
  type, Object.freeze({ type, dimension, delta, description, ruleVersion: DRIVE_RULE_VERSION, requiresGapContext: type === 'knowledge_gap_verified' }),
])));
export const DRIVE_EVENT_TYPES = Object.freeze(Object.keys(DRIVE_EVENT_RULES));

const DIMENSION_ALIASES = new Map([
  ['好奇心', '好奇'], ['探索欲', '探索'], ['求知欲', '求知'], ['创作欲', '创作'], ['表达欲', '表达'], ['完成欲', '完成'], ['整理欲', '整理'], ['交流意愿', '社交'],
  ['curiosity', '好奇'], ['exploration', '探索'], ['explore', '探索'], ['knowledge', '求知'], ['learning', '求知'], ['creation', '创作'], ['create', '创作'],
  ['expression', '表达'], ['express', '表达'], ['completion', '完成'], ['finish', '完成'], ['organization', '整理'], ['organise', '整理'], ['organize', '整理'], ['social', '社交'], ['socialize', '社交'],
]);

export function normalizeDriveDimension(raw) {
  if (typeof raw !== 'string') return '';
  const name = raw.trim();
  if (hasOwn(DRIVE_BASELINES, name)) return name;
  return DIMENSION_ALIASES.get(name) || DIMENSION_ALIASES.get(name.toLowerCase()) || '';
}

/** 内部时间换算：只接受有限数字毫秒、Date 或可解析日期；失败返回 null。 */
function toEpochMs(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  let value = NaN;
  if (raw instanceof Date) value = raw.getTime();
  else if (typeof raw === 'number') value = raw;
  else if (typeof raw === 'string') { const text = raw.trim(); if (!text) return null; const numeric = Number(text); value = Number.isFinite(numeric) ? numeric : Date.parse(text); }
  return Number.isFinite(value) ? value : null;
}

function resolveNow(now) { return toEpochMs(now) ?? Date.now(); }

function safeEventId(raw) {
  if (typeof raw !== 'string' && typeof raw !== 'number') return '';
  const id = String(raw).trim();
  if (!id || id.length > 160 || /[\u0000-\u001f\u007f]/.test(id)) return '';
  if (id === '__proto__' || id === 'constructor' || id === 'prototype') return '';
  return id;
}

function safeRef(raw, maxLength = 300) {
  if (typeof raw !== 'string') return '';
  const text = raw.trim();
  if (!text || text.length > maxLength || /[\u0000-\u001f\u007f]/.test(text)) return '';
  return text;
}

function blankDimensions(at) {
  const dimensions = {};
  for (const key of DRIVE_KEYS) dimensions[key] = { baseline: DRIVE_BASELINES[key], value: DRIVE_BASELINES[key], updatedAt: at, ruleVersion: DRIVE_RULE_VERSION };
  return dimensions;
}

export function createDefaultDriveState(now = Date.now()) {
  const at = resolveNow(now);
  return { ruleVersion: DRIVE_RULE_VERSION, dimensions: blankDimensions(at), eventIndex: {}, nextEventSeq: 1 };
}

/** 从持久层读入：同规则或缺省规则时保留合法值；其他规则版本重置为当前规则基线，不让旧标尺污染新值。 */
export function normalizeDriveState(raw, options = {}) {
  const opts = typeof options === 'number' ? { now: options } : (options || {});
  const at = resolveNow(opts.now);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return createDefaultDriveState(at);
  if (raw.ruleVersion !== undefined && raw.ruleVersion !== null && Number(raw.ruleVersion) !== DRIVE_RULE_VERSION) return createDefaultDriveState(at);
  const out = createDefaultDriveState(at);
  const rawDims = raw.dimensions && typeof raw.dimensions === 'object' && !Array.isArray(raw.dimensions) ? raw.dimensions : {};
  for (const key of DRIVE_KEYS) {
    const source = rawDims[key];
    if (!source || typeof source !== 'object' || Array.isArray(source)) continue;
    if (source.ruleVersion !== undefined && source.ruleVersion !== null && Number(source.ruleVersion) !== DRIVE_RULE_VERSION) continue;
    if (typeof source.value === 'number' && Number.isFinite(source.value)) out.dimensions[key].value = clamp(source.value, DRIVE_MIN, DRIVE_MAX);
    const updatedAt = toEpochMs(source.updatedAt);
    if (updatedAt !== null) out.dimensions[key].updatedAt = updatedAt;
  }
  const rawIndex = raw.eventIndex && typeof raw.eventIndex === 'object' ? raw.eventIndex : {};
  const entries = [];
  let fallbackSeq = 0;
  if (!Array.isArray(rawIndex)) for (const key of Object.keys(rawIndex)) {
    const entry = rawIndex[key];
    if (!entry || typeof entry !== 'object') continue;
    const id = safeEventId(key);
    const type = typeof entry.type === 'string' && hasOwn(DRIVE_EVENT_RULES, entry.type) ? entry.type : '';
    if (!id || !type) continue;
    fallbackSeq += 1;
    const atMs = toEpochMs(entry.at);
    const seq = typeof entry.seq === 'number' && Number.isFinite(entry.seq) && entry.seq > 0 ? entry.seq : fallbackSeq;
    const item = { id, type, at: atMs ?? at, seq };
    const gapKey = safeRef(entry.gapKey, 160);
    if (DRIVE_EVENT_RULES[type].requiresGapContext) { if (!gapKey) continue; item.gapKey = gapKey; }
    entries.push(item);
  }
  entries.sort((a, b) => (a.seq - b.seq) || (a.at - b.at) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const kept = entries.slice(-DRIVE_EVENT_INDEX_LIMIT);
  let maxSeq = 0;
  const eventIndex = {};
  for (const entry of kept) {
    maxSeq = Math.max(maxSeq, entry.seq);
    const stored = { at: entry.at, type: entry.type, seq: entry.seq };
    if (entry.gapKey) stored.gapKey = entry.gapKey;
    eventIndex[entry.id] = stored;
  }
  out.eventIndex = eventIndex;
  out.nextEventSeq = Math.max(kept.length, maxSeq) + 1;
  return out;
}

/** 规则版本迁移入口；当前没有旧版 drives 文件，未知版本按当前基线初始化。 */
export function migrateDriveState(raw, options = {}) { return normalizeDriveState(raw, options); }

/** 只读衰减快照，不写回 state。时间回退时经过小时数按 0。 */
export function readDrives(state, now = Date.now()) {
  const at = resolveNow(now);
  const normalized = normalizeDriveState(state, { now: at });
  const values = {};
  const dimensions = {};
  const elapsedHoursByDimension = {};
  for (const key of DRIVE_KEYS) {
    const stored = normalized.dimensions[key];
    const baseline = stored.baseline;
    const elapsedMs = Math.max(0, at - stored.updatedAt);
    const elapsedHours = elapsedMs / HOUR_MS;
    const factor = Math.pow(2, -elapsedHours / DRIVE_HALF_LIVES_HOURS[key]);
    let value = baseline + (stored.value - baseline) * factor;
    if (!Number.isFinite(value)) value = baseline;
    value = clamp(value, DRIVE_MIN, DRIVE_MAX);
    values[key] = value;
    elapsedHoursByDimension[key] = elapsedHours;
    dimensions[key] = { baseline, value, updatedAt: at, ruleVersion: DRIVE_RULE_VERSION, storedValue: stored.value, storedUpdatedAt: stored.updatedAt, elapsedHours, factor };
  }
  return { at, ruleVersion: DRIVE_RULE_VERSION, values, dimensions, elapsedHours: elapsedHoursByDimension };
}

export function readDriveValues(state, now = Date.now()) { return readDrives(state, now).values; }

/** 校验单个事件并规范化；delta 始终从规则表取。 */
export function validateDriveEvent(event, options = {}) {
  const nowMs = resolveNow(options.now);
  if (!event || typeof event !== 'object' || Array.isArray(event)) return { ok: false, code: 'invalid_event', reason: '事件必须是对象' };
  const id = safeEventId(event.id);
  if (!id) return { ok: false, code: 'invalid_id', reason: '事件 id 必须是非空的 1..160 字符安全字符串' };
  const type = typeof event.type === 'string' ? event.type.trim() : '';
  if (!type || !hasOwn(DRIVE_EVENT_RULES, type)) return { ok: false, code: 'unknown_type', reason: '未知的驱动事件类型' };
  const rule = DRIVE_EVENT_RULES[type];
  let eventAt = nowMs;
  if (event.at !== undefined && event.at !== null) {
    const parsed = toEpochMs(event.at);
    if (parsed === null) return { ok: false, code: 'invalid_at', reason: '事件 at 不是有效时间' };
    if (parsed > nowMs) return { ok: false, code: 'future_event', reason: '事件时间晚于本次应用时间' };
    eventAt = parsed;
  }
  const normalized = { id, type, dimension: rule.dimension, delta: rule.delta, at: eventAt, ruleVersion: DRIVE_RULE_VERSION };
  if (rule.requiresGapContext) {
    const gapKey = safeRef(event.gapKey, 160);
    const materialRef = safeRef(event.materialRef, 300);
    const unfinishedCondition = safeRef(event.unfinishedCondition, 300);
    if (!gapKey) return { ok: false, code: 'missing_gap_key', reason: '核实知识缺口必须带非空 gapKey' };
    if (!materialRef) return { ok: false, code: 'missing_material_ref', reason: '知识缺口必须关联具体材料 materialRef' };
    if (!unfinishedCondition) return { ok: false, code: 'missing_unfinished_condition', reason: '知识缺口必须关联未完成条件 unfinishedCondition' };
    normalized.gapKey = gapKey;
    normalized.materialRef = materialRef;
    normalized.unfinishedCondition = unfinishedCondition;
  }
  return { ok: true, event: normalized };
}

const cloneIndexEntry = (entry) => { const copy = { at: entry.at, type: entry.type, seq: entry.seq }; if (entry.gapKey) copy.gapKey = entry.gapKey; return copy; };

function prepareDriveBatch(state, events, now) {
  const at = resolveNow(now);
  const normalized = normalizeDriveState(state, { now: at });
  if (!Array.isArray(events)) throw new TypeError('events 必须是数组');
  const seen = new Map(Object.entries(normalized.eventIndex));
  const duplicates = [];
  const conflicts = [];
  const rejected = [];
  const candidates = [];
  for (let index = 0; index < events.length; index += 1) {
    const raw = events[index];
    const checked = validateDriveEvent(raw, { now: at });
    if (!checked.ok) { rejected.push({ index, id: raw && typeof raw === 'object' ? safeEventId(raw.id) : '', code: checked.code, reason: checked.reason }); continue; }
    const candidate = checked.event;
    const previous = seen.get(candidate.id);
    if (previous) {
      const sameType = previous.type === candidate.type;
      const sameGap = (previous.gapKey || '') === (candidate.gapKey || '');
      if (sameType && sameGap) duplicates.push({ index, id: candidate.id });
      else conflicts.push({ index, id: candidate.id, code: 'event_id_conflict', reason: '同一事件 id 携带着不同的事件类型或缺口标识，拒绝覆盖原回执' });
      continue;
    }
    seen.set(candidate.id, candidate);
    candidates.push({ index, event: candidate });
  }
  candidates.sort((a, b) => (a.event.at - b.event.at) || (a.index - b.index));
  const usedGaps = new Set();
  for (const entry of Object.values(normalized.eventIndex)) if (entry.gapKey) usedGaps.add(entry.gapKey);
  const accepted = [];
  for (const candidate of candidates) {
    const event = candidate.event;
    if (DRIVE_EVENT_RULES[event.type].requiresGapContext) {
      if (usedGaps.has(event.gapKey)) { rejected.push({ index: candidate.index, id: event.id, code: 'gap_already_used', reason: '同一 gapKey 的核实缺口只加一次' }); continue; }
      usedGaps.add(event.gapKey);
    }
    accepted.push(event);
  }
  return { state: normalized, accepted, duplicates, conflicts, rejected };
}

/** 仅校验与去重，不应用；accepted 是规范事件（delta 已由规则填入）。 */
export function dedupeDriveEvents(state, events = [], now = Date.now()) {
  const prepared = prepareDriveBatch(state, events, now);
  return { accepted: prepared.accepted, duplicates: prepared.duplicates, conflicts: prepared.conflicts, rejected: prepared.rejected };
}

/**
 * 纯函数应用事件，返回新快照（不修改 state/events）：
 * { state, applied: id[], duplicates:{index,id}[], conflicts:{index,id,code,reason}[], rejected:{index,id,code,reason}[], groups:number }
 * 同一 at 的有效事件先按维度求和并夹到 ±20，再对先前值衰减并以该净 delta 更新；结果始终夹在 0..100。
 * 早于已记录时间的新回执按时间回退 0 处理，不把 updatedAt 往回拨，也不拒绝迟到的合法回执。
 */
export function applyDriveEvents(state, events = [], now = Date.now()) {
  const at = resolveNow(now);
  const prepared = prepareDriveBatch(state, events, at);
  const next = prepared.state;
  const groups = new Map();
  for (const event of prepared.accepted) {
    if (!groups.has(event.at)) groups.set(event.at, []);
    groups.get(event.at).push(event);
  }
  for (const [eventAt, group] of groups) {
    const sums = {};
    for (const event of group) sums[event.dimension] = (sums[event.dimension] || 0) + event.delta;
    for (const key of Object.keys(sums)) {
      const dim = next.dimensions[key];
      const effectiveAt = Math.max(eventAt, dim.updatedAt);
      const elapsedHours = Math.max(0, effectiveAt - dim.updatedAt) / HOUR_MS;
      const factor = Math.pow(2, -elapsedHours / DRIVE_HALF_LIVES_HOURS[key]);
      const decayed = dim.baseline + (dim.value - dim.baseline) * factor;
      const boundedDelta = clamp(sums[key], -DRIVE_GROUP_DELTA_LIMIT, DRIVE_GROUP_DELTA_LIMIT);
      dim.value = clamp(decayed + boundedDelta, DRIVE_MIN, DRIVE_MAX);
      dim.updatedAt = effectiveAt;
      dim.ruleVersion = DRIVE_RULE_VERSION;
    }
  }
  let seq = next.nextEventSeq;
  for (const event of prepared.accepted) {
    const entry = { at: event.at, type: event.type, seq };
    if (event.gapKey) entry.gapKey = event.gapKey;
    next.eventIndex[event.id] = entry;
    seq += 1;
  }
  next.nextEventSeq = seq;
  let count = Object.keys(next.eventIndex).length;
  while (count > DRIVE_EVENT_INDEX_LIMIT) {
    let oldestId = '';
    let oldestSeq = Infinity;
    for (const [id, entry] of Object.entries(next.eventIndex)) {
      if (entry.seq < oldestSeq || (entry.seq === oldestSeq && id < oldestId)) { oldestSeq = entry.seq; oldestId = id; }
    }
    if (!oldestId) break;
    delete next.eventIndex[oldestId];
    count -= 1;
  }
  return { state: next, applied: prepared.accepted.map((event) => event.id), duplicates: prepared.duplicates, conflicts: prepared.conflicts, rejected: prepared.rejected, groups: groups.size };
}

/** 将步骤类型给出的匹配归一到最多两维：单维权重 1；双维主/次 0.7/0.3。显式权重只用于决定主次，不用于放大系数。 */
export function normalizeDriveMatches(matches = []) {
  const entries = [];
  if (matches === null || matches === undefined) return [];
  if (typeof matches === 'string') entries.push({ rawName: matches });
  else if (Array.isArray(matches)) {
    for (const item of matches) {
      if (typeof item === 'string') entries.push({ rawName: item });
      else if (item && typeof item === 'object' && !Array.isArray(item)) entries.push({ rawName: item.dimension ?? item.key ?? item.label ?? item.name ?? item.drive, rawWeight: item.weight });
      else throw new TypeError('驱动匹配项必须是非空维度名或 { dimension, weight? }');
    }
  } else if (typeof matches === 'object') {
    for (const [key, value] of Object.entries(matches)) entries.push({ rawName: key, rawWeight: value && typeof value === 'object' ? value.weight : value });
  } else throw new TypeError('matches 必须是维度数组或维度权重对象');
  const seen = new Set();
  const normalized = [];
  for (const entry of entries) {
    const dimension = normalizeDriveDimension(entry.rawName);
    if (!dimension) throw new TypeError('未知的驱动维度：' + String(entry.rawName));
    if (seen.has(dimension)) throw new RangeError('驱动匹配维度重复：' + dimension);
    seen.add(dimension);
    normalized.push({ dimension, rawWeight: typeof entry.rawWeight === 'number' && Number.isFinite(entry.rawWeight) ? entry.rawWeight : undefined });
  }
  if (normalized.length > 2) throw new RangeError('驱动匹配最多两个维度');
  if (normalized.length === 2 && normalized[0].rawWeight !== undefined && normalized[1].rawWeight !== undefined && normalized[1].rawWeight > normalized[0].rawWeight) normalized.reverse();
  return normalized.map((entry, index) => ({ dimension: entry.dimension, weight: normalized.length === 1 ? 1 : DRIVE_SCORE_WEIGHTS[index] }));
}

/** 公式明细：D_raw = 0.12 × Σ w_i × (x_i − b_i) / 50；D 夹到 ±0.12。values 可以是读取快照的 values 或 {value}。 */
export function driveAdjustmentDetails({ matches = [], values = {} } = {}) {
  const normalizedMatches = normalizeDriveMatches(matches);
  const terms = [];
  let weightedSum = 0;
  for (const { dimension, weight } of normalizedMatches) {
    const baseline = DRIVE_BASELINES[dimension];
    const raw = values && typeof values === 'object' ? values[dimension] : undefined;
    const candidate = raw && typeof raw === 'object' ? raw.value : raw;
    const value = typeof candidate === 'number' && Number.isFinite(candidate) ? clamp(candidate, DRIVE_MIN, DRIVE_MAX) : baseline;
    const normalizedGap = (value - baseline) / DRIVE_SCORE_GAP_DIVISOR;
    const contribution = weight * normalizedGap;
    weightedSum += contribution;
    terms.push({ dimension, weight, baseline, value, delta: value - baseline, normalizedGap, contribution, adjustment: DRIVE_SCORE_COEFFICIENT * contribution });
  }
  const rawAdjustment = DRIVE_SCORE_COEFFICIENT * weightedSum;
  const adjustment = clamp(rawAdjustment, -DRIVE_SCORE_MAX_ADJUSTMENT, DRIVE_SCORE_MAX_ADJUSTMENT);
  return { weightedSum, rawAdjustment, adjustment, clamped: adjustment !== rawAdjustment, terms };
}

export function computeDriveAdjustment({ matches = [], values = {} } = {}) { return driveAdjustmentDetails({ matches, values }).adjustment; }

/**
 * 对已经过全部硬门禁和旧规则的候选加驱动分：旧扣分、主人偏好等都在 baseScore 中且只保留一次。
 * 输入 { baseScore, matches, values } 或 { baseScore, matches, state, now }（未给 values 时从 state 读衰减值）。
 * 只重排已有候选，不创建任务、不改门禁；无匹配维度时 D=0、finalScore=clamp(baseScore)。
 */
export function scoreCandidateWithDrives({ baseScore, matches = [], values, state, now = Date.now() } = {}) {
  if (typeof baseScore !== 'number' || !Number.isFinite(baseScore)) throw new TypeError('baseScore 必须是有限数字');
  const currentValues = values !== undefined ? values : (state !== undefined ? readDriveValues(state, now) : {});
  const breakdown = driveAdjustmentDetails({ matches, values: currentValues });
  const rawFinalScore = baseScore + breakdown.adjustment;
  const finalScore = clamp(rawFinalScore, 0, 1);
  return { baseScore, ...breakdown, rawFinalScore, finalScore, finalClamped: finalScore !== rawFinalScore };
}

// 与执行书术语对应的简短别名；推荐使用上面的具名导出。
export const normalize = normalizeDriveState;
export const read = readDrives;
export const decay = readDrives;
export const applyEvents = applyDriveEvents;
