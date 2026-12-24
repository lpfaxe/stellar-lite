// 自主性二期 D · 八维动机定向验收。仅用公开接口与纯内存/假时钟，不读写运行期数据。
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DRIVE_RULE_VERSION, DRIVE_KEYS, DRIVE_BASELINES, DRIVE_HALF_LIVES_HOURS, DRIVE_EVENT_RULES, DRIVE_EVENT_TYPES,
  DRIVE_EVENT_INDEX_LIMIT, DRIVE_MIN, DRIVE_MAX, DRIVE_GROUP_DELTA_LIMIT, DRIVE_SCORE_COEFFICIENT, DRIVE_SCORE_MAX_ADJUSTMENT, DRIVE_SCORE_WEIGHTS,
  createDefaultDriveState, normalizeDriveState, migrateDriveState, readDrives, readDriveValues, validateDriveEvent, dedupeDriveEvents, applyDriveEvents,
  normalizeDriveDimension, normalizeDriveMatches, driveAdjustmentDetails, computeDriveAdjustment, scoreCandidateWithDrives, normalize, read, decay, applyEvents,
} from '../core/life/drives.js';

const HOUR = 3600_000;
const T0 = Date.UTC(2026, 11, 17, 2, 0, 0);
const approx = (actual, expected, epsilon = 1e-10, message = '') => { assert.ok(Number.isFinite(actual), message + ' actual must be finite: ' + actual); assert.ok(Math.abs(actual - expected) <= epsilon, `${message} expected ${expected} ± ${epsilon}, got ${actual}`); };
const valueOf = (state, key, now = T0) => readDrives(state, now).values[key];
const gapContext = { gapKey: 'gap:source-comparison-1', materialRef: 'notes:cn-20261217-020000-a1b2', unfinishedCondition: 'doneWhen:两份独立来源已对照' };
const gapEvent = (extra = {}) => ({ id: 'gap-positive-1', type: 'knowledge_gap_verified', at: T0, ...gapContext, ...extra });
const rawDimension = (state, key) => state.dimensions[key];
const eventRules = [
  ['first_sourced_phenomenon', '好奇', 15], ['answerable_question_formed', '好奇', -10],
  ['route_proven_blocked', '探索', 10], ['new_channel_valid_material', '探索', -14],
  ['knowledge_gap_verified', '求知', 18], ['independent_evidence_contradiction', '求知', 12], ['gap_solved', '求知', -20],
  ['creation_materials_first_ready', '创作', 12], ['new_version_passed_check', '创作', -18],
  ['explainable_difference_found', '表达', 10], ['clear_draft_formed', '表达', -12],
  ['final_acceptance_item_left', '完成', 16], ['completion_verified', '完成', -20],
  ['uncategorized_evidence_first_three', '整理', 12], ['index_completed', '整理', -15],
  ['recent_explicit_positive_interaction', '社交', 8], ['already_responded', '社交', -10],
];

export async function runAutonomyV2DriveTests({ testCase } = {}) {
  const run = typeof testCase === 'function' ? testCase : standaloneCase;

  await run('Drives D1: 默认八维基线/半衰期/规则版本，读取不改原始状态，迁移更新标尺', async () => {
    const state = createDefaultDriveState(T0);
    assert.equal(DRIVE_RULE_VERSION, 1);
    assert.equal(state.ruleVersion, DRIVE_RULE_VERSION);
    assert.deepEqual(DRIVE_KEYS, ['好奇', '探索', '求知', '创作', '表达', '完成', '整理', '社交']);
    assert.deepEqual({ ...DRIVE_BASELINES }, { 好奇: 50, 探索: 50, 求知: 50, 创作: 50, 表达: 50, 完成: 50, 整理: 50, 社交: 20 });
    assert.deepEqual({ ...DRIVE_HALF_LIVES_HOURS }, { 好奇: 12, 探索: 18, 求知: 48, 创作: 36, 表达: 12, 完成: 24, 整理: 24, 社交: 12 });
    assert.deepEqual(Object.keys(state.dimensions), DRIVE_KEYS);
    for (const key of DRIVE_KEYS) {
      assert.deepEqual(rawDimension(state, key), { baseline: DRIVE_BASELINES[key], value: DRIVE_BASELINES[key], updatedAt: T0, ruleVersion: DRIVE_RULE_VERSION });
    }
    assert.deepEqual(state.eventIndex, {});
    assert.equal(state.nextEventSeq, 1);
    const before = JSON.stringify(state);
    assert.deepEqual(readDrives(state, T0).values, { ...DRIVE_BASELINES });
    assert.deepEqual(readDriveValues(state, T0), { ...DRIVE_BASELINES });
    assert.equal(JSON.stringify(state), before, '读取/衰减必须是只读快照');
    for (const elapsed of [1, 24 * 365, 10 * 365 * 24]) approx(valueOf(state, '社交', T0 + elapsed * HOUR), 20, 1e-12, '离线基线不积攒事件');
    assert.equal(decay(state, T0 + 10 * 365 * 24 * HOUR).values['好奇'], 50, '足够久后回到基线');
    assert.deepEqual(readDrives(state, T0 - 99 * HOUR).values, { ...DRIVE_BASELINES }, '默认基线时间回退仍不变');
    const aliases = { normalize: normalizeDriveState, migrate: migrateDriveState, read: readDrives, decay: readDrives, apply: applyDriveEvents };
    assert.equal(aliases.normalize, normalize); assert.equal(aliases.migrate, migrateDriveState); assert.equal(aliases.read, read); assert.equal(aliases.decay, decay); assert.equal(aliases.apply, applyEvents);
    const partial = normalizeDriveState({ dimensions: { 好奇: { baseline: 999, value: 75, updatedAt: T0 }, 社交: { value: 9999, updatedAt: 'not-a-date' } } }, { now: T0 });
    assert.equal(rawDimension(partial, '好奇').value, 75); assert.equal(rawDimension(partial, '好奇').baseline, 50, 'baseline 只能取当前规则');
    assert.equal(rawDimension(partial, '社交').value, 100); assert.equal(rawDimension(partial, '社交').updatedAt, T0);
    assert.equal(rawDimension(partial, '求知').value, 50); assert.equal(rawDimension(partial, '求知').ruleVersion, DRIVE_RULE_VERSION);
    for (const broken of [null, undefined, 'bad', 42, [], { ruleVersion: 999, dimensions: { 好奇: { value: 77, updatedAt: T0 } } }]) {
      const reset = migrateDriveState(broken, { now: T0 });
      assert.equal(rawDimension(reset, '好奇').value, 50, '损坏或未知规则版本回到当前规则基线');
      assert.equal(reset.ruleVersion, DRIVE_RULE_VERSION);
    }
  });

  await run('Drives D2: 17 个事件类型逐条匹配执行书 delta/维度，不信任调用方自报 delta', async () => {
    assert.equal(DRIVE_EVENT_TYPES.length, 17);
    assert.deepEqual([...DRIVE_EVENT_TYPES], eventRules.map(([type]) => type));
    for (const [type, dimension, delta] of eventRules) {
      const rule = DRIVE_EVENT_RULES[type];
      assert.equal(rule.dimension, dimension, type); assert.equal(rule.delta, delta, type);
      const input = { id: 'drive:' + type, type, at: T0, delta: 9999 };
      if (type === 'knowledge_gap_verified') Object.assign(input, gapContext);
      const checked = validateDriveEvent(input, { now: T0 });
      assert.equal(checked.ok, true, type); assert.equal(checked.event.delta, delta, '规则值覆盖自报值'); assert.equal(checked.event.dimension, dimension);
      const original = createDefaultDriveState(T0); const originalJson = JSON.stringify(original);
      const result = applyDriveEvents(original, [input], T0);
      assert.deepEqual(result.applied, [input.id], type); assert.deepEqual(result.rejected, []); assert.deepEqual(result.conflicts, []);
      assert.equal(rawDimension(result.state, dimension).value, DRIVE_BASELINES[dimension] + delta, type);
      for (const other of DRIVE_KEYS) if (other !== dimension) assert.equal(rawDimension(result.state, other).value, DRIVE_BASELINES[other], type + ' 不串维');
      assert.equal(JSON.stringify(original), originalJson, 'applyEvents 不修改入参');
    }
    const e = { id: 'bad', type: 'unknown-drive-event', at: T0 }; assert.equal(validateDriveEvent(e, { now: T0 }).ok, false);
    assert.equal(validateDriveEvent(null, { now: T0 }).code, 'invalid_event');
    assert.equal(validateDriveEvent({ id: '', type: 'first_sourced_phenomenon' }, { now: T0 }).code, 'invalid_id');
    assert.equal(validateDriveEvent({ id: '__proto__', type: 'first_sourced_phenomenon' }, { now: T0 }).code, 'invalid_id');
    assert.equal(validateDriveEvent({ id: 'x', type: 'first_sourced_phenomenon', at: 'not-a-date' }, { now: T0 }).code, 'invalid_at');
    assert.equal(validateDriveEvent({ id: 'x', type: 'first_sourced_phenomenon', at: T0 + 1 }, { now: T0 }).code, 'future_event');
    const invalidGaps = [
      [{ id: 'g-no-key', type: 'knowledge_gap_verified', at: T0, materialRef: 'source:a', unfinishedCondition: 'remaining:b' }, 'missing_gap_key'],
      [{ id: 'g-no-material', type: 'knowledge_gap_verified', at: T0, gapKey: 'g', unfinishedCondition: 'remaining:b' }, 'missing_material_ref'],
      [{ id: 'g-no-condition', type: 'knowledge_gap_verified', at: T0, gapKey: 'g', materialRef: 'source:a' }, 'missing_unfinished_condition'],
    ];
    for (const [event, code] of invalidGaps) {
      const result = applyDriveEvents(createDefaultDriveState(T0), [event], T0);
      assert.deepEqual(result.applied, []); assert.equal(result.rejected[0].code, code); assert.equal(rawDimension(result.state, '求知').value, 50);
      assert.deepEqual(result.state.eventIndex, {});
    }
  });

  await run('Drives D3: 求知 50→68、48h→59，立即解缺口 68→48；衰减双向趋近基线', async () => {
    const initial = createDefaultDriveState(T0); const initialJson = JSON.stringify(initial);
    const first = applyDriveEvents(initial, [gapEvent()], T0); const raised = first.state;
    assert.equal(rawDimension(raised, '求知').value, 68); assert.equal(valueOf(raised, '求知', T0), 68);
    assert.equal(rawDimension(raised, '求知').updatedAt, T0); assert.equal(JSON.stringify(initial), initialJson);
    assert.deepEqual(raised.eventIndex['gap-positive-1'], { at: T0, type: 'knowledge_gap_verified', seq: 1, gapKey: gapContext.gapKey });
    const after48h = T0 + 48 * HOUR;
    approx(valueOf(raised, '求知', after48h), 59, 1e-12, '50 + (68-50) × 2^(-48/48)');
    approx(readDrives(raised, after48h).dimensions['求知'].factor, 0.5, 1e-15);
    approx(readDrives(raised, after48h).dimensions['求知'].elapsedHours, 48, 1e-12);
    assert.equal(rawDimension(raised, '求知').value, 68, 'read 不写回持久化原值');
    const immediate = applyDriveEvents(raised, [{ id: 'solve-immediately', type: 'gap_solved', at: T0 }], T0);
    assert.equal(rawDimension(immediate.state, '求知').value, 48, '立即解开缺口 68→48');
    const later = applyDriveEvents(raised, [{ id: 'solve-after-48h', type: 'gap_solved', at: after48h }], after48h);
    approx(rawDimension(later.state, '求知').value, 39, 1e-10, '48 小时后先衰减到 59 再减20');
    assert.equal(valueOf(raised, '求知', T0 + 400000 * HOUR), 50, '足够久离线精确回基线');
    const socialUp = applyDriveEvents(createDefaultDriveState(T0), [{ id: 'social-positive', type: 'recent_explicit_positive_interaction', at: T0 }], T0).state;
    assert.equal(rawDimension(socialUp, '社交').value, 28);
    approx(valueOf(socialUp, '社交', T0 + 12 * HOUR), 24, 1e-12, '社交半衰期12h');
    approx(valueOf(socialUp, '社交', T0 + 24 * HOUR), 22, 1e-12, '社交24h');
    assert.equal(valueOf(socialUp, '社交', T0 + 100000 * HOUR), 20);
    const socialDown = applyDriveEvents(createDefaultDriveState(T0), [{ id: 'social-responded', type: 'already_responded', at: T0 }], T0).state;
    assert.equal(rawDimension(socialDown, '社交').value, 10);
    approx(valueOf(socialDown, '社交', T0 + 12 * HOUR), 15, 1e-12, '低于基线也回升向基线');
    approx(valueOf(socialDown, '社交', T0 + 24 * HOUR), 17.5, 1e-12);
    assert.equal(valueOf(socialDown, '社交', T0 + 100000 * HOUR), 20);
  });

  await run('Drives D4: 同 id 幂等、不同载荷冲突、同 gapKey 只加一次、索引有界、重启仍去重', async () => {
    const first = applyDriveEvents(createDefaultDriveState(T0), [gapEvent()], T0);
    const replay = applyDriveEvents(first.state, [gapEvent()], T0 + 5 * HOUR);
    assert.deepEqual(replay.applied, []); assert.deepEqual(replay.duplicates, [{ index: 0, id: 'gap-positive-1' }]);
    assert.deepEqual(replay.state, first.state); assert.equal(rawDimension(replay.state, '求知').value, 68);
    const persisted = JSON.parse(JSON.stringify(first.state));
    const afterRestart = applyDriveEvents(persisted, [gapEvent({ at: T0 + HOUR })], T0 + 6 * HOUR);
    assert.deepEqual(afterRestart.applied, []); assert.deepEqual(afterRestart.state, persisted);
    const conflict = applyDriveEvents(first.state, [{ id: 'gap-positive-1', type: 'gap_solved', at: T0 }], T0 + HOUR);
    assert.deepEqual(conflict.applied, []); assert.equal(conflict.conflicts[0].code, 'event_id_conflict'); assert.equal(rawDimension(conflict.state, '求知').value, 68);
    const secondGap = gapEvent({ id: 'gap-positive-other-id', gapKey: gapContext.gapKey, at: T0 + 1000 });
    const duplicateGap = applyDriveEvents(first.state, [secondGap], T0 + HOUR);
    assert.deepEqual(duplicateGap.applied, []); assert.equal(duplicateGap.rejected.length, 1); assert.equal(duplicateGap.rejected[0].code, 'gap_already_used');
    assert.equal(rawDimension(duplicateGap.state, '求知').value, 68, '同 gapKey 换事件 id/晚到不重复加分');
    assert.equal(duplicateGap.state.eventIndex[secondGap.id], undefined);
    const normalized = normalizeDriveState(JSON.parse(JSON.stringify(first.state)), { now: T0 + HOUR });
    const replayAfterReload = applyDriveEvents(normalized, [secondGap], T0 + 2 * HOUR);
    assert.deepEqual(replayAfterReload.applied, []); assert.equal(replayAfterReload.rejected[0].code, 'gap_already_used', '规范化保留 gapKey 去重');
    const oneBatch = applyDriveEvents(createDefaultDriveState(T0), [gapEvent(), gapEvent()], T0);
    assert.deepEqual(oneBatch.applied, ['gap-positive-1']); assert.deepEqual(oneBatch.duplicates, [{ index: 1, id: 'gap-positive-1' }]); assert.equal(rawDimension(oneBatch.state, '求知').value, 68);
    const checkedBatch = dedupeDriveEvents(createDefaultDriveState(T0), [{ id: 'dedupe-1', type: 'route_proven_blocked', at: T0, delta: 500 }, { id: 'dedupe-1', type: 'route_proven_blocked', at: T0 }], T0);
    assert.equal(checkedBatch.accepted.length, 1); assert.equal(checkedBatch.accepted[0].delta, 10); assert.equal(checkedBatch.duplicates.length, 1);
    const total = DRIVE_EVENT_INDEX_LIMIT + 25;
    const bulkEvents = Array.from({ length: total }, (_, i) => ({ id: 'bounded-' + i, type: 'answerable_question_formed', at: T0 + i }));
    const bulk = applyDriveEvents(createDefaultDriveState(T0), bulkEvents, T0 + total);
    assert.equal(bulk.rejected.length, 0); assert.equal(bulk.applied.length, total);
    const indexedIds = Object.keys(bulk.state.eventIndex);
    assert.equal(indexedIds.length, DRIVE_EVENT_INDEX_LIMIT, '事件去重索引有固定上限');
    assert.equal(bulk.state.eventIndex['bounded-0'], undefined, '淘汰最旧');
    assert.equal(bulk.state.eventIndex['bounded-24'], undefined);
    assert.deepEqual(bulk.state.eventIndex['bounded-25'], { at: T0 + 25, type: 'answerable_question_formed', seq: 26 });
    assert.equal(bulk.state.eventIndex['bounded-' + (total - 1)].seq, total);
    assert.equal(bulk.state.nextEventSeq, total + 1);
    const reloaded = normalizeDriveState(bulk.state, { now: T0 + total });
    assert.deepEqual(reloaded, bulk.state, '规范化不会让索引越界或重排已有 seq');
    assert.equal(Object.keys(normalizeDriveState({ eventIndex: bulk.state.eventIndex }, { now: T0 }).eventIndex).length, DRIVE_EVENT_INDEX_LIMIT);
    const replayRetained = applyDriveEvents(bulk.state, [bulkEvents[total - 1]], T0 + total + 1);
    assert.deepEqual(replayRetained.applied, []); assert.equal(replayRetained.duplicates.length, 1);
  });

  await run('Drives D5: 同一时刻先合并再按维加净 delta，每组每维 ±20，最终夹到 0..100', async () => {
    const base = createDefaultDriveState(T0);
    const gap = gapEvent({ id: 'same-time-gap' }); const conflict = { id: 'same-time-conflict', type: 'independent_evidence_contradiction', at: T0 };
    const merged = applyDriveEvents(base, [gap, conflict], T0);
    assert.equal(rawDimension(merged.state, '求知').value, 70, '(+18 +12)=+30 同刻合并后按组净额封顶 +20');
    assert.equal(merged.groups, 1);
    const reversed = applyDriveEvents(base, [conflict, gap], T0);
    assert.equal(rawDimension(reversed.state, '求知').value, 70, '同刻净额与输入次序无关');
    const spread = applyDriveEvents(base, [gap, { ...conflict, at: T0 + 1 }], T0 + 1);
    approx(rawDimension(spread.state, '求知').value, 80, 1e-5, '不同时刻是两组，各按自己的净 delta');
    assert.ok(Math.abs(rawDimension(spread.state, '求知').value - 70) > 1, '不能退化成同刻封顶70');
    assert.equal(merged.state.nextEventSeq, 3); assert.equal(reversed.state.nextEventSeq, 3);
    const raised = applyDriveEvents(base, [{ id: 'raise-18', type: 'knowledge_gap_verified', at: T0, ...gapContext }], T0).state;
    const raisedAgain = applyDriveEvents(raised, [{ id: 'raise-12', type: 'independent_evidence_contradiction', at: T0 }], T0).state;
    assert.equal(valueOf(raisedAgain, '求知', T0), 80, '不同时刻两次增加不受同组限制');
    const twoDowns = applyDriveEvents(raised, [{ id: 'down-a', type: 'gap_solved', at: T0 }, { id: 'down-b', type: 'gap_solved', at: T0 }], T0);
    approx(rawDimension(twoDowns.state, '求知').value, 48, 1e-5, '同刻两个 -20 先合并为 -40 再夹到 -20');
    const mixedDims = applyDriveEvents(base, [
      { id: 'mix-1', type: 'final_acceptance_item_left', at: T0 }, { id: 'mix-2', type: 'clear_draft_formed', at: T0 },
      { id: 'mix-3', type: 'recent_explicit_positive_interaction', at: T0 }, { id: 'mix-4', type: 'route_proven_blocked', at: T0 },
    ], T0);
    assert.equal(rawDimension(mixedDims.state, '完成').value, 66); assert.equal(rawDimension(mixedDims.state, '表达').value, 38);
    assert.equal(rawDimension(mixedDims.state, '社交').value, 28); assert.equal(rawDimension(mixedDims.state, '探索').value, 60);
    assert.equal(DRIVE_GROUP_DELTA_LIMIT, 20); assert.equal(DRIVE_MIN, 0); assert.equal(DRIVE_MAX, 100);
    const manyPositive = Array.from({ length: 15 }, (_, i) => ({ id: 'cap-up-' + i, type: 'recent_explicit_positive_interaction', at: T0 + i * 1000 }));
    const high = applyDriveEvents(base, manyPositive, T0 + 15000).state;
    assert.equal(rawDimension(high, '社交').value, 100, '最终上限100'); assert.equal(valueOf(high, '社交', T0 + 14000), 100, '最后一次事件时刻精确夹到100'); assert.ok(valueOf(high, '社交', T0 + 15000) < 100, '封顶后仍按半衰期继续衰减，不是永久满格');
    const manyNegative = Array.from({ length: 10 }, (_, i) => ({ id: 'cap-down-' + i, type: 'gap_solved', at: T0 + i * 1000 }));
    const low = applyDriveEvents(base, manyNegative, T0 + 10000).state;
    assert.equal(rawDimension(low, '求知').value, 0, '最终下限0'); assert.equal(valueOf(low, '求知', T0 + 9000), 0, '最后一次事件时刻精确夹到0'); assert.ok(valueOf(low, '求知', T0 + 10000) > 0, '封底后低于基线的值仍会自然回升，不是永久锁死');
  });

  await run('Drives D6: 时间回退按0、迟到回执不拨回时钟、离线/重启不补事件，旧原值不受读取污染', async () => {
    const raised = applyDriveEvents(createDefaultDriveState(T0), [gapEvent()], T0).state; const raisedJson = JSON.stringify(raised);
    const earlier = T0 - 12 * HOUR; const backward = readDrives(raised, earlier);
    assert.equal(backward.values['求知'], 68); assert.equal(backward.dimensions['求知'].elapsedHours, 0); assert.equal(backward.dimensions['求知'].factor, 1);
    assert.equal(JSON.stringify(raised), raisedJson);
    assert.equal(rawDimension(raised, '求知').updatedAt, T0);
    const late = applyDriveEvents(raised, [{ id: 'late-solved', type: 'gap_solved', at: earlier }], T0);
    assert.deepEqual(late.applied, ['late-solved']); assert.equal(rawDimension(late.state, '求知').value, 48, '时间回退按0经过小时，仍应用合法迟到回执');
    assert.equal(rawDimension(late.state, '求知').updatedAt, T0, 'updatedAt 不倒退');
    const persisted = JSON.parse(JSON.stringify(raised));
    const after48 = readDrives(persisted, T0 + 48 * HOUR).values['求知']; approx(after48, 59, 1e-12);
    assert.equal(persisted.eventIndex['gap-positive-1'].seq, 1, '离线衰减不删除已消费回执索引'); assert.equal(persisted.dimensions['求知'].value, 68, '离线衰减不改写原值');
    const replay = applyDriveEvents(persisted, [gapEvent()], T0 + 48 * HOUR);
    assert.deepEqual(replay.applied, []); assert.equal(rawDimension(replay.state, '求知').value, 68);
    approx(valueOf(replay.state, '求知', T0 + 48 * HOUR), 59, 1e-12, '重复回执不补事件不发分');
    assert.equal(applyDriveEvents(raised, [], T0).state.dimensions['求知'].value, 68);
    assert.equal(rawDimension(raised, '社交').value, 20);
    approx(valueOf(raised, '社交', T0 + 123 * HOUR), 20, 1e-12, '离线不生成社交加分');
  });

  await run('Drives D7: 驱动分公式/权重/夹取，求知 68 与创作 62 的指定数值，旧分只加一次且不生成候选', async () => {
    assert.equal(DRIVE_SCORE_COEFFICIENT, 0.12); assert.equal(DRIVE_SCORE_MAX_ADJUSTMENT, 0.12); assert.deepEqual([...DRIVE_SCORE_WEIGHTS], [0.7, 0.3]);
    const neutral = readDrives(createDefaultDriveState(T0), T0).values;
    const noEffect = scoreCandidateWithDrives({ baseScore: 0.41, matches: ['求知'], values: neutral });
    assert.equal(noEffect.adjustment, 0); assert.equal(noEffect.rawFinalScore, 0.41); assert.equal(noEffect.finalScore, 0.41);
    const noMatch = scoreCandidateWithDrives({ baseScore: 0.41, matches: [], values: { 求知: 100 } });
    assert.equal(noMatch.adjustment, 0); assert.equal(noMatch.finalScore, 0.41); assert.deepEqual(noMatch.terms, []);
    const query = scoreCandidateWithDrives({ baseScore: 0.41, matches: ['求知'], values: { 求知: 68 } });
    approx(query.rawAdjustment, 0.0432, 1e-14); approx(query.adjustment, 0.0432, 1e-14); approx(query.finalScore, 0.4532, 1e-12, '查询：0.41 + 0.0432 = 0.4532');
    assert.equal(query.clamped, false); assert.equal(query.baseScore, 0.41); assert.equal(query.terms.length, 1); assert.equal(query.terms[0].weight, 1);
    const drawingNeutral = scoreCandidateWithDrives({ baseScore: 0.44, matches: ['创作'], values: { 创作: 50 } });
    assert.equal(drawingNeutral.finalScore, 0.44); assert.ok(query.finalScore > drawingNeutral.finalScore, '求知68时查询0.4532胜过画草稿0.44');
    const art = scoreCandidateWithDrives({ baseScore: 0.44, matches: ['创作'], values: { 创作: 62 } });
    approx(art.adjustment, 0.0288, 1e-14); approx(art.finalScore, 0.4688, 1e-12, '画图：0.44 + 0.0288 = 0.4688');
    assert.ok(art.finalScore > query.finalScore);
    const creationState = applyDriveEvents(createDefaultDriveState(T0), [{ id: 'materials-ready', type: 'creation_materials_first_ready', at: T0 }], T0).state;
    assert.equal(rawDimension(creationState, '创作').value, 62);
    approx(scoreCandidateWithDrives({ baseScore: 0.44, matches: ['创作'], state: creationState, now: T0 }).finalScore, 0.4688, 1e-12, '从 state 自动读取衰减值');
    approx(scoreCandidateWithDrives({ baseScore: 0.44, matches: ['创作'], state: creationState, now: T0 + 36 * HOUR }).finalScore, 0.4544, 1e-12, '36h后创作56，D=0.0144');
    const two = driveAdjustmentDetails({ matches: ['求知', '创作'], values: { 求知: 80, 创作: 62 } });
    assert.deepEqual(two.terms.map((term) => [term.dimension, term.weight]), [['求知', 0.7], ['创作', 0.3]]);
    approx(two.weightedSum, 0.492, 1e-14); approx(two.rawAdjustment, 0.05904, 1e-14);
    approx(scoreCandidateWithDrives({ baseScore: 0.4, matches: ['求知', '创作'], values: { 求知: 80, 创作: 62 } }).finalScore, 0.45904, 1e-12);
    assert.deepEqual(normalizeDriveMatches({ 创作: 0.3, 求知: 0.7 }), [{ dimension: '求知', weight: 0.7 }, { dimension: '创作', weight: 0.3 }], '显式权重只决定主次，照常归一0.7/0.3');
    assert.deepEqual(normalizeDriveMatches([{ dimension: '求知', weight: 0.3 }, { dimension: '创作', weight: 0.7 }]), [{ dimension: '创作', weight: 0.7 }, { dimension: '求知', weight: 0.3 }]);
    assert.deepEqual(normalizeDriveMatches([{ dimension: '求知', weight: 0.7 }]), [{ dimension: '求知', weight: 1 }], '单维固定1');
    assert.deepEqual(normalizeDriveMatches('求知欲'), [{ dimension: '求知', weight: 1 }]); assert.equal(normalizeDriveDimension('交流意愿'), '社交');
    assert.throws(() => normalizeDriveMatches(['未知维度']), /未知的驱动维度/);
    assert.throws(() => normalizeDriveMatches(['好奇', '探索', '求知']), /最多两个维度/);
    assert.throws(() => normalizeDriveMatches(['求知', '求知']), /重复/);
    const rawMax = driveAdjustmentDetails({ matches: ['社交'], values: { 社交: 100 } });
    approx(rawMax.rawAdjustment, 0.192, 1e-14); assert.equal(rawMax.adjustment, 0.12); assert.equal(rawMax.clamped, true);
    const high = scoreCandidateWithDrives({ baseScore: 0.95, matches: ['社交'], values: { 社交: 100 } });
    assert.equal(high.adjustment, 0.12); approx(high.rawFinalScore, 1.07, 1e-14); assert.equal(high.finalScore, 1); assert.equal(high.finalClamped, true);
    const low = scoreCandidateWithDrives({ baseScore: 0.03, matches: ['求知'], values: { 求知: 0 } });
    approx(low.rawAdjustment, -0.12, 1e-14); approx(low.adjustment, -0.12, 1e-14); assert.equal(low.finalScore, 0); assert.equal(low.finalClamped, true);
    approx(computeDriveAdjustment({ matches: ['创作'], values: { 创作: 62 } }), 0.0288, 1e-14);
    assert.equal(computeDriveAdjustment({ matches: [], values: { 社交: 100 } }), 0);
    const outOfRange = driveAdjustmentDetails({ matches: ['创作'], values: { 创作: 9999 } }); assert.equal(outOfRange.terms[0].value, 100);
    const oldBase = 0.305; const preserved = scoreCandidateWithDrives({ baseScore: oldBase, matches: ['创作'], values: { 创作: 50 } });
    assert.equal(preserved.baseScore, oldBase); assert.equal(preserved.finalScore, oldBase, '旧扣分/偏好已在 baseScore 中，本 helper 不再重算或冲销');
    assert.throws(() => scoreCandidateWithDrives({ matches: ['创作'], values: { 创作: 62 } }), /baseScore/);
    assert.throws(() => scoreCandidateWithDrives({ baseScore: 0.4, matches: ['创作', '表达', '完成'], values: neutral }), /最多两个维度/);
    assert.equal(Object.keys(scoreCandidateWithDrives({ baseScore: 0.44, matches: ['创作'], values: { 创作: 62 } })).includes('candidate'), false, '评分器不创建或派发候选');
  });
}

let standalonePassed = 0; let standaloneFailed = 0;
async function standaloneCase(name, fn) {
  const started = Date.now();
  try { await fn(); standalonePassed += 1; console.log(`PASS ${name} (${Date.now() - started}ms)`); }
  catch (error) { standaloneFailed += 1; console.error(`FAIL ${name}\n${error.stack || error}`); }
}

const isDirectRun = Boolean(process.argv[1]) && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  await runAutonomyV2DriveTests();
  console.log(`autonomy-v2 drives: ${standalonePassed} passed, ${standaloneFailed} failed`);
  if (standaloneFailed > 0) process.exitCode = 1;
}
