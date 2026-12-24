/**
 * Phase 2B-1 确定性本地账本核算内核与合成适配器专项测试（全手算预期 + 2A 隔离端到端）
 * 严格使用合成记录、受控 CSV、临时目录、模拟 OneBot 与虚拟时钟；不触碰真实账本或生产配置。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createStellarLiteApp } from '../core/app.js';
import { parseMinorUnitsStrict, formatMinorUnits, assertSameCurrency } from '../core/work/finance/money.js';
import { LEDGER_RULE_VERSION, reconcileLedgerEvents } from '../core/work/finance/ledger-kernel.js';
import { parseControlledCsv, createSyntheticLedgerProcessor } from '../core/work/finance/csv-adapter.js';

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`[PASS] ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`[FAIL] ${name}: ${err?.stack || err?.message || err}`);
  }
}

function makeTmp(tag) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `stellar-p2b1-${tag}-`));
}

function safeRm(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }); } catch {}
}

// 1. 严格金额解析（整数分、禁隐式舍入/不明单位/溢出）与多币种隔离
await test('2B1-1: 严格整数分解析、拒绝不明单位/隐式舍入/溢出与不同币种隔离不直接累加', async () => {
  assert.equal(parseMinorUnitsStrict('123.45', { currency: 'CNY' }), 12345);
  assert.equal(parseMinorUnitsStrict('1,234.50', { currency: 'CNY' }), 123450);
  assert.equal(parseMinorUnitsStrict('0.05', { currency: 'CNY' }), 5);
  assert.equal(parseMinorUnitsStrict('100', { currency: 'CNY' }), 10000);
  assert.equal(parseMinorUnitsStrict('500', { currency: 'JPY' }), 500);
  assert.equal(parseMinorUnitsStrict('-42.10', { currency: 'CNY', allowNegative: true }), -4210);
  assert.equal(formatMinorUnits(12345, 'CNY'), '123.45 CNY');
  assert.equal(formatMinorUnits(-500, 'CNY'), '-5.00 CNY');
  assert.equal(formatMinorUnits(500, 'JPY'), '500 JPY');

  // 拒绝隐式舍入、不明单位、科学计数法、负数(未允许)、溢出、无效币种
  assert.throws(() => parseMinorUnitsStrict('12.345', { currency: 'CNY' }), /amount_precision_exceeded/);
  assert.throws(() => parseMinorUnitsStrict('10.5', { currency: 'JPY' }), /amount_precision_exceeded/);
  assert.throws(() => parseMinorUnitsStrict('100万', { currency: 'CNY' }), /amount_format_invalid/);
  assert.throws(() => parseMinorUnitsStrict('100块', { currency: 'CNY' }), /amount_format_invalid/);
  assert.throws(() => parseMinorUnitsStrict('¥100', { currency: 'CNY' }), /amount_format_invalid/);
  assert.throws(() => parseMinorUnitsStrict('1e5', { currency: 'CNY' }), /amount_format_invalid/);
  assert.throws(() => parseMinorUnitsStrict('-10.00', { currency: 'CNY' }), /amount_negative_not_allowed/);
  assert.throws(() => parseMinorUnitsStrict('99999999999999999.99', { currency: 'CNY' }), /amount_overflow/);
  assert.throws(() => parseMinorUnitsStrict('', { currency: 'CNY' }), /amount_empty/);
  assert.throws(() => parseMinorUnitsStrict('10.00', { currency: 'XYZ' }), /currency_invalid/);
  assert.throws(() => assertSameCurrency('CNY', 'USD'), /currency_mismatch/);

  // 不同币种分开汇总，绝不直接相加
  const res = reconcileLedgerEvents({
    events: [
      { sourceChannel: 'wechat', accountId: 'acct_cny', rawTxId: 'c1', eventType: 'expense', currency: 'CNY', amount: '100.00', occurredAt: '2026-12-01T10:00:00+08:00', merchant: 'M_CNY', materialId: 'm1', materialSha256: 'h1', rowIndex: 1 },
      { sourceChannel: 'bank_card', accountId: 'acct_usd', rawTxId: 'u1', eventType: 'expense', currency: 'USD', amount: '20.50', occurredAt: '2026-12-01T11:00:00+08:00', merchant: 'M_USD', materialId: 'm1', materialSha256: 'h1', rowIndex: 2 },
    ],
  });
  assert.equal(res.currencySummaries.CNY.consumptionNetMinor, 10000);
  assert.equal(res.currencySummaries.USD.consumptionNetMinor, 2050);
  assert.equal(res.currencySummaries.CNY.availableBalance.status, 'unknown');
  assert.equal(res.currencySummaries.USD.availableBalance.status, 'unknown');
  assert.equal(Object.keys(res.currencySummaries).sort().join(','), 'CNY,USD');
});

// 2. 核心核算手算基准（收入、消费、多次部分退款、内部转账、分期本金/手续费、垫付/收回、余额证据已知 vs 未知）
await test('2B1-2: 手算预期核对 — 收入/消费/现金流/内转/多次部分退款/分期本息/垫付收回与余额证据边界', async () => {
  const baseEvents = [
    { sourceChannel: 'bank', accountId: 'bank_a', rawTxId: 'tx_inc_1', eventType: 'income', currency: 'CNY', amount: '5000.00', occurredAt: '2026-12-01T09:00:00+08:00', merchant: 'Payroll_Synth', materialId: 'm_a', materialSha256: 'sha_a', rowIndex: 1 },
    { sourceChannel: 'wechat', accountId: 'wechat', rawTxId: 'ORD_100', eventType: 'expense', currency: 'CNY', amount: '300.00', occurredAt: '2026-12-02T10:00:00+08:00', merchant: 'Supermarket', materialId: 'm_b', materialSha256: 'sha_b', rowIndex: 1 },
    { sourceChannel: 'wechat', accountId: 'wechat', rawTxId: 'REF_100_1', parentTxId: 'ORD_100', eventType: 'refund', currency: 'CNY', amount: '50.00', occurredAt: '2026-12-02T12:00:00+08:00', merchant: 'Supermarket', materialId: 'm_b', materialSha256: 'sha_b', rowIndex: 2 },
    { sourceChannel: 'wechat', accountId: 'wechat', rawTxId: 'REF_100_2', parentTxId: 'ORD_100', eventType: 'refund', currency: 'CNY', amount: '75.50', occurredAt: '2026-12-03T12:00:00+08:00', merchant: 'Supermarket', materialId: 'm_b', materialSha256: 'sha_b', rowIndex: 3 },
    { sourceChannel: 'bank', accountId: 'bank_a', rawTxId: 'TR_OUT_1', transferGroupId: 'TR_01', eventType: 'transfer_out', currency: 'CNY', amount: '1000.00', occurredAt: '2026-12-03T14:00:00+08:00', merchant: 'SelfTransfer', materialId: 'm_a', materialSha256: 'sha_a', rowIndex: 2 },
    { sourceChannel: 'wechat', accountId: 'wechat', rawTxId: 'TR_IN_1', transferGroupId: 'TR_01', eventType: 'transfer_in', currency: 'CNY', amount: '1000.00', occurredAt: '2026-12-03T14:00:05+08:00', merchant: 'SelfTransfer', materialId: 'm_b', materialSha256: 'sha_b', rowIndex: 4 },
    { sourceChannel: 'bank', accountId: 'bank_a', rawTxId: 'INST_P1', installmentPlanId: 'INST_1', installmentSeq: 1, installmentTotal: 3, eventType: 'installment_principal', currency: 'CNY', amount: '200.00', occurredAt: '2026-12-04T08:00:00+08:00', merchant: 'LaptopPlan', materialId: 'm_a', materialSha256: 'sha_a', rowIndex: 3 },
    { sourceChannel: 'bank', accountId: 'bank_a', rawTxId: 'INST_F1', installmentPlanId: 'INST_1', installmentSeq: 1, installmentTotal: 3, eventType: 'installment_fee', currency: 'CNY', amount: '12.50', occurredAt: '2026-12-04T08:00:00+08:00', merchant: 'LaptopPlan', materialId: 'm_a', materialSha256: 'sha_a', rowIndex: 4 },
    { sourceChannel: 'bank', accountId: 'bank_a', rawTxId: 'INST_P2', installmentPlanId: 'INST_1', installmentSeq: 2, installmentTotal: 3, eventType: 'installment_principal', currency: 'CNY', amount: '200.00', occurredAt: '2026-12-05T08:00:00+08:00', merchant: 'LaptopPlan', materialId: 'm_a', materialSha256: 'sha_a', rowIndex: 5 },
    { sourceChannel: 'bank', accountId: 'bank_a', rawTxId: 'INST_F2', installmentPlanId: 'INST_1', installmentSeq: 2, installmentTotal: 3, eventType: 'installment_fee', currency: 'CNY', amount: '12.50', occurredAt: '2026-12-05T08:00:00+08:00', merchant: 'LaptopPlan', materialId: 'm_a', materialSha256: 'sha_a', rowIndex: 6 },
    { sourceChannel: 'wechat', accountId: 'wechat', rawTxId: 'ADV_1', advanceGroupId: 'ADV_DINNER', eventType: 'advance_out', currency: 'CNY', amount: '450.00', occurredAt: '2026-12-06T19:00:00+08:00', merchant: 'TeamDinner', materialId: 'm_b', materialSha256: 'sha_b', rowIndex: 5 },
    { sourceChannel: 'wechat', accountId: 'wechat', rawTxId: 'ADV_REC_1', advanceGroupId: 'ADV_DINNER', eventType: 'advance_reimburse', currency: 'CNY', amount: '300.00', occurredAt: '2026-12-07T09:00:00+08:00', merchant: 'ColleagueA', materialId: 'm_b', materialSha256: 'sha_b', rowIndex: 6 },
  ];

  const r = reconcileLedgerEvents({ events: baseEvents });
  assert.equal(r.ruleVersion, LEDGER_RULE_VERSION);
  assert.equal(r.approvalStatus, 'reconciled_ready');
  assert.equal(r.pendingReviewItems.length, 0);

  const cny = r.currencySummaries.CNY;
  // 严格对照手算值（整数分）
  assert.equal(cny.incomeMinor, 500000);
  assert.equal(cny.expenseGrossMinor, 30000);
  assert.equal(cny.refundsAppliedMinor, 12550, '两次部分退款 5000+7550 不得合并丢失');
  assert.equal(cny.installment.principalMinor, 40000);
  assert.equal(cny.installment.feeMinor, 2500);
  assert.equal(cny.installment.totalMinor, 42500);
  assert.equal(cny.consumptionGrossMinor, 72500);
  assert.equal(cny.consumptionNetMinor, 59950);
  assert.equal(cny.internalTransferOutMinor, 100000);
  assert.equal(cny.internalTransferInMinor, 100000);
  assert.equal(cny.advance.advancedOutMinor, 45000);
  assert.equal(cny.advance.reimbursedMinor, 30000);
  assert.equal(cny.advance.unrecoveredMinor, 15000);
  assert.equal(cny.cashflow.inflowMinor, 642550);
  assert.equal(cny.cashflow.outflowMinor, 217500);
  assert.equal(cny.cashflow.netCashflowMinor, 425050);
  assert.equal(cny.cashflow.externalNetCashflowMinor, 425050);
  assert.equal(cny.availableBalance.status, 'unknown', '缺少余额快照时合并余额必须保持未知');
  assert.equal(cny.availableBalance.amountMinor, null);

  // 验证 2 次部分退款与 4 条分期事件均有独立稳定 eventId
  const refundRows = r.ledgerRows.filter((x) => x.eventType === 'refund');
  assert.equal(refundRows.length, 2);
  assert.notEqual(refundRows[0].eventId, refundRows[1].eventId);
  const instRows = r.ledgerRows.filter((x) => x.eventType === 'installment_principal' || x.eventType === 'installment_fee');
  assert.equal(instRows.length, 4);
  assert.equal(new Set(instRows.map((x) => x.eventId)).size, 4);

  // 仅提供单个账户余额快照 → 仍覆盖不足，合并余额必须未知
  const rPartialBal = reconcileLedgerEvents({
    events: [
      ...baseEvents,
      { sourceChannel: 'bank', accountId: 'bank_a', rawTxId: 'BAL_A', eventType: 'balance_snapshot', currency: 'CNY', amount: '5000.00', occurredAt: '2026-12-07T23:59:00+08:00', merchant: 'Snapshot', materialId: 'm_a', materialSha256: 'sha_a', rowIndex: 7 },
    ],
  });
  assert.equal(rPartialBal.currencySummaries.CNY.availableBalance.status, 'unknown');
  assert.deepEqual(rPartialBal.currencySummaries.CNY.availableBalance.missingAccounts, ['wechat']);

  // 全部账户均具备余额证据且无缺失来源 → 合并可用余额已知 = 500000 + 120000 = 620000
  const rFullBal = reconcileLedgerEvents({
    events: [
      ...baseEvents,
      { sourceChannel: 'bank', accountId: 'bank_a', rawTxId: 'BAL_A', eventType: 'balance_snapshot', currency: 'CNY', amount: '5000.00', occurredAt: '2026-12-07T23:59:00+08:00', merchant: 'Snapshot', materialId: 'm_a', materialSha256: 'sha_a', rowIndex: 7 },
      { sourceChannel: 'wechat', accountId: 'wechat', rawTxId: 'BAL_W', eventType: 'balance_snapshot', currency: 'CNY', amount: '1200.00', occurredAt: '2026-12-07T23:59:00+08:00', merchant: 'Snapshot', materialId: 'm_b', materialSha256: 'sha_b', rowIndex: 7 },
    ],
  });
  assert.equal(rFullBal.currencySummaries.CNY.availableBalance.status, 'known');
  assert.equal(rFullBal.currencySummaries.CNY.availableBalance.amountMinor, 620000);
});

// 3. 跨平台强证据确认去重 vs 同卡同额同向不同商户反例（即使窗内唯一候选也绝不自动排除）
await test('2B1-3: 跨平台强证据确认去重 vs 同卡同额不同商户反例入待核不误删', async () => {
  const res = reconcileLedgerEvents({
    events: [
      // 强关联证据（共享 externalRefId）→ 自动合并，记 1 笔 8800 分
      { sourceChannel: 'wechat', accountId: 'wechat', cardLast4: '6222', rawTxId: 'wx_01', externalRefId: 'BANK_REF_9001', eventType: 'expense', currency: 'CNY', amount: '88.00', occurredAt: '2026-12-05T09:00:00+08:00', merchant: 'CoffeeShop', materialId: 'm_wx', materialSha256: 'swx', rowIndex: 1 },
      { sourceChannel: 'bank_card', accountId: 'bank_6222', cardLast4: '6222', rawTxId: 'bk_01', externalRefId: 'BANK_REF_9001', eventType: 'expense', currency: 'CNY', amount: '88.00', occurredAt: '2026-12-05T09:00:05+08:00', merchant: '财付通-CoffeeShop', materialId: 'm_bk', materialSha256: 'sbk', rowIndex: 1 },
      // 反例：同一天、同卡 8888、同金额 65.00、同方向、两边各仅 1 条，但商户不同且无强关联号 → 绝不自动排除，必须两笔保留并进待核
      { sourceChannel: 'alipay', accountId: 'alipay', cardLast4: '8888', rawTxId: 'ali_02', eventType: 'expense', currency: 'CNY', amount: '65.00', occurredAt: '2026-12-05T14:10:00+08:00', merchant: 'BookStore_Alpha', materialId: 'm_ali', materialSha256: 'sali', rowIndex: 1 },
      { sourceChannel: 'bank_card', accountId: 'bank_8888', cardLast4: '8888', rawTxId: 'bk_02', eventType: 'expense', currency: 'CNY', amount: '65.00', occurredAt: '2026-12-05T14:25:00+08:00', merchant: 'Pharmacy_Beta', materialId: 'm_bk', materialSha256: 'sbk', rowIndex: 2 },
    ],
  });

  // 手算预期：8800 (去重后 1 笔) + 6500 + 6500 (独立两笔均保留) = 21800 分
  assert.equal(res.currencySummaries.CNY.consumptionNetMinor, 21800);
  assert.equal(res.excludedItems.filter((x) => x.reason === 'cross_platform_confirmed_duplicate').length, 1);
  const weakCand = res.pendingReviewItems.filter((x) => x.kind === 'cross_platform_candidate_needs_review');
  assert.equal(weakCand.length, 1, '同卡同额不同商户反例必须进入待核队列');
  assert.equal(res.approvalStatus, 'provisional_pending_review', '存在待核项不得标为最终已核准');
});

// 4. 重复导入幂等、来源冲突不覆盖、累计退款超额报警与未配对内转待核
await test('2B1-4: 重复导入幂等、来源冲突不覆写、累计退款超额提示与未配对内转待核', async () => {
  const res = reconcileLedgerEvents({
    events: [
      // 同一交易跨文件重复导入 → 幂等去重
      { sourceChannel: 'wechat', accountId: 'wechat', rawTxId: 'DUP_1', eventType: 'expense', currency: 'CNY', amount: '40.00', occurredAt: '2026-12-01T10:00:00+08:00', merchant: 'Cafe', materialId: 'm_1', materialSha256: 's1', rowIndex: 1 },
      { sourceChannel: 'wechat', accountId: 'wechat', rawTxId: 'DUP_1', eventType: 'expense', currency: 'CNY', amount: '40.00', occurredAt: '2026-12-01T10:00:00+08:00', merchant: 'Cafe', materialId: 'm_2', materialSha256: 's2', rowIndex: 1 },
      // 来源冲突：同 rawTxId 金额不一致（100.00 vs 120.00）→ 保留先到版不覆盖，进待核
      { sourceChannel: 'alipay', accountId: 'alipay', rawTxId: 'CONF_1', eventType: 'expense', currency: 'CNY', amount: '100.00', occurredAt: '2026-12-02T10:00:00+08:00', merchant: 'ShopX', materialId: 'm_1', materialSha256: 's1', rowIndex: 2 },
      { sourceChannel: 'alipay', accountId: 'alipay', rawTxId: 'CONF_1', eventType: 'expense', currency: 'CNY', amount: '120.00', occurredAt: '2026-12-02T10:00:00+08:00', merchant: 'ShopX', materialId: 'm_2', materialSha256: 's2', rowIndex: 2 },
      // 累计退款超额：原单 100.00，两笔退款 60.00 + 50.00 = 110.00 > 100.00 → 进待核与差异
      { sourceChannel: 'wechat', accountId: 'wechat', rawTxId: 'OVF_ORD', eventType: 'expense', currency: 'CNY', amount: '100.00', occurredAt: '2026-12-03T10:00:00+08:00', merchant: 'StoreY', materialId: 'm_1', materialSha256: 's1', rowIndex: 3 },
      { sourceChannel: 'wechat', accountId: 'wechat', rawTxId: 'OVF_R1', parentTxId: 'OVF_ORD', eventType: 'refund', currency: 'CNY', amount: '60.00', occurredAt: '2026-12-03T11:00:00+08:00', merchant: 'StoreY', materialId: 'm_1', materialSha256: 's1', rowIndex: 4 },
      { sourceChannel: 'wechat', accountId: 'wechat', rawTxId: 'OVF_R2', parentTxId: 'OVF_ORD', eventType: 'refund', currency: 'CNY', amount: '50.00', occurredAt: '2026-12-03T12:00:00+08:00', merchant: 'StoreY', materialId: 'm_1', materialSha256: 's1', rowIndex: 5 },
      // 未配对内部转账
      { sourceChannel: 'bank', accountId: 'bank_a', rawTxId: 'UNPAIRED_TR', transferGroupId: 'TR_ONLY_OUT', eventType: 'transfer_out', currency: 'CNY', amount: '500.00', occurredAt: '2026-12-04T10:00:00+08:00', merchant: 'Self', materialId: 'm_1', materialSha256: 's1', rowIndex: 6 },
    ],
  });

  // DUP_1 只计 1 次 (4000) + CONF_1 保留原值 (10000) + OVF_ORD (10000) - 退款 (11000) = 13000；未配对内转不计消费
  assert.equal(res.currencySummaries.CNY.consumptionNetMinor, 13000);
  assert.equal(res.excludedItems.filter((x) => x.reason === 'duplicate_import_idempotent').length, 1);
  assert.ok(res.pendingReviewItems.some((x) => x.kind === 'source_conflict'), '来源冲突必须入待核');
  assert.ok(res.pendingReviewItems.some((x) => x.kind === 'refund_exceeds_original'), '累计退款超额必须入待核');
  assert.ok(res.pendingReviewItems.some((x) => x.kind === 'unpaired_internal_transfer'), '未配对内转必须入待核');
});

// 5. 确定性、重排/局部导出/插行稳定性、人工纠正应用与撤销恢复、无交易号重名不唯一拒继承
await test('2B1-5: 重复运行确定性、重排插行局部导出稳定、纠正与撤销还原、不唯一身份拒绝继承', async () => {
  const evs = [
    { sourceChannel: 'wechat', accountId: 'wx', rawTxId: 'T1', eventType: 'expense', currency: 'CNY', amount: '100.00', occurredAt: '2026-12-01T10:00:00+08:00', merchant: 'M1', materialId: 'm1', materialSha256: 's1', rowIndex: 1 },
    { sourceChannel: 'wechat', accountId: 'wx', rawTxId: 'T2', eventType: 'expense', currency: 'CNY', amount: '65.00', occurredAt: '2026-12-02T10:00:00+08:00', merchant: 'M2', materialId: 'm1', materialSha256: 's1', rowIndex: 2 },
    // 两条无 rawTxId 且完全同内容的交易 -> identityKind = ambiguous_non_unique，不可静默继承纠正
    { sourceChannel: 'bank_card', accountId: 'bk', cardLast4: '1111', eventType: 'expense', currency: 'CNY', amount: '20.00', occurredAt: '2026-12-03T10:00:00+08:00', merchant: 'Parking', materialId: 'm2', materialSha256: 's2', rowIndex: 1 },
    { sourceChannel: 'bank_card', accountId: 'bk', cardLast4: '1111', eventType: 'expense', currency: 'CNY', amount: '20.00', occurredAt: '2026-12-03T10:00:00+08:00', merchant: 'Parking', materialId: 'm2', materialSha256: 's2', rowIndex: 2 },
  ];

  // 重复运行完全一致
  const run1 = reconcileLedgerEvents({ events: evs });
  const run2 = reconcileLedgerEvents({ events: evs });
  assert.deepEqual(run1, run2, '同一输入重复运行必须完全一致');
  // 手算：10000 + 6500 + 2000 + 2000 = 20500 分
  assert.equal(run1.currencySummaries.CNY.consumptionNetMinor, 20500);

  // 文件重排（完全反转且行号变动）汇总不变，且 T1/T2 的 eventId 不变
  const reordered = [...evs].reverse().map((e, idx) => ({ ...e, rowIndex: idx + 10 }));
  const runReordered = reconcileLedgerEvents({ events: reordered });
  assert.equal(runReordered.currencySummaries.CNY.consumptionNetMinor, 20500);
  const t2Row = run1.ledgerRows.find((r) => r.source.rawTxId === 'T2');
  const t2RowReordered = runReordered.ledgerRows.find((r) => r.source.rawTxId === 'T2');
  assert.equal(t2Row.eventId, t2RowReordered.eventId, '重排后稳定事件身份不得变化');

  // 对 T2 应用人工纠正（排除重复），重排/插行/局部导出后仍准确生效
  const corrApply = {
    correctionId: 'corr_001',
    version: 1,
    action: 'apply',
    targetEventId: t2Row.eventId,
    patch: { exclude: true, reason: 'owner_confirmed_duplicate' },
    by: 'owner',
    at: 1000,
  };
  const inserted = [
    { sourceChannel: 'wechat', accountId: 'wx', rawTxId: 'T_NEW', eventType: 'expense', currency: 'CNY', amount: '10.00', occurredAt: '2026-12-01T08:00:00+08:00', merchant: 'NewRow', materialId: 'm3', materialSha256: 's3', rowIndex: 1 },
    ...reordered,
  ];
  const withCorr = reconcileLedgerEvents({ events: inserted, corrections: [corrApply] });
  // 手算：20500 + 1000 (T_NEW) - 6500 (T2 excluded) = 15000 分
  assert.equal(withCorr.currencySummaries.CNY.consumptionNetMinor, 15000);

  // 局部导出（仅含 T2）仍能命中同一稳定身份的纠正
  const partialExport = reconcileLedgerEvents({ events: [{ ...evs[1], rowIndex: 99 }], corrections: [corrApply] });
  assert.equal(partialExport.currencySummaries.CNY.consumptionNetMinor, 0);

  // 撤销该纠正后恢复原值（20500 + 1000 = 21500）
  const corrRevoke = { correctionId: 'corr_002', version: 2, action: 'revoke', targetCorrectionId: 'corr_001', by: 'owner', at: 2000 };
  const afterRevoke = reconcileLedgerEvents({ events: inserted, corrections: [corrApply, corrRevoke] });
  assert.equal(afterRevoke.currencySummaries.CNY.consumptionNetMinor, 21500, '撤销纠正必须完整还原');

  // 禁止按行号套用纠正 + 禁止对不唯一身份静默继承纠正
  const ambRow = run1.ledgerRows.find((r) => r.identityKind === 'ambiguous_non_unique');
  assert.ok(ambRow, '无交易号完全重复行必须标为 ambiguous_non_unique');
  const badCorrs = [
    { correctionId: 'corr_row_forbidden', version: 1, action: 'apply', rowIndex: 1, patch: { exclude: true }, by: 'owner', at: 3000 },
    { correctionId: 'corr_amb_refused', version: 1, action: 'apply', targetEventId: ambRow.eventId, patch: { exclude: true }, by: 'owner', at: 3001 },
  ];
  const resBad = reconcileLedgerEvents({ events: evs, corrections: badCorrs });
  assert.equal(resBad.currencySummaries.CNY.consumptionNetMinor, 20500, '非法按行号及不唯一身份纠正绝不得静默生效');
  assert.equal(resBad.correctionsRejected.length, 2);
});

// 6. 受控 CSV 适配器 + 临时 2A 应用端到端（待核项穿过加密检查点与重启、不称最终已核准、纠正失效重算、生产不注册）
await test('2B1-6: 2B-1 适配器接入临时 2A 端到端 — 加密检查点/重启保留待核项、CSV 确定性回读与纠正重算', async () => {
  const dir = makeTmp('e2e');
  const dataDir = path.join(dir, 'data-vela');
  fs.mkdirSync(path.join(dataDir, 'state'), { recursive: true });
  fs.mkdirSync(path.join(dataDir, 'logs'), { recursive: true });
  fs.mkdirSync(path.join(dataDir, 'work'), { recursive: true });
  const cfg = {
    characterId: 'vela',
    ownerQQ: '100001',
    selfName: 'Vela',
    snowluma: { enabled: true, targetUin: '200001' },
    qq: { enabled: true, debounceMs: 0, allowAllWhenEmpty: false, allowPrivates: [], allowGroups: [] },
    autonomy: { enabled: false, quietHours: ['23:30', '08:30'] },
    coordinator: { enabled: false, dryRun: true },
    work: { enabled: true, maxRunsPerDay: 6, delegation: { enabled: true, stagingTtlMs: 3600_000, maxSendAttempts: 3 } },
    memory: { worker: false, model: false },
    inbox: { enabled: false },
    proactive: { enabled: false },
    life: { enabled: false },
    model: { provider: 'mock', model: 'mock', apiKey: 'test-only-placeholder' },
  };
  fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify(cfg, null, 2));

  const wxCsv = Buffer.from([
    'source_channel,account_id,card_last4,raw_tx_id,external_ref_id,parent_tx_id,event_type,currency,amount,occurred_at,merchant',
    'wechat,wechat_main,6222,WX_E1,REF_STRONG_1,,expense,CNY,120.00,2026-12-10T09:00:00+08:00,SyntheticCafe',
    'wechat,wechat_main,6222,WX_R1,,WX_E1,refund,CNY,20.00,2026-12-10T10:00:00+08:00,SyntheticCafe',
    'wechat,wechat_main,8888,WX_W1,,,expense,CNY,55.00,2026-12-10T14:00:00+08:00,Bookstore_One',
  ].join('\n'), 'utf8');
  const bkCsv = Buffer.from([
    'source_channel,account_id,card_last4,raw_tx_id,external_ref_id,parent_tx_id,event_type,currency,amount,occurred_at,merchant',
    'bank_card,bank_6222,6222,BK_E1,REF_STRONG_1,,expense,CNY,120.00,2026-12-10T09:00:04+08:00,财付通-SyntheticCafe',
    'bank_card,bank_8888,8888,BK_W1,,,expense,CNY,55.00,2026-12-10T14:15:00+08:00,Clinic_Two',
  ].join('\n'), 'utf8');

  // 受控 CSV 直接解析测试：重排输入行后核算结果一致
  const p1 = parseControlledCsv(wxCsv, { material: { materialId: 'm1', contentSha256: 'h1' } });
  assert.equal(p1.rows.length, 3);
  assert.equal(p1.errors.length, 0);

  const sends = [];
  let clockNow = new Date(2026, 11, 20, 14, 0, 0).getTime();
  const bindMocks = (appInstance) => {
    appInstance.agentLoop.run = async () => ({ ok: true, replyText: '收到' });
    appInstance.onebot.sendPrivateMsg = async (_uid, message) => {
      sends.push({ kind: 'text', text: String(message || '') });
      return { message_id: `e2e_t_${sends.length}` };
    };
    appInstance.onebot.uploadPrivateFile = async (_uid, { file, name }) => {
      const bytes = Buffer.from(String(file || '').replace(/^base64:\/\//, ''), 'base64');
      sends.push({ kind: 'table_file', name, bytes });
      return { file_id: `e2e_f_${sends.length}` };
    };
    appInstance.delegationService.now = () => clockNow;
  };

  let app = createStellarLiteApp({ dataDir });
  try {
    // 验证生产工厂默认不注册正式核算器
    assert.equal(app.delegationService._processor, null, 'createStellarLiteApp 默认不得向生产注册核算器');
    bindMocks(app);
    app.delegationService.registerProcessor(createSyntheticLedgerProcessor());

    await app.qqWs.ingestEvent({ key: 'private:100001', userId: '100001', sender: '主人', messageId: 'e_wx', plain: '[文件:微信账单.csv]', files: [{ name: '微信账单.csv', fileId: 'f_wx', bytes: wxCsv }], images: [], records: [], forwardIds: [] });
    await app.qqWs.ingestEvent({ key: 'private:100001', userId: '100001', sender: '主人', messageId: 'e_bk', plain: '[文件:银行卡账单.csv]', files: [{ name: '银行卡账单.csv', fileId: 'f_bk', bytes: bkCsv }], images: [], records: [], forwardIds: [] });
    await app.qqWs.ingestEvent({ key: 'private:100001', userId: '100001', sender: '主人', messageId: 'e_go', plain: '纠正重复，给我表格', files: [], images: [], records: [], forwardIds: [] });

    clockNow += 10_000;
    await app.scheduler.tick(clockNow);

    const dlg = app.delegationService.summary().delegations[0];
    assert.equal(dlg.status, 'delivered');
    assert.equal(dlg.resultVersion, 1);
    assert.equal(sends.filter((x) => x.kind === 'text').length, 1);
    assert.equal(sends.filter((x) => x.kind === 'table_file').length, 1);
    // 手算预期：WX_E1(12000) - WX_R1(2000) + WX_W1(5500) + BK_W1(5500) = 21000 分 = 210.00 CNY；BK_E1 因强关联 REF_STRONG_1 去重
    const sentText = sends.find((x) => x.kind === 'text').text;
    assert.ok(sentText.includes('210.00'), '摘要应反映手算净消费 210.00 CNY');
    assert.ok(sentText.includes('待核'), '存在待核项时摘要必须明示试算/待核，不得称最终已核准');
    assert.equal(sentText.includes('最终已核准'), false);
    assert.ok(sentText.includes('未知'), '缺余额证据时必须说明余额未知');

    // SQLite 检查点与结果表中不得出现明文商户名
    assert.equal(app.workLedger.db.prepare("SELECT count(*) n FROM work_checkpoints WHERE instr(output_json,'SyntheticCafe')>0").get().n, 0);
    assert.equal(app.workLedger.db.prepare("SELECT count(*) n FROM work_result_versions WHERE instr(table_json,'SyntheticCafe')>0").get().n, 0);

    // 重启应用，验证加密结果与待核项可受控回读
    app.stop();
    app = createStellarLiteApp({ dataDir });
    bindMocks(app);
    app.delegationService.registerProcessor(createSyntheticLedgerProcessor());

    const detailsV1 = app.delegationService.getResultDetails(dlg.delegationId, 1);
    assert.ok(detailsV1);
    assert.equal(detailsV1.ruleVersion, LEDGER_RULE_VERSION);
    assert.equal(detailsV1.approvalStatus, 'provisional_pending_review');
    assert.equal(detailsV1.pendingReviewItems.length, 1);
    assert.equal(detailsV1.pendingReviewItems[0].kind, 'cross_platform_candidate_needs_review');
    assert.equal(detailsV1.currencySummaries.CNY.consumptionNetMinor, 21000);
    assert.equal(detailsV1.currencySummaries.CNY.availableBalance.status, 'unknown');
    assert.ok(Buffer.isBuffer(detailsV1.fileBytes) && detailsV1.fileBytes.length > 0);
    assert.ok(detailsV1.fileBytes.toString('utf8').includes('SyntheticCafe'));

    // 提交人工纠正（确认 BK_W1 为重复项排除）→ 触发重算 v2，净消费变为 21000 - 5500 = 15500 分
    const bkWeakRow = detailsV1.tableRows.find((r) => r.rawTxId === 'BK_W1');
    assert.ok(bkWeakRow?.eventId);
    app.delegationService.addCorrection({
      delegationId: dlg.delegationId,
      correctionId: 'e2e_c1',
      action: 'apply',
      targetEventId: bkWeakRow.eventId,
      patch: { exclude: true, reason: 'owner_confirmed_dup' },
      by: 'owner',
    });
    clockNow += 15_000;
    await app.scheduler.tick(clockNow);
    const detailsV2 = app.delegationService.getResultDetails(dlg.delegationId, 2);
    assert.equal(detailsV2.resultVersion, 2);
    assert.equal(detailsV2.currencySummaries.CNY.consumptionNetMinor, 15500);
    assert.equal(detailsV2.pendingReviewItems.length, 0, '人工排除重复候选后对应待核项应解除');

    // 撤销该纠正 → 触发重算 v3，净消费还原为 21000 分，待核项恢复
    app.delegationService.addCorrection({
      delegationId: dlg.delegationId,
      correctionId: 'e2e_c2',
      action: 'revoke',
      targetCorrectionId: 'e2e_c1',
      by: 'owner',
    });
    clockNow += 15_000;
    await app.scheduler.tick(clockNow);
    const detailsV3 = app.delegationService.getResultDetails(dlg.delegationId, 3);
    assert.equal(detailsV3.resultVersion, 3);
    assert.equal(detailsV3.currencySummaries.CNY.consumptionNetMinor, 21000, '撤销纠正后 v3 必须完整还原为 21000 分');
    assert.equal(detailsV3.pendingReviewItems.length, 1);
  } finally {
    try { app.stop(); } catch {}
    safeRm(dir);
  }
});

// 7. CSV 重排与重复导入字节级确定性、异常金额行不静默丢弃、missingSources 强制余额未知与非已核准
await test('2B1-7: CSV 重排/重复导入输出字节完全一致、坏金额行留痕不丢弃与缺失来源强制余额未知', async () => {
  const proc = createSyntheticLedgerProcessor();
  const csv1 = Buffer.from([
    'source_channel,account_id,raw_tx_id,event_type,currency,amount,occurred_at,merchant',
    'wechat,wx,TX_A,expense,CNY,10.00,2026-12-01T10:00:00+08:00,ShopA',
    'wechat,wx,TX_B,expense,CNY,25.50,2026-12-02T10:00:00+08:00,ShopB',
  ].join('\n'), 'utf8');
  const csv1Shuffled = Buffer.from([
    'source_channel,account_id,raw_tx_id,event_type,currency,amount,occurred_at,merchant',
    'wechat,wx,TX_B,expense,CNY,25.50,2026-12-02T10:00:00+08:00,ShopB',
    'wechat,wx,TX_A,expense,CNY,10.00,2026-12-01T10:00:00+08:00,ShopA',
  ].join('\n'), 'utf8');

  const pOrig = await proc.parseMaterial({ material: { materialId: 'm1', contentSha256: 'h1' }, rawBytes: csv1 });
  const pShuf = await proc.parseMaterial({ material: { materialId: 'm1', contentSha256: 'h1' }, rawBytes: csv1Shuffled });
  const rOrig = await proc.computeResult({ parsedMaterials: [{ materialId: 'm1', contentSha256: 'h1', output: pOrig }], corrections: [] });
  const rShuf = await proc.computeResult({ parsedMaterials: [{ materialId: 'm1', contentSha256: 'h1', output: pShuf }], corrections: [] });
  const rDup = await proc.computeResult({
    parsedMaterials: [
      { materialId: 'm1', contentSha256: 'h1', output: pOrig },
      { materialId: 'm2', contentSha256: 'h2', output: await proc.parseMaterial({ material: { materialId: 'm2', contentSha256: 'h2' }, rawBytes: csv1Shuffled }) },
    ],
    corrections: [],
  });

  assert.equal(rOrig.currencySummaries.CNY.consumptionNetMinor, 3550);
  assert.equal(rShuf.currencySummaries.CNY.consumptionNetMinor, 3550);
  assert.equal(rDup.currencySummaries.CNY.consumptionNetMinor, 3550);
  assert.equal(rOrig.fileBytes.equals(rShuf.fileBytes), true, '重排后输出 CSV 必须字节级完全一致');
  assert.equal(rOrig.summaryText, rShuf.summaryText);

  // 含非法金额行（隐式舍入 12.345 与不明单位 100万）不静默丢行，留痕 parseErrors 且标 provisional
  const badCsv = Buffer.from([
    'source_channel,account_id,raw_tx_id,event_type,currency,amount,occurred_at,merchant',
    'wechat,wx,TX_OK,expense,CNY,10.00,2026-12-01T10:00:00+08:00,GoodShop',
    'wechat,wx,TX_BAD1,expense,CNY,12.345,2026-12-01T11:00:00+08:00,BadPrec',
    'wechat,wx,TX_BAD2,expense,CNY,100万,2026-12-01T12:00:00+08:00,BadUnit',
  ].join('\n'), 'utf8');
  const pBad = await proc.parseMaterial({ material: { materialId: 'mb', contentSha256: 'hb' }, rawBytes: badCsv });
  const rBad = reconcileLedgerEvents({ events: pBad.rows });
  assert.equal(rBad.parseErrors.length, 2, '两条非法金额行必须全部记录在 parseErrors，不可静默丢弃');
  assert.equal(rBad.currencySummaries.CNY.consumptionNetMinor, 1000);
  assert.equal(rBad.approvalStatus, 'provisional_pending_review');

  // 存在 missingSources 时即使已有余额快照，合并可用余额仍必须保持 unknown
  const rMiss = reconcileLedgerEvents({
    events: [
      { sourceChannel: 'bank', accountId: 'bank_a', rawTxId: 'B1', eventType: 'balance_snapshot', currency: 'CNY', amount: '1000.00', occurredAt: '2026-12-01T23:59:00+08:00', merchant: 'Snap', materialId: 'm1', materialSha256: 'h1', rowIndex: 1 },
    ],
    missingSources: ['missing_credit_card.csv'],
  });
  assert.equal(rMiss.currencySummaries.CNY.availableBalance.status, 'unknown');
  assert.equal(rMiss.currencySummaries.CNY.availableBalance.reason, 'missing_sources');
  assert.equal(rMiss.approvalStatus, 'provisional_pending_review');
});

function event(id, amount, extra = {}) {
  return {
    sourceChannel: 'wechat', accountId: 'A', rawTxId: id, eventType: 'expense',
    currency: 'CNY', amount, occurredAt: '2026-12-01T10:00:00+08:00', merchant: 'store',
    materialId: 'm1', materialSha256: 'h1', rowIndex: 1, ...extra,
  };
}

const refund = (id, amount, parentTxId, accountId = 'A') =>
  event(id, amount, { eventType: 'refund', parentTxId, accountId });
const reconcile = (...events) => reconcileLedgerEvents({ events });

await test('2B1-8: 无原单、跨账户错配与超额退款只影响到账和试算', () => {
  for (const bad of [refund('r', '30', ''), refund('r', '30', 'a', 'B'), refund('r', '120', 'a')]) {
    const r = reconcile(event('a', '100'), bad);
    const s = r.currencySummaries.CNY;
    assert.equal(r.approvalStatus, 'provisional_pending_review');
    assert.equal(s.consumptionAfterVerifiedRefundsMinor, 10000);
    assert.equal(s.refundPendingMinor, Number(bad.amount) * 100);
    assert.equal(s.cashflow.inflowMinor, s.refundPendingMinor);
  }
});

await test('2B1-9: 同号订单跨账户隔离，累计冲减只归属实际父事件', () => {
  for (const accountId of ['A', 'B']) {
    const a = event('id', '100', { accountId });
    const b = event('id', '10', { accountId: accountId === 'A' ? 'B' : 'A' });
    const r = reconcile(a, b, refund('r', '30', 'id', accountId));
    assert.equal(r.approvalStatus, 'reconciled_ready');
    assert.equal(r.currencySummaries.CNY.refundsAppliedMinor, 3000);
    const tooMuch = reconcile(a, b, refund('r', '20', 'id', b.accountId));
    assert.ok(tooMuch.pendingReviewItems.some(x => x.kind === 'refund_exceeds_original'));
  }
  const both = reconcile(event('id', '100'), event('id', '100', { accountId: 'B' }),
    refund('r', '60', 'id'), refund('s', '60', 'id', 'B'));
  assert.equal(both.currencySummaries.CNY.consumptionNetMinor, 8000);
  assert.equal(both.approvalStatus, 'reconciled_ready');
});

await test('2B1-10: 同时刻余额冲突、重复、换序及更新', () => {
  const first = event('s1', '100', { eventType: 'balance_snapshot' });
  const next = { ...first, rawTxId: 's2', amount: '400' };
  for (const rows of [[first, next], [next, first]]) {
    const r = reconcile(...rows);
    assert.equal(r.currencySummaries.CNY.availableBalance.amountMinor, null);
    assert.equal(r.pendingReviewItems[0].candidates.length, 2);
  }
  assert.equal(reconcile(first, first).currencySummaries.CNY.availableBalance.amountMinor, 10000);
  const later = { ...next, occurredAt: '2026-12-02T10:00:00+08:00' };
  assert.equal(reconcile(first, next, later).currencySummaries.CNY.availableBalance.amountMinor, 40000);
});

await test('2B1-11: 外部编号关联必须唯一且语义一致', () => {
  const a = event('a', '50', { externalRefId: 'shared', cardLast4: '1001' });
  const b = { ...a, accountId: 'B', sourceChannel: 'bank_card', rawTxId: 'b' };
  const c = { ...b, rawTxId: 'c' };
  const d = { ...a, rawTxId: 'd' };
  for (const rows of [[a,b,c], [b,a,d], [c,d,b,a], [a,{ ...b, eventType: 'transfer_out' }]]) {
    const r = reconcile(...rows);
    assert.equal(r.excludedItems.length, 0);
    assert.equal(r.pendingReviewItems.filter(x => x.kind === 'cross_platform_candidate_needs_review').length, 1);
  }
});

await test('2B1-12: 坏金额在摘要与 CSV 可定位，合法行保留，规则升级', async () => {
  const p = createSyntheticLedgerProcessor();
  assert.notEqual(p.ruleVersion, 'ledger-kernel-v1');
  const header = 'event_type,amount,occurred_at';
  const bad = 'expense,30.123,2026-12-01T10:00:00Z';
  for (const valid of ['', 'expense,10.00,2026-12-01T09:00:00Z']) {
    const rawBytes = Buffer.from([header, valid, bad].join('\r\n'));
    const output = await p.parseMaterial({ material: { materialId: 'm' }, rawBytes });
    const r = await p.computeResult({ parsedMaterials: [{ materialId: 'm', output }] });
    assert.equal(r.pendingReviewItems.length, 1);
    assert.equal(r.tableRows.length, valid ? 1 : 0);
    assert.match(r.summaryText, /第3行/);
    assert.match(r.fileBytes.toString(), /parse_error,amount_precision_exceeded,M-[A-F0-9]{6},csv,3,/);
  }
});

console.log(`\nPHASE2B1_LEDGER_TESTS_PASSED=${passed} FAILED=${failed}`);
process.exit(failed ? 1 : 0);
