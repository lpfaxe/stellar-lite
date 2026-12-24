// 自主性二期 B/C 的纯规则层：无文件/网络/计时器/模型调用。宿主负责持久化、门禁、派发与执行真实工具。
// 约定：card 是可 JSON 序列化的普通对象；所有导出函数不修改入参，返回新对象或纯描述。
import { createHash } from 'node:crypto';
import { scoreProject } from './motivation.js';
import { readDriveValues, scoreCandidateWithDrives, normalizeDriveMatches, DRIVE_KEYS } from './drives.js';

const HOUR_MS = 3600_000;
const DAY_MS = 24 * HOUR_MS;
export const WORK_CARD_STATUSES = Object.freeze(['candidate', 'active', 'waiting', 'paused', 'completed', 'abandoned']);
export const WORK_TERMINAL_STATUSES = Object.freeze(['completed', 'abandoned']);
export const OUTCOME_NAMES = Object.freeze(['progress', 'decision', 'acted_only', 'no_action', 'failed', 'unknown']);
export const STALL_PAUSE_AFTER = 2;
export const STALL_WAIT_AFTER = 3;
export const STEP_PAUSE_MS = 6 * HOUR_MS;
export const REVIEW_AFTER_MS = 7 * DAY_MS;
export const DEFAULT_SELECTION_THRESHOLD = 0.38;
export const WAITING_NEW_MATERIAL = 'new_material';

const sha256 = (value) => createHash('sha256').update(String(value ?? '')).digest('hex');
const hasOwn = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
const clampInt = (value) => Math.max(0, Math.floor(Number.isFinite(Number(value)) ? Number(value) : 0));
const safeKey = (key) => { const text = String(key ?? ''); return Boolean(text) && text.length <= 220 && !['__proto__', 'constructor', 'prototype'].includes(text) && !/[\u0000-\u001f\u007f]/.test(text); };
const clone = (value) => value === undefined ? undefined : JSON.parse(JSON.stringify(value));
function toMs(value) {
  if (value === undefined || value === null || value === '') return null;
  let ms = NaN;
  if (value instanceof Date) ms = value.getTime();
  else if (typeof value === 'number') ms = value;
  else if (typeof value === 'string') { const text = value.trim(); if (!text) return null; const asNumber = Number(text); ms = Number.isFinite(asNumber) ? asNumber : Date.parse(text); }
  return Number.isFinite(ms) ? ms : null;
}
function resolveNow(now) { return toMs(now) ?? Date.now(); }
function roleIdOf(value) { return String(value || 'default').normalize('NFKC').replace(/[^a-zA-Z0-9_.-]/g, '').slice(0, 60) || 'default'; }

/** NFKC + 去控制/零宽字符 + 折叠空白，保留可读标点。 */
export function normalizeCardText(raw, max = 500) {
  return String(raw ?? '').normalize('NFKC').replace(/[\u0000-\u001f\u007f\u200b-\u200d\u2060\ufeff]/g, ' ').replace(/\s+/gu, ' ').trim().slice(0, max);
}
/** 可读标题规范化（含去开头列表符号/包裹引号）；去重另用 normalizeTopicKey。 */
export function normalizeCardTitle(raw) {
  return normalizeCardText(raw, 120).replace(/^[\s\-*#>·•\d.、)）]+/u, '').replace(/^[「『“"'《]+|[」』”"'》]+$/gu, '').trim().slice(0, 120);
}
/** 去重 key：NFKC、小写，去掉全部 Unicode 标点、符号与空白。 */
export function normalizeTopicKey(raw) { return normalizeCardText(raw, 2000).toLocaleLowerCase().replace(/[\p{P}\p{S}\p{Z}\s\u200b-\u200d\u2060\ufeff]+/gu, ''); }
/** 标题+问题的规范化签名（不含角色）。 */
export function topicKey(title, question = '') { return normalizeTopicKey(title) + '|' + normalizeTopicKey(question); }
/** 角色 + 规范化标题 + 规范化问题，用于同题去重。对象或 (roleId,title,question) 均可。 */
export function workCardKey(cardOrRole, title, question = '') {
  if (cardOrRole && typeof cardOrRole === 'object') return [roleIdOf(cardOrRole.roleId), normalizeTopicKey(cardOrRole.title), normalizeTopicKey(cardOrRole.question)].join('|');
  return [roleIdOf(cardOrRole), normalizeTopicKey(title), normalizeTopicKey(question)].join('|');
}
export function sameWorkTopic(a, b) {
  if (roleIdOf(a?.roleId) !== roleIdOf(b?.roleId)) return false;
  if (normalizeTopicKey(a?.title) !== normalizeTopicKey(b?.title)) return false;
  const qa = normalizeTopicKey(a?.question); const qb = normalizeTopicKey(b?.question);
  return !qa || !qb || qa === qb;
}

// ---------- 可选本地种子：只是问题与可执行条件，不是事实证据 ----------
export const SEED_SOURCE_TYPES = Object.freeze({ PUBLIC_OBSERVATION: 'public_observation', LOCAL_CREATION: 'local_creation' });
const SEED_ROWS = [
  {
    id: 'seed-public-whale-sampling-v1', seedVersion: 1, title: '比较两种鲸群录音的采样方式', sourceType: SEED_SOURCE_TYPES.PUBLIC_OBSERVATION,
    question: '两类鲸群的公开录音分别怎样采样？采样率、录音时长和记录方式的差异，会限制哪些声学特征可以比较？',
    firstStep: '找两类鲸群各一份可追溯的公开录音记录，分别摘录物种、采样率、录音时长和记录方式；找不到第二份就记下缺口。',
    doneWhen: '有两份可追溯的公开记录，来自两类鲸群；列出物种、采样率、录音时长、记录方式，并写明不能直接比较的部分。',
    requiredCapabilities: ['public_research', 'evidence_recording'], requiredTools: ['web_search', 'web_fetch', 'notes'],
  },
  {
    id: 'seed-local-moon-phase-card-v1', seedVersion: 1, title: '月相观察卡', sourceType: SEED_SOURCE_TYPES.LOCAL_CREATION,
    question: '怎样设计一张可复用的月相观察卡，让人区分真实记录和空白样例？',
    firstStep: '先做一张七天的空白观察表，包含日期、时间、天气、月相和来源栏。不要编造观察结果。',
    doneWhen: '保存可复用的七日模板，标注如何填写不可见和未观察两种情况，保留空白数据栏。',
    requiredCapabilities: ['local_creation', 'careful_observation'], requiredTools: ['notes', 'artifact_save'],
  },
  {
    id: 'seed-local-three-part-ending-v1', seedVersion: 1, title: '三段式短篇结尾', sourceType: SEED_SOURCE_TYPES.LOCAL_CREATION,
    question: '一个三段式短篇怎样收束最后一段，让前两段留下的选择真的产生后果，而不是忽然转折？',
    firstStep: '用不超过一百字写下开头、转折和主角必须作出的选择，先不写结局。',
    doneWhen: '有一份包含开头、转折、结尾三段的新版本；结尾明确回应前两段留下的那个选择及其后果，并删去与这条因果无关的支线。',
    requiredCapabilities: ['local_creation', 'writing'], requiredTools: ['notes', 'artifact_save'],
  },
  {
    id:'seed-local-echo-v1', seedVersion:1, title:'只用声音写一个场景', sourceType:SEED_SOURCE_TYPES.LOCAL_CREATION,
    question:'怎样只用声音让读者猜到场景的位置和时间？',
    firstStep:'写一段不出现地名、钟点和颜色的原创场景，留下三条声音线索。',
    doneWhen:'保存初稿和修订稿，说明每条线索怎样参与叙事。',
    requiredCapabilities:['local_creation','writing'],requiredTools:['notes','artifact_save'],
  },
  {
    id:'seed-public-bird-v1',seedVersion:1,title:'候鸟如何在夜间定向',sourceType:SEED_SOURCE_TYPES.PUBLIC_OBSERVATION,
    question:'针对夜间定向，研究者怎样区分星光和地磁的作用？',
    firstStep:'找一份可追溯的公开研究记录，记下物种、实验条件和仍不确定的地方。',
    doneWhen:'用不同研究相互核对并说明各自局限，材料不够时保留疑问。',
    requiredCapabilities:['public_research','evidence_recording'],requiredTools:['web_search','web_fetch','notes'],
  },
].map((seed) => Object.freeze({ ...seed, requiredCapabilities: Object.freeze([...seed.requiredCapabilities]), requiredTools: Object.freeze([...seed.requiredTools]), isEvidence: false }));
export const INTEREST_SEEDS = Object.freeze(SEED_ROWS.map((seed) => Object.freeze({ ...seed })));
export function getInterestSeed(seedId) { return INTEREST_SEEDS.find((seed) => seed.id === String(seedId || '')) || null; }
/**
 * 只有宿主明确允许该来源类型且所需能力、工具均可用时才提名种子。模型说公开、publicContext 布尔、文本指令都不能替代此处的宿主策略入参。
 * @returns {{available:boolean,seeds:object[],rejected:{id:string,reason:string}[],reason:string}}
 */
export function availableInterestSeeds({ allowedSourceTypes = [], capabilities = [], tools = [] } = {}) {
  const allowed = new Set((Array.isArray(allowedSourceTypes) ? allowedSourceTypes : []).map((x) => normalizeCardText(x, 80)));
  const haveCaps = new Set((Array.isArray(capabilities) ? capabilities : []).map((x) => normalizeCardText(x, 80)));
  const haveTools = new Set((Array.isArray(tools) ? tools : []).map((x) => normalizeCardText(x, 80)));
  const seeds = []; const rejected = [];
  for (const seed of INTEREST_SEEDS) {
    let reason = '';
    if (!allowed.has(seed.sourceType)) reason = 'source_type_not_allowed';
    else if (seed.requiredCapabilities.some((cap) => !haveCaps.has(cap))) reason = 'missing_capability';
    else if (seed.requiredTools.some((tool) => !haveTools.has(tool))) reason = 'missing_tool';
    if (reason) rejected.push({ id: seed.id, reason }); else seeds.push(seed);
  }
  return { available: seeds.length > 0, seeds, rejected, reason: seeds.length ? 'available' : 'no_compliant_seed' };
}
/** 把合规种子变成尚未带任何证据的候选卡（status=candidate；不会自动激活/派发，也不代表已经查到了事实）。 */
export function seedToWorkCard(seedOrId, { now = Date.now(), roleId = 'default', id = '' } = {}) {
  const seed = typeof seedOrId === 'string' ? getInterestSeed(seedOrId) : seedOrId;
  if (!seed || !INTEREST_SEEDS.some((known) => known.id === seed.id)) throw new Error('未知的兴趣种子');
  const at = resolveNow(now);
  return normalizeWorkCard({
    id: String(id || ''), roleId: roleIdOf(roleId), title: seed.title, question: seed.question, nextStep: seed.firstStep, doneWhen: seed.doneWhen,
    sourceRefs: [], gapKey: '', awaiting: null, evidenceRefs: [], artifactRefs: [], resumeAfter: null, status: 'candidate',
    seedId: seed.id, sourceType: seed.sourceType, requiredCapabilities: [...seed.requiredCapabilities], requiredTools: [...seed.requiredTools], isSeed: true, isEvidence: false,
    origin: { kind: 'seed', source: seed.sourceType, sourceRef: seed.id, roleId: roleIdOf(roleId), visibility: 'private' }, createdAt: at, updatedAt: at,
  }, { now: at });
}

// ---------- 工作卡规范化（兼容旧 project） ----------
function normalizeRef(raw, max = 260) {
  if (typeof raw !== 'string' && typeof raw !== 'number') return '';
  return String(raw).normalize('NFKC').replace(/[\u0000-\u001f\u007f\u200b-\u200d\u2060\ufeff]/g, ' ').replace(/\s+/gu, ' ').trim().slice(0, max);
}
function normalizeRefs(raw) {
  const list = Array.isArray(raw) ? raw : (raw === undefined || raw === null || raw === '' ? [] : [raw]);
  const out = []; const seen = new Set();
  for (const item of list) { const ref = normalizeRef(item); if (ref && !seen.has(ref)) { seen.add(ref); out.push(ref); } }
  return out;
}
export function normalizeSourceRef(raw) { return normalizeRef(raw, 300).toLowerCase(); }
export function normalizeSourceRefs(raw) { return normalizeRefs(raw).map(normalizeSourceRef); }
/** 来源指纹：规范化来源 ID 的稳定 SHA-256 截断；只是去重键，不是来源真实性证明。 */
export function sourceFingerprint(ref) { const normalized = normalizeSourceRef(ref); return normalized ? 'src_' + sha256('source\n' + normalized).slice(0, 24) : ''; }
function normalizeArtifactRef(raw) {
  if (raw && typeof raw === 'object') return normalizeRef(raw.ref || raw.id || '', 300);
  return normalizeRef(raw, 300);
}
function normalizeArtifactRefs(raw) {
  const list = Array.isArray(raw) ? raw : (raw === undefined || raw === null || raw === '' ? [] : [raw]);
  const out = []; const seen = new Set();
  for (const item of list) { const ref = normalizeArtifactRef(item); if (ref && !seen.has(ref)) { seen.add(ref); out.push(ref); } }
  return out;
}
export function canonicalWorkStatus(raw, fallback = 'active') {
  const value = normalizeCardText(raw, 30).toLowerCase();
  if (value === 'done') return 'completed'; if (value === 'deleted') return 'abandoned';
  return WORK_CARD_STATUSES.includes(value) ? value : fallback;
}
function normalizeStepId(raw, fallback) { return normalizeCardText(raw || fallback, 100).replace(/\s+/g, '-') || fallback; }
function normalizeStepType(raw) { return normalizeCardText(raw, 64).toLowerCase().replace(/[\s-]+/g, '_'); }
function emptyProgression() { return { evidenceLedger: {}, seenSources: {}, artifactLedger: {}, consumedReceipts: {}, consumedRuns: {} }; }
function normalizeProgression(raw) {
  const out = emptyProgression();
  if (!raw || typeof raw !== 'object') return out;
  for (const name of ['evidenceLedger', 'seenSources', 'artifactLedger', 'consumedReceipts', 'consumedRuns']) {
    const value = raw[name];
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
    for (const key of Object.keys(value)) if (safeKey(key) && value[key] && typeof value[key] === 'object') out[name][key] = clone(value[key]);
  }
  return out;
}
function newStepState(status, initialAt, now) {
  const terminal = WORK_TERMINAL_STATUSES.includes(status);
  return { status, attempts: 0, noProgress: 0, lastOutcome: '', outcomes: [], lastProgressAt: 0, lastEvaluatedAt: 0, lastMeaningfulAt: initialAt, lastRunId: '', pausedUntil: null, awaiting: null, awaitingSince: null, resumeAfter: null, reviewDueAt: terminal ? null : initialAt + REVIEW_AFTER_MS, reviewAcknowledgedAt: 0, reviewNeeded: false, actedOnlyStreak: 0, noActionStreak: 0, failureStreak: 0, unknownStreak: 0, blockedReason: '' };
}
function normalizeStepState(raw, fallbackStatus, initialAt, now) {
  const status = canonicalWorkStatus(raw?.status, fallbackStatus);
  const out = newStepState(status, initialAt, now);
  if (!raw || typeof raw !== 'object') return out;
  out.attempts = clampInt(raw.attempts); out.noProgress = clampInt(raw.noProgress);
  out.lastOutcome = OUTCOME_NAMES.includes(raw.lastOutcome) ? raw.lastOutcome : '';
  out.outcomes = Array.isArray(raw.outcomes) ? [...new Set(raw.outcomes.filter((x) => OUTCOME_NAMES.includes(x)))] : [];
  out.lastProgressAt = toMs(raw.lastProgressAt) ?? 0; out.lastEvaluatedAt = toMs(raw.lastEvaluatedAt) ?? 0;
  out.lastMeaningfulAt = toMs(raw.lastMeaningfulAt) ?? Math.max(out.lastProgressAt, initialAt);
  out.lastRunId = normalizeRef(raw.lastRunId, 160);
  out.pausedUntil = toMs(raw.pausedUntil); out.awaiting = normalizeRef(raw.awaiting, 120) || null; out.awaitingSince = toMs(raw.awaitingSince);
  out.resumeAfter = toMs(raw.resumeAfter); out.reviewDueAt = WORK_TERMINAL_STATUSES.includes(status) ? null : (toMs(raw.reviewDueAt) ?? out.lastMeaningfulAt + REVIEW_AFTER_MS);
  out.reviewAcknowledgedAt = toMs(raw.reviewAcknowledgedAt) ?? 0;
  out.reviewNeeded = !WORK_TERMINAL_STATUSES.includes(status) && out.reviewDueAt !== null && now >= out.reviewDueAt && out.reviewAcknowledgedAt < out.reviewDueAt;
  out.actedOnlyStreak = clampInt(raw.actedOnlyStreak); out.noActionStreak = clampInt(raw.noActionStreak); out.failureStreak = clampInt(raw.failureStreak); out.unknownStreak = clampInt(raw.unknownStreak);
  out.blockedReason = normalizeRef(raw.blockedReason, 120);
  return out;
}
function mirrorWorkCard(card, now) {
  const st = card.stepStates[card.currentStepId] || newStepState('active', now, now);
  card.attempts = st.attempts; card.noProgress = st.noProgress; card.lastOutcome = st.lastOutcome; card.lastOutcomes = [...st.outcomes];
  card.lastProgressAt = st.lastProgressAt; card.lastEvaluatedAt = st.lastEvaluatedAt; card.lastRunId = st.lastRunId;
  card.pausedUntil = st.pausedUntil; card.awaiting = st.awaiting;
  card.awaitingSince = st.awaitingSince; card.resumeAfter = st.awaiting === WAITING_NEW_MATERIAL ? null : (st.pausedUntil ?? st.resumeAfter ?? null);
  card.nextEligibleAt = st.pausedUntil ?? (st.status === 'waiting' && st.resumeAfter ? st.resumeAfter : 0);
  card.blockedReason = st.status === 'paused' ? 'no_progress' : st.status === 'waiting' ? (st.awaiting === WAITING_NEW_MATERIAL ? 'awaiting_new_material' : 'awaiting:' + (st.awaiting || 'material')) : '';
  card.reviewDueAt = st.reviewDueAt; card.reviewNeeded = Boolean(st.reviewNeeded);
  card.lastMeaningfulAt = st.lastMeaningfulAt;
  return card;
}
/**
 * 规范化新工作卡或旧 project：补 title/question/nextStep/doneWhen/sourceRefs/gapKey/awaiting/evidenceRefs/artifactRefs/resumeAfter，
 * 惰性合成一个 step，保留未知旧字段及历史终态。只返回新对象，不写回、不复活任何卡片。
 */
export function normalizeWorkCard(rawInput, { now = Date.now() } = {}) {
  const raw = rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput) ? rawInput : {};
  const at = resolveNow(now);
  const out = { ...raw };
  out.id = normalizeRef(raw.id, 120); out.roleId = roleIdOf(raw.roleId); out.title = normalizeCardTitle(raw.title);
  out.question = normalizeCardText(raw.question, 800); out.doneWhen = normalizeCardText(raw.doneWhen, 800);
  out.status = canonicalWorkStatus(raw.status, 'active');
  out.createdAt = toMs(raw.createdAt) ?? at; out.updatedAt = toMs(raw.updatedAt) ?? out.createdAt;
  out.titleKey = normalizeTopicKey(out.title); out.topicKey = [out.roleId, normalizeTopicKey(out.title), normalizeTopicKey(out.question)].join('|');
  out.sourceRefs = normalizeRefs(raw.sourceRefs); out.gapKey = normalizeRef(raw.gapKey, 160); out.awaiting = normalizeRef(raw.awaiting, 120) || null;
  out.evidenceRefs = normalizeRefs(raw.evidenceRefs); out.artifactRefs = normalizeArtifactRefs(raw.artifactRefs);
  out.resumeAfter = toMs(raw.resumeAfter); out.seedId = normalizeRef(raw.seedId, 120); out.sourceType = normalizeCardText(raw.sourceType, 60);
  const legacyNext = normalizeCardText(raw.nextStep || raw.next || '', 800);
  const rawSteps = Array.isArray(raw.steps) ? raw.steps : [];
  const usedIds = new Set(); const steps = [];
  const rows = rawSteps.length ? rawSteps : [null];
  for (let index = 0; index < rows.length; index += 1) {
    const source = rows[index] && typeof rows[index] === 'object' ? rows[index] : {};
    let id = normalizeStepId(source.id ?? source.stepId, 'step-' + (index + 1)); let suffix = 2; const baseId = id;
    while (usedIds.has(id)) { id = baseId + '-' + suffix; suffix += 1; } usedIds.add(id);
    steps.push({
      ...clone(source), id, type: normalizeStepType(source.type ?? source.stepType ?? (index === 0 ? (raw.stepType ?? raw.type ?? '') : '')),
      title: normalizeCardTitle(source.title ?? '') || (index === 0 ? out.title : ''),
      question: normalizeCardText(source.question ?? '', 800) || (index === 0 ? out.question : ''),
      nextStep: normalizeCardText(source.nextStep ?? source.next ?? '', 800) || (index === 0 ? legacyNext : ''),
      doneWhen: normalizeCardText(source.doneWhen ?? '', 800) || (index === 0 ? out.doneWhen : ''),
      driveMatches: source.driveMatches !== undefined ? clone(source.driveMatches) : null,
    });
  }
  out.steps = steps;
  let currentStepId = normalizeStepId(raw.currentStepId ?? '', '');
  if (!usedIds.has(currentStepId)) currentStepId = steps.find((step) => !['completed', 'abandoned'].includes(canonicalWorkStatus(raw.stepStates?.[step.id]?.status, 'active')))?.id || steps[0].id;
  out.currentStepId = currentStepId;
  const currentStep = steps.find((step) => step.id === currentStepId) || steps[0];
  out.nextStep = legacyNext || currentStep.nextStep || ''; out.doneWhen = out.doneWhen || currentStep.doneWhen || '';
  for (const step of steps) { if (!step.nextStep) step.nextStep = out.nextStep; if (!step.doneWhen) step.doneWhen = out.doneWhen; }
  out.progression = normalizeProgression(raw.progression);
  const rawStates = raw.stepStates && typeof raw.stepStates === 'object' ? raw.stepStates : {};
  const fallbackMeaning = toMs(raw.lastMeaningfulAt) ?? Math.max(toMs(raw.lastProgressAt) ?? 0, out.updatedAt, out.createdAt);
  const stepStates = {};
  for (const step of steps) {
    const fallbackStatus = step.id === currentStepId ? out.status : (WORK_TERMINAL_STATUSES.includes(out.status) ? out.status : 'active');
    if (hasOwn(rawStates, step.id)) { stepStates[step.id] = normalizeStepState(rawStates[step.id], fallbackStatus, fallbackMeaning, at); continue; }
    let st = newStepState(fallbackStatus, fallbackMeaning, at);
    if (step.id === currentStepId) {
      st.attempts = clampInt(raw.attempts); st.noProgress = clampInt(raw.noProgress); st.lastProgressAt = toMs(raw.lastProgressAt) ?? 0;
      st.lastOutcome = OUTCOME_NAMES.includes(raw.lastOutcome) ? raw.lastOutcome : '';
      st.lastEvaluatedAt = toMs(raw.lastAttemptAt ?? raw.lastEvaluatedAt) ?? 0; st.lastMeaningfulAt = fallbackMeaning;
      st.lastRunId = normalizeRef(raw.lastRunId, 160);
      st.pausedUntil = toMs(raw.pausedUntil) ?? (out.status === 'paused' ? toMs(raw.nextEligibleAt) : null);
      st.awaiting = out.awaiting || (out.status === 'waiting' ? 'waiting' : null); st.awaitingSince = out.status === 'waiting' ? fallbackMeaning : null;
      st.resumeAfter = out.resumeAfter ?? (out.status === 'waiting' ? toMs(raw.nextEligibleAt) : null);
      st.blockedReason = normalizeRef(raw.blockedReason, 120);
    }
    if (!WORK_TERMINAL_STATUSES.includes(st.status)) {
      st.reviewDueAt = toMs(raw.reviewDueAt) ?? st.lastMeaningfulAt + REVIEW_AFTER_MS;
      st.reviewNeeded = at >= st.reviewDueAt && st.reviewAcknowledgedAt < st.reviewDueAt;
    } else { st.reviewDueAt = null; st.reviewNeeded = false; }
    stepStates[step.id] = st;
  }
  out.stepStates = stepStates;
  return mirrorWorkCard(out, at);
}
function unionRefs(a, b) { return normalizeRefs([...(Array.isArray(a) ? a : []), ...(Array.isArray(b) ? b : [])]); }

/** 同题合并：同角色、同规范化标题且问题相同或一方缺失；终止历史优先，不因新证据自动复活。 */
export function mergeWorkCards(existingInput, incomingInput, { now = Date.now(), explicitRestore = false } = {}) {
  const at = resolveNow(now); const existing = normalizeWorkCard(existingInput, { now: at }); const incoming = normalizeWorkCard(incomingInput, { now: at });
  if (!sameWorkTopic(existing, incoming)) return { card: existing, merged: false, reason: 'different_topic', restored: false };
  const existingTerminal = WORK_TERMINAL_STATUSES.includes(existing.status); const incomingTerminal = WORK_TERMINAL_STATUSES.includes(incoming.status);
  const incomingAhead = (incoming.evidenceRefs.length + incoming.artifactRefs.length) > (existing.evidenceRefs.length + existing.artifactRefs.length) || incoming.lastProgressAt > existing.lastProgressAt;
  let base = existingTerminal ? existing : incomingTerminal ? incoming : incomingAhead ? incoming : existing;
  const other = base === existing ? incoming : existing;
  const card = clone(base);
  card.sourceRefs = unionRefs(base.sourceRefs, other.sourceRefs); card.evidenceRefs = unionRefs(base.evidenceRefs, other.evidenceRefs); card.artifactRefs = normalizeArtifactRefs([...base.artifactRefs, ...other.artifactRefs]);
  card.progression = normalizeProgression(base.progression);
  for (const name of ['evidenceLedger', 'seenSources', 'consumedReceipts', 'consumedRuns']) { for (const [key, value] of Object.entries(other.progression[name])) if (!hasOwn(card.progression[name], key)) card.progression[name][key] = clone(value); }
  for (const [artifactId, incomingLedger] of Object.entries(other.progression.artifactLedger)) {
    const current = card.progression.artifactLedger[artifactId] || { versions: {}, hashes: {}, refs: [], lastVersion: '' };
    for (const [version, info] of Object.entries(incomingLedger.versions || {})) if (!hasOwn(current.versions, version)) current.versions[version] = clone(info);
    for (const [hash, info] of Object.entries(incomingLedger.hashes || {})) if (!hasOwn(current.hashes, hash)) current.hashes[hash] = clone(info);
    current.refs = unionRefs(current.refs, incomingLedger.refs); current.lastVersion = incomingLedger.lastVersion || current.lastVersion;
    card.progression.artifactLedger[artifactId] = current;
  }
  const stepStates = { ...clone(base.stepStates) };
  for (const [stepId, state] of Object.entries(other.stepStates)) if (!hasOwn(stepStates, stepId)) stepStates[stepId] = clone(state);
  card.stepStates = stepStates;
  let restored = false;
  if (existing.status === 'abandoned' && explicitRestore && !incomingTerminal) {
    card.status = 'active'; card.awaiting = null; card.awaitingSince = null; card.retiredAt = 0; card.reopenedAt = at; card.previousAbandonedAt = existing.retiredAt || existing.completedAt || existing.updatedAt || at; card.reopenCount = clampInt(existing.reopenCount) + 1; restored = true;
    const current = card.stepStates[card.currentStepId] || newStepState('active', at, at);
    Object.assign(current, { status: 'active', noProgress: 0, pausedUntil: null, awaiting: null, awaitingSince: null, resumeAfter: null, lastMeaningfulAt: at, reviewDueAt: at + REVIEW_AFTER_MS, reviewAcknowledgedAt: 0, reviewNeeded: false, blockedReason: '' });
    card.stepStates[card.currentStepId] = current;
  } else if (card.status === 'completed') { card.completedAt = card.completedAt || existing.completedAt || incoming.completedAt || base.updatedAt || at; }
  else if (card.status === 'abandoned') { card.retiredAt = card.retiredAt || existing.retiredAt || incoming.retiredAt || base.updatedAt || at; }
  card.updatedAt = Math.max(card.updatedAt || 0, incoming.updatedAt || 0, at);
  return { card: normalizeWorkCard(mirrorWorkCard(card, at), { now: at }), merged: true, restored };
}
/** 同题去重；终止/放弃历史优先于候选副本，顺序稳定。返回规范化后的新卡数组。 */
export function dedupeWorkCards(cardInputs = [], { now = Date.now() } = {}) {
  const at = resolveNow(now); const cards = [];
  for (const input of Array.isArray(cardInputs) ? cardInputs : []) {
    const incoming = normalizeWorkCard(input, { now: at }); const index = cards.findIndex((card) => sameWorkTopic(card, incoming));
    if (index < 0) { cards.push(incoming); continue; }
    const result = mergeWorkCards(cards[index], incoming, { now: at });
    if (result.merged) cards[index] = result.card;
  }
  return cards;
}

// ---------- 内容规范化与宿主回执 ----------
/**
 * 规范化笔记/作品文本用于去重：只取 title + 正文，忽略 reasoning/style/channel 字段；
 * NFKC、去零宽、剥离 <think>/<reasoning> 块、Markdown 修饰、单行时间戳元数据；日期/时钟样式统一为 <time>。
 * 不是事实核验，也不代替原文；原文与来源须由宿主保存。
 */
export function normalizeEvidenceContent(input) {
  let title = ''; let text = '';
  if (typeof input === 'string') text = input;
  else if (input && typeof input === 'object') {
    title = typeof input.title === 'string' ? input.title : '';
    const body = input.text ?? input.body ?? input.content ?? input.afterText ?? input.afterContent ?? '';
    text = typeof body === 'string' ? body : '';
  }
  let value = (title && text ? title + '\n' + text : title || text).normalize('NFKC');
  value = value.replace(/<(think|thinking|reasoning|analysis)>[\s\S]*?<\/\1>/gi, ' ');
  value = value.replace(/\r\n?/g, '\n').replace(/[\u200b-\u200d\u2060\ufeff]/g, '').replace(/\u00a0/g, ' ');
  value = value.replace(/^[ \t]*(?:[-*+#>]+[ \t]*)?(?:生成时间|更新时间|时间戳|updated[ _-]?at|created[ _-]?at|generated[ _-]?at|timestamp)[ \t]*[:：=].*$/gim, ' ');
  value = value.replace(/\x60{3}[^\n]*\n?/g, ' ').replace(/\x60([^\x60]+)\x60/g, '$1');
  value = value.replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/\[([^\]]+)\]\([^)]*\)/g, '$1');
  value = value.replace(/<\/?[a-zA-Z][^>]*>/g, ' ');
  value = value.replace(/\d{4}年\d{1,2}月\d{1,2}日(?:\s*\d{1,2}[：:时]\d{0,2}分?(?:\d{1,2}秒)?)?/g, ' <time> ');
  value = value.replace(/\b\d{4}[-/.]\d{1,2}[-/.]\d{1,2}(?:[T\s]\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:\s*(?:Z|[+-]\d{2}:?\d{2}))?)?\b/g, ' <time> ');
  value = value.replace(/\b(?:[01]?\d|2[0-3]):[0-5]\d(?::[0-5]\d)?\b/g, ' <time> ');
  value = value.replace(/\b1\d{12}\b/g, ' <time> ');
  value = value.replace(/^[ \t]*(?:#{1,6}[ \t]+|>[ \t]*|[-*+][ \t]+|\d+[.)、][ \t]+)/gm, ' ');
  value = value.replace(/[*_~]{1,3}/g, '').replace(/\|/g, ' ');
  return value.toLocaleLowerCase().replace(/\s+/gu, ' ').trim();
}
export function normalizedContentDigest(input) { const normalized = normalizeEvidenceContent(input); return normalized ? 'cnt_' + sha256('content\n' + normalized).slice(0, 32) : ''; }
export function canonicalReceiptStatus(raw) {
  const s = normalizeCardText(raw, 30).toLowerCase().replace(/[\s-]+/g, '_');
  if (['ok', 'success', 'succeeded', 'saved', 'updated', 'changed', 'created', 'persisted', 'completed', 'done', 'removed', 'archived'].includes(s)) return 'ok';
  if (['no_action', 'noop', 'no_op', 'none', 'idle'].includes(s)) return 'no_action';
  if (['failed', 'failure', 'error', 'fail', 'denied', 'rejected'].includes(s)) return 'failed';
  if (['unknown', 'uncertain', 'timeout', 'pending', 'unconfirmed', 'unclear'].includes(s)) return 'unknown';
  return 'unknown';
}
function normalizeAction(raw) { return normalizeCardText(raw, 50).toLowerCase().replace(/[\s-]+/g, '_'); }
function canonicalDecisionIntent(raw) {
  const explicit = normalizeAction(raw.decision ?? raw.transition ?? raw.intent ?? raw.stateChange ?? '');
  const tool = normalizeAction(raw.tool ?? '');
  const fromAction = ['life', 'work', 'work_card', 'workcard', 'project', 'projects', 'progression'].includes(tool) ? normalizeAction(raw.action ?? '') : '';
  const intent = explicit || fromAction;
  if (['wait', 'waiting', 'await', 'await_material', 'wait_for_material', 'wait_for_source'].includes(intent)) return 'wait';
  if (['abandon', 'abandoned', 'abort', 'drop', 'discard', 'quit'].includes(intent)) return 'abandon';
  if (['complete', 'completed', 'finish', 'finished', 'done'].includes(intent)) return 'complete';
  return '';
}
function normalizeContentField(value) {
  if (value === undefined || value === null) return '';
  if (typeof value === 'string' || (typeof value === 'object' && !Array.isArray(value))) return normalizeEvidenceContent(value);
  return '';
}
/**
 * 规范化服务端生成的宿主回执。必需 runId；完整字段建议 {receiptId,roleId,runId,stepId,tool,resourceId,beforeHash,afterHash,sourceRefs,status,at}。
 * 分类所需附加可选字段：action、persisted/relevant/doneWhenMet/reason/awaiting/resumeAfter、version、纠错 beforeContent/afterContent（或报告正文）。
 * 本模块不认证回执真实性：只能由宿主执行结果产生，模型不得自行填 doneWhenMet 等标记。
 */
export function normalizeHostReceipt(rawInput, { now = Date.now() } = {}) {
  const raw = rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput) ? rawInput : {};
  const atNow = resolveNow(now); const runId = normalizeRef(raw.runId, 160);
  if (!runId) return { ok: false, code: 'missing_run_id', reason: '回执缺少 runId，不能归并到轮次' };
  const rawAt = raw.at === undefined || raw.at === null || raw.at === '' ? atNow : toMs(raw.at);
  if (rawAt === null) return { ok: false, code: 'invalid_at', reason: '回执 at 不是有效时间' };
  const status = canonicalReceiptStatus(raw.status ?? raw.resultStatus ?? '');
  const beforeText = normalizeContentField(raw.beforeContent ?? raw.beforeText ?? raw.before ?? raw.beforeSnapshot ?? '');
  const afterSource = raw.afterContent ?? raw.afterText ?? raw.after ?? (raw.content !== undefined ? { title: raw.title || '', text: typeof raw.content === 'string' ? raw.content : raw.content?.text || raw.content?.body || raw.content?.content || '' } : (raw.text !== undefined ? { title: raw.title || '', text: String(raw.text) } : raw.textSnapshot ?? ''));
  const afterText = normalizeContentField(afterSource);
  const beforeHash = normalizeRef(raw.beforeHash ?? raw.before_hash, 160); const afterHash = normalizeRef(raw.afterHash ?? raw.after_hash, 160);
  const afterDigest = afterText ? normalizedContentDigest(afterText) : ''; const beforeDigest = beforeText ? normalizedContentDigest(beforeText) : '';
  const sourceRefs = normalizeSourceRefs(raw.sourceRefs ?? raw.sources ?? []);
  let receiptId = normalizeRef(raw.receiptId ?? raw.id, 180);
  if (!safeKey(receiptId)) receiptId = '';
  if (!receiptId) receiptId = 'rcpt_' + sha256(JSON.stringify([roleIdOf(raw.roleId || 'default'), runId, normalizeRef(raw.stepId, 100), normalizeCardText(raw.tool, 60), normalizeRef(raw.resourceId, 160), beforeHash, afterHash, sourceRefs, status, rawAt])).slice(0, 28);
  const persisted = raw.persisted !== undefined ? raw.persisted === true : (raw.changed !== undefined ? raw.changed === true : (status === 'ok' && Boolean(afterHash || afterDigest)));
  const resourceId = normalizeRef(raw.resourceId ?? raw.artifactId ?? raw.resource?.id, 180);
  return { ok: true, receipt: {
    receiptId, id: receiptId, roleId: raw.roleId ? roleIdOf(raw.roleId) : '', runId, stepId: normalizeRef(raw.stepId, 100), projectId: normalizeRef(raw.projectId ?? raw.project, 120),
    tool: normalizeAction(raw.tool ?? raw.toolName ?? ''), action: normalizeAction(raw.action ?? raw.operation ?? raw.op ?? ''), resourceKind: normalizeAction(raw.resourceKind ?? raw.kind ?? ''),
    resourceId, artifactId: normalizeRef(raw.artifactId ?? raw.artifact?.id ?? '', 180), beforeHash, afterHash, sourceRefs, status, at: rawAt,
    persisted, relevant: raw.relevant !== false && raw.onTopic !== false && raw.relevance !== 'irrelevant', beforeContent: beforeText, afterContent: afterText, beforeDigest, afterDigest,
    contentDigest: raw.normalizedDigest && /^cnt_[a-f0-9]{16,64}$/.test(raw.normalizedDigest) ? raw.normalizedDigest : afterDigest,
    version: raw.version ?? raw.artifactVersion ?? null, decision: canonicalDecisionIntent(raw),
    reason: normalizeRef(raw.reason ?? raw.decisionReason ?? raw.basis ?? '', 300), awaiting: normalizeRef(raw.awaiting ?? raw.waitFor ?? '', 120) || null, resumeAfter: toMs(raw.resumeAfter),
    doneWhenMet: raw.doneWhenMet === true || raw.criteriaMet === true || raw.acceptanceMet === true,
  } };
}

// ---------- C：轮结果、证据账本、停滞/等待/复盘 ----------
function isNoteReceipt(receipt) { return ['notes', 'note', 'notes_store', 'notesstore'].includes(receipt.tool) || ['note', 'document'].includes(receipt.resourceKind) || ['notes.save', 'notes.update', 'note.save', 'note.update', 'note.write', 'notes.write'].includes(receipt.tool + '.' + receipt.action); }
function isArtifactReceipt(receipt) { return ['artifact', 'artifacts', 'artifact_save', 'work', 'works', '作品'].includes(receipt.tool) || ['artifact', 'work', '作品'].includes(receipt.resourceKind) || ['artifact_save', 'artifact_write', 'artifact_version', 'artifact_publish'].includes(receipt.tool); }
export function canonicalArtifactVersion(version) { const raw = normalizeCardText(version ?? '', 60).toLowerCase(); return raw ? raw.replace(/^v(?=\d)/, '') : ''; }
function evidenceRefOf(signature) { return 'ev_' + sha256('evidence-ref\n' + signature).slice(0, 24); }
export function evidenceSignature({ projectId = '', stepId = '', contentDigest = '', sourceKey = '' } = {}) { return 'sig_' + sha256(['evidence', normalizeRef(projectId, 120), normalizeRef(stepId, 100), contentDigest, sourceKey].join('\n')).slice(0, 32); }
function sourceSetKey(fingerprints) { return fingerprints.length ? 'srcset_' + sha256([...fingerprints].sort().join('\n')).slice(0, 24) : 'src_none'; }
function qualifyProgress(card, stepState, receipt, at) {
  if (receipt.status !== 'ok' || !receipt.persisted || !receipt.relevant) return null;
  const prog = card.progression; const stepId = stepState.__id;
  // A saved original draft is an artifact, never a citation. Require the
  // bound seed's exact title and a substantive body, deduplicate across note IDs.
  const local = getInterestSeed(card.seedId);
  const heading = normalizeEvidenceContent(card.title) + ' ';
  const draft = local?.sourceType === 'local_creation' && card.sourceType === local.sourceType &&
    local.title === card.title && receipt.tool === 'notes' && ['save','update'].includes(receipt.action) &&
    receipt.afterContent.startsWith(heading) && receipt.afterContent.slice(heading.length).length >= 24 &&
    !receipt.sourceRefs.length && receipt.contentDigest && receipt.beforeDigest !== receipt.contentDigest;
  if (draft) receipt = {...receipt, resourceKind:'artifact', artifactId:'draft-'+card.id, afterHash:receipt.contentDigest};
  if (isArtifactReceipt(receipt)) {
    const artifactId = receipt.artifactId || receipt.resourceId; const hash = receipt.afterHash || (receipt.afterContent ? normalizedContentDigest(receipt.afterContent) : '');
    if (!artifactId || !hash) return null;
    const versionKey = canonicalArtifactVersion(receipt.version) || ('h_' + hash.slice(0, 16)); const ledger = prog.artifactLedger[artifactId] || { versions: {}, hashes: {}, refs: [], lastVersion: '' };
    if (hasOwn(ledger.versions, versionKey) || hasOwn(ledger.hashes, hash)) return null;
    return { kind: 'artifact_version', artifactId, versionKey, hash, ref: 'artifact:' + artifactId + '@' + versionKey, signature: evidenceSignature({ projectId: card.id, stepId, contentDigest: hash, sourceKey: 'artifact:' + artifactId + ':' + versionKey }) };
  }
  if (isNoteReceipt(receipt)) {
    const contentDigest = receipt.contentDigest || receipt.afterHash;
    if (!contentDigest) return null;
    const fps = receipt.sourceRefs.map(sourceFingerprint).filter(Boolean);
    const newSources = fps.filter((fp) => !hasOwn(prog.seenSources, fp));
    const sourceKey = sourceSetKey(fps);
    if (newSources.length) {
      const signature = evidenceSignature({ projectId: card.id, stepId, contentDigest, sourceKey });
      if (hasOwn(prog.evidenceLedger, signature)) return null;
      return { kind: 'new_source_note', signature, ref: evidenceRefOf(signature), contentDigest, sourceFingerprints: fps, newSources };
    }
    if (receipt.beforeDigest && receipt.afterDigest && receipt.beforeDigest !== receipt.afterDigest) {
      const signature = evidenceSignature({ projectId: card.id, stepId, contentDigest: receipt.afterDigest, sourceKey });
      if (hasOwn(prog.evidenceLedger, signature)) return null;
      return { kind: 'correction', signature, ref: evidenceRefOf(signature), contentDigest: receipt.afterDigest, sourceFingerprints: fps, newSources: [], beforeDigest: receipt.beforeDigest };
    }
    return null;
  }
  return null;
}
function recordProgressEvent(card, st, receipt, event, at) {
  const prog = card.progression; const stepId = st.__id;
  if (event.kind === 'artifact_version') {
    if (!hasOwn(prog.evidenceLedger, event.signature)) prog.evidenceLedger[event.signature] = { ref: event.ref, kind: event.kind, stepId, receiptId: receipt.receiptId, runId: receipt.runId, at, contentDigest: event.hash, sourceFingerprints: [], artifactId: event.artifactId, version: event.versionKey, hash: event.hash };
    let ledger = prog.artifactLedger[event.artifactId]; if (!ledger) ledger = { versions: {}, hashes: {}, refs: [], lastVersion: '' };
    ledger.versions[event.versionKey] = { hash: event.hash, at, receiptId: receipt.receiptId, runId: receipt.runId }; ledger.hashes[event.hash] = { version: event.versionKey, at, receiptId: receipt.receiptId };
    ledger.refs = unionRefs(ledger.refs, [event.ref]); ledger.lastVersion = event.versionKey; prog.artifactLedger[event.artifactId] = ledger;
    if (!card.artifactRefs.includes(event.ref)) card.artifactRefs.push(event.ref);
  } else {
    prog.evidenceLedger[event.signature] = { ref: event.ref, kind: event.kind, stepId, receiptId: receipt.receiptId, runId: receipt.runId, at, contentDigest: event.contentDigest, sourceFingerprints: [...(event.sourceFingerprints || [])], sources: [...(event.sourceFingerprints || [])], sourceKey: event.sourceFingerprints?.length ? 'srcset' : 'none' };
    for (const fp of event.sourceFingerprints || []) if (!hasOwn(prog.seenSources, fp)) prog.seenSources[fp] = { firstSeenAt: at, receiptId: receipt.receiptId, runId: receipt.runId };
    if (!card.evidenceRefs.includes(event.ref)) card.evidenceRefs.push(event.ref);
  }
}
function normalizeTurnInput(turnInput, fallbackNow) {
  const input = Array.isArray(turnInput) ? { runId: normalizeRef(turnInput.find((r) => r && r.runId)?.runId, 160), receipts: turnInput } : (turnInput && typeof turnInput === 'object' ? turnInput : {});
  return { runId: normalizeRef(input.runId, 160), roleId: input.roleId ? roleIdOf(input.roleId) : '', stepId: normalizeRef(input.stepId, 100), receipts: Array.isArray(input.receipts) ? input.receipts : [], at: toMs(input.at) ?? fallbackNow };
}
function markTurnState(card, st, result, now) {
  st.attempts += 1; st.lastEvaluatedAt = now; st.lastOutcome = result.outcome; st.outcomes = [...result.outcomes]; st.lastRunId = result.runId;
  if (result.progress) {
    st.noProgress = 0; st.pausedUntil = null; st.awaiting = null; st.awaitingSince = null; st.resumeAfter = null; st.blockedReason = '';
    st.status = 'active'; st.lastProgressAt = now; st.lastMeaningfulAt = now; st.reviewDueAt = now + REVIEW_AFTER_MS; st.reviewAcknowledgedAt = 0; st.reviewNeeded = false;
    st.actedOnlyStreak = 0; st.noActionStreak = 0; st.failureStreak = 0; st.unknownStreak = 0;
    if (!WORK_TERMINAL_STATUSES.includes(card.status)) card.status = 'active'; delete card.awaiting; card.awaiting = null; card.pausedUntil = null;
  } else if (result.decision) {
    st.actedOnlyStreak = 0; st.noActionStreak = 0; st.failureStreak = 0; st.unknownStreak = 0;
  } else {
    st.noProgress += 1;
    if (result.actedOnly) st.actedOnlyStreak += 1;
    if (result.noAction) st.noActionStreak += 1;
    if (result.failed) st.failureStreak += 1;
    if (result.unknown) st.unknownStreak += 1;
    const frozen = WORK_TERMINAL_STATUSES.includes(st.status) || st.status === 'waiting';
    if (!frozen) {
      if (st.noProgress >= STALL_WAIT_AFTER) {
        st.status = 'waiting'; st.awaiting = WAITING_NEW_MATERIAL; st.awaitingSince = now; st.pausedUntil = null; st.resumeAfter = null; st.blockedReason = 'awaiting_new_material';
        st.lastMeaningfulAt = now; st.reviewDueAt = now + REVIEW_AFTER_MS; st.reviewAcknowledgedAt = 0; st.reviewNeeded = false; card.status = 'waiting';
      } else if (st.noProgress >= STALL_PAUSE_AFTER) {
        st.status = 'paused'; st.pausedUntil = now + STEP_PAUSE_MS; st.awaiting = null; st.resumeAfter = st.pausedUntil; st.blockedReason = 'no_progress'; card.status = 'paused';
      }
    }
  }
  if (result.decisionIntent) {
    const d = result.decisionIntent;
    if (d.intent === 'wait') {
      st.status = 'waiting'; st.awaiting = d.awaiting || 'wait'; st.awaitingSince = now; st.pausedUntil = null; st.resumeAfter = d.resumeAfter ?? null; st.blockedReason = st.awaiting === WAITING_NEW_MATERIAL ? 'awaiting_new_material' : 'awaiting:' + st.awaiting;
      card.status = 'waiting'; st.noProgress = 0; st.lastMeaningfulAt = now; st.reviewDueAt = now + REVIEW_AFTER_MS; st.reviewAcknowledgedAt = 0; st.reviewNeeded = false;
    } else if (d.intent === 'complete') {
      st.status = 'completed'; st.awaiting = null; st.awaitingSince = null; st.pausedUntil = null; st.resumeAfter = null; st.blockedReason = ''; st.noProgress = 0; st.lastMeaningfulAt = now; st.reviewDueAt = null; st.reviewAcknowledgedAt = 0; st.reviewNeeded = false;
      card.status = 'completed'; card.completedAt = now; card.awaiting = null; card.retiredAt = 0;
    } else if (d.intent === 'abandon') {
      st.status = 'abandoned'; st.awaiting = null; st.awaitingSince = null; st.pausedUntil = null; st.resumeAfter = null; st.blockedReason = ''; st.noProgress = 0; st.lastMeaningfulAt = now; st.reviewDueAt = null; st.reviewAcknowledgedAt = 0; st.reviewNeeded = false;
      card.status = 'abandoned'; card.retiredAt = now; card.completedAt = 0;
    }
  }
  card.updatedAt = now;
  return mirrorWorkCard(card, now);
}
/**
 * 评估并消费一个 runId 的轮次。turn={runId,roleId?,stepId?,at?,receipts:[宿主回执]}。
 * 同一 runId 只结算一次；同轮多回执按并集，outcome 为兼容单枚举，outcomes 与 flags 保留 progress+decision 同时为真。
 * 纯函数：返回 {card,result,consumed,reason}，不会派发、调用模型或改入参。
 */
export function applyWorkTurn(cardInput, turnInput, { now = Date.now() } = {}) {
  const at = resolveNow(now); let card = normalizeWorkCard(cardInput, { now: at });
  const turn = normalizeTurnInput(turnInput, at);
  if (!turn.runId) return { card, consumed: false, reason: 'missing_run_id', result: null };
  if (hasOwn(card.progression.consumedRuns, turn.runId)) return { card, consumed: false, reason: 'duplicate_run', result: null };
  if (WORK_TERMINAL_STATUSES.includes(card.status)) return { card, consumed: false, reason: 'terminal_card', result: null };
  if (turn.roleId && turn.roleId !== card.roleId) return { card, consumed: false, reason: 'role_mismatch', result: null };
  const st = card.stepStates[card.currentStepId]; st.__id = card.currentStepId;
  const receiptResults = []; const duplicates = []; const inapplicable = []; const seenIds = new Set();
  let progress = false, actedObserved = false, noActionObserved = false, failed = false, unknown = false;
  const progressEvents = []; const intents = []; let invalidDecision = '';
  for (const raw of turn.receipts) {
    const checked = normalizeHostReceipt(raw, { now: at }); if (!checked.ok) { inapplicable.push({ code: checked.code }); continue; }
    const receipt = checked.receipt;
    if (seenIds.has(receipt.receiptId) || hasOwn(card.progression.consumedReceipts, receipt.receiptId)) { duplicates.push(receipt.receiptId); continue; }
    if (receipt.roleId && receipt.roleId !== card.roleId) { inapplicable.push({ receiptId: receipt.receiptId, code: 'role_mismatch' }); continue; }
    if (receipt.projectId && card.id && receipt.projectId !== card.id) { inapplicable.push({ receiptId: receipt.receiptId, code: 'project_mismatch' }); continue; }
    if (receipt.runId !== turn.runId) { inapplicable.push({ receiptId: receipt.receiptId, code: 'run_mismatch' }); continue; }
    const receiptStep = receipt.stepId || turn.stepId || card.currentStepId;
    if (receiptStep !== card.currentStepId) { inapplicable.push({ receiptId: receipt.receiptId, code: 'step_mismatch' }); continue; }
    seenIds.add(receipt.receiptId);
    if (receipt.status === 'failed') { failed = true; receiptResults.push({ receiptId: receipt.receiptId, outcome: 'failed' }); continue; }
    if (receipt.status === 'unknown') { unknown = true; receiptResults.push({ receiptId: receipt.receiptId, outcome: 'unknown' }); continue; }
    if (receipt.status === 'no_action') { noActionObserved = true; receiptResults.push({ receiptId: receipt.receiptId, outcome: 'no_action' }); continue; }
    const event = qualifyProgress(card, st, receipt, at);
    if (event) { recordProgressEvent(card, st, receipt, event, at); progress = true; progressEvents.push({ receiptId: receipt.receiptId, kind: event.kind, ref: event.ref }); }
    let decidedHere = false;
    if (receipt.decision) {
      if (receipt.decision === 'complete') {
        if (!card.doneWhen) invalidDecision = 'doneWhen_missing'; else if (!receipt.doneWhenMet) invalidDecision = 'doneWhen_not_met'; else { intents.push({ intent: 'complete', receiptId: receipt.receiptId }); decidedHere = true; }
      } else if (receipt.decision === 'wait' || receipt.decision === 'abandon') {
        if (!receipt.reason) invalidDecision = receipt.decision === 'wait' ? 'wait_reason_missing' : 'abandon_reason_missing'; else { intents.push({ intent: receipt.decision, receiptId: receipt.receiptId, reason: receipt.reason, awaiting: receipt.awaiting, resumeAfter: receipt.resumeAfter }); decidedHere = true; }
      }
    }
    if (!event && !decidedHere) { actedObserved = true; receiptResults.push({ receiptId: receipt.receiptId, outcome: 'acted_only' }); }
    else receiptResults.push({ receiptId: receipt.receiptId, outcome: event && decidedHere ? 'progress+decision' : event ? 'progress' : 'decision', progress: Boolean(event), decision: decidedHere });
  }
  delete st.__id;
  if (turn.receipts.length === 0) noActionObserved = true; else if (seenIds.size === 0 && inapplicable.length > 0) unknown = true;
  const distinctIntents = [...new Set(intents.map((x) => x.intent))];
  let decision = intents.length > 0 && distinctIntents.length === 1; let decisionIntent = null;
  if (intents.length > 1 && distinctIntents.length > 1) { invalidDecision = 'conflicting_decisions'; decision = false; }
  if (decision) { const selected = intents.find((x) => x.intent === distinctIntents[0]); decisionIntent = { intent: selected.intent, reason: selected.reason || '', awaiting: selected.awaiting || '', resumeAfter: selected.resumeAfter ?? null }; }
  const outcomes = []; if (progress) outcomes.push('progress'); if (decision) outcomes.push('decision'); if (unknown) outcomes.push('unknown'); if (failed) outcomes.push('failed'); if (actedObserved) outcomes.push('acted_only'); if (noActionObserved) outcomes.push('no_action');
  if (!outcomes.length) outcomes.push('no_action');
  const outcome = progress ? 'progress' : decision ? 'decision' : unknown ? 'unknown' : failed ? 'failed' : actedObserved ? 'acted_only' : 'no_action';
  const result = { runId: turn.runId, roleId: card.roleId, projectId: card.id, stepId: card.currentStepId, at, outcome, outcomes, progress, decision, actedOnly: actedObserved, noAction: noActionObserved || (!progress && !decision && !actedObserved && !unknown && !failed), failed, unknown, productive: progress || decision, progressEvents, decisionIntent, invalidDecision: invalidDecision || '', receipts: receiptResults, duplicates, inapplicable, receiptIds: [...seenIds] };
  if (seenIds.size === 0 && inapplicable.length > 0) return { card, consumed: false, reason: 'no_applicable_receipt', result };
  if (seenIds.size === 0 && duplicates.length > 0 && turn.receipts.length > 0) return { card, consumed: false, reason: 'duplicate_receipts', result };
  for (const id of seenIds) card.progression.consumedReceipts[id] = { runId: turn.runId, at, consumedAt: at, outcome };
  card.progression.consumedRuns[turn.runId] = { at: turn.at ?? at, consumedAt: at, outcome, outcomes: [...outcomes], progress, decision, receiptIds: [...seenIds] };
  card = markTurnState(card, st, result, at);
  return { card, consumed: true, reason: 'consumed', result };
}
/** 顺序消费多个 turn；同一 runId 重放不重复结算。 */
export function applyWorkTurns(cardInput, turns = [], { now = Date.now() } = {}) {
  let card = normalizeWorkCard(cardInput, { now }); const results = [];
  for (const turn of Array.isArray(turns) ? turns : []) { const applied = applyWorkTurn(card, turn, { now }); card = applied.card; results.push({ consumed: applied.consumed, reason: applied.reason, result: applied.result }); }
  return { card, results };
}

/**
 * 外部新材料到达：只处理当前等待中的卡；必须是能通过同一证据门槛的宿主回执（新来源落库摘记/可追溯纠错/新版作品）。
 * 纯函数返回 {card,released,material,reason}；不启动模型、不创建发送资格，释放后仍由外层预算/安静时段决定是否可选。
 */
export function registerNewMaterial(cardInput, receiptInput, { now = Date.now() } = {}) {
  const at = resolveNow(now); const card = normalizeWorkCard(cardInput, { now: at }); const st = card.stepStates[card.currentStepId]; st.__id = card.currentStepId;
  if (WORK_TERMINAL_STATUSES.includes(card.status)) { delete st.__id; return { card, released: false, material: null, reason: 'terminal_card' }; }
  if (st.status !== 'waiting') { delete st.__id; return { card, released: false, material: null, reason: 'not_waiting' }; }
  const checked = normalizeHostReceipt(receiptInput, { now: at }); if (!checked.ok) { delete st.__id; return { card, released: false, material: null, reason: checked.code }; }
  const receipt = checked.receipt;
  if ((receipt.roleId && receipt.roleId !== card.roleId) || (receipt.projectId && card.id && receipt.projectId !== card.id)) { delete st.__id; return { card, released: false, material: null, reason: 'scope_mismatch' }; }
  if (hasOwn(card.progression.consumedReceipts, receipt.receiptId)) { delete st.__id; return { card, released: false, material: null, reason: 'duplicate_receipt' }; }
  const event = qualifyProgress(card, st, receipt, at); if (!event) { delete st.__id; return { card, released: false, material: null, reason: 'not_new_material' }; }
  recordProgressEvent(card, st, receipt, event, at); delete st.__id;
  card.progression.consumedReceipts[receipt.receiptId] = { runId: receipt.runId, at, consumedAt: at, outcome: 'material_arrival' };
  st.noProgress = 0; st.actedOnlyStreak = 0; st.noActionStreak = 0; st.failureStreak = 0; st.unknownStreak = 0; st.status = 'active'; st.awaiting = null; st.awaitingSince = null; st.pausedUntil = null; st.resumeAfter = null; st.blockedReason = '';
  st.lastProgressAt = at; st.lastMeaningfulAt = at; st.reviewDueAt = at + REVIEW_AFTER_MS; st.reviewAcknowledgedAt = 0; st.reviewNeeded = false; card.status = 'active'; card.updatedAt = at;
  const material = { kind: event.kind, ref: event.ref, receiptId: receipt.receiptId, at }; card.lastMaterialAt = at;
  return { card: mirrorWorkCard(card, at), released: true, material, reason: 'released_by_new_material' };
}

/** 纯判定：当前步骤此刻是否可考虑；不检查外层预算、前台/安静时段、进程锁等，外层仍需自行过闸。 */
export function isStepActionable(cardInput, { now = Date.now() } = {}) {
  const at = resolveNow(now); const card = normalizeWorkCard(cardInput, { now: at }); const st = card.stepStates[card.currentStepId];
  if (WORK_TERMINAL_STATUSES.includes(card.status) || WORK_TERMINAL_STATUSES.includes(st.status)) return { actionable: false, reason: 'terminal' };
  if (st.reviewNeeded) return { actionable: false, reason: 'review_due' };
  if (st.status === 'waiting') {
    if (st.awaiting === WAITING_NEW_MATERIAL || !st.resumeAfter || at < st.resumeAfter) return { actionable: false, reason: 'awaiting_material' };
    return { actionable: true, reason: 'wait_due' };
  }
  if (st.status === 'paused') { if (!st.pausedUntil || at < st.pausedUntil) return { actionable: false, reason: 'step_paused' }; return { actionable: true, reason: 'pause_elapsed' }; }
  if (st.awaiting) return { actionable: false, reason: 'awaiting_material' };
  if (st.pausedUntil && at < st.pausedUntil) return { actionable: false, reason: 'step_paused' };
  return { actionable: true, reason: 'actionable' };
}
/** 到期复盘列表（只读描述；不派发、不调用模型、不改变状态）。 */
export function listDueWorkReviews(cardInputs = [], { now = Date.now() } = {}) {
  const at = resolveNow(now); const due = [];
  for (const input of Array.isArray(cardInputs) ? cardInputs : []) { const card = normalizeWorkCard(input, { now: at }); if (WORK_TERMINAL_STATUSES.includes(card.status)) continue; const st = card.stepStates[card.currentStepId]; if (st.reviewNeeded) due.push({ projectId: card.id, seedId: card.seedId || '', stepId: card.currentStepId, title: card.title, status: st.status, awaiting: st.awaiting, lastProgressAt: st.lastProgressAt, lastMeaningfulAt: st.lastMeaningfulAt, reviewDueAt: st.reviewDueAt, reason: 'seven_days_without_change' }); }
  return due;
}
/** 人/外层看过复盘后重置复盘计时（不是进展、不唤醒、不解除等待或暂停）。 */
export function acknowledgeWorkReview(cardInput, { now = Date.now() } = {}) {
  const at = resolveNow(now); const card = normalizeWorkCard(cardInput, { now: at }); const st = card.stepStates[card.currentStepId];
  if (!WORK_TERMINAL_STATUSES.includes(st.status)) { st.reviewAcknowledgedAt = at; st.reviewDueAt = at + REVIEW_AFTER_MS; st.reviewNeeded = false; card.reviewAcknowledgedAt = at; }
  return mirrorWorkCard(card, at);
}

// ---------- 纯选择与旧排序旁路对照 ----------
/** 已知步骤类型到驱动维度的宿主映射（主维在前，最多两维）。未知类型不猜关键词，由旧 motivation.labels 回退。 */
export const STEP_TYPE_DRIVES = Object.freeze({
  compare_sources: Object.freeze(['求知']), verify_source: Object.freeze(['求知']), explain_concept: Object.freeze(['求知']), research_gap: Object.freeze(['求知']), fact_check: Object.freeze(['求知']), synthesize_evidence: Object.freeze(['求知', '完成']),
  make_chart: Object.freeze(['创作']), make_card: Object.freeze(['创作']), make_artifact: Object.freeze(['创作']), write_story: Object.freeze(['创作']), edit_draft: Object.freeze(['创作']), create_work: Object.freeze(['创作']), draft_outline: Object.freeze(['创作', '完成']),
  observe_phenomenon: Object.freeze(['好奇']), inspect_phenomenon: Object.freeze(['好奇']), ask_question: Object.freeze(['好奇']), brainstorm_question: Object.freeze(['好奇']),
  explore_source: Object.freeze(['探索']), try_channel: Object.freeze(['探索']), browse_public_leads: Object.freeze(['探索']), search_sources: Object.freeze(['探索', '求知']),
  draft_explanation: Object.freeze(['表达']), explain_difference: Object.freeze(['表达']), write_note_summary: Object.freeze(['表达']), compose_message: Object.freeze(['表达']),
  organize_notes: Object.freeze(['整理']), index_evidence: Object.freeze(['整理']), dedupe_notes: Object.freeze(['整理']), classify_evidence: Object.freeze(['整理']),
  final_check: Object.freeze(['完成']), wrap_up: Object.freeze(['完成']), submit_artifact: Object.freeze(['完成']), finish_remaining_criteria: Object.freeze(['完成']),
  share_with_peer: Object.freeze(['社交']), reply_friend: Object.freeze(['社交']), discuss_contextually: Object.freeze(['社交']), appropriate_follow_up: Object.freeze(['社交', '表达']),
});
/** 解析当前步骤匹配维度：显式宿主映射 > 已知步骤类型 > 未知类型时旧 motivation 标签前两维。 */
export function driveMatchesForStep(project, stepInput = null, { legacyResult = null, now = Date.now() } = {}) {
  const at = resolveNow(now); const card = normalizeWorkCard(project, { now: at });
  const step = stepInput ? { ...stepInput, id: stepInput.id || card.currentStepId } : card.steps.find((s) => s.id === card.currentStepId) || card.steps[0];
  let list = null; let source = 'none'; const explicit = step?.driveMatches ?? card.driveMatches ?? null;
  if (explicit !== null && explicit !== undefined) { try { const norm = normalizeDriveMatches(explicit); if (norm.length) { list = norm.map((m) => m.dimension); source = 'explicit'; } } catch { list = null; } }
  if (!list && step?.type && hasOwn(STEP_TYPE_DRIVES, step.type)) { list = [...STEP_TYPE_DRIVES[step.type]]; source = 'step_type'; }
  if (!list) {
    const old = legacyResult || scoreProject(card, { now: at, config: { probeRate: 0 }, random: () => 1 });
    const labels = Array.isArray(old.labels) ? old.labels.map((x) => x.label).filter((x) => DRIVE_KEYS.includes(x)) : [];
    if (labels.length) { list = [...new Set(labels)].slice(0, 2); source = 'legacy_labels'; }
  }
  const dimensions = list ? list.filter((x) => DRIVE_KEYS.includes(x)).slice(0, 2) : [];
  const weights = dimensions.length === 2 ? [0.7, 0.3] : dimensions.length === 1 ? [1] : [];
  return { dimensions, weights, source: dimensions.length ? source : 'none', stepType: step?.type || '' };
}
function resolveDriveValues({ driveState, driveValues, values, drives } = {}, now) {
  const source = driveValues ?? values ?? drives ?? driveState;
  if (!source || typeof source !== 'object') return {};
  if (source.dimensions && source.ruleVersion !== undefined) return readDriveValues(source, now);
  if (source.values && typeof source.values === 'object' && source.dimensions) return source.values;
  const out = {}; for (const key of DRIVE_KEYS) { const raw = source[key]; const value = raw && typeof raw === 'object' ? raw.value : raw; if (typeof value === 'number' && Number.isFinite(value)) out[key] = value; }
  return out;
}
/** 比较两个已评分诊断项：finalScore 高者先；同分有证据/续作(hasContinuation)先；再按稳定 projectId/stepId/seedId。 */
export function compareWorkRank(a, b) {
  const diff = Number(b.finalScore) - Number(a.finalScore);
  if (Math.abs(diff) > 1e-12) return diff > 0 ? 1 : -1;
  if (Boolean(a.hasContinuation) !== Boolean(b.hasContinuation)) return a.hasContinuation ? -1 : 1;
  const ak = [String(a.projectId || a.seedId || ''), String(a.stepId || ''), String(a.seedId || '')].join('\u0000'); const bk = [String(b.projectId || b.seedId || ''), String(b.stepId || ''), String(b.seedId || '')].join('\u0000');
  return ak < bk ? -1 : ak > bk ? 1 : 0;
}
/**
 * 给已经过硬门禁的候选排序；只读、不创建任务。返回新排序、旧排序旁路与逐项解释。
 * options: projects[], driveState|driveValues|values, now, threshold(默认.38), outerGateAllowed(默认true),
 * config/preferences/signals/random 用于旧 scoreProject；legacyEvaluate 可注入等价旧评分器（重放/测试固定旧分）。
 * 新分=旧规则原始总分(含旧扣分/偏好,默认关闭随机探测)+驱动D；低于阈值不选中；外层闸否决/低于阈值/无候选时 selected=null。
 */
export function selectNextWork({ projects = [], driveState, driveValues, values, drives, now = Date.now(), threshold = DEFAULT_SELECTION_THRESHOLD, outerGateAllowed = true, config = {}, preferences = {}, signals = {}, random = () => 1, legacyEvaluate = scoreProject } = {}) {
  const at = resolveNow(now); const limit = Number.isFinite(Number(threshold)) ? Number(threshold) : DEFAULT_SELECTION_THRESHOLD;
  const empty = { selected: null, reason: 'no_projects', threshold: limit, ranked: [], legacyRanked: [], comparison: [] };
  if (outerGateAllowed === false) return { ...empty, reason: 'outer_gate' };
  if (!Array.isArray(projects) || projects.length === 0) return empty;
  const driveVals = resolveDriveValues({ driveState, driveValues, values, drives }, at);
  const evalConfig = { ...config, probeRate: config.probeRate ?? 0, threshold: limit };
  const filtered = []; const blocked = [];
  for (const input of projects) {
    const card = normalizeWorkCard(input, { now: at }); const step = card.steps.find((s) => s.id === card.currentStepId) || card.steps[0]; const st = card.stepStates[card.currentStepId];
    const actionable = isStepActionable(card, { now: at }); const projectId = String(card.id || '');
    if (!actionable.actionable) { blocked.push({ projectId, seedId: card.seedId || '', stepId: card.currentStepId, title: card.title, finalScore: null, eligible: false, eliminatedReason: actionable.reason }); continue; }
    const old = legacyEvaluate(card, { now: at, signals, config: evalConfig, random, preferences });
    const rawScore = Number(old?.score ?? old?.total ?? old?.base ?? 0); const base = Number.isFinite(rawScore) ? rawScore : 0;
    const match = driveMatchesForStep(card, step, { legacyResult: old, now: at });
    let scored;
    try { scored = scoreCandidateWithDrives({ baseScore: base, matches: match.dimensions, values: driveVals }); }
    catch (error) { blocked.push({ projectId, seedId: card.seedId || '', stepId: card.currentStepId, title: card.title, finalScore: null, eligible: false, eliminatedReason: 'score_error:' + error.message }); continue; }
    const hasEvidence = card.evidenceRefs.length > 0 || card.artifactRefs.length > 0 || st.lastProgressAt > 0;
    const hasContinuation = hasEvidence || st.attempts > 0;
    const finalScore = scored.finalScore; const passes = finalScore + 1e-9 >= limit;
    filtered.push({
      projectId, seedId: card.seedId || '', stepId: card.currentStepId, title: card.title, question: card.question, nextStep: step.nextStep, doneWhen: step.doneWhen || card.doneWhen,
      type: step.type, matches: match.dimensions, matchWeights: scored.terms.map((t) => t.weight), matchSource: match.source,
      baseScore: base, oldBase: old?.base ?? null, oldScore: base, deductions: clone(old?.deductions || []), preferenceAdjustment: old?.preferenceAdjustment ?? 0, exploration: clone(old?.exploration || null),
      driveAdjustment: scored.adjustment, rawDriveAdjustment: scored.rawAdjustment, driveTerms: scored.terms, finalScore, score: finalScore,
      hasEvidence, hasContinuation, attempts: st.attempts, evidenceCount: card.evidenceRefs.length, artifactCount: card.artifactRefs.length,
      passesThreshold: passes, eligible: passes, eliminatedReason: passes ? '' : 'below_threshold',
    });
  }
  const ranked = filtered.slice().sort(compareWorkRank);
  ranked.forEach((item, index) => { item.rank = index + 1; });
  const legacySorted = filtered.slice().sort((a, b) => { const d = b.oldScore - a.oldScore; if (Math.abs(d) > 1e-12) return d > 0 ? 1 : -1; return a.projectId < b.projectId ? -1 : a.projectId > b.projectId ? 1 : 0; });
  const legacyRanked = legacySorted.map((item, index) => ({ projectId: item.projectId, seedId: item.seedId, stepId: item.stepId, title: item.title, oldScore: item.oldScore, baseScore: item.baseScore, threshold: limit, wouldSelect: item.oldScore + 1e-9 >= limit, rank: index + 1 }));
  const legacyPos = new Map(legacySorted.map((item, index) => [item.projectId + '\u0000' + item.stepId, index + 1]));
  for (const item of filtered) { const oldRank = legacyPos.get(item.projectId + '\u0000' + item.stepId); item.legacyRank = oldRank; item.legacyWouldSelect = item.oldScore + 1e-9 >= limit; item.changedFromLegacy = oldRank !== item.rank; }
  const comparison = filtered.slice().sort((a, b) => a.rank - b.rank).map((item) => ({ projectId: item.projectId, stepId: item.stepId, title: item.title, oldScore: item.oldScore, newScore: item.finalScore, driveAdjustment: item.driveAdjustment, oldRank: item.legacyRank, newRank: item.rank, changed: item.changedFromLegacy, wouldSelectOld: item.legacyWouldSelect, wouldSelectNew: item.passesThreshold }));
  const winner = ranked.find((item) => item.passesThreshold);
  const resultBase = { threshold: limit, ranked, legacyRanked, comparison, blocked, driveValues: driveVals };
  if (!winner) return { ...resultBase, selected: null, reason: filtered.length ? 'below_threshold' : 'no_actionable' };
  const card = normalizeWorkCard(projects.find((input) => { const c = normalizeWorkCard(input, { now: at }); return String(c.id || '') === winner.projectId && c.currentStepId === winner.stepId && (c.seedId || '') === winner.seedId; }), { now: at });
  const selection = {
    selectionId: 'sel_' + sha256(['work-selection', winner.projectId, winner.seedId, winner.stepId, String(at)].join('\n')).slice(0, 24),
    projectId: card.id, seedId: card.seedId || '', stepId: card.currentStepId, title: winner.title, question: winner.question, nextStep: winner.nextStep, doneWhen: winner.doneWhen,
    sourceRefs: [...card.sourceRefs], evidenceRefs: [...card.evidenceRefs], artifactRefs: [...card.artifactRefs], gapKey: card.gapKey, awaiting: null, resumeAfter: null,
    score: winner.finalScore, baseScore: winner.baseScore, driveAdjustment: winner.driveAdjustment, matches: winner.matches, matchSource: winner.matchSource, rank: winner.rank, selectedAt: at,
  };
  return { ...resultBase, selected: selection, reason: 'selected' };
}
