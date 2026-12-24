/**
 * Phase 2B-1 确定性本地账本核算纯函数内核（无 IO、无外部依赖、全整数分、可复现）
 */
import crypto from 'node:crypto';
import {
  normalizeCurrency,
  parseMinorUnitsStrict,
  parseIntegerMinorStrict,
  safeAddMinor,
  formatMinorUnits,
} from './money.js';

export const LEDGER_RULE_VERSION = 'ledger-kernel-v2';

export const VALID_EVENT_TYPES = new Set([
  'expense',
  'income',
  'refund',
  'transfer_out',
  'transfer_in',
  'installment_principal',
  'installment_fee',
  'advance_out',
  'advance_reimburse',
  'repayment',
  'balance_snapshot',
]);

const DIRECTION_BY_EVENT_TYPE = Object.freeze({
  expense: 'outflow',
  income: 'inflow',
  refund: 'inflow',
  transfer_out: 'outflow',
  transfer_in: 'inflow',
  installment_principal: 'outflow',
  installment_fee: 'outflow',
  advance_out: 'outflow',
  advance_reimburse: 'inflow',
  repayment: 'outflow',
  balance_snapshot: 'neutral',
});

const PLATFORM_PRIORITY = Object.freeze({
  wechat: 3,
  alipay: 3,
  merchant_receipt: 3,
  bank_card: 1,
  bank: 1,
});

function sha256Hex(str) {
  return crypto.createHash('sha256').update(String(str)).digest('hex');
}

function cleanStr(v, max = 160) {
  return String(v ?? '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, max);
}

function normalizeOccurredAt(raw) {
  const s = cleanStr(raw, 64);
  if (!s) throw Object.assign(new Error('occurred_at_missing'), { code: 'occurred_at_missing' });
  const ms = Date.parse(s);
  if (!Number.isFinite(ms)) throw Object.assign(new Error(`occurred_at_invalid: ${s}`), { code: 'occurred_at_invalid' });
  return { occurredAt: new Date(ms).toISOString(), occurredMs: ms, dayKey: new Date(ms).toISOString().slice(0, 10) };
}

function normalizeEventRecord(raw, idx) {
  if (!raw || typeof raw !== 'object') {
    return { ok: false, error: { code: 'record_invalid', index: idx, message: '记录必须是对象' } };
  }
  const eventType = cleanStr(raw.eventType || raw.event_type || '', 40).toLowerCase();
  if (!VALID_EVENT_TYPES.has(eventType)) {
    return { ok: false, error: { code: 'event_type_invalid', index: idx, eventType, message: `未知事件类型: ${eventType}` } };
  }

  let currency;
  try {
    currency = normalizeCurrency(raw.currency || 'CNY');
  } catch (err) {
    return { ok: false, error: { code: err.code || 'currency_invalid', index: idx, message: err.message } };
  }

  let amountMinor;
  try {
    const allowNeg = eventType === 'balance_snapshot';
    if (raw.amountMinor !== undefined && raw.amountMinor !== null && raw.amountMinor !== '') {
      amountMinor = parseIntegerMinorStrict(raw.amountMinor, { currency, allowNegative: allowNeg });
    } else if (raw.amount_fen !== undefined && raw.amount_fen !== null && raw.amount_fen !== '') {
      amountMinor = parseIntegerMinorStrict(raw.amount_fen, { currency, allowNegative: allowNeg });
    } else {
      amountMinor = parseMinorUnitsStrict(raw.amount, { currency, allowNegative: allowNeg });
    }
  } catch (err) {
    return { ok: false, error: { code: err.code || 'amount_invalid', index: idx, message: err.message } };
  }

  let time;
  try {
    time = normalizeOccurredAt(raw.occurredAt || raw.occurred_at || raw.timestamp);
  } catch (err) {
    return { ok: false, error: { code: err.code || 'occurred_at_invalid', index: idx, message: err.message } };
  }

  const sourceChannel = cleanStr(raw.sourceChannel || raw.source_channel || 'unknown', 40).toLowerCase() || 'unknown';
  const accountId = cleanStr(raw.accountId || raw.account_id || `${sourceChannel}_default`, 80);
  const accountScope = cleanStr(raw.accountScope || raw.account_scope || 'personal', 40);
  const cardLast4 = cleanStr(raw.cardLast4 || raw.card_last4 || '', 8);
  const rawTxId = cleanStr(raw.rawTxId || raw.raw_tx_id || raw.txId || raw.tx_id || '', 120);
  const externalRefId = cleanStr(raw.externalRefId || raw.external_ref_id || raw.bankOrderId || raw.settlementRef || '', 120);
  const parentTxId = cleanStr(raw.parentTxId || raw.parent_tx_id || '', 120);
  const transferGroupId = cleanStr(raw.transferGroupId || raw.transfer_group_id || '', 120);
  const installmentPlanId = cleanStr(raw.installmentPlanId || raw.installment_plan_id || '', 120);
  const installmentSeq = raw.installmentSeq !== undefined && raw.installmentSeq !== null && raw.installmentSeq !== ''
    ? Number(raw.installmentSeq)
    : (raw.installment_seq !== undefined && raw.installment_seq !== null && raw.installment_seq !== '' ? Number(raw.installment_seq) : null);
  const installmentTotal = raw.installmentTotal !== undefined && raw.installmentTotal !== null && raw.installmentTotal !== ''
    ? Number(raw.installmentTotal)
    : (raw.installment_total !== undefined && raw.installment_total !== null && raw.installment_total !== '' ? Number(raw.installment_total) : null);
  const advanceGroupId = cleanStr(raw.advanceGroupId || raw.advance_group_id || '', 120);
  const merchant = cleanStr(raw.merchant || raw.counterparty || '', 120);
  const category = cleanStr(raw.category || '', 60);
  const note = cleanStr(raw.note || '', 200);
  const direction = DIRECTION_BY_EVENT_TYPE[eventType];
  const materialId = cleanStr(raw.materialId || raw.material_id || 'inline', 80);
  const materialSha256 = cleanStr(raw.materialSha256 || raw.material_sha256 || '', 80);
  const sheetName = cleanStr(raw.sheetName || raw.sheet_name || 'csv', 80);
  const rowIndex = Number.isInteger(Number(raw.rowIndex ?? raw.row_index)) ? Number(raw.rowIndex ?? raw.row_index) : (idx + 1);

  const source = {
    materialId,
    materialSha256,
    sheetName,
    rowIndex,
    sourceChannel,
    accountId,
    accountScope,
    cardLast4,
    rawTxId,
    externalRefId,
    parentTxId,
    transferGroupId,
    installmentPlanId,
    installmentSeq: Number.isInteger(installmentSeq) ? installmentSeq : null,
    installmentTotal: Number.isInteger(installmentTotal) ? installmentTotal : null,
    advanceGroupId,
  };

  // 构建不依赖行号（rowIndex）的稳定事件身份基础键
  let baseKey;
  let hasStrongId = false;
  if (rawTxId) {
    hasStrongId = true;
    const instPart = (eventType === 'installment_principal' || eventType === 'installment_fee')
      ? `|${installmentPlanId}|${source.installmentSeq ?? ''}`
      : '';
    baseKey = `tx|${sourceChannel}|${accountId}|${rawTxId}|${eventType}${instPart}`;
  } else if ((eventType === 'installment_principal' || eventType === 'installment_fee') && installmentPlanId && source.installmentSeq !== null) {
    hasStrongId = true;
    baseKey = `inst|${sourceChannel}|${accountId}|${installmentPlanId}|${eventType}|${source.installmentSeq}`;
  } else {
    // 无交易号时使用内容指纹（绝不掺入 rowIndex），同源同指纹出现多笔时后续标为 ambiguous_non_unique
    baseKey = `fp|${sourceChannel}|${accountId}|${cardLast4}|${time.occurredAt}|${eventType}|${direction}|${currency}|${amountMinor}|${merchant.toLowerCase()}|${parentTxId}|${transferGroupId}|${advanceGroupId}`;
  }

  const contentSignature = sha256Hex(JSON.stringify({
    sourceChannel,
    accountId,
    cardLast4,
    eventType,
    direction,
    currency,
    amountMinor,
    occurredAt: time.occurredAt,
    merchant: merchant.toLowerCase(),
    externalRefId,
    parentTxId,
    transferGroupId,
    installmentPlanId,
    installmentSeq: source.installmentSeq,
    advanceGroupId,
  }));

  return {
    ok: true,
    record: {
      baseKey,
      hasStrongId,
      contentSignature,
      eventType,
      direction,
      currency,
      amountMinor,
      occurredAt: time.occurredAt,
      occurredMs: time.occurredMs,
      dayKey: time.dayKey,
      merchant,
      category,
      note,
      source,
    },
  };
}

function stableRecordSort(a, b) {
  return (
    a.occurredMs - b.occurredMs
    || a.source.sourceChannel.localeCompare(b.source.sourceChannel)
    || a.source.accountId.localeCompare(b.source.accountId)
    || a.eventType.localeCompare(b.eventType)
    || a.currency.localeCompare(b.currency)
    || (a.amountMinor - b.amountMinor)
    || a.source.rawTxId.localeCompare(b.source.rawTxId)
    || a.merchant.localeCompare(b.merchant)
    || a.contentSignature.localeCompare(b.contentSignature)
    || a.source.materialSha256.localeCompare(b.source.materialSha256)
    || a.source.materialId.localeCompare(b.source.materialId)
  );
}

function resolveEffectiveCorrections(rawCorrections = []) {
  const ordered = Array.isArray(rawCorrections) ? rawCorrections.map((c, idx) => ({ ...(c || {}), _seq: idx })) : [];
  const revokedIds = new Set();
  for (const c of ordered) {
    if (String(c.action || '').toLowerCase() === 'revoke' && c.targetCorrectionId) {
      revokedIds.add(String(c.targetCorrectionId));
    }
  }
  return { ordered, revokedIds };
}

/**
 * 确定性账本核算主纯函数
 */
export function reconcileLedgerEvents({
  events = [],
  corrections = [],
  declaredAccounts = [],
  missingSources = [],
  ruleVersion = LEDGER_RULE_VERSION,
} = {}) {
  const parseErrors = [];
  const normalized = [];
  const inputList = Array.isArray(events) ? events : [];
  for (let i = 0; i < inputList.length; i += 1) {
    const r = normalizeEventRecord(inputList[i], i);
    if (!r.ok) {
      const raw = inputList[i] || {};
      const materialCode = 'M-' + sha256Hex(String(raw.materialId || raw.material_id || 'inline')).slice(0, 6).toUpperCase();
      parseErrors.push({ ...r.error, materialCode, sheetName: cleanStr(raw.sheetName || 'csv', 80),
        rowIndex: Number(raw.rowIndex ?? raw.row_index) || i + 1 });
    }
    else normalized.push(r.record);
  }

  // 先做完全确定的排序（不依赖输入行顺序或 rowIndex）
  normalized.sort(stableRecordSort);

  const excludedItems = [];
  const pendingReviewItems = parseErrors.map(({ code, materialCode, sheetName, rowIndex }) => ({
    reviewId: 'rev_' + sha256Hex(JSON.stringify([materialCode, sheetName, rowIndex, code])).slice(0, 16),
    kind: 'parse_error', reason: code, materialCode, sheetName, rowIndex,
  }));
  for (const name of new Set(Array.isArray(missingSources) ? missingSources : [])) {
    pendingReviewItems.push({ kind: 'missing_source', reviewId: 'rev_' + sha256Hex('missing:' + name).slice(0, 16) });
  }
  const discrepancies = [];
  const activeRows = [];
  const balanceSnapshots = [];

  // 阶段 1：同一来源/跨文件重复导入幂等、来源冲突检测、无交易号不唯一身份识别
  const byStrongKey = new Map();
  const weakGroups = new Map();

  for (const rec of normalized) {
    if (rec.eventType === 'balance_snapshot') {
      balanceSnapshots.push(rec);
      continue;
    }
    if (rec.hasStrongId) {
      const existing = byStrongKey.get(rec.baseKey);
      if (!existing) {
        const eventId = `ev_${sha256Hex(rec.baseKey).slice(0, 16)}`;
        const row = {
          eventId,
          identityKind: 'strong_tx_id',
          ...rec,
          sources: [rec.source],
          excluded: false,
          excludedReason: '',
          linkedDuplicateOf: '',
          correctionHistory: [],
        };
        byStrongKey.set(rec.baseKey, row);
        activeRows.push(row);
      } else if (existing.contentSignature === rec.contentSignature) {
        // 重复导入幂等：合并来源证据，记录排除原因（绝不悄悄丢行）
        existing.sources.push(rec.source);
        excludedItems.push({
          eventId: existing.eventId,
          reason: 'duplicate_import_idempotent',
          source: rec.source,
          currency: rec.currency,
          amountMinor: rec.amountMinor,
          merchant: rec.merchant,
        });
      } else {
        // 来源冲突：不覆盖既有核准/先到版本，进入待核队列与差异列表
        const conflictId = `ev_conf_${sha256Hex(`${rec.baseKey}|${rec.contentSignature}`).slice(0, 14)}`;
        pendingReviewItems.push({
          reviewId: `rev_${sha256Hex(`conflict|${existing.eventId}|${conflictId}`).slice(0, 12)}`,
          kind: 'source_conflict',
          eventIds: [existing.eventId, conflictId],
          reason: 'same_tx_id_conflicting_fields',
          existing: {
            currency: existing.currency,
            amountMinor: existing.amountMinor,
            occurredAt: existing.occurredAt,
            merchant: existing.merchant,
            source: existing.source,
          },
          incoming: {
            currency: rec.currency,
            amountMinor: rec.amountMinor,
            occurredAt: rec.occurredAt,
            merchant: rec.merchant,
            source: rec.source,
          },
        });
        discrepancies.push({
          kind: 'source_conflict',
          eventId: existing.eventId,
          currency: existing.currency,
          existingAmountMinor: existing.amountMinor,
          incomingAmountMinor: rec.amountMinor,
          reason: 'conflicting_source_did_not_overwrite',
        });
        excludedItems.push({
          eventId: conflictId,
          reason: 'source_conflict_held_for_review',
          source: rec.source,
          currency: rec.currency,
          amountMinor: rec.amountMinor,
          merchant: rec.merchant,
        });
      }
    } else {
      const list = weakGroups.get(rec.baseKey) || [];
      list.push(rec);
      weakGroups.set(rec.baseKey, list);
    }
  }

  for (const [baseKey, list] of weakGroups.entries()) {
    // 判断是否为“跨不同材料重复导入同一条无交易号行”还是“同一材料内出现多笔完全相同内容”
    const byMaterial = new Map();
    for (const rec of list) {
      const mk = `${rec.source.materialSha256 || rec.source.materialId}`;
      const arr = byMaterial.get(mk) || [];
      arr.push(rec);
      byMaterial.set(mk, arr);
    }
    const maxPerMaterial = Math.max(...[...byMaterial.values()].map((arr) => arr.length));
    if (maxPerMaterial === 1 && byMaterial.size >= 1) {
      // 每个材料仅 1 条且完全一致：跨材料重复导入幂等，且身份唯一（composite_unique）
      const primary = list[0];
      const eventId = `ev_${sha256Hex(baseKey).slice(0, 16)}`;
      const row = {
        eventId,
        identityKind: 'composite_unique',
        ...primary,
        sources: list.map((x) => x.source),
        excluded: false,
        excludedReason: '',
        linkedDuplicateOf: '',
        correctionHistory: [],
      };
      activeRows.push(row);
      for (let i = 1; i < list.length; i += 1) {
        excludedItems.push({
          eventId,
          reason: 'duplicate_import_idempotent',
          source: list[i].source,
          currency: list[i].currency,
          amountMinor: list[i].amountMinor,
          merchant: list[i].merchant,
        });
      }
    } else {
      // 同一材料内出现 >=2 笔无交易号且内容完全一致的交易：全部保留为独立交易，但标为 ambiguous_non_unique，禁止按指纹或行号静默继承纠正
      const sortedList = [...list].sort((a, b) => a.source.materialId.localeCompare(b.source.materialId) || (a.source.rowIndex - b.source.rowIndex));
      for (let i = 0; i < sortedList.length; i += 1) {
        const rec = sortedList[i];
        const eventId = `ev_amb_${sha256Hex(`${baseKey}|occ:${i + 1}`).slice(0, 14)}`;
        activeRows.push({
          eventId,
          identityKind: 'ambiguous_non_unique',
          ...rec,
          sources: [rec.source],
          excluded: false,
          excludedReason: '',
          linkedDuplicateOf: '',
          correctionHistory: [],
        });
      }
    }
  }

  activeRows.sort((a, b) => a.occurredMs - b.occurredMs || a.eventId.localeCompare(b.eventId));

  // 阶段 2：跨平台重复交易检测（仅强证据自动确认；同卡同额不同商户或无强关联号即使窗内唯一候选也只标待核，绝不自动排除）
  const STRONG_TIME_WINDOW_MS = 10 * 60_000;
  const WEAK_TIME_WINDOW_MS = 24 * 3600_000;

  // 2a. 强证据关联：不同 sourceChannel，共享非空 externalRefId，且同币种/同金额/同方向/同卡（若双方有卡号）且在时间窗内
  const byExtRef = new Map();
  for (const row of activeRows) {
    if (!row.source.externalRefId || row.excluded) continue;
    const k = `${row.source.externalRefId}|${row.currency}|${row.amountMinor}|${row.direction}`;
    const arr = byExtRef.get(k) || [];
    arr.push(row);
    byExtRef.set(k, arr);
  }
  // Only a unique, compatible payment and bank mirror can be collapsed.
  const disputedRefs = new Set();
  for (const [key, group] of byExtRef) {
    if (new Set(group.map(r => r.source.sourceChannel)).size < 2) continue;
    const [canonical, mirror] = [...group].sort((a, b) =>
      (PLATFORM_PRIORITY[b.source.sourceChannel] || 0) - (PLATFORM_PRIORITY[a.source.sourceChannel] || 0)
      || a.eventId.localeCompare(b.eventId));
    const a = canonical.source, b = mirror.source;
    const compatible = group.length === 2 && canonical.eventType === mirror.eventType
      && ['expense', 'income', 'refund'].includes(canonical.eventType)
      && ['wechat', 'alipay'].includes(a.sourceChannel) && ['bank', 'bank_card'].includes(b.sourceChannel)
      && (!a.cardLast4 || !b.cardLast4 || a.cardLast4 === b.cardLast4)
      && Math.abs(mirror.occurredMs - canonical.occurredMs) <= STRONG_TIME_WINDOW_MS;
    if (!compatible) {
      disputedRefs.add(key);
      pendingReviewItems.push({
        reviewId: 'rev_' + sha256Hex('mirror:' + key).slice(0, 16),
        kind: 'cross_platform_candidate_needs_review',
        reason: group.length > 2 ? 'ambiguous_reference' : 'incompatible_mirror',
        eventIds: group.map(r => r.eventId).sort(),
      });
      continue;
    }
    mirror.excluded = true;
    mirror.excludedReason = 'cross_platform_confirmed_duplicate';
    mirror.linkedDuplicateOf = canonical.eventId;
    canonical.sources.push(...mirror.sources);
    excludedItems.push({
      eventId: mirror.eventId, linkedDuplicateOf: canonical.eventId, reason: mirror.excludedReason,
      evidence: 'externalRefId:' + a.externalRefId, source: b, currency: mirror.currency,
      amountMinor: mirror.amountMinor, merchant: mirror.merchant,
    });
  }

  // 2b. 弱证据候选（同卡、同额、同方向、同时间窗但无强关联号）：绝不自动排除，仅加入待核队列
  const seenWeakPairs = new Set();
  for (let i = 0; i < activeRows.length; i += 1) {
    const a = activeRows[i];
    if (a.excluded || !a.source.cardLast4 || !['expense', 'income', 'refund'].includes(a.eventType)) continue;
    for (let j = i + 1; j < activeRows.length; j += 1) {
      const b = activeRows[j];
      if (b.excluded || !b.source.cardLast4 || a.eventType !== b.eventType) continue;
      if (a.source.sourceChannel === b.source.sourceChannel) continue;
      if (a.source.cardLast4 !== b.source.cardLast4) continue;
      if (a.currency !== b.currency || a.amountMinor !== b.amountMinor || a.direction !== b.direction) continue;
      if (Math.abs(a.occurredMs - b.occurredMs) > WEAK_TIME_WINDOW_MS) continue;
      // 如果两边都有 externalRefId 且明显不同，则为两笔明确独立交易，不误判重复也不必怀疑
      if (a.source.externalRefId && b.source.externalRefId && a.source.externalRefId !== b.source.externalRefId) continue;

      if (a.source.externalRefId === b.source.externalRefId &&
          disputedRefs.has([a.source.externalRefId, a.currency, a.amountMinor, a.direction].join('|'))) continue;
      const pairKey = [a.eventId, b.eventId].sort().join('|');
      if (seenWeakPairs.has(pairKey)) continue;
      seenWeakPairs.add(pairKey);
      const merchantSame = a.merchant.toLowerCase() === b.merchant.toLowerCase();
      pendingReviewItems.push({
        reviewId: `rev_${sha256Hex(`weak|${pairKey}`).slice(0, 12)}`,
        kind: 'cross_platform_candidate_needs_review',
        eventIds: [a.eventId, b.eventId].sort(),
        currency: a.currency,
        amountMinor: a.amountMinor,
        cardLast4: a.source.cardLast4,
        merchants: [a.merchant, b.merchant],
        reason: merchantSame ? 'same_card_same_amount_no_strong_ref' : 'same_card_same_amount_different_merchant_no_strong_ref',
      });
    }
  }

  // 阶段 3：人工纠正应用与撤销（仅允许稳定唯一 eventId 锚定；拒绝 rowIndex 与 ambiguous_non_unique）
  const { ordered: orderedCorrs, revokedIds } = resolveEffectiveCorrections(corrections);
  const rowById = new Map(activeRows.map((r) => [r.eventId, r]));
  const correctionsApplied = [];
  const correctionsRejected = [];

  for (const c of orderedCorrs) {
    const cid = cleanStr(c.correctionId || `c_${c._seq + 1}`, 80);
    const action = cleanStr(c.action || 'apply', 20).toLowerCase();
    if (action === 'revoke') {
      continue;
    }
    const targetEventId = cleanStr(c.targetEventId || '', 80);
    const hasRowIndexOnly = !targetEventId && (c.rowIndex !== undefined && c.rowIndex !== null && c.rowIndex !== '');
    if (!targetEventId || hasRowIndexOnly) {
      correctionsRejected.push({
        correctionId: cid,
        reason: 'row_index_correction_forbidden',
        detail: '人工纠正必须锚定稳定 eventId，禁止按行号套用',
      });
      pendingReviewItems.push({
        reviewId: `rev_${sha256Hex(`rej|${cid}`).slice(0, 12)}`,
        kind: 'correction_rejected',
        correctionId: cid,
        reason: 'row_index_correction_forbidden',
      });
      continue;
    }

    const row = rowById.get(targetEventId);
    if (!row) {
      // 局部导出时目标行不在当前子集内：不报错也不错用其他行，保留记录
      correctionsRejected.push({
        correctionId: cid,
        targetEventId,
        reason: 'target_event_not_in_dataset',
      });
      continue;
    }

    if (row.identityKind === 'ambiguous_non_unique') {
      correctionsRejected.push({
        correctionId: cid,
        targetEventId,
        reason: 'ambiguous_identity_refused',
        detail: '无唯一身份的重复交易不可静默继承历史纠正',
      });
      pendingReviewItems.push({
        reviewId: `rev_${sha256Hex(`ambcorr|${cid}|${targetEventId}`).slice(0, 12)}`,
        kind: 'correction_ambiguous_identity',
        correctionId: cid,
        eventIds: [targetEventId],
        reason: 'ambiguous_identity_refused',
      });
      continue;
    }

    const isRevoked = revokedIds.has(cid);
    row.correctionHistory.push({
      correctionId: cid,
      version: Number(c.version) || 1,
      status: isRevoked ? 'revoked' : 'applied',
      patch: c.patch || {},
      by: cleanStr(c.by || 'owner', 60),
      at: Number(c.at) || 0,
    });
    if (isRevoked) continue;

    const patch = c.patch && typeof c.patch === 'object' ? c.patch : {};
    if (patch.exclude === true) {
      row.excluded = true;
      row.excludedReason = cleanStr(patch.reason || 'owner_correction_excluded', 80);
      excludedItems.push({
        eventId: row.eventId,
        reason: row.excludedReason,
        correctionId: cid,
        source: row.source,
        currency: row.currency,
        amountMinor: row.amountMinor,
        merchant: row.merchant,
      });
    } else if (patch.exclude === false) {
      row.excluded = false;
      row.excludedReason = '';
    }
    if (patch.eventType && VALID_EVENT_TYPES.has(String(patch.eventType))) {
      row.eventType = String(patch.eventType);
      row.direction = DIRECTION_BY_EVENT_TYPE[row.eventType];
    }
    if (patch.category !== undefined) row.category = cleanStr(patch.category, 60);
    if (patch.merchant !== undefined) row.merchant = cleanStr(patch.merchant, 120);
    if (patch.note !== undefined) row.note = cleanStr(patch.note, 200);
    correctionsApplied.push({ correctionId: cid, targetEventId, patch });
  }

  // 若人工纠正已把弱重复候选中的某一条明确排除，从待核中移除对应已解决候选
  const unresolvedPending = pendingReviewItems.filter((item) => {
    if (item.kind !== 'cross_platform_candidate_needs_review') return true;
    const stillActive = (item.eventIds || []).filter((id) => {
      const r = rowById.get(id);
      return r && !r.excluded;
    });
    return stillActive.length >= 2;
  });
  pendingReviewItems.length = 0;
  pendingReviewItems.push(...unresolvedPending);

  // 阶段 4：分币种核算（消费、收入、内部转账、多次部分退款、分期本金/手续费、垫付/收回、负债、现金流、可用余额证据）
  const currencies = new Set();
  for (const r of activeRows) currencies.add(r.currency);
  for (const b of balanceSnapshots) currencies.add(b.currency);

  const currencySummaries = {};
  // An order number is local to a source account. Only confirmed mirrors supply aliases.
  const parentKey = (currency, src, id) => JSON.stringify([currency, src.sourceChannel, src.accountScope, src.accountId, id]);
  const parents = new Map();
  for (const r of activeRows) {
    if (r.excluded || r.eventType !== 'expense') continue;
    for (const src of r.sources) {
      if (!src.rawTxId) continue;
      const key = parentKey(r.currency, src, src.rawTxId);
      if (!parents.has(key)) parents.set(key, new Map());
      parents.get(key).set(r.eventId, r);
    }
  }

  for (const currency of [...currencies].sort()) {
    const rows = activeRows.filter((r) => r.currency === currency && !r.excluded);
    let incomeMinor = 0;
    let expenseGrossMinor = 0;
    let refundsAppliedMinor = 0, refundInflowMinor = 0;
    let installmentPrincipalMinor = 0;
    let installmentFeeMinor = 0;
    let internalTransferOutMinor = 0;
    let internalTransferInMinor = 0;
    let advancedOutMinor = 0;
    let reimbursedMinor = 0;
    let repaymentMinor = 0;

    const refundsByParent = new Map();
    const transfersByGroup = new Map();
    const installmentPlans = {};
    const advanceGroups = {};
    const activeAccounts = new Set(Array.isArray(declaredAccounts) ? declaredAccounts.map((a) => cleanStr(a, 80)).filter(Boolean) : []);

    for (const r of rows) {
      if (r.source.accountId) activeAccounts.add(r.source.accountId);
      switch (r.eventType) {
        case 'income':
          incomeMinor = safeAddMinor(incomeMinor, r.amountMinor);
          break;
        case 'expense':
          expenseGrossMinor = safeAddMinor(expenseGrossMinor, r.amountMinor);
          break;
        case 'refund': {
          refundInflowMinor = safeAddMinor(refundInflowMinor, r.amountMinor);
          const matches = new Map();
          for (const src of r.sources) {
            if (!src.parentTxId) continue;
            for (const [id, p] of parents.get(parentKey(currency, src, src.parentTxId)) || []) matches.set(id, p);
          }
          if (matches.size !== 1) {
            pendingReviewItems.push({
              reviewId: 'rev_' + sha256Hex('refund:' + r.eventId).slice(0, 16),
              kind: matches.size ? 'refund_parent_ambiguous' : 'refund_parent_missing',
              eventIds: [r.eventId, ...matches.keys()], currency, refundTotalMinor: r.amountMinor,
            });
            break;
          }
          const [parent] = matches.values();
          if (!refundsByParent.has(parent)) refundsByParent.set(parent, []);
          refundsByParent.get(parent).push(r);
          break;
        }
        case 'installment_principal': {
          installmentPrincipalMinor = safeAddMinor(installmentPrincipalMinor, r.amountMinor);
          const planId = r.source.installmentPlanId || r.source.rawTxId || r.eventId;
          if (!installmentPlans[planId]) installmentPlans[planId] = { principalMinor: 0, feeMinor: 0, periods: [] };
          installmentPlans[planId].principalMinor = safeAddMinor(installmentPlans[planId].principalMinor, r.amountMinor);
          installmentPlans[planId].periods.push({ eventId: r.eventId, kind: 'principal', seq: r.source.installmentSeq, amountMinor: r.amountMinor });
          break;
        }
        case 'installment_fee': {
          installmentFeeMinor = safeAddMinor(installmentFeeMinor, r.amountMinor);
          const planId = r.source.installmentPlanId || r.source.rawTxId || r.eventId;
          if (!installmentPlans[planId]) installmentPlans[planId] = { principalMinor: 0, feeMinor: 0, periods: [] };
          installmentPlans[planId].feeMinor = safeAddMinor(installmentPlans[planId].feeMinor, r.amountMinor);
          installmentPlans[planId].periods.push({ eventId: r.eventId, kind: 'fee', seq: r.source.installmentSeq, amountMinor: r.amountMinor });
          break;
        }
        case 'transfer_out': {
          internalTransferOutMinor = safeAddMinor(internalTransferOutMinor, r.amountMinor);
          const tg = r.source.transferGroupId || `unpaired_out:${r.eventId}`;
          if (!transfersByGroup.has(tg)) transfersByGroup.set(tg, { out: [], in: [] });
          transfersByGroup.get(tg).out.push(r);
          break;
        }
        case 'transfer_in': {
          internalTransferInMinor = safeAddMinor(internalTransferInMinor, r.amountMinor);
          const tg = r.source.transferGroupId || `unpaired_in:${r.eventId}`;
          if (!transfersByGroup.has(tg)) transfersByGroup.set(tg, { out: [], in: [] });
          transfersByGroup.get(tg).in.push(r);
          break;
        }
        case 'advance_out': {
          advancedOutMinor = safeAddMinor(advancedOutMinor, r.amountMinor);
          const ag = r.source.advanceGroupId || r.source.rawTxId || r.eventId;
          if (!advanceGroups[ag]) advanceGroups[ag] = { advancedOutMinor: 0, reimbursedMinor: 0, eventIds: [] };
          advanceGroups[ag].advancedOutMinor = safeAddMinor(advanceGroups[ag].advancedOutMinor, r.amountMinor);
          advanceGroups[ag].eventIds.push(r.eventId);
          break;
        }
        case 'advance_reimburse': {
          reimbursedMinor = safeAddMinor(reimbursedMinor, r.amountMinor);
          const ag = r.source.advanceGroupId || r.source.parentTxId || r.eventId;
          if (!advanceGroups[ag]) advanceGroups[ag] = { advancedOutMinor: 0, reimbursedMinor: 0, eventIds: [] };
          advanceGroups[ag].reimbursedMinor = safeAddMinor(advanceGroups[ag].reimbursedMinor, r.amountMinor);
          advanceGroups[ag].eventIds.push(r.eventId);
          break;
        }
        case 'repayment':
          repaymentMinor = safeAddMinor(repaymentMinor, r.amountMinor);
          break;
        default:
          break;
      }
    }

    // 校验累计退款不得无提示超额
    for (const [parent, refList] of refundsByParent) {
      const parentId = parent.source.rawTxId;
      const totalRef = refList.reduce((acc, x) => safeAddMinor(acc, x.amountMinor), 0);
      if (totalRef <= parent.amountMinor) {
        refundsAppliedMinor = safeAddMinor(refundsAppliedMinor, totalRef);
      } else {
        pendingReviewItems.push({
          reviewId: `rev_${sha256Hex(`ref_ovf|${currency}|${parent.eventId}`).slice(0, 12)}`,
          kind: 'refund_exceeds_original',
          parentTxId: parentId,
          currency,
          originalAmountMinor: parent.amountMinor,
          refundTotalMinor: totalRef,
          excessMinor: totalRef - parent.amountMinor,
          eventIds: [parent.eventId, ...refList.map((x) => x.eventId)],
        });
        discrepancies.push({
          kind: 'refund_exceeds_original',
          parentTxId: parentId,
          currency,
          originalAmountMinor: parent.amountMinor,
          refundTotalMinor: totalRef,
          excessMinor: totalRef - parent.amountMinor,
        });
      }
    }

    // 校验内部转账配对
    let pairedTransferMinor = 0;
    for (const [tg, pair] of transfersByGroup.entries()) {
      const sumOut = pair.out.reduce((acc, x) => safeAddMinor(acc, x.amountMinor), 0);
      const sumIn = pair.in.reduce((acc, x) => safeAddMinor(acc, x.amountMinor), 0);
      if (sumOut === sumIn && pair.out.length > 0 && pair.in.length > 0) {
        pairedTransferMinor = safeAddMinor(pairedTransferMinor, sumOut);
      } else {
        pendingReviewItems.push({
          reviewId: `rev_${sha256Hex(`tr|${currency}|${tg}`).slice(0, 12)}`,
          kind: 'unpaired_internal_transfer',
          transferGroupId: tg,
          currency,
          outMinor: sumOut,
          inMinor: sumIn,
          eventIds: [...pair.out, ...pair.in].map((x) => x.eventId),
        });
      }
    }

    // 校验垫付收回是否超额
    for (const [ag, info] of Object.entries(advanceGroups)) {
      if (info.reimbursedMinor > info.advancedOutMinor) {
        pendingReviewItems.push({
          reviewId: `rev_${sha256Hex(`adv|${currency}|${ag}`).slice(0, 12)}`,
          kind: 'advance_over_reimbursed',
          advanceGroupId: ag,
          currency,
          advancedOutMinor: info.advancedOutMinor,
          reimbursedMinor: info.reimbursedMinor,
          eventIds: info.eventIds,
        });
      }
    }

    const installmentTotalMinor = safeAddMinor(installmentPrincipalMinor, installmentFeeMinor);
    const consumptionGrossMinor = safeAddMinor(expenseGrossMinor, installmentTotalMinor);
    // Legacy net is a trial figure. Unresolved cash receipts never reduce the verified-refund basis.
    const consumptionNetMinor = safeAddMinor(consumptionGrossMinor, -refundInflowMinor);
    const consumptionAfterVerifiedRefundsMinor = safeAddMinor(consumptionGrossMinor, -refundsAppliedMinor);
    const unrecoveredMinor = safeAddMinor(advancedOutMinor, -reimbursedMinor);

    const inflowMinor = safeAddMinor(
      safeAddMinor(incomeMinor, refundInflowMinor),
      safeAddMinor(reimbursedMinor, internalTransferInMinor),
    );
    const outflowMinor = safeAddMinor(
      safeAddMinor(consumptionGrossMinor, advancedOutMinor),
      safeAddMinor(internalTransferOutMinor, repaymentMinor),
    );
    const netCashflowMinor = safeAddMinor(inflowMinor, -outflowMinor);
    const externalInflowMinor = safeAddMinor(inflowMinor, -pairedTransferMinor);
    const externalOutflowMinor = safeAddMinor(outflowMinor, -pairedTransferMinor);
    const externalNetCashflowMinor = safeAddMinor(externalInflowMinor, -externalOutflowMinor);

    // 可用余额：仅当全部活跃账户均具备有效 balance_snapshot 且无缺失来源时才标 known；否则严格保持 unknown
    const latestBalByAcct = new Map();
    for (const b of balanceSnapshots) {
      if (b.currency !== currency) continue;
      activeAccounts.add(b.source.accountId);
      const prev = latestBalByAcct.get(b.source.accountId);
      if (!prev || b.occurredMs > prev.occurredMs) {
        latestBalByAcct.set(b.source.accountId, { occurredMs: b.occurredMs, amountMinor: b.amountMinor, records: [b] });
      } else if (b.occurredMs === prev.occurredMs) prev.records.push(b);
    }
    let balanceConflict = false;
    for (const [accountId, latest] of latestBalByAcct) {
      if (latest.records.every(b => b.amountMinor === latest.amountMinor)) continue;
      balanceConflict = true;
      latestBalByAcct.delete(accountId);
      pendingReviewItems.push({
        reviewId: 'rev_' + sha256Hex(JSON.stringify(['balance', currency, accountId, latest.occurredMs])).slice(0, 16),
        kind: 'balance_snapshot_conflict', currency, accountId,
        candidates: latest.records.map(b => ({ source: b.source, amountMinor: b.amountMinor })),
      });
    }
    const allAccts = [...activeAccounts].sort();
    const coveredAccounts = allAccts.filter((a) => latestBalByAcct.has(a));
    const missingAccounts = allAccts.filter((a) => !latestBalByAcct.has(a));
    const hasMissingSources = Array.isArray(missingSources) && missingSources.length > 0;
    let availableBalance;
    if (allAccts.length > 0 && missingAccounts.length === 0 && !hasMissingSources) {
      const totalBal = coveredAccounts.reduce((acc, a) => safeAddMinor(acc, latestBalByAcct.get(a).amountMinor), 0);
      availableBalance = {
        status: 'known',
        amountMinor: totalBal,
        formatted: formatMinorUnits(totalBal, currency),
        coveredAccounts,
        missingAccounts: [],
      };
    } else {
      availableBalance = {
        status: 'unknown',
        amountMinor: null,
        formatted: '未知（缺少完整账户余额或来源覆盖证据）',
        reason: balanceConflict ? 'balance_snapshot_conflict' : hasMissingSources ? 'missing_sources' : 'insufficient_account_balance_evidence',
        coveredAccounts,
        missingAccounts,
      };
    }

    currencySummaries[currency] = {
      currency,
      incomeMinor,
      expenseGrossMinor,
      refundsAppliedMinor, refundInflowMinor, refundPendingMinor: refundInflowMinor - refundsAppliedMinor,
      consumptionGrossMinor,
      consumptionNetMinor, consumptionAfterVerifiedRefundsMinor,
      internalTransferOutMinor,
      internalTransferInMinor,
      pairedTransferMinor,
      installment: {
        principalMinor: installmentPrincipalMinor,
        feeMinor: installmentFeeMinor,
        totalMinor: installmentTotalMinor,
        byPlan: installmentPlans,
      },
      advance: {
        advancedOutMinor,
        reimbursedMinor,
        unrecoveredMinor,
        byGroup: advanceGroups,
      },
      liabilities: {
        repaymentMinor,
        balanceKnown: false,
        outstandingMinor: null,
      },
      cashflow: {
        inflowMinor,
        outflowMinor,
        netCashflowMinor,
        externalInflowMinor,
        externalOutflowMinor,
        externalNetCashflowMinor,
      },
      availableBalance,
    };
  }

  pendingReviewItems.sort((a, b) => String(a.reviewId || '').localeCompare(String(b.reviewId || '')));
  const cleanMissingSources = Array.isArray(missingSources) ? [...missingSources] : [];
  const hasUnresolved = pendingReviewItems.length > 0 || cleanMissingSources.length > 0 || discrepancies.length > 0 || parseErrors.length > 0;
  const approvalStatus = hasUnresolved ? 'provisional_pending_review' : 'reconciled_ready';

  return {
    ruleVersion,
    accountingBasis: 'integer_minor_units_by_currency_cash_and_consumption_separated',
    approvalStatus,
    currencySummaries,
    ledgerRows: activeRows.map((r) => ({
      eventId: r.eventId,
      identityKind: r.identityKind,
      eventType: r.eventType,
      direction: r.direction,
      currency: r.currency,
      amountMinor: r.amountMinor,
      occurredAt: r.occurredAt,
      merchant: r.merchant,
      category: r.category,
      note: r.note,
      excluded: r.excluded,
      excludedReason: r.excludedReason,
      linkedDuplicateOf: r.linkedDuplicateOf,
      source: r.source,
      sources: r.sources,
      correctionHistory: r.correctionHistory,
    })),
    excludedItems,
    pendingReviewItems,
    discrepancies,
    missingSources: cleanMissingSources,
    parseErrors,
    correctionsApplied,
    correctionsRejected,
    metrics: {
      inputCount: inputList.length,
      activeRowCount: activeRows.filter((r) => !r.excluded).length,
      excludedCount: excludedItems.length,
      pendingReviewCount: pendingReviewItems.length,
      discrepancyCount: discrepancies.length,
      parseErrorCount: parseErrors.length,
    },
  };
}
