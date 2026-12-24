// 自主性二期 B/C · work-cards 纯规则定向验收。零文件/网络/模型调用。
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  WORK_CARD_STATUSES, WORK_TERMINAL_STATUSES, OUTCOME_NAMES, STALL_PAUSE_AFTER, STALL_WAIT_AFTER, STEP_PAUSE_MS, REVIEW_AFTER_MS, DEFAULT_SELECTION_THRESHOLD,
  SEED_SOURCE_TYPES, INTEREST_SEEDS, STEP_TYPE_DRIVES, WAITING_NEW_MATERIAL, getInterestSeed, availableInterestSeeds, seedToWorkCard,
  normalizeCardText, normalizeCardTitle, normalizeTopicKey, topicKey, workCardKey, sameWorkTopic, normalizeWorkCard, mergeWorkCards, dedupeWorkCards, normalizeSourceRefs, sourceFingerprint,
  normalizeEvidenceContent, normalizedContentDigest, canonicalReceiptStatus, normalizeHostReceipt, canonicalArtifactVersion,
  applyWorkTurn, applyWorkTurns, registerNewMaterial, isStepActionable, listDueWorkReviews, acknowledgeWorkReview, evidenceSignature,
  driveMatchesForStep, compareWorkRank, selectNextWork,
} from '../core/life/work-cards.js';
import { createDefaultDriveState, applyDriveEvents, readDriveValues } from '../core/life/drives.js';

const HOUR = 3600_000; const DAY = 24 * HOUR;
const T0 = Date.UTC(2026, 11, 17, 2, 0, 0);
const near = (actual, expected, eps = 1e-12, msg = '') => { assert.ok(Number.isFinite(actual), msg + ' finite actual=' + actual); assert.ok(Math.abs(actual - expected) <= eps, msg + ' expected ' + expected + ', got ' + actual); };
const CARD = { id: 'whale-project', roleId: 'cetus', title: '鲸群录音的采样差异', question: '两类鲸群的公开录音采样方式有哪些差异？', nextStep: '核对第二份公开记录的采样条件', doneWhen: '形成两份可追溯记录的可比对照，并列出不能判断的部分', status: 'active', createdAt: T0, updatedAt: T0, stepType: 'compare_sources' };
const makeCard = (extra = {}) => normalizeWorkCard({ ...CARD, ...extra }, { now: extra.now || T0 });
const noteReceipt = (id, extra = {}) => ({ receiptId: id, roleId: 'cetus', runId: 'run-' + id, stepId: 'step-1', tool: 'notes', action: 'save', resourceId: 'note:whale-1', beforeHash: '', afterHash: 'hash:' + id, sourceRefs: ['public:record:A'], status: 'ok', at: T0, ...extra });
const searchReceipt = (id, extra = {}) => ({ receiptId: id, roleId: 'cetus', runId: 'run-' + id, stepId: 'step-1', tool: 'web_search', action: 'search', resourceId: 'web:query', status: 'ok', at: T0, ...extra });
const run = (card, runId, receipts, now, extra = {}) => applyWorkTurn(card, { runId, roleId: 'cetus', receipts, ...extra }, { now });
const stOf = (card) => card.stepStates[card.currentStepId];

export async function runAutonomyV2WorkTests({ testCase } = {}) {
  const runCase = typeof testCase === 'function' ? testCase : standaloneCase;

  await runCase('Work W1: 可选本地种子库、宿主策略提名、种子不是证据', async () => {
    assert.ok(INTEREST_SEEDS.length >= 3); assert.equal(new Set(INTEREST_SEEDS.map((s) => s.id)).size, INTEREST_SEEDS.length);
    for (const seed of INTEREST_SEEDS) {
      for (const field of ['id', 'title', 'question', 'firstStep', 'doneWhen', 'sourceType']) assert.ok(typeof seed[field] === 'string' && seed[field].length > 0, seed.id + ' ' + field);
      assert.ok(Array.isArray(seed.requiredCapabilities) && seed.requiredCapabilities.length > 0); assert.ok(Array.isArray(seed.requiredTools) && seed.requiredTools.length > 0);
      assert.equal(seed.isEvidence, false); assert.ok(Object.isFrozen(seed)); assert.ok([SEED_SOURCE_TYPES.PUBLIC_OBSERVATION, SEED_SOURCE_TYPES.LOCAL_CREATION].includes(seed.sourceType));
    }
    assert.ok(INTEREST_SEEDS.some((s) => s.sourceType === 'public_observation' && /鲸群|采样/.test(s.title + s.question)));
    assert.ok(INTEREST_SEEDS.some((s) => s.sourceType === 'local_creation' && /月相/.test(s.title + s.question)));
    assert.ok(INTEREST_SEEDS.some((s) => s.sourceType === 'local_creation' && /三段式/.test(s.title + s.question)));
    const none = availableInterestSeeds({}); assert.equal(none.available, false); assert.deepEqual(none.seeds, []); assert.equal(none.reason, 'no_compliant_seed');
    const booleansOnly = availableInterestSeeds({ publicContext: true, allowedSourceTypes: ['private_chat'] }); assert.equal(booleansOnly.available, false);
    const publicSeeds = INTEREST_SEEDS.filter((s) => s.sourceType === 'public_observation'); const localSeeds = INTEREST_SEEDS.filter((s) => s.sourceType === 'local_creation');
    const union = (list, key) => [...new Set(list.flatMap((s) => s[key]))];
    const publicAllowed = availableInterestSeeds({ allowedSourceTypes: ['public_observation'], capabilities: union(publicSeeds, 'requiredCapabilities'), tools: union(publicSeeds, 'requiredTools') });
    assert.equal(publicAllowed.available, true); assert.ok(publicAllowed.seeds.length === publicSeeds.length); assert.ok(publicAllowed.seeds.every((s) => s.sourceType === 'public_observation'));
    assert.ok(publicAllowed.rejected.some((r) => r.reason === 'source_type_not_allowed'));
    const localAllowed = availableInterestSeeds({ allowedSourceTypes: ['local_creation'], capabilities: union(localSeeds, 'requiredCapabilities'), tools: union(localSeeds, 'requiredTools') });
    assert.equal(localAllowed.available, true); assert.ok(localAllowed.seeds.length === localSeeds.length); assert.ok(localAllowed.seeds.every((s) => s.sourceType === 'local_creation'));
    const missingTool = availableInterestSeeds({ allowedSourceTypes: ['public_observation'], capabilities: union(publicSeeds, 'requiredCapabilities'), tools: [] });
    assert.equal(missingTool.available, false); assert.ok(missingTool.rejected.filter((r) => publicSeeds.some((s) => s.id === r.id)).every((r) => r.reason === 'missing_tool'));
    const missingCap = availableInterestSeeds({ allowedSourceTypes: ['public_observation'], capabilities: [], tools: union(publicSeeds, 'requiredTools') });
    assert.equal(missingCap.available, false); assert.ok(missingCap.rejected.filter((r) => publicSeeds.some((s) => s.id === r.id)).every((r) => r.reason === 'missing_capability'));
    const candidate = seedToWorkCard('seed-local-moon-phase-card-v1', { now: T0, roleId: 'vela' });
    assert.equal(candidate.status, 'candidate'); assert.equal(candidate.roleId, 'vela'); assert.equal(candidate.seedId, 'seed-local-moon-phase-card-v1'); assert.equal(candidate.isSeed, true); assert.equal(candidate.isEvidence, false); assert.equal(candidate.origin.kind, 'seed');
    assert.ok(candidate.question && candidate.nextStep === normalizeCardText(getInterestSeed('seed-local-moon-phase-card-v1').firstStep, 800) && candidate.doneWhen); assert.deepEqual(candidate.evidenceRefs, []); assert.deepEqual(candidate.artifactRefs, []); assert.deepEqual(candidate.sourceRefs, []);
    assert.throws(() => seedToWorkCard('invented-model-seed', { now: T0 }), /未知/); assert.equal(getInterestSeed('seed-local-three-part-ending-v1').sourceType, 'local_creation');
  });

  await runCase('Work W2: 旧 project 惰性补卡、NFKC/空白/标点去重、合并保留终止历史与明示恢复', async () => {
    const legacy = { id: 'legacy-1', roleId: 'cetus', title: '  鲸群　叫声差异！  ', question: '同一种鲸，在不同群体中是否有稳定的叫声差异？ ', next: '  先核对第二份记录的采样条件  ', nextStep: '', status: 'active', createdAt: T0 - DAY, updatedAt: T0 - HOUR, evidenceRefs: ['ev-old'], color: 'blue', nested: { keep: 1 }, origin: { kind: 'legacy', source: 'old', seenAt: T0 - DAY }, stepType: 'compare_sources' };
    const snapshot = JSON.stringify(legacy);
    const card = normalizeWorkCard(legacy, { now: T0 });
    assert.equal(JSON.stringify(legacy), snapshot, '不得改写入参'); assert.equal(card.title, '鲸群 叫声差异!'); assert.equal(card.question, '同一种鲸,在不同群体中是否有稳定的叫声差异?');
    assert.equal(card.nextStep, '先核对第二份记录的采样条件'); assert.equal(card.doneWhen, ''); assert.deepEqual(card.sourceRefs, []); assert.equal(card.gapKey, ''); assert.equal(card.awaiting, null); assert.deepEqual(card.artifactRefs, []); assert.equal(card.resumeAfter, null);
    assert.equal(card.status, 'active'); assert.equal(card.color, 'blue'); assert.deepEqual(card.nested, { keep: 1 }); assert.equal(card.steps.length, 1); assert.equal(card.currentStepId, 'step-1'); assert.deepEqual(card.evidenceRefs, ['ev-old']); assert.equal(card.titleKey, '鲸群叫声差异');
    assert.deepEqual(normalizeWorkCard(card, { now: T0 }), card, '规范化幂等'); assert.equal(card.createdAt, T0 - DAY); assert.equal(card.updatedAt, T0 - HOUR);
    const seeded = seedToWorkCard('seed-public-whale-sampling-v1', { now: T0 }); assert.ok(seeded.steps[0].doneWhen && seeded.steps[0].question);
    assert.equal(normalizeTopicKey('  Whale  Notes：月相卡！ '), normalizeTopicKey('whale notes 月相卡')); assert.equal(topicKey('Ａ：B！', '问题？'), topicKey('a b', '问题'));
    assert.equal(normalizeTopicKey('**鲸群**、叫声差异'), normalizeTopicKey('鲸群叫声差异'));
    const sameA = makeCard({ id: 'same-a', title: 'Whale Notes：月相卡！', question: '同题，问题？' }); const sameB = makeCard({ id: 'same-b', title: 'whale notes 月相卡', question: '同题问题' });
    assert.ok(workCardKey(sameA) === workCardKey(sameB)); assert.equal(sameWorkTopic(sameA, sameB), true); assert.equal(sameWorkTopic(sameA, makeCard({ roleId: 'vela' })), false, '角色隔离');
    const withQuestion = makeCard({ id: 'q1', question: '为什么月相会逐日变化？' }); const withOtherQuestion = makeCard({ id: 'q2', question: '月相观测卡应包含哪些日期和天气？' }); assert.equal(sameWorkTopic(withQuestion, withOtherQuestion), false, '同题但问题不同不合并');
    const a = makeCard({ id: 'dup-a', evidenceRefs: ['ev-a'], sourceRefs: ['public:a'], note: 'legacy-a' }); const b = makeCard({ id: 'dup-b', evidenceRefs: ['ev-b'], sourceRefs: ['public:b'] });
    const deduped = dedupeWorkCards([a, b, makeCard({ roleId: 'vela', id: 'other-role' })], { now: T0 + HOUR });
    assert.equal(deduped.length, 2); const merged = deduped.find((c) => c.roleId === 'cetus'); assert.deepEqual(merged.evidenceRefs.sort(), ['ev-a', 'ev-b']); assert.deepEqual(merged.sourceRefs.sort(), ['public:a', 'public:b']);
    const abandoned = makeCard({ id: 'history', status: 'abandoned', retiredAt: T0 - HOUR, evidenceRefs: ['ev-old'] }); const incoming = makeCard({ id: 'new-copy', status: 'active', evidenceRefs: ['ev-new'] });
    const kept = mergeWorkCards(abandoned, incoming, { now: T0 }); assert.equal(kept.merged, true); assert.equal(kept.restored, false); assert.equal(kept.card.status, 'abandoned'); assert.ok(kept.card.evidenceRefs.includes('ev-old') && kept.card.evidenceRefs.includes('ev-new'));
    assert.equal(dedupeWorkCards([incoming, abandoned], { now: T0 })[0].status, 'abandoned', '换顺序也不能让放弃项复活');
    const completed = makeCard({ id: 'done-history', status: 'completed', completedAt: T0 - DAY }); assert.equal(mergeWorkCards(completed, makeCard({ id: 'revived-claim' }), { now: T0 }).card.status, 'completed');
    const reopened = mergeWorkCards(abandoned, incoming, { now: T0 + HOUR, explicitRestore: true }); assert.equal(reopened.restored, true); assert.equal(reopened.card.status, 'active'); assert.equal(reopened.card.reopenCount, 1); assert.ok(reopened.card.previousAbandonedAt > 0); assert.ok(reopened.card.evidenceRefs.includes('ev-old'));
    assert.equal(WORK_CARD_STATUSES.length, 6); assert.deepEqual([...WORK_TERMINAL_STATUSES], ['completed', 'abandoned']);
  });

  await runCase('Work W3: 真实落库的新来源摘记才算 progress；样式/时间戳/reasoning 归一、重复与 acted_only', async () => {
    assert.equal(canonicalReceiptStatus('saved'), 'ok'); assert.equal(canonicalReceiptStatus('timeout'), 'unknown'); assert.equal(canonicalReceiptStatus('error'), 'failed'); assert.equal(canonicalReceiptStatus('noop'), 'no_action'); assert.equal(canonicalReceiptStatus(''), 'unknown');
    const styleA = { title: '**Whale A**', text: 'Sample   rate 44.1kHz.\n生成时间：2026-12-17 02:00\n记录日期：2026-12-17T02:00:00Z\n- 结论：需要第二份样本。', reasoning: '这是第一遍推理，会随模型变化。' };
    const styleB = { title: 'whale a', text: 'Sample rate 44.1kHz.\n更新时间: 2026/12/17 09:00\n记录日期：2026年12月17日 02:00\n结论：需要第二份样本。', reasoning: '完全不同的 reasoning 文本', style: 'markdown-v2' };
    assert.equal(normalizeEvidenceContent(styleA), normalizeEvidenceContent(styleB), '样式/reasoning/时间戳样式归一'); assert.equal(normalizedContentDigest(styleA), normalizedContentDigest(styleB));
    assert.notEqual(normalizedContentDigest(styleA), normalizedContentDigest({ title: 'Whale A', text: 'Sample rate 48kHz.' }));
    const c0 = makeCard({ id: 'note-project' }); const r1 = noteReceipt('r1', { runId: 'run-notes-1', at: T0, afterHash: 'hash:style-A', afterContent: styleA, sourceRefs: [' public:record:A '] });
    const first = run(c0, 'run-notes-1', [r1], T0); const card1 = first.card;
    assert.equal(first.consumed, true); assert.equal(first.result.progress, true); assert.equal(first.result.outcome, 'progress'); assert.equal(first.result.actedOnly, false); assert.equal(card1.evidenceRefs.length, 1); assert.equal(Object.keys(card1.progression.evidenceLedger).length, 1); assert.equal(Object.keys(card1.progression.seenSources).length, 1);
    assert.equal(stOf(card1).lastProgressAt, T0); assert.equal(stOf(card1).noProgress, 0); assert.equal(stOf(card1).attempts, 1); assert.equal(c0.evidenceRefs.length, 0, '纯函数不改原卡');
    // 同源、同规范化内容，只变样式/时间戳/reasoning：即使 afterHash 不同也不能再算进展或纠错。
    const r2 = noteReceipt('r2', { runId: 'run-notes-2', action: 'update', at: T0 + 1000, beforeHash: 'hash:style-A', afterHash: 'hash:style-B-different', beforeContent: styleA, afterContent: styleB, sourceRefs: ['public:record:A'] });
    const second = run(card1, 'run-notes-2', [r2], T0 + 1000);
    assert.equal(second.result.progress, false); assert.equal(second.result.outcome, 'acted_only'); assert.equal(second.result.actedOnly, true); assert.equal(second.card.evidenceRefs.length, 1); assert.equal(Object.keys(second.card.progression.evidenceLedger).length, 1); assert.equal(stOf(second.card).lastProgressAt, T0); assert.equal(stOf(second.card).noProgress, 1);
    // 同源但语义内容真的改了（有前后差异）→ 可追溯纠错。
    const corrected = { title: 'Whale A', text: 'Sample rate 48kHz.\n记录日期：2026-12-17T02:00:00Z\n结论：需要第二份样本。' };
    const r3 = noteReceipt('r3', { runId: 'run-notes-3', action: 'update', at: T0 + 2000, beforeHash: 'hash:style-A', afterHash: 'hash:corrected', beforeContent: styleA, afterContent: corrected, sourceRefs: ['public:record:A'] });
    const third = run(second.card, 'run-notes-3', [r3], T0 + 2000);
    assert.equal(third.result.progress, true); assert.equal(third.result.progressEvents[0].kind, 'correction'); assert.equal(third.card.evidenceRefs.length, 2); assert.equal(stOf(third.card).lastProgressAt, T0 + 2000); assert.equal(stOf(third.card).noProgress, 0);
    // 同源再次保存已记录的纠错内容 → 重复。
    const repeatCorrection = noteReceipt('r3-repeat', { runId: 'run-notes-3b', action: 'update', at: T0 + 2500, beforeHash: 'h-x', afterHash: 'h-y', beforeContent: styleA, afterContent: corrected, sourceRefs: ['public:record:A'] });
    const repeated = run(third.card, 'run-notes-3b', [repeatCorrection], T0 + 2500); assert.equal(repeated.result.progress, false); assert.equal(repeated.result.outcome, 'acted_only');
    // 新独立来源 + 相同规范化内容 → 新来源证据（来源指纹参与签名）。
    const r4 = noteReceipt('r4', { runId: 'run-notes-4', at: T0 + 3000, resourceId: 'note:whale-2', afterHash: 'hash:source-B', afterContent: styleB, sourceRefs: ['public:record:B'] });
    const fourth = run(third.card, 'run-notes-4', [r4], T0 + 3000); assert.equal(fourth.result.progress, true); assert.equal(fourth.result.progressEvents[0].kind, 'new_source_note'); assert.equal(fourth.card.evidenceRefs.length, 3); assert.equal(Object.keys(fourth.card.progression.seenSources).length, 2);
    // 没有落库/只有失败、无新来源的纯读都不算 progress。
    const notPersisted = run(makeCard({ id: 'note-unpersisted' }), 'run-unpersisted', [noteReceipt('unpersisted', { runId: 'run-unpersisted', persisted: false, afterHash: 'hash:not-saved', afterContent: styleA, sourceRefs: ['public:fresh'] })], T0 + 4000);
    assert.equal(notPersisted.result.progress, false); assert.equal(notPersisted.result.outcome, 'acted_only'); assert.equal(notPersisted.card.evidenceRefs.length, 0);
    const failedNote = run(makeCard({ id: 'note-failed' }), 'run-failed-write', [noteReceipt('failed-note', { runId: 'run-failed-write', status: 'error', afterHash: 'hash:maybe', sourceRefs: ['public:fresh'] })], T0 + 5000);
    assert.equal(failedNote.result.outcome, 'failed'); assert.equal(failedNote.result.progress, false); assert.equal(failedNote.card.evidenceRefs.length, 0);
    const unrelated = run(makeCard({ id: 'note-irrelevant' }), 'run-irrelevant', [noteReceipt('irrelevant', { runId: 'run-irrelevant', relevant: false, afterHash: 'hash:irrelevant', afterContent: corrected, sourceRefs: ['public:fresh'] })], T0 + 6000);
    assert.equal(unrelated.result.progress, false); assert.equal(unrelated.result.outcome, 'acted_only');
  });

  await runCase('Work W4: 新版作品保存 progress；同版本/同哈希/重复回执只算 acted_only', async () => {
    let card = makeCard({ id: 'artifact-project', title: '月相观察卡成品', question: '怎样做一张实际观察的月相卡？', nextStep: '保存第一版观察卡', doneWhen: '保存包含至少三次实际观察的最终版月相卡', stepType: 'make_card' });
    const art = (id, version, hash, extra = {}) => ({ receiptId: id, roleId: 'cetus', runId: 'run-' + id, stepId: 'step-1', tool: 'artifact', action: 'save', resourceId: 'art:moon-card', version, status: 'ok', at: T0, afterHash: hash, ...extra });
    assert.equal(canonicalArtifactVersion('v2'), '2'); assert.equal(canonicalArtifactVersion('V2'), '2');
    const r1 = run(card, 'run-art-save-v1', [art('art-save-v1', 'v1', 'sha:artifact-v1')], T0); assert.equal(r1.result.progress, true); assert.equal(r1.result.progressEvents[0].kind, 'artifact_version'); assert.deepEqual(r1.card.artifactRefs, ['artifact:art:moon-card@1']); assert.deepEqual(r1.card.evidenceRefs, []); card = r1.card;
    const r2 = run(card, 'run-art-dup-version', [art('art-dup-version', 'v1', 'sha:different-hash')], T0 + 1000); assert.equal(r2.result.progress, false); assert.equal(r2.result.outcome, 'acted_only'); assert.equal(r2.card.artifactRefs.length, 1);
    const r3 = run(card, 'run-art-same-hash', [art('art-same-hash', 'v2', 'sha:artifact-v1')], T0 + 2000); assert.equal(r3.result.progress, false, '换个版本号但内容哈希相同不算新版'); assert.equal(r3.card.artifactRefs.length, 1);
    const r4 = run(card, 'run-art-save-v2', [art('art-save-v2', 'v2', 'sha:artifact-v2')], T0 + 3000); assert.equal(r4.result.progress, true); assert.deepEqual(r4.card.artifactRefs, ['artifact:art:moon-card@1', 'artifact:art:moon-card@2']); assert.equal(r4.card.progression.artifactLedger['art:moon-card'].lastVersion, '2'); assert.equal(stOf(r4.card).lastProgressAt, T0 + 3000);
    const replaySameReceipt = run(r4.card, 'run-art-same-id-again', [art('art-save-v2', 'v2', 'sha:artifact-v2')], T0 + 4000); assert.equal(replaySameReceipt.consumed, false); assert.equal(replaySameReceipt.reason, 'duplicate_receipts'); assert.deepEqual(replaySameReceipt.card, r4.card);
    const unsaved = run(card, 'run-art-unsaved', [art('art-unsaved', 'v9', 'sha:v9', { runId: 'run-art-unsaved', persisted: false })], T0 + 5000); assert.equal(unsaved.result.progress, false);
  });

  await runCase('Work W5: 合法等待/放弃/完成；完成必须 doneWhen 且宿主确认；非法决策降为 acted_only', async () => {
    const wait = run(makeCard({ id: 'decision-wait' }), 'run-wait', [{ receiptId: 'wait-1', roleId: 'cetus', runId: 'run-wait', stepId: 'step-1', tool: 'work', action: 'wait', status: 'ok', at: T0, reason: '等待第二份独立公开记录', awaiting: 'independent_source' }], T0);
    assert.equal(wait.result.decision, true); assert.equal(wait.result.progress, false); assert.deepEqual(wait.result.outcomes, ['decision']); assert.equal(wait.card.status, 'waiting'); assert.equal(wait.card.awaiting, 'independent_source'); assert.equal(stOf(wait.card).noProgress, 0); assert.equal(stOf(wait.card).lastProgressAt, 0); assert.equal(wait.card.evidenceRefs.length, 0); assert.equal(stOf(wait.card).reviewDueAt, T0 + REVIEW_AFTER_MS);
    const waitNoReason = run(makeCard({ id: 'decision-wait-bad' }), 'run-wait-bad', [{ receiptId: 'wait-bad', roleId: 'cetus', runId: 'run-wait-bad', stepId: 'step-1', tool: 'work', action: 'wait', status: 'ok', at: T0 }], T0);
    assert.equal(waitNoReason.result.decision, false); assert.equal(waitNoReason.result.invalidDecision, 'wait_reason_missing'); assert.equal(waitNoReason.result.outcome, 'acted_only'); assert.equal(waitNoReason.card.status, 'active');
    const abandon = run(makeCard({ id: 'decision-abandon' }), 'run-abandon', [{ receiptId: 'abandon-1', roleId: 'cetus', runId: 'run-abandon', stepId: 'step-1', tool: 'work', action: 'abandon', status: 'ok', at: T0, reason: '公开资料不足且不再值得追' }], T0);
    assert.equal(abandon.result.decision, true); assert.equal(abandon.result.progress, false); assert.equal(abandon.card.status, 'abandoned'); assert.equal(abandon.card.retiredAt, T0); assert.equal(abandon.card.evidenceRefs.length, 0); assert.equal(stOf(abandon.card).reviewDueAt, null);
    const late = run(abandon.card, 'run-after-abandon', [noteReceipt('post-abandon-note', { runId: 'run-after-abandon', sourceRefs: ['public:new-material'] })], T0 + 1000); assert.equal(late.consumed, false); assert.equal(late.reason, 'terminal_card'); assert.deepEqual(late.card, abandon.card);
    const regOnAbandoned = registerNewMaterial(abandon.card, noteReceipt('post-abandon-material', { runId: 'run-after-abandon', sourceRefs: ['public:new-material'] }), { now: T0 + 1000 }); assert.equal(regOnAbandoned.released, false); assert.equal(regOnAbandoned.card.status, 'abandoned');
    const complete = (id, doneWhen, doneWhenMet, reason = '两份记录已逐项核对') => ({ receiptId: id, roleId: 'cetus', runId: 'run-' + id, stepId: 'step-1', tool: 'work', action: 'complete', status: 'ok', at: T0, reason, doneWhenMet });
    const noCriteria = run(makeCard({ id: 'decision-no-criteria', doneWhen: '' }), 'run-complete-empty', [complete('complete-empty', '', true)], T0); assert.equal(noCriteria.result.decision, false); assert.equal(noCriteria.result.invalidDecision, 'doneWhen_missing'); assert.equal(noCriteria.card.status, 'active'); assert.equal(noCriteria.result.outcome, 'acted_only');
    const unverified = run(makeCard({ id: 'decision-unverified' }), 'run-complete-unverified', [complete('complete-unverified', CARD.doneWhen, false)], T0); assert.equal(unverified.result.decision, false); assert.equal(unverified.result.invalidDecision, 'doneWhen_not_met'); assert.equal(unverified.card.status, 'active');
    const verified = run(makeCard({ id: 'decision-verified' }), 'run-complete-verified', [complete('complete-verified', CARD.doneWhen, true)], T0); assert.equal(verified.result.decision, true); assert.equal(verified.result.progress, false); assert.equal(verified.result.outcome, 'decision'); assert.equal(verified.card.status, 'completed'); assert.equal(verified.card.completedAt, T0); assert.equal(verified.card.evidenceRefs.length, 0); assert.equal(stOf(verified.card).lastProgressAt, 0); assert.equal(stOf(verified.card).noProgress, 0); assert.equal(stOf(verified.card).reviewDueAt, null);
    const conflicting = run(makeCard({ id: 'decision-conflict' }), 'run-conflict', [{ receiptId: 'c-wait', roleId: 'cetus', runId: 'run-conflict', stepId: 'step-1', tool: 'work', action: 'wait', status: 'ok', at: T0, reason: '等资料' }, { ...complete('c-complete', CARD.doneWhen, true), runId: 'run-conflict' }], T0); assert.equal(conflicting.result.decision, false); assert.equal(conflicting.result.invalidDecision, 'conflicting_decisions'); assert.equal(conflicting.card.status, 'active');
  });

  await runCase('Work W6: acted_only 不重置进展；第二次无进展暂停步骤6h；第三次等新材料；7天复盘不唤醒', async () => {
    assert.equal(STALL_PAUSE_AFTER, 2); assert.equal(STALL_WAIT_AFTER, 3); assert.equal(STEP_PAUSE_MS, 6 * HOUR); assert.equal(REVIEW_AFTER_MS, 7 * DAY);
    let card = makeCard({ id: 'stall-project' }); const T1 = T0 + HOUR; const T2 = T1 + 15 * 60_000; const due = T2 + STEP_PAUSE_MS; const T3 = due + 1000;
    const r1 = run(card, 'run-stall-1', [searchReceipt('search-1', { runId: 'run-stall-1', at: T1 })], T1); card = r1.card;
    assert.equal(r1.result.outcome, 'acted_only'); assert.equal(r1.result.progress, false); assert.equal(r1.result.actedOnly, true); assert.equal(stOf(card).noProgress, 1); assert.equal(stOf(card).lastProgressAt, 0); assert.equal(stOf(card).lastMeaningfulAt, T0); assert.equal(stOf(card).status, 'active'); assert.equal(card.evidenceRefs.length, 0);
    const r2 = run(card, 'run-stall-2', [searchReceipt('search-2', { runId: 'run-stall-2', at: T2 })], T2); card = r2.card;
    assert.equal(r2.result.outcome, 'acted_only'); assert.equal(stOf(card).noProgress, 2); assert.equal(stOf(card).status, 'paused'); assert.equal(card.status, 'paused'); assert.equal(stOf(card).pausedUntil, due); assert.equal(card.resumeAfter, due); assert.equal(card.blockedReason, 'no_progress'); assert.equal(stOf(card).lastProgressAt, 0); assert.equal(stOf(card).lastMeaningfulAt, T0, '暂停本身不是进展');
    assert.equal(isStepActionable(card, { now: due - 1 }).actionable, false); assert.equal(isStepActionable(card, { now: due - 1 }).reason, 'step_paused'); assert.deepEqual(isStepActionable(card, { now: due }), { actionable: true, reason: 'pause_elapsed' });
    const r3 = run(card, 'run-stall-3', [], T3); card = r3.card;
    assert.equal(r3.result.outcome, 'no_action'); assert.equal(r3.result.noAction, true); assert.equal(stOf(card).noProgress, 3); assert.equal(stOf(card).status, 'waiting'); assert.equal(stOf(card).awaiting, WAITING_NEW_MATERIAL); assert.equal(card.status, 'waiting'); assert.equal(card.awaiting, 'new_material'); assert.equal(card.awaitingSince, T3); assert.equal(card.blockedReason, 'awaiting_new_material'); assert.equal(stOf(card).pausedUntil, null); assert.equal(card.resumeAfter, null); assert.equal(stOf(card).reviewDueAt, T3 + REVIEW_AFTER_MS);
    assert.equal(isStepActionable(card, { now: T3 + HOUR }).actionable, false, '等新材料不按时钟自动解除'); assert.equal(isStepActionable(card, { now: T3 + HOUR }).reason, 'awaiting_material'); assert.equal(isStepActionable(card, { now: T3 + 10 * DAY }).actionable, false); assert.equal(isStepActionable(card, { now: T3 + 10 * DAY }).reason, 'review_due');
    assert.deepEqual(listDueWorkReviews([card], { now: T3 + REVIEW_AFTER_MS - 1 }), []); const dueList = listDueWorkReviews([card], { now: T3 + REVIEW_AFTER_MS }); assert.equal(dueList.length, 1); assert.equal(dueList[0].projectId, 'stall-project'); assert.equal(dueList[0].reason, 'seven_days_without_change'); assert.equal(dueList[0].reviewDueAt, T3 + REVIEW_AFTER_MS);
    const reviewed = normalizeWorkCard(card, { now: T3 + REVIEW_AFTER_MS }); assert.equal(reviewed.reviewNeeded, true); assert.equal(isStepActionable(reviewed, { now: T3 + REVIEW_AFTER_MS }).actionable, false); assert.equal(isStepActionable(reviewed, { now: T3 + REVIEW_AFTER_MS }).reason, 'review_due'); assert.equal(Object.keys(dueList[0]).includes('task'), false, '复盘只返回只读列表，不构造派发任务');
    const highScoreDue = selectNextWork({ projects: [reviewed], driveValues: { 求知: 100, 创作: 100, 社交: 100 }, now: T3 + REVIEW_AFTER_MS, legacyEvaluate: () => ({ score: 0.99, labels: [] }) }); assert.equal(highScoreDue.selected, null); assert.equal(highScoreDue.reason, 'no_actionable', '复盘到期只进列表，不自动唤醒/选择');
    const ack = acknowledgeWorkReview(reviewed, { now: T3 + REVIEW_AFTER_MS }); assert.equal(ack.reviewNeeded, false); assert.equal(ack.stepStates[ack.currentStepId].reviewDueAt, T3 + 2 * REVIEW_AFTER_MS); assert.equal(ack.awaiting, 'new_material', '确认列表不等于解除等待');
    const f = run(makeCard({ id: 'failed-project' }), 'run-failure', [searchReceipt('fail-1', { runId: 'run-failure', status: 'error' })], T1); assert.equal(f.result.outcome, 'failed'); assert.equal(f.result.failed, true); assert.equal(stOf(f.card).failureStreak, 1); assert.equal(stOf(f.card).noProgress, 1);
    const u = run(makeCard({ id: 'unknown-project' }), 'run-unknown', [searchReceipt('unknown-1', { runId: 'run-unknown', status: 'timeout' })], T1); assert.equal(u.result.outcome, 'unknown'); assert.equal(u.result.unknown, true); assert.equal(stOf(u.card).unknownStreak, 1); assert.equal(stOf(u.card).noProgress, 1);
  });

  await runCase('Work W7: 新材料解除等待并记证据；外层预算可否决，纯函数不启动模型/生成任务', async () => {
    let card = makeCard({ id: 'material-project' }); let t = T0 + HOUR;
    for (let i = 1; i <= 3; i += 1) { const res = run(card, 'run-wait-' + i, [searchReceipt('wait-search-' + i, { runId: 'run-wait-' + i, at: t + (i - 1) * 7 * HOUR })], t + (i - 1) * 7 * HOUR); card = res.card; if (i < 3) t += 6 * HOUR + 1; }
    assert.equal(stOf(card).status, 'waiting'); assert.equal(stOf(card).awaiting, WAITING_NEW_MATERIAL);
    const tm = card.stepStates[card.currentStepId].awaitingSince + 2 * HOUR;
    const notMaterial = registerNewMaterial(card, searchReceipt('not-evidence', { runId: 'run-material-search', at: tm, sourceRefs: ['public:record:Z'] }), { now: tm }); assert.equal(notMaterial.released, false); assert.equal(notMaterial.reason, 'not_new_material'); assert.equal(notMaterial.card.status, 'waiting');
    const material = noteReceipt('material-new', { runId: 'run-material-new', at: tm, resourceId: 'note:whale-new', afterHash: 'hash:new-material', afterContent: { title: '第二份公开记录 B', text: '采样率 48kHz，时长 30 分钟。' }, sourceRefs: ['public:record:new-material'] });
    const released = registerNewMaterial(card, material, { now: tm });
    assert.equal(released.released, true); assert.equal(released.reason, 'released_by_new_material'); assert.ok(released.material.ref.startsWith('ev_')); assert.equal(released.card.status, 'active'); assert.equal(stOf(released.card).status, 'active'); assert.equal(stOf(released.card).awaiting, null); assert.equal(stOf(released.card).noProgress, 0); assert.equal(stOf(released.card).lastProgressAt, tm); assert.equal(stOf(released.card).reviewDueAt, tm + REVIEW_AFTER_MS); assert.deepEqual(released.card.evidenceRefs, [released.material.ref]); assert.equal(released.card.progression.seenSources[sourceFingerprint('public:record:new-material')].firstSeenAt, tm); assert.equal(Object.keys(released.card.progression.consumedReceipts).length, 4);
    assert.equal(Object.keys(released).includes('task'), false); assert.equal(Object.keys(released.card).includes('spawn'), false); assert.equal(typeof released.card.timer, 'undefined'); assert.equal(isStepActionable(released.card, { now: tm }).actionable, true);
    const vetoed = selectNextWork({ projects: [released.card], driveState: createDefaultDriveState(tm), now: tm, outerGateAllowed: false, legacyEvaluate: () => ({ score: 0.99, labels: [] }) }); assert.equal(vetoed.selected, null); assert.equal(vetoed.reason, 'outer_gate'); assert.deepEqual(vetoed.ranked, []); assert.equal(Object.keys(vetoed).includes('task'), false);
    const allowed = selectNextWork({ projects: [released.card], driveValues: { 求知: 100 }, now: tm, legacyEvaluate: () => ({ score: 0.5, labels: [] }) }); assert.equal(allowed.reason, 'selected'); assert.equal(allowed.selected.projectId, 'material-project'); assert.ok(allowed.selected.evidenceRefs.includes(released.material.ref));
    const again = registerNewMaterial(released.card, material, { now: tm + 1 }); assert.equal(again.released, false); assert.equal(again.reason, 'not_waiting'); assert.deepEqual(again.card, released.card);
  });

  await runCase('Work W8: 同轮多回执按 runId 并集 progress+decision，回执/run 幂等且每状态只消费一次', async () => {
    const card = makeCard({ id: 'union-project' }); const note = noteReceipt('union-note', { runId: 'run-union', at: T0, afterHash: 'hash:union', afterContent: { title: '对照摘记', text: '两份公开记录采样率分别为 44.1kHz 与 48kHz。' }, sourceRefs: ['public:record:union-A'] });
    const complete = { receiptId: 'union-complete', roleId: 'cetus', runId: 'run-union', stepId: 'step-1', tool: 'work', action: 'complete', status: 'ok', at: T0, reason: '两份记录对照完成', doneWhenMet: true };
    const turn = { runId: 'run-union', roleId: 'cetus', receipts: [note, complete] }; const first = applyWorkTurn(card, turn, { now: T0 });
    assert.equal(first.consumed, true); assert.equal(first.result.progress, true); assert.equal(first.result.decision, true); assert.equal(first.result.productive, true); assert.deepEqual(first.result.outcomes, ['progress', 'decision']); assert.equal(first.result.outcome, 'progress', '兼容单枚举优先 progress，但 decision 不丢失'); assert.equal(first.result.progressEvents.length, 1); assert.equal(first.result.decisionIntent.intent, 'complete');
    assert.equal(first.card.status, 'completed'); assert.equal(stOf(first.card).status, 'completed'); assert.equal(stOf(first.card).attempts, 1); assert.equal(stOf(first.card).noProgress, 0); assert.equal(stOf(first.card).lastProgressAt, T0); assert.equal(stOf(first.card).lastMeaningfulAt, T0); assert.equal(first.card.evidenceRefs.length, 1); assert.equal(Object.keys(first.card.progression.consumedRuns).length, 1); assert.equal(Object.keys(first.card.progression.consumedReceipts).length, 2);
    const replay = applyWorkTurn(first.card, turn, { now: T0 + HOUR }); assert.equal(replay.consumed, false); assert.equal(replay.reason, 'duplicate_run'); assert.deepEqual(replay.card, first.card); assert.equal(stOf(replay.card).attempts, 1, '相同 runId 不重复计数/加证据/完成');
    const both = applyWorkTurns(card, [turn, turn], { now: T0 }); assert.equal(both.results[0].consumed, true); assert.equal(both.results[1].reason, 'duplicate_run'); assert.deepEqual(both.card, first.card);
    const duplicateReceiptTurn = { runId: 'run-dup-receipt', roleId: 'cetus', receipts: [noteReceipt('same-id-twice', { runId: 'run-dup-receipt', at: T0 + 10, afterHash: 'hash:once', afterContent: { title: '唯一摘记', text: '只保存一次。' }, sourceRefs: ['public:record:once'] }), noteReceipt('same-id-twice', { runId: 'run-dup-receipt', at: T0 + 10, afterHash: 'hash:once', afterContent: { title: '唯一摘记', text: '只保存一次。' }, sourceRefs: ['public:record:once'] })] };
    const dedup = applyWorkTurn(makeCard({ id: 'dup-receipt-project' }), duplicateReceiptTurn, { now: T0 + 10 }); assert.equal(dedup.result.progress, true); assert.equal(dedup.result.progressEvents.length, 1); assert.deepEqual(dedup.result.duplicates, ['same-id-twice']); assert.equal(dedup.card.evidenceRefs.length, 1); assert.equal(stOf(dedup.card).attempts, 1);
    const mixed = run(makeCard({ id: 'productive-plus-search' }), 'run-mixed', [noteReceipt('mixed-note', { runId: 'run-mixed', at: T0 + 20, afterHash: 'hash:mixed', afterContent: { title: '混合轮', text: '有新信息。' }, sourceRefs: ['public:record:mixed'] }), searchReceipt('mixed-search', { runId: 'run-mixed', at: T0 + 20 })], T0 + 20);
    assert.equal(mixed.result.progress, true); assert.equal(mixed.result.actedOnly, true); assert.ok(mixed.result.outcomes.includes('progress') && mixed.result.outcomes.includes('acted_only')); assert.equal(stOf(mixed.card).noProgress, 0, '同轮有进展就不记无进展'); assert.equal(mixed.card.evidenceRefs.length, 1);
    const outsider = run(makeCard({ id: 'role-guarded', roleId: 'vela' }), 'run-other-role', [noteReceipt('other-role-receipt', { roleId: 'cetus', runId: 'run-other-role' })], T0); assert.equal(outsider.consumed, false); assert.equal(outsider.reason, 'role_mismatch'); assert.equal(stOf(outsider.card).attempts, 0);
    const wrongProject = run(makeCard({ id: 'project-guard' }), 'run-wrong-project', [noteReceipt('wrong-project-receipt', { runId: 'run-wrong-project', projectId: 'someone-else' })], T0); assert.equal(wrongProject.consumed, false); assert.equal(wrongProject.result.inapplicable[0].code, 'project_mismatch'); assert.equal(stOf(wrongProject.card).attempts, 0);
  });

  await runCase('Work W9: 跨日续作不丢项目/步骤/证据账本；旧标签回退、阈值、同分破平、新分胜出与旧排序旁路', async () => {
    assert.equal(DEFAULT_SELECTION_THRESHOLD, 0.38); assert.deepEqual([...STEP_TYPE_DRIVES.compare_sources], ['求知']); assert.deepEqual([...STEP_TYPE_DRIVES.make_chart], ['创作']);
    // 跨日：Day1 保存一份新来源摘记，JSON 重启后次日仍同项目/步骤/证据，不重复计。
    let card = seedToWorkCard('seed-local-three-part-ending-v1', { now: T0, roleId: 'cetus', id: 'story-project' }); card = { ...card, status: 'active', initialStatus: 'seed' };
    const day1 = T0 + 10 * 60_000; const rDay1 = noteReceipt('day1-note', { runId: 'run-day1', at: day1, tool: 'notes', action: 'save', afterHash: 'hash:day1', afterContent: { title: '三段式草稿', text: '开头：她收到一封信。转折：信是写给她的。结尾待定。' }, sourceRefs: ['local:draft:day1'] });
    const d1 = applyWorkTurn(card, { runId: 'run-day1', roleId: 'cetus', receipts: [rDay1] }, { now: day1 }); card = JSON.parse(JSON.stringify(d1.card)); assert.equal(card.currentStepId, 'step-1'); assert.equal(card.evidenceRefs.length, 1); assert.equal(card.progress, undefined);
    const day2 = T0 + DAY + 3 * HOUR; const restored = normalizeWorkCard(card, { now: day2 }); assert.equal(restored.id, 'story-project'); assert.equal(restored.seedId, 'seed-local-three-part-ending-v1'); assert.equal(restored.currentStepId, 'step-1'); assert.deepEqual(restored.evidenceRefs, card.evidenceRefs); assert.equal(restored.lastProgressAt, day1); assert.equal(stOf(restored).noProgress, 0); assert.equal(Object.keys(restored.progression.consumedRuns).length, 1);
    const day2Replay = applyWorkTurn(restored, { runId: 'run-day1', roleId: 'cetus', receipts: [rDay1] }, { now: day2 }); assert.equal(day2Replay.consumed, false); assert.equal(day2Replay.reason, 'duplicate_run'); assert.equal(day2Replay.card.evidenceRefs.length, 1);
    const day2Run = noteReceipt('day2-artifact', { runId: 'run-day2', at: day2, tool: 'artifact', action: 'save', resourceId: 'art:three-part-story', version: 'v2', afterHash: 'sha:story-day2', afterContent: { title: '三段式草稿', text: '开头：她收到一封信。转折：信是写给她的。结尾：她把信原样寄回。' } });
    const d2 = applyWorkTurn(restored, { runId: 'run-day2', roleId: 'cetus', receipts: [day2Run] }, { now: day2 }); assert.equal(d2.result.progressEvents[0].kind, 'artifact_version'); assert.equal(d2.card.id, 'story-project'); assert.equal(d2.card.evidenceRefs.length, 1); assert.equal(d2.card.artifactRefs.length, 1); assert.equal(stOf(d2.card).lastProgressAt, day2); assert.equal(d2.card.progress, undefined, '不覆盖旧版 narrative progress 字段'); assert.equal(stOf(d2.card).attempts, 2);
    // 纯选择注入可重放旧分，验证公式示例 0.41+0.0432=0.4532 胜旧0.44；旧旁路仍把0.44排第一。
    const query = makeCard({ id: 'query-project', title: '查询第二份鲸群资料', question: '两类鲸群录音采样率有什么差异？', stepType: 'compare_sources' }); const drawing = makeCard({ id: 'draw-project', title: '画一张鲸群采样图草稿', question: '怎样画一张清楚的采样比较图？', nextStep: '画一张草稿图', stepType: 'make_chart' });
    const know = applyDriveEvents(createDefaultDriveState(T0), [{ id: 'drive-know-68', type: 'knowledge_gap_verified', at: T0, gapKey: 'gap:whale-sampling', materialRef: 'notes:whale-a', unfinishedCondition: '第二份记录的采样率尚未核实' }], T0).state;
    assert.equal(know.dimensions['求知'].value, 68); const fixed = { 'query-project': { score: 0.41, base: 0.43, labels: [], deductions: [], preferenceAdjustment: 0 }, 'draw-project': { score: 0.44, base: 0.45, labels: [], deductions: [], preferenceAdjustment: 0 } };
    const selection = selectNextWork({ projects: [drawing, query], driveState: know, now: T0, threshold: 0.38, legacyEvaluate: (p) => fixed[p.id] });
    assert.equal(selection.reason, 'selected'); assert.equal(selection.selected.projectId, 'query-project'); assert.equal(selection.selected.stepId, 'step-1'); assert.equal(selection.selected.matchSource, 'step_type'); assert.deepEqual(selection.selected.matches, ['求知']); near(selection.selected.driveAdjustment, 0.0432, 1e-14); near(selection.selected.score, 0.4532, 1e-12); assert.ok(selection.selected.selectionId.startsWith('sel_')); assert.equal(selection.selected.nextStep, query.nextStep); assert.equal(selection.selected.doneWhen, query.doneWhen);
    assert.equal(selection.ranked[0].projectId, 'query-project'); near(selection.ranked[0].baseScore, 0.41); near(selection.ranked[0].driveAdjustment, 0.0432); near(selection.ranked[1].finalScore, 0.44); assert.equal(selection.ranked[1].driveAdjustment, 0); assert.deepEqual(selection.ranked[0].deductions, []); assert.equal(selection.ranked[0].preferenceAdjustment, 0);
    assert.equal(selection.legacyRanked[0].projectId, 'draw-project'); assert.equal(selection.legacyRanked[0].wouldSelect, true); assert.equal(selection.legacyRanked[0].oldScore, 0.44); const qComp = selection.comparison.find((x) => x.projectId === 'query-project'); assert.equal(qComp.oldRank, 2); assert.equal(qComp.newRank, 1); assert.equal(qComp.changed, true); assert.equal(qComp.wouldSelectOld, true); assert.equal(qComp.wouldSelectNew, true);
    // 创作 62：另一组基础分 0.44 得 0.4688。
    const artState = applyDriveEvents(createDefaultDriveState(T0), [{ id: 'drive-create-62', type: 'creation_materials_first_ready', at: T0 }], T0).state; const art = selectNextWork({ projects: [drawing], driveState: artState, now: T0, legacyEvaluate: () => ({ score: 0.44, labels: [] }) }); near(art.selected.driveAdjustment, 0.0288, 1e-14); near(art.selected.score, 0.4688, 1e-12); assert.deepEqual(art.selected.matches, ['创作']);
    // 未知步骤类型回退旧标签（最多2维）；已知类型不被旧标签干扰。
    const unknownStep = makeCard({ id: 'unknown-type', title: '做一张月相观察卡成品', question: '怎样制作月相观察卡？', nextStep: '画一页卡片草稿', doneWhen: '有一份成品卡', stepType: 'custom_unknown_step_type' }); const oldReal = { labels: [{ label: '创作', score: 0.8 }, { label: '整理', score: 0.3 }, { label: '表达', score: 0.2 }] };
    const fallback = driveMatchesForStep(unknownStep, null, { legacyResult: oldReal, now: T0 }); assert.equal(fallback.source, 'legacy_labels'); assert.deepEqual(fallback.dimensions, ['创作', '整理']); assert.deepEqual(fallback.weights, [0.7, 0.3]);
    const realFallback = driveMatchesForStep(unknownStep, null, { now: T0 }); assert.equal(realFallback.source, 'legacy_labels'); assert.ok(realFallback.dimensions.length >= 1 && realFallback.dimensions.length <= 2);
    const known = makeCard({ id: 'known-type', stepType: 'make_chart', driveMatches: null }); assert.deepEqual(driveMatchesForStep(known, null, { legacyResult: { labels: [{ label: '求知', score: 1 }] }, now: T0 }), { dimensions: ['创作'], weights: [1], source: 'step_type', stepType: 'make_chart' });
    const explicit = makeCard({ id: 'explicit-match', stepType: 'make_chart', driveMatches: ['求知', '创作'] }); assert.equal(driveMatchesForStep(explicit, null, { now: T0 }).source, 'explicit'); assert.deepEqual(driveMatchesForStep(explicit, null, { now: T0 }).weights, [0.7, 0.3]);
    // 阈值 .38：高驱动最多 +.12，基础 .25→.37 仍静默；无候选/外层否决也不生成任务。
    const low = makeCard({ id: 'quiet-project', stepType: 'compare_sources' }); const silent = selectNextWork({ projects: [low], driveValues: { 求知: 100, 社交: 100 }, now: T0, legacyEvaluate: () => ({ score: 0.25, labels: [] }) });
    assert.equal(silent.selected, null); assert.equal(silent.reason, 'below_threshold'); near(silent.ranked[0].driveAdjustment, 0.12); near(silent.ranked[0].finalScore, 0.37); assert.equal(silent.ranked[0].passesThreshold, false); assert.equal(silent.ranked[0].eliminatedReason, 'below_threshold'); assert.equal(Object.keys(silent).includes('task'), false);
    assert.equal(selectNextWork({ projects: [], driveValues: { 社交: 100 }, now: T0 }).selected, null); assert.equal(selectNextWork({ projects: [], driveValues: { 社交: 100 }, now: T0 }).reason, 'no_projects');
    assert.equal(selectNextWork({ projects: [low], driveValues: { 求知: 100 }, now: T0, outerGateAllowed: false, legacyEvaluate: () => ({ score: 0.99, labels: [] }) }).selected, null, '外层预算/门禁否决时不选');
    // 同分：先有证据/续作，再稳定 ID；单元比较器与真实选择器一致。
    assert.ok(compareWorkRank({ finalScore: 0.5, hasContinuation: true, projectId: 'z' }, { finalScore: 0.5, hasContinuation: false, projectId: 'a' }) < 0); assert.ok(compareWorkRank({ finalScore: 0.5, hasContinuation: false, projectId: 'a' }, { finalScore: 0.5, hasContinuation: false, projectId: 'b' }) < 0); assert.ok(compareWorkRank({ finalScore: 0.51, hasContinuation: false, projectId: 'z' }, { finalScore: 0.5, hasContinuation: true, projectId: 'a' }) < 0);
    const pa = makeCard({ id: 'p-a', title: '同分稳定甲', question: '同分问题甲', nextStep: '做甲事', stepType: 'compare_sources' }); const pz = makeCard({ id: 'p-z', title: '有证据续作乙', question: '同分问题乙', nextStep: '做乙事', evidenceRefs: ['ev:prior'], stepType: 'compare_sources' });
    const stable = selectNextWork({ projects: [pz, pa], driveValues: {}, now: T0, legacyEvaluate: () => ({ score: 0.5, labels: [] }) }); assert.equal(stable.selected.projectId, 'p-z', '同为0.5先选有证据/续作'); near(stable.ranked[0].finalScore, 0.5); assert.equal(stable.ranked[0].hasContinuation, true);
    const qA = makeCard({ id: 'q-a', title: '稳定ID甲', question: '稳定ID问题甲', stepType: 'compare_sources' }); const qB = makeCard({ id: 'q-b', title: '稳定ID乙', question: '稳定ID问题乙', stepType: 'compare_sources' }); assert.equal(selectNextWork({ projects: [qB, qA], driveValues: {}, now: T0, legacyEvaluate: () => ({ score: 0.5, labels: [] }) }).selected.projectId, 'q-a');
  });
}

let standalonePassed = 0; let standaloneFailed = 0;
async function standaloneCase(name, fn) {
  const started = Date.now();
  try { await fn(); standalonePassed += 1; console.log('PASS ' + name + ' (' + (Date.now() - started) + 'ms)'); }
  catch (error) { standaloneFailed += 1; console.error('FAIL ' + name + '\n' + (error.stack || error)); }
}
const isDirectRun = Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) { await runAutonomyV2WorkTests(); console.log('autonomy-v2 work: ' + standalonePassed + ' passed, ' + standaloneFailed + ' failed'); if (standaloneFailed > 0) process.exitCode = 1; }
