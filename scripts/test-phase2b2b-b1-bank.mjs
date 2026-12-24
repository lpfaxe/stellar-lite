/**
 * Phase 2B-2B Stage B1 专项离线验收：
 * 银行 CSV/XLSX 候选格式适配 + 微信/支付宝/银行卡跨渠道核对 + 银行平台范围限制 + 双角色零追问交付
 *
 * 严格约束：
 * - 全部采用人工合成数据与隔离临时目录，不读私人账单/正式角色数据，不发真实 QQ/调真实模型，不改正式配置。
 * - 所有金额真值独立人工预设，严禁用被测处理器生成期望金额。
 * - 显式核验最终 CSV 真实字节与内容，不以 ok/status 替代。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createStellarLiteApp } from '../core/app.js';
import { LEDGER_RULE_VERSION } from '../core/work/finance/ledger-kernel.js';
import { parseMaterialRequirements } from '../core/work/delegation.js';
import { readTabularBuffer } from '../core/work/finance/tabular-reader.js';
import {
  buildSyntheticXlsx,
  encodeGb18030,
} from './test-phase2b2a-wallets.mjs';

function parseOutputCsvBytes(buf) {
  const wb = readTabularBuffer(buf);
  const rows = wb.sheets[0]?.rows || [];
  if (!rows.length) return { headers: [], records: [] };
  const headers = rows[0].cells.map((c) => c.text);
  const records = rows.slice(1).filter((r) => r.cells.some((c) => c.text !== '')).map((r) => {
    const obj = {};
    for (let i = 0; i < headers.length; i += 1) obj[headers[i]] = r.cells[i]?.text ?? '';
    return obj;
  });
  return { headers, records };
}

export function buildSyntheticBankDualColCsv({
  accountLine = '银行账号：[6222021001008899123]',
  cardLine = '卡号尾号：8899',
  encoding = 'utf8',
  rows = [],
} = {}) {
  const lines = [
    '个人银行账户交易明细（合成候选模板）',
    accountLine,
    cardLine,
    '交易时间,记账日期,交易摘要,交易对方,借方发生额(支出),贷方发生额(收入),账户余额(元),币种,交易状态,核心流水号,网联清算编号,备注',
    ...rows.map((r) => r.join(',')),
  ];
  const text = lines.join('\n') + '\n';
  if (encoding === 'gb18030') return encodeGb18030(text);
  return Buffer.from(text, 'utf8');
}

export function buildSyntheticBankSignedCsv({
  accountLine = '银行账号：[6222021001007766123]',
  rows = [],
  includeDirectionCol = true,
} = {}) {
  const header = includeDirectionCol
    ? '交易时间,记账日期,借贷标志,交易金额(元),账户余额,币种,交易类型,对方户名,交易状态,银行流水号,清算编号,摘要'
    : '交易时间,记账日期,交易金额(元),账户余额,币种,交易类型,对方户名,交易状态,银行流水号,清算编号,摘要';
  const lines = [
    '个人借记卡交易流水（合成候选模板）',
    accountLine,
    header,
    ...rows.map((r) => r.join(',')),
  ];
  return Buffer.from(lines.join('\n') + '\n', 'utf8');
}

function makeTmp(tag) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `stellar-p2b2b-b1-${tag}-`));
}

function safeRm(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
}

function makeIsolatedApp(dir, { roleId = 'cetus', ownerQQ = '100001', clock, onebotMock }) {
  const dataDir = path.join(dir, `data-${roleId}`);
  fs.mkdirSync(path.join(dataDir, 'state'), { recursive: true });
  fs.mkdirSync(path.join(dataDir, 'logs'), { recursive: true });
  fs.mkdirSync(path.join(dataDir, 'work'), { recursive: true });
  const cfg = {
    characterId: roleId,
    ownerQQ,
    selfName: roleId === 'cetus' ? 'Cetus' : 'Vela',
    snowluma: { enabled: true, targetUin: roleId === 'cetus' ? '900000003' : '900000002' },
    qq: { enabled: true, debounceMs: 0, allowAllWhenEmpty: false, allowPrivates: [], allowGroups: [] },
    autonomy: { enabled: false, quietHours: ['23:30', '08:30'] },
    coordinator: { enabled: false, dryRun: true },
    work: {
      enabled: true,
      maxRunsPerDay: 6,
      delegation: { enabled: true, stagingTtlMs: 3600_000, maxSendAttempts: 3, retryBackoffMs: 5_000 },
    },
    memory: { worker: false, model: false },
    inbox: { enabled: false },
    proactive: { enabled: false },
    life: { enabled: false },
    model: { provider: 'mock', model: 'mock', apiKey: 'test-only-placeholder' },
  };
  fs.writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify(cfg, null, 2));
  const app = createStellarLiteApp({ dataDir });
  if (onebotMock) {
    app.onebot.sendPrivateMsg = onebotMock.sendPrivateMsg;
    app.onebot.uploadPrivateFile = onebotMock.uploadPrivateFile;
    app.onebot.getPrivateFileUrl = onebotMock.getPrivateFileUrl;
  }
  if (clock && app.delegationService) {
    app.delegationService.now = () => clock.now;
  }
  app.agentLoop.run = async () => ({ ok: true, replyText: '好的，已收到，我来核对。' });
  return app;
}

async function runTests() {
  let passed = 0;
  let failed = 0;
  async function test(name, fn) {
    try {
      await fn();
      console.log(`[PASS] ${name}`);
      passed += 1;
    } catch (err) {
      console.error(`[FAIL] ${name}:`, err?.stack || err);
      failed += 1;
    }
  }

  const bankMod = await import('../core/work/finance/bank-adapter.js');
  const stmtMod = await import('../core/work/finance/statement-processor.js');
  const {
    BANK_PARSER_VERSION,
    BANK_CANDIDATE_FORMATS,
    parseBankStatement,
  } = bankMod;
  const {
    STATEMENT_PROCESSOR_VERSION,
    STATEMENT_RULE_VERSION,
    createStatementLedgerProcessor,
  } = stmtMod;

  // ---------------------------------------------------------------------------
  // B1-1: 双列(借/贷)与单列(方向/正负号)银行候选模板、GB18030/XLSX、来源行号与输入顺序确定性
  // ---------------------------------------------------------------------------
  await test('B1-1: 银行双列与单列候选格式(CSV UTF-8/GB18030 & XLSX)、候选边界声明与换序字节确定性', async () => {
    assert.equal(BANK_PARSER_VERSION, 'bank-parser-v2');
    assert.equal(BANK_CANDIDATE_FORMATS.dual_column.status, 'candidate_unverified_real_export');
    assert.equal(BANK_CANDIDATE_FORMATS.signed_or_direction.status, 'candidate_unverified_real_export');
    assert.ok(STATEMENT_RULE_VERSION.includes(LEDGER_RULE_VERSION));

    // Layout A: 双列 GB18030 CSV（支出 100.00 + 工资收入 5000.00 + 独立消费 30.00，余额连续：1000 -> 900 -> 5900 -> 5870）
    const dualGbk = buildSyntheticBankDualColCsv({
      encoding: 'gb18030',
      rows: [
        ['2026-12-01 10:00:10', '2026-12-01', '快捷支付消费', '超市A', '100.00', '', '900.00', 'CNY', '交易成功', 'BK_CORE_001', 'NUCC202612010001', '网联扣款'],
        ['2026-12-02 09:00:00', '2026-12-02', '代发工资', '科技公司', '', '5000.00', '5900.00', 'CNY', '交易成功', 'BK_CORE_002', '', '11月工资'],
        ['2026-12-02 12:30:00', '2026-12-02', 'POS消费', '书店B', '30.00', '', '5870.00', 'CNY', '交易成功', 'BK_CORE_003', '', '买书'],
      ],
    });
    const pDual = parseBankStatement(dualGbk, { material: { materialId: 'bk_dual' } });
    assert.equal(pDual.formatStatus, 'candidate_unverified_real_export');
    assert.equal(pDual.platform, 'bank');
    assert.equal(pDual.encoding, 'gb18030');
    assert.equal(pDual.matchedSheets[0].variant, 'bank_dual_column_v1');
    assert.equal(pDual.rows.length, 3);
    assert.equal(pDual.balanceSnapshots.length, 3);
    assert.equal(pDual.reviewHints.length, 0, '连续余额且无异常时不应产生误报待核');
    assert.equal(pDual.rows[0].rowIndex, 5);
    assert.equal(pDual.rows[0].externalRefId, 'NUCC202612010001');
    assert.equal(pDual.rows[0].rawTxId, 'BK_CORE_001');
    assert.equal(pDual.rows[2].externalRefId, '', '核心流水号绝不可冒充跨渠道清算编号 externalRefId');

    // Layout B: 单列正负号 + 方向 XLSX（手续费 2.00 + 信用卡还款 800.00 + 消费 50.00，余额连续：2000 -> 1998 -> 1198 -> 1148）
    const signedXlsx = buildSyntheticXlsx({
      sheets: [{
        name: '银行流水',
        rows: [
          { rowNum: 1, cells: ['个人借记卡交易流水（合成模板）'] },
          { rowNum: 2, cells: ['银行账号：[6222021001007766123]'] },
          { rowNum: 3, cells: ['交易时间', '记账日期', '借贷标志', '交易金额(元)', '账户余额', '币种', '交易类型', '对方户名', '交易状态', '银行流水号', '清算编号', '摘要'] },
          { rowNum: 4, cells: ['2026-12-03 08:00:00', '2026-12-03', '借', '-2.00', '1998.00', 'CNY', '跨行手续费', '银行收费', '交易成功', 'BK_S_001', '', '短信及手续费'] },
          { rowNum: 5, cells: ['2026-12-03 09:00:00', '2026-12-03', '借', '-800.00', '1198.00', 'CNY', '信用卡还款', '招行信用卡', '交易成功', 'BK_S_002', '', '自动还款'] },
          { rowNum: 6, cells: ['2026-12-03 10:00:00', '2026-12-03', '借', '-50.00', '1148.00', 'CNY', 'POS消费', '咖啡馆', '交易成功', 'BK_S_003', '', '咖啡'] },
        ],
      }],
    });
    const pSigned = parseBankStatement(signedXlsx, { material: { materialId: 'bk_signed' } });
    assert.equal(pSigned.platform, 'bank');
    assert.equal(pSigned.matchedSheets[0].variant, 'bank_signed_or_dir_v1');
    assert.equal(pSigned.rows.length, 3);
    assert.equal(pSigned.rows[0].category, 'bank_fee');
    assert.equal(pSigned.rows[1].eventType, 'repayment', '信用卡还款绝不可当普通消费计入');
    assert.equal(pSigned.rows[2].eventType, 'expense');

    // 换序输入确定性校验（CSV 字节完全一致）
    const proc = createStatementLedgerProcessor();
    const rAB = await proc.computeResult({
      parsedMaterials: [
        { materialId: 'bk_dual', contentSha256: 'hd', output: pDual },
        { materialId: 'bk_signed', contentSha256: 'hs', output: pSigned },
      ],
      corrections: [],
    });
    const rBA = await proc.computeResult({
      parsedMaterials: [
        { materialId: 'bk_signed', contentSha256: 'hs', output: pSigned },
        { materialId: 'bk_dual', contentSha256: 'hd', output: pDual },
      ],
      corrections: [],
    });
    assert.equal(rAB.fileBytes.equals(rBA.fileBytes), true, '换序输入生成的最终 CSV 必须字节级完全一致');
    // 人工真值：收入 5000.00(500000)，消费 100+30+2+50=182.00(18200)，还款 800.00(80000)，可用余额 5870+1148=7018.00(701800)
    const cny = rAB.currencySummaries.CNY;
    assert.equal(cny.incomeMinor, 500000);
    assert.equal(cny.consumptionGrossMinor, 18200);
    assert.equal(cny.liabilities.repaymentMinor, 80000);
    assert.equal(cny.availableBalance.status, 'known');
    assert.equal(cny.availableBalance.amountMinor, 701800);
  });

  // ---------------------------------------------------------------------------
  // B1-2: 记账日期区分、方向冲突、冲正/撤销/未知类别/转账/余额断点/脱敏卡号/长数字与公式保护
  // ---------------------------------------------------------------------------
  await test('B1-2: 记账日期区分、冲正/冲突/未知借记/余额断点/脱敏账号/数值精度与公式保护', async () => {
    const edgeXlsx = buildSyntheticXlsx({
      sheets: [{
        name: '银行异常反例',
        rows: [
          { rowNum: 1, cells: ['个人银行账户交易明细'] },
          { rowNum: 2, cells: ['银行账号：[6222****8899]'] }, // 脱敏账号 -> weak，绝不当强账号
          { rowNum: 3, cells: ['交易时间', '记账日期', '借贷标志', '交易金额(元)', '账户余额', '币种', '交易类型', '对方户名', '交易状态', '银行流水号', '清算编号', '摘要'] },
          // row 4: 仅有记账日期无精确交易时间 -> posting_date_only
          { rowNum: 4, cells: ['', '2026-12-04', '借', '-100.00', '900.00', 'CNY', 'POS消费', '商户1', '交易成功', 'BK_E1', 'NUCC_POSTING_1', '消费'] },
          // row 5: 余额断点（900 - 50 应为 850，实为 800）+ 未知借记类型 -> 不当正常消费且标余额断点
          { rowNum: 5, cells: ['2026-12-04 12:00:00', '2026-12-04', '借', '-50.00', '800.00', 'CNY', '', '某户', '交易成功', 'BK_E2', '', '其他业务'] },
          // row 6: 借贷标志与符号冲突（贷却为 -20.00）
          { rowNum: 6, cells: ['2026-12-04 13:00:00', '2026-12-04', '贷', '-20.00', '820.00', 'CNY', '消费', '某户', '交易成功', 'BK_E3', '', '冲突'] },
          // row 7: 冲正 -> 待核 bank_reversal_needs_review，绝不误计正常消费或收入
          { rowNum: 7, cells: ['2026-12-04 14:00:00', '2026-12-04', '贷', '100.00', '920.00', 'CNY', '冲正', '商户1', '已冲正', 'BK_E4', '', '消费冲正'] },
          // row 8: 交易失败 -> excluded
          { rowNum: 8, cells: ['2026-12-04 15:00:00', '2026-12-04', '借', '-40.00', '920.00', 'CNY', '消费', '商户2', '交易失败', 'BK_E5', '', '扣款失败'] },
          // row 9: 含公式单元格 -> formula_cell_forbidden
          { rowNum: 9, cells: ['2026-12-04 16:00:00', '2026-12-04', '借', { type: 'n', v: '-10.00', f: '-5-5' }, '910.00', 'CNY', '消费', '商户3', '交易成功', 'BK_E6', '', '公式金额'] },
          // row 10: 20位数值型清算编号 -> tx_id_precision_lost & externalRefId 必须清空
          { rowNum: 10, cells: ['2026-12-04 17:00:00', '2026-12-04', '借', '-60.00', '860.00', 'CNY', '快捷支付', '商户4', '交易成功', 'BK_E7', { type: 'n', v: '62220212345678901234' }, '长号'] },
          // row 11: 普通对外/不明转账 -> bank_transfer_needs_review，绝不盲目计入消费
          { rowNum: 11, cells: ['2026-12-04 18:00:00', '2026-12-04', '借', '-300.00', '560.00', 'CNY', '跨行转账', '张三', '交易成功', 'BK_E8', '', '转账'] },
        ],
      }],
    });

    const pEdge = parseBankStatement(edgeXlsx, { material: { materialId: 'bk_edge' } });
    assert.equal(pEdge.matchedSheets[0].accountStatus, 'weak', '脱敏银行卡号 6222****8899 必须是 weak 身份');
    const row4 = pEdge.rows.find((r) => r.rawTxId === 'BK_E1');
    assert.ok(row4);
    assert.equal(row4.timePrecision, 'posting_date_only', '仅有记账日期必须标记 posting_date_only');
    assert.equal(row4.postingDate, '2026-12-04');
    assert.equal(row4.externalRefId, '', '仅有记账日期的行绝不可直接参与强时间窗自动跨渠道合并');

    assert.ok(pEdge.reviewRows.some((x) => x.kind === 'bank_category_unknown' && x.rowIndex === 5), '未知借记不得盲目当消费');
    assert.ok(pEdge.errors.some((x) => x.code === 'direction_amount_sign_conflict' && x.rowIndex === 6), '方向与正负号冲突必须拦截');
    assert.ok(pEdge.reviewRows.some((x) => x.kind === 'bank_reversal_needs_review' && x.rowIndex === 7), '冲正交易必须入待核');
    assert.ok(pEdge.excludedRows.some((x) => x.rowIndex === 8 && x.reason === 'status_failed_or_cancelled'), '失败交易必须排除');
    assert.ok(pEdge.errors.some((x) => x.code === 'formula_cell_forbidden' && x.rowIndex === 9), '公式金额必须拦截');
    const row10 = pEdge.rows.find((r) => r.rawTxId === 'BK_E7');
    assert.ok(row10 && row10.externalRefId === '', '20位数值型清算编号必须清空 externalRefId');
    assert.ok(pEdge.reviewHints.some((x) => x.kind === 'tx_id_precision_lost' && x.rowIndex === 10));
    assert.ok(pEdge.reviewRows.some((x) => x.kind === 'bank_transfer_needs_review' && x.rowIndex === 11), '不明跨行转账绝不盲目当消费');
    assert.ok(pEdge.reviewHints.some((x) => x.kind === 'balance_continuity_break' && x.rowIndex === 5), '余额断点必须标注行号');
  });

  // ---------------------------------------------------------------------------
  // B1-3: 跨渠道核对人工真值（100 镜像 + 30 独立 = 130；去关联 / 多候选 / 仅记账日期 / 仅同卡同额均不自动合并）
  // ---------------------------------------------------------------------------
  await test('B1-3: 微信+银行跨渠道核对真值 130 元，去可靠关联/多候选/记账日期反例严禁静默合并', async () => {
    const proc = createStatementLedgerProcessor();

    const makeWx = (extRef) => Buffer.from([
      '微信支付账单明细',
      '微信号：[wx_cross_owner]',
      '交易时间,交易类型,交易对方,商品,收/支,金额(元),支付方式,当前状态,交易单号,商户单号,银行流水号,备注',
      `2026-12-05 10:00:00,商户消费,精品超市,生鲜,支出,¥100.00,招行借记卡(8899),支付成功,WX_CROSS_01,MCH_01,${extRef},/`,
    ].join('\n'), 'utf8');

    const makeBk = ({ extRef, secondMirror = false, postingOnly = false }) => buildSyntheticBankDualColCsv({
      accountLine: '银行账号：[6222021001008899123]',
      cardLine: '卡号尾号：8899',
      rows: [
        [postingOnly ? '' : '2026-12-05 10:00:12', '2026-12-05', '快捷支付消费', '财付通-精品超市', '100.00', '', '900.00', 'CNY', '交易成功', 'BK_X1', extRef, '微信扣款'],
        ...(secondMirror ? [['2026-12-05 10:01:00', '2026-12-05', '快捷支付消费', '财付通-另一单', '100.00', '', '800.00', 'CNY', '交易成功', 'BK_X1B', extRef, '同号第二候选']] : []),
        ['2026-12-05 12:00:00', '2026-12-05', 'POS消费', '街头面包店', '30.00', '', secondMirror ? '770.00' : '870.00', 'CNY', '交易成功', 'BK_X2', '', '独立消费'],
      ],
    });

    // 3a. 可靠关联 + 唯一相容事件 -> 人工真值：消费 130.00 元 (13000 分)，银行镜像被确认排除，待核 0 条
    const pWxOk = await proc.parseMaterial({ material: { materialId: 'wx_ok', contentSha256: 'hwx_ok' }, rawBytes: makeWx('NUCC202612050001') });
    const pBkOk = await proc.parseMaterial({ material: { materialId: 'bk_ok', contentSha256: 'hbk_ok' }, rawBytes: makeBk({ extRef: 'NUCC202612050001' }) });
    const rOk = await proc.computeResult({
      parsedMaterials: [
        { materialId: 'wx_ok', contentSha256: 'hwx_ok', output: pWxOk },
        { materialId: 'bk_ok', contentSha256: 'hbk_ok', output: pBkOk },
      ],
      corrections: [],
    });
    assert.equal(rOk.currencySummaries.CNY.consumptionGrossMinor, 13000, '人工真值：100 镜像去重 + 30 独立 = 13000 分');
    assert.equal(rOk.currencySummaries.CNY.consumptionAfterVerifiedRefundsMinor, 13000);
    assert.equal(rOk.pendingReviewItems.length, 0);
    assert.equal(rOk.tableRows.filter((x) => x.excluded && x.excludedReason === 'cross_platform_confirmed_duplicate').length, 1);
    // 验证真实 CSV 内容
    const outCsv = parseOutputCsvBytes(rOk.fileBytes);
    assert.ok(outCsv.records.some((r) => r.raw_tx_id === 'WX_CROSS_01' && r.excluded === 'false'));
    assert.ok(outCsv.records.some((r) => r.raw_tx_id === 'BK_X1' && r.excluded === 'true' && r.excluded_reason === 'cross_platform_confirmed_duplicate'));
    assert.ok(outCsv.records.some((r) => r.raw_tx_id === 'BK_X2' && r.excluded === 'false' && r.amount_minor === '3000'));

    // 3b. 去掉可靠关联（仅金额 100 相同、时间差 12 秒、尾号同为 8899）-> 严禁自动合并！保留 23000 分 + 待核疑点
    const pWxNoRef = await proc.parseMaterial({ material: { materialId: 'wx_nr', contentSha256: 'hwx_nr' }, rawBytes: makeWx('') });
    const pBkNoRef = await proc.parseMaterial({ material: { materialId: 'bk_nr', contentSha256: 'hbk_nr' }, rawBytes: makeBk({ extRef: '' }) });
    const rNoRef = await proc.computeResult({
      parsedMaterials: [
        { materialId: 'wx_nr', contentSha256: 'hwx_nr', output: pWxNoRef },
        { materialId: 'bk_nr', contentSha256: 'hbk_nr', output: pBkNoRef },
      ],
      corrections: [],
    });
    assert.equal(rNoRef.currencySummaries.CNY.consumptionGrossMinor, 23000, '无可靠关联号绝不得静默合并');
    assert.ok(rNoRef.pendingReviewItems.some((x) => x.kind === 'cross_platform_candidate_needs_review'));

    // 3c. 增加第二个同关联号候选 -> 非唯一镜像保护，绝不自动合并！保留 33000 分 + ambiguous_reference 待核
    const pBkAmb = await proc.parseMaterial({ material: { materialId: 'bk_amb', contentSha256: 'hbk_amb' }, rawBytes: makeBk({ extRef: 'NUCC202612050001', secondMirror: true }) });
    const rAmb = await proc.computeResult({
      parsedMaterials: [
        { materialId: 'wx_ok', contentSha256: 'hwx_ok', output: pWxOk },
        { materialId: 'bk_amb', contentSha256: 'hbk_amb', output: pBkAmb },
      ],
      corrections: [],
    });
    assert.equal(rAmb.currencySummaries.CNY.consumptionGrossMinor, 33000, '同关联号存在多个候选绝不得静默合并');
    assert.ok(rAmb.pendingReviewItems.some((x) => x.kind === 'cross_platform_candidate_needs_review' && x.reason === 'ambiguous_reference'));

    // 3d. 银行行仅有记账日期无精确交易时间 -> 绝不因同日/有号而静默合并，保留 23000 分 + 待核提示
    const pBkPost = await proc.parseMaterial({ material: { materialId: 'bk_post', contentSha256: 'hbk_post' }, rawBytes: makeBk({ extRef: 'NUCC202612050001', postingOnly: true }) });
    const rPost = await proc.computeResult({
      parsedMaterials: [
        { materialId: 'wx_ok', contentSha256: 'hwx_ok', output: pWxOk },
        { materialId: 'bk_post', contentSha256: 'hbk_post', output: pBkPost },
      ],
      corrections: [],
    });
    assert.equal(rPost.currencySummaries.CNY.consumptionGrossMinor, 23000, '仅有记账日期时不得静默自动合并');
    assert.ok(rPost.pendingReviewItems.some((x) => x.kind === 'cross_platform_posting_date_needs_review' || x.kind === 'cross_platform_candidate_needs_review'));
  });

  // ---------------------------------------------------------------------------
  // B1-4: 银行平台正向与排除范围检查（延续 S1–S3）
  // ---------------------------------------------------------------------------
  await test('B1-4: 银行平台正向与排除范围约束（只核对银行不混入钱包，混合工作簿阻断，缺银行补件复用）', async () => {
    const reqBankOnly = parseMaterialRequirements('请只核对银行账单，把重复的纠正一下，整理成表格给我。');
    assert.deepEqual(reqBankOnly.requiredPlatforms, { bank: 1 });
    assert.deepEqual(reqBankOnly.allowedPlatforms, ['bank']);

    const reqWxAndBank = parseMaterialRequirements('请核对微信和银行卡流水，把重复的纠正一下，整理成表格给我。');
    assert.deepEqual(reqWxAndBank.requiredPlatforms, { wechat: 1, bank: 1 });
    assert.equal(reqWxAndBank.expectedMaterialCount, 2);

    const bankOnlyCsv = buildSyntheticBankDualColCsv({
      rows: [['2026-12-05 12:00:00', '2026-12-05', 'POS消费', '书店B', '30.00', '', '870.00', 'CNY', '交易成功', 'BK_SC_1', '', '买书']],
    });
    const wxOnlyCsv = Buffer.from([
      '微信支付账单明细',
      '微信号：[wx_scope_b1]',
      '交易时间,交易类型,交易对方,商品,收/支,金额(元),支付方式,当前状态,交易单号,商户单号,备注',
      '2026-12-05 10:00:00,商户消费,精品超市,生鲜,支出,¥100.00,零钱,支付成功,WX_SC_1,M1,/',
    ].join('\n'), 'utf8');
    const mixedBankWxXlsx = buildSyntheticXlsx({
      sheets: [
        {
          name: '银行明细',
          rows: [
            { rowNum: 1, cells: ['个人银行账户交易明细'] },
            { rowNum: 2, cells: ['银行账号：[6222021001008899123]'] },
            { rowNum: 3, cells: ['交易时间', '记账日期', '交易摘要', '交易对方', '借方发生额(支出)', '贷方发生额(收入)', '账户余额(元)', '币种', '交易状态', '核心流水号', '网联清算编号', '备注'] },
            { rowNum: 4, cells: ['2026-12-05 12:00:00', '2026-12-05', 'POS消费', '书店B', '30.00', '', '870.00', 'CNY', '交易成功', 'BK_MIX_1', '', '买书'] },
          ],
        },
        {
          name: '微信明细',
          rows: [
            { rowNum: 1, cells: ['微信支付账单明细'] },
            { rowNum: 2, cells: ['微信号：[wx_scope_b1]'] },
            { rowNum: 3, cells: ['交易时间', '交易类型', '交易对方', '商品', '收/支', '金额(元)', '支付方式', '当前状态', '交易单号', '商户单号', '备注'] },
            { rowNum: 4, cells: ['2026-12-05 10:00:00', '商户消费', '超市', '商品', '支出', '¥100.00', '零钱', '支付成功', 'WX_MIX_1', 'M1', '/'] },
          ],
        },
      ],
    });

    // 4a. 两个独立文件(微信+银行) + “只核对银行账单” -> 仅交付银行 3000 分，CSV 绝不含 WX_SC_1 / wechat
    const dirA = makeTmp('scope-bank-sep');
    try {
      const clock = { now: Date.parse('2026-12-21T14:00:00+08:00') };
      const sends = [];
      const fMap = new Map([
        ['bk', { bytes: bankOnlyCsv, name: '银行流水.csv' }],
        ['wx', { bytes: wxOnlyCsv, name: '微信账单.csv' }],
      ]);
      const app = makeIsolatedApp(dirA, {
        roleId: 'cetus', ownerQQ: '100001', clock,
        onebotMock: {
          async getPrivateFileUrl(_u, id) { const f = fMap.get(id); return { url: `mock://${id}`, bytes: f.bytes, name: f.name }; },
          async sendPrivateMsg(_u, m) { sends.push({ kind: 'text', text: String(m || '') }); return { message_id: `t_${sends.length}` }; },
          async uploadPrivateFile(_u, { file, name }) {
            const csvText = Buffer.from(String(file || '').replace(/^base64:\/\//, ''), 'base64').toString('utf8');
            sends.push({ kind: 'file', name, csvText });
            return { file_id: `f_${sends.length}` };
          },
        },
      });
      app.delegationService.registerProcessor(createStatementLedgerProcessor());
      await app.qqWs.ingestEvent({ key: 'private:100001', userId: '100001', sender: '主人', messageId: 'm1', plain: '[文件:微信账单.csv]', files: [{ name: '微信账单.csv', fileId: 'wx' }], images: [], records: [], forwardIds: [] });
      await app.qqWs.ingestEvent({ key: 'private:100001', userId: '100001', sender: '主人', messageId: 'm2', plain: '[文件:银行流水.csv]', files: [{ name: '银行流水.csv', fileId: 'bk' }], images: [], records: [], forwardIds: [] });
      await app.qqWs.ingestEvent({ key: 'private:100001', userId: '100001', sender: '主人', messageId: 'm3', plain: '请只核对银行账单，把重复的纠正一下，整理成表格给我。', files: [], images: [], records: [], forwardIds: [] });
      clock.now += 5000; await app.scheduler.tick(clock.now);
      clock.now += 5000; await app.scheduler.tick(clock.now);
      const dlg = app.delegationService.summary().delegations[0];
      assert.equal(dlg.status, 'delivered');
      assert.equal(app.delegationService.getResultDetails(dlg.delegationId).currencySummaries.CNY.consumptionGrossMinor, 3000);
      const csvText = sends.find((s) => s.kind === 'file').csvText;
      assert.equal(csvText.includes('BK_SC_1'), true);
      assert.equal(csvText.includes('WX_SC_1'), false, '只核对银行时 CSV 绝不得混入微信交易');
      assert.equal(csvText.includes(',wechat,'), false);
      app.stop();
    } finally { safeRm(dirA); }

    // 4b. 混合工作簿(银行+微信) + “只核对银行账单” 与 “只核对微信账单” -> 均保守阻断
    for (const [label, prompt] of [
      ['bank_only_on_mixed', '请只核对银行账单，把重复的纠正一下，整理成表格给我。'],
      ['wx_only_on_mixed', '请只核对微信账单，把重复的纠正一下，整理成表格给我。'],
    ]) {
      const dirB = makeTmp(`scope-${label}`);
      try {
        const clock = { now: Date.parse('2026-12-21T14:10:00+08:00') };
        const sends = [];
        const counters = { parse: 0, compute: 0 };
        const base = createStatementLedgerProcessor();
        const app = makeIsolatedApp(dirB, {
          roleId: 'vela', ownerQQ: '100001', clock,
          onebotMock: {
            async getPrivateFileUrl() { return { url: 'mock://mix', bytes: mixedBankWxXlsx, name: '混合账单.xlsx' }; },
            async sendPrivateMsg(_u, m) { sends.push({ kind: 'text', text: String(m || '') }); return { message_id: `t_${sends.length}` }; },
            async uploadPrivateFile(_u, { name }) { sends.push({ kind: 'file', name }); return { file_id: `f_${sends.length}` }; },
          },
        });
        app.delegationService.registerProcessor({
          ruleVersion: base.ruleVersion,
          async parseMaterial(a) { counters.parse += 1; return base.parseMaterial(a); },
          async computeResult(a) { counters.compute += 1; return base.computeResult(a); },
        });
        await app.qqWs.ingestEvent({ key: 'private:100001', userId: '100001', sender: '主人', messageId: 'm1', plain: '[文件:混合账单.xlsx]', files: [{ name: '混合账单.xlsx', fileId: 'mix' }], images: [], records: [], forwardIds: [] });
        await app.qqWs.ingestEvent({ key: 'private:100001', userId: '100001', sender: '主人', messageId: 'm2', plain: prompt, files: [], images: [], records: [], forwardIds: [] });
        clock.now += 5000; await app.scheduler.tick(clock.now);
        const dlg = app.delegationService.summary().delegations[0];
        assert.equal(dlg.status, 'needs_materials', `${label} 必须保守阻断`);
        assert.equal(counters.compute, 0);
        assert.equal(sends.filter((s) => s.kind === 'file').length, 0);
        app.stop();
      } finally { safeRm(dirB); }
    }
  });

  // ---------------------------------------------------------------------------
  // B1-5: Cetus & Vela 双角色零追问主场景（微信 + 银行卡跨渠道去重 + 重复导入 + 重启）
  // ---------------------------------------------------------------------------
  for (const roleId of ['cetus', 'vela']) {
    await test(`B1-5-${roleId}: ${roleId} 微信+银行双文件零追问自主交付（消费真值 130 元，重启/重复不重算不重发）`, async () => {
      const dir = makeTmp(`dual-${roleId}`);
      try {
        const clock = { now: Date.parse('2026-12-21T15:00:00+08:00') };
        const sends = [];
        const counters = { parse: 0, compute: 0 };
        const wxBytes = Buffer.from([
          '微信支付账单明细',
          '微信号：[wx_e2e_owner]',
          '交易时间,交易类型,交易对方,商品,收/支,金额(元),支付方式,当前状态,交易单号,商户单号,银行流水号,备注',
          '2026-12-06 10:00:00,商户消费,精品超市,生鲜,支出,¥100.00,招行借记卡(8899),支付成功,WX_E2E_01,M_E2E_1,NUCC202612060001,/',
        ].join('\n'), 'utf8');
        const bkBytes = buildSyntheticBankDualColCsv({
          accountLine: '银行账号：[6222021001008899123]',
          cardLine: '卡号尾号：8899',
          rows: [
            ['2026-12-06 10:00:15', '2026-12-06', '快捷支付消费', '财付通-精品超市', '100.00', '', '900.00', 'CNY', '交易成功', 'BK_E2E_01', 'NUCC202612060001', '微信扣款'],
            ['2026-12-06 14:00:00', '2026-12-06', 'POS消费', '面包店', '30.00', '', '870.00', 'CNY', '交易成功', 'BK_E2E_02', '', '面包'],
          ],
        });
        const fMap = new Map([
          ['wx', { bytes: wxBytes, name: '微信账单.csv' }],
          ['bk', { bytes: bkBytes, name: '银行流水.csv' }],
        ]);
        const onebot = {
          async getPrivateFileUrl(_u, id) { const f = fMap.get(id); return { url: `mock://${id}`, bytes: f.bytes, name: f.name }; },
          async sendPrivateMsg(_u, m) { sends.push({ kind: 'text', text: String(m || '') }); return { message_id: `${roleId}_t_${sends.length}` }; },
          async uploadPrivateFile(_u, { file, name }) {
            const csvText = Buffer.from(String(file || '').replace(/^base64:\/\//, ''), 'base64').toString('utf8');
            sends.push({ kind: 'file', name, csvText });
            return { file_id: `${roleId}_f_${sends.length}` };
          },
        };
        const base = createStatementLedgerProcessor();
        const wrap = () => ({
          ruleVersion: base.ruleVersion,
          async parseMaterial(a) { counters.parse += 1; return base.parseMaterial(a); },
          async computeResult(a) { counters.compute += 1; return base.computeResult(a); },
        });
        let app = makeIsolatedApp(dir, { roleId, ownerQQ: '100001', clock, onebotMock: onebot });
        app.delegationService.registerProcessor(wrap());

        await app.qqWs.ingestEvent({ key: 'private:100001', userId: '100001', sender: '主人', messageId: 'e1', plain: '[文件:微信账单.csv]', files: [{ name: '微信账单.csv', fileId: 'wx' }], images: [], records: [], forwardIds: [] });
        clock.now += 2000;
        await app.qqWs.ingestEvent({ key: 'private:100001', userId: '100001', sender: '主人', messageId: 'e2', plain: '[文件:银行流水.csv]', files: [{ name: '银行流水.csv', fileId: 'bk' }], images: [], records: [], forwardIds: [] });
        clock.now += 2000;
        await app.qqWs.ingestEvent({ key: 'private:100001', userId: '100001', sender: '主人', messageId: 'e3', plain: '帮我核对微信和银行这两份账单，把重复的纠正一下，整理成表格给我。', files: [], images: [], records: [], forwardIds: [] });

        clock.now += 5000; await app.scheduler.tick(clock.now);
        clock.now += 5000; await app.scheduler.tick(clock.now);

        let dlg = app.delegationService.summary().delegations[0];
        assert.equal(dlg.status, 'delivered');
        assert.equal(counters.parse, 2);
        assert.equal(counters.compute, 1);
        const fileSends = sends.filter((s) => s.kind === 'file');
        assert.equal(fileSends.length, 1);
        const parsedCsv = parseOutputCsvBytes(Buffer.from(fileSends[0].csvText, 'utf8'));
        assert.ok(parsedCsv.records.some((r) => r.raw_tx_id === 'WX_E2E_01' && r.excluded === 'false'));
        assert.ok(parsedCsv.records.some((r) => r.raw_tx_id === 'BK_E2E_01' && r.excluded === 'true' && r.excluded_reason === 'cross_platform_confirmed_duplicate'));
        assert.ok(parsedCsv.records.some((r) => r.raw_tx_id === 'BK_E2E_02' && r.excluded === 'false'));
        assert.equal(app.delegationService.getResultDetails(dlg.delegationId).currencySummaries.CNY.consumptionGrossMinor, 13000);

        // 重启 + 重复消息不重算不重发
        app.stop();
        app = makeIsolatedApp(dir, { roleId, ownerQQ: '100001', clock, onebotMock: onebot });
        app.delegationService.registerProcessor(wrap());
        await app.qqWs.ingestEvent({ key: 'private:100001', userId: '100001', sender: '主人', messageId: 'e3', plain: '帮我核对微信和银行这两份账单，把重复的纠正一下，整理成表格给我。', files: [], images: [], records: [], forwardIds: [] });
        clock.now += 10_000; await app.scheduler.tick(clock.now);
        assert.equal(counters.parse, 2);
        assert.equal(counters.compute, 1);
        assert.equal(sends.filter((s) => s.kind === 'file').length, 1);
        app.stop();
      } finally { safeRm(dir); }
    });
  }

  console.log(`\nPHASE2B2B_B1_TESTS_PASSED=${passed} FAILED=${failed}`);
  process.exit(failed ? 1 : 0);
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  runTests();
}
