/**
 * Phase 2B-2B Stage B1 银行 CSV / XLSX 流水候选格式适配器（bank-parser-v2）
 *
 * 设计约束：
 * - 所有银行布局均基于公开常见银行对账单结构构造，明确标注为 candidate_unverified_real_export，
 *   严禁宣称已完成任意具体真实银行导出文件的兼容验收。
 * - 复用 tabular-reader.js、money.js 与 ledger-kernel-v2，不引入新外部依赖。
 * - 严格区分精确交易时间（occurredAt）与记账日期（postingDate）：仅记账日期的行标 posting_date_only，
 *   严禁将记账日期冒充精确消费时间用于跨渠道自动合并。
 * - 严禁将银行内部流水号/核心流水号/商户编号/卡尾号冒充跨渠道清算关联编号（externalRefId）。
 * - 覆盖收入/支出双列（Layout A）与带方向或正负号单列（Layout B）两种候选布局；
 *   严格识别冲突、冲正、撤销、失败、手续费、信用卡还款、转账、未知借记与余额断点。
 * - 沿用 R2/R3/S3 保护：无永久 inFooter 黑洞；脱敏卡号/占位符为 weak；长数字/科学计数法/公式全拦截。
 */
import crypto from 'node:crypto';
import {
  normalizeCurrency,
  parseMinorUnitsStrict,
} from './money.js';
import { readTabularBuffer } from './tabular-reader.js';

export const BANK_PARSER_VERSION = 'bank-parser-v2';

export const BANK_CANDIDATE_FORMATS = Object.freeze({
  dual_column: Object.freeze({
    id: 'bank_dual_column_v1_candidate',
    platform: 'bank',
    containers: ['csv', 'xlsx'],
    status: 'candidate_unverified_real_export',
    basis: '公开常见银行借/贷双列对账单结构（含借方发生额/支出列、贷方发生额/收入列、交易时间与记账日期分离、余额、币种、状态、核心流水号及可选跨渠道清算编号）；仅基于人工合成模板验证，未宣称兼容任何具体真实银行。',
    requiredColumns: ['交易时间|记账日期', '借方发生额(支出)|支出金额|借方发生额|支出', '贷方发生额(收入)|收入金额|贷方发生额|收入'],
  }),
  signed_or_direction: Object.freeze({
    id: 'bank_signed_or_dir_v1_candidate',
    platform: 'bank',
    containers: ['csv', 'xlsx'],
    status: 'candidate_unverified_real_export',
    basis: '公开常见银行单列发生额流水结构（带正负号或借贷标志/收支方向列、交易时间与记账日期分离、余额、币种、交易类型、对方户名、状态、银行流水号及可选跨渠道清算编号）；仅基于人工合成模板验证，未宣称兼容任何具体真实银行。',
    requiredColumns: ['交易时间|记账日期', '交易金额(元)|交易金额|发生额|金额'],
  }),
});

function sha256Hex(str) {
  return crypto.createHash('sha256').update(String(str ?? '')).digest('hex');
}

function makeMaterialCode(materialId) {
  return 'M-' + sha256Hex(String(materialId || 'inline')).slice(0, 6).toUpperCase();
}

function makeErr(code, message, extra = {}) {
  const text = message && !String(message).startsWith(`${code}:`) ? `${code}: ${message}` : (message || code);
  return Object.assign(new Error(text), { code, ...extra });
}

function cleanHeaderCell(raw) {
  return String(raw ?? '')
    .replace(/[\uFEFF\u200B\r\n\t]/g, '')
    .replace(/\s+/g, '')
    .replace(/（/g, '(')
    .replace(/）/g, ')')
    .trim();
}

function cleanText(raw, max = 240) {
  return String(raw ?? '')
    .replace(/\uFEFF/g, '')
    .replace(/\r\n?/g, '\n')
    .trim()
    .slice(0, max);
}

function cleanIdValue(raw) {
  let s = String(raw ?? '').replace(/[\uFEFF\r\n\t]/g, '').trim();
  if (s.startsWith("'")) s = s.slice(1).trim();
  if (!s || s === '/' || s === '-' || s === '--') return '';
  return s;
}

function isPlaceholderEmpty(raw) {
  const s = String(raw ?? '').trim();
  return !s || s === '/' || s === '-' || s === '--';
}

function isWeakOrMaskedBankAccount(raw) {
  const s = String(raw ?? '').replace(/\s+/g, '').trim();
  if (!s || s.length < 6) return true;
  if (/[*•●×]/.test(s)) return true;
  if (/·{2,}|[xX]{3,}|#{3,}/.test(s)) return true;
  if (/^(?:未知|匿名|默认|无|暂无|脱敏|隐藏|账户|账号|银行卡|借记卡|信用卡|null|none|unknown|default|masked|[-/]+)$/i.test(s)) {
    return true;
  }
  return false;
}

function isPrecisionLostId(cell, cleanedId) {
  if (!cleanedId) return false;
  if (/^[+-]?\d+(?:\.\d+)?[eE][+-]?\d+$/.test(cleanedId)) return true;
  if (cell && cell.cellType === 'n') {
    const rawNum = String(cell.rawValue || '').trim();
    if (/[eE][+-]?\d+/.test(rawNum)) return true;
    if (/\./.test(rawNum)) return true;
    const digits = rawNum.replace(/[^0-9]/g, '');
    if (digits.length >= 16) return true;
  }
  return false;
}

function isFormulaLikeIdCell(cell) {
  if (!cell) return false;
  if (cell.hasFormula) return true;
  return String(cell.text ?? '').trim().startsWith('=');
}

const BANK_HEADER_ALIASES = Object.freeze({
  txTime: ['交易时间', '交易日期时间', '发生时间'],
  postingDate: ['记账日期', '入账日期', '清算日期', '账务日期', '交易日期'],
  debitAmount: ['借方发生额(支出)', '借方发生额(元)', '借方发生额', '支出金额(元)', '支出金额', '支出(元)', '支出', '借方金额', '转出金额'],
  creditAmount: ['贷方发生额(收入)', '贷方发生额(元)', '贷方发生额', '收入金额(元)', '收入金额', '收入(元)', '收入', '贷方金额', '存入金额', '转入金额'],
  amount: ['交易金额(元)', '交易金额', '发生额(元)', '发生额', '金额(元)', '金额'],
  direction: ['借贷标志', '借贷方向', '收支方向', '交易方向', '收/支', '收支'],
  balance: ['账户余额(元)', '账户余额', '交易后余额(元)', '交易后余额', '余额(元)', '余额', '本次余额'],
  currency: ['币种', '货币', '币别'],
  status: ['交易状态', '记账状态', '当前状态', '状态'],
  txType: ['交易类型', '业务类型', '摘要', '交易摘要', '业务摘要'],
  summary: ['交易摘要', '摘要', '用途', '附言'],
  merchant: ['交易对方', '对方户名', '对方账户名', '对手方', '商户名称'],
  counterpartyAccount: ['对方账号', '对方卡号'],
  rawTxId: ['核心流水号', '银行流水号', '流水号', '主机流水号', '交易流水号', '凭证号'],
  clearingRef: ['网联清算编号', '清算编号', '银联参考号', '渠道关联号', '外部关联号', '跨渠道关联号', '清算流水号'],
  merchantOrderId: ['商户单号', '商家订单号', '商户编号'],
  parentTxId: ['原交易流水号', '原交易单号', '原流水号', '原订单号'],
  cardNo: ['卡号', '银行卡号', '交易卡号', '账号'],
  note: ['备注', '附言', '说明'],
});

function mapColumns(cells, aliasSpec) {
  const norm = cells.map((c) => cleanHeaderCell(c?.text));
  const map = {};
  const rawHeaders = {};
  for (const [field, names] of Object.entries(aliasSpec)) {
    for (const candidate of names) {
      const idx = norm.indexOf(candidate);
      if (idx >= 0) {
        map[field] = idx;
        rawHeaders[field] = norm[idx];
        break;
      }
    }
  }
  return { map, rawHeaders, norm };
}

function detectBankHeaderOnRow(r) {
  const nonEmpty = r.cells.filter((c) => cleanHeaderCell(c.text) !== '');
  if (nonEmpty.length < 4) return null;

  const norm = r.cells.map((c) => cleanHeaderCell(c?.text));
  // 排除典型微信/支付宝专有表头，防止误认钱包账单为银行流水
  const walletExclusive = [
    norm.includes('微信昵称'),
    norm.includes('交易单号') && norm.includes('支付方式') && norm.includes('商品'),
    norm.includes('交易订单号') && norm.includes('收/付款方式'),
    norm.includes('交易创建时间') && norm.includes('成功退款(元)'),
  ].some(Boolean);
  if (walletExclusive) return null;

  const { map, rawHeaders } = mapColumns(r.cells, BANK_HEADER_ALIASES);
  const hasTime = map.txTime !== undefined || map.postingDate !== undefined;
  if (!hasTime) return null;

  const isDual = map.debitAmount !== undefined && map.creditAmount !== undefined;
  const isSingle = !isDual && map.amount !== undefined;
  if (!isDual && !isSingle) return null;

  const bankSignals = [
    map.debitAmount !== undefined,
    map.creditAmount !== undefined,
    map.balance !== undefined,
    map.postingDate !== undefined,
    map.clearingRef !== undefined,
    norm.includes('借贷标志') || norm.includes('借贷方向') || norm.includes('交易方向'),
    norm.includes('核心流水号') || norm.includes('银行流水号') || norm.includes('主机流水号') || norm.includes('交易流水号'),
    norm.includes('对方户名') || norm.includes('对方账号') || norm.includes('交易摘要') || norm.includes('摘要'),
    norm.includes('记账状态') || norm.includes('卡号') || norm.includes('银行卡号'),
  ].filter(Boolean).length;

  if (bankSignals < 2) return null;

  return {
    platform: 'bank',
    variant: isDual ? 'bank_dual_column_v1' : 'bank_signed_or_dir_v1',
    headerRowIndex: r.rowIndex,
    headerColCount: r.cells.length,
    colMap: map,
    rawHeaders,
  };
}

function detectFirstBankHeader(rows) {
  const limit = Math.min(rows.length, 60);
  for (let i = 0; i < limit; i += 1) {
    const hit = detectBankHeaderOnRow(rows[i]);
    if (hit) return { ...hit, headerArrayIndex: i };
  }
  return null;
}

function extractCardLast4FromStr(raw) {
  const s = String(raw || '').replace(/\s+/g, '');
  const m1 = /(?:卡号尾号|尾号)\s*[:：]?\s*(\d{4})/.exec(s);
  if (m1) return m1[1];
  const m2 = /\*{2,}(\d{4})$/.exec(s);
  if (m2) return m2[1];
  const digits = s.replace(/[^0-9]/g, '');
  if (digits.length >= 12) return digits.slice(-4);
  return '';
}

function extractBankPreambleClues(row) {
  const cells = row.cells || [];
  const joined = cells.map((c) => String(c.text || '').trim()).filter(Boolean).join(' ');
  const hasFormula = cells.some((c) => c && c.hasFormula);
  const clues = [];
  let cardLast4 = '';
  let isTitle = false;

  if (!joined) return { clues, cardLast4, isTitle, hasFormula: false };
  if (/银行账户交易明细|借记卡交易流水|信用卡交易明细|银行流水/.test(joined)) isTitle = true;

  const acctM = /(?:银行账号|银行卡号|账户号|卡号|账号)\s*[:：]\s*\[([^\]]+)\]|(?:银行账号|银行卡号|账户号|卡号|账号)\s*[:：]\s*([^\s,;，；]+)/i.exec(joined);
  if (acctM) {
    const val = (acctM[1] || acctM[2] || '').trim();
    if (val && !isPlaceholderEmpty(val)) {
      clues.push({ kind: 'acct', value: val, rowIndex: row.rowIndex, hasFormula });
      const l4 = extractCardLast4FromStr(val);
      if (l4) cardLast4 = l4;
    }
  }
  const tailM = /(?:卡号尾号|尾号)\s*[:：]?\s*(\d{4})/.exec(joined);
  if (tailM) cardLast4 = tailM[1];

  return { clues, cardLast4, isTitle, hasFormula: hasFormula && clues.length > 0 };
}

function resolveBankAccountIdentity(clues, cardLast4Hint = '') {
  const formulaClues = clues.filter((c) => c.hasFormula);
  if (formulaClues.length > 0) {
    return {
      accountStatus: 'formula_forbidden',
      accountId: '',
      accountHint: '',
      cardLast4: cardLast4Hint,
      accountEvidence: 'formula_in_bank_account_preamble',
      formulaRowIndex: formulaClues[0].rowIndex,
    };
  }
  const strongSet = new Set();
  const weakList = [];
  let cardLast4 = cardLast4Hint;
  for (const c of clues) {
    const l4 = extractCardLast4FromStr(c.value);
    if (l4 && !cardLast4) cardLast4 = l4;
    if (!isWeakOrMaskedBankAccount(c.value)) {
      strongSet.add(c.value);
    } else {
      weakList.push(c);
    }
  }
  const hint = weakList.map((w) => `acct:${w.value}`).join(';');
  if (strongSet.size > 1) {
    return {
      accountStatus: 'conflict',
      accountId: '',
      accountHint: hint,
      cardLast4,
      accountEvidence: 'conflicting_strong_bank_accounts',
    };
  }
  if (strongSet.size === 1) {
    const [val] = [...strongSet];
    return {
      accountStatus: 'known',
      accountId: `bank:acct:${val}`,
      accountHint: hint,
      cardLast4: cardLast4 || extractCardLast4FromStr(val),
      accountEvidence: 'strong_preamble_bank_account_id',
    };
  }
  if (weakList.length > 0) {
    return {
      accountStatus: 'weak',
      accountId: '',
      accountHint: hint,
      cardLast4,
      accountEvidence: 'weak_masked_or_placeholder_bank_account',
    };
  }
  return {
    accountStatus: 'unknown',
    accountId: '',
    accountHint: '',
    cardLast4,
    accountEvidence: 'none',
  };
}

function parseExactTimestamp(cell) {
  if (!cell) return { iso: '', hasClock: false, dateOnly: '' };
  if (cell.dateText) {
    const dt = String(cell.dateText).trim();
    const hasClock = /\d{1,2}:\d{2}/.test(dt);
    const datePart = dt.slice(0, 10);
    return {
      iso: hasClock ? `${dt.replace(' ', 'T')}+08:00` : `${datePart}T00:00:00+08:00`,
      hasClock,
      dateOnly: datePart,
    };
  }
  const s = String(cell.text || '').replace(/\uFEFF/g, '').trim();
  if (!s) return { iso: '', hasClock: false, dateOnly: '' };
  const m = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:[T\s](\d{1,2}):(\d{1,2})(?::(\d{1,2})(?:\.(\d{1,3}))?)?)?(Z|[+-]\d{2}:?\d{2})?$/.exec(s);
  if (!m) return { iso: '', hasClock: false, dateOnly: '' };
  const yyyy = m[1];
  const mm = m[2].padStart(2, '0');
  const dd = m[3].padStart(2, '0');
  const dateOnly = `${yyyy}-${mm}-${dd}`;
  const hasClock = m[4] !== undefined;
  const hh = (m[4] || '00').padStart(2, '0');
  const mi = (m[5] || '00').padStart(2, '0');
  const ss = (m[6] || '00').padStart(2, '0');
  const tz = m[8] || '+08:00';
  const iso = `${dateOnly}T${hh}:${mi}:${ss}${tz}`;
  return Number.isFinite(Date.parse(iso)) ? { iso, hasClock, dateOnly } : { iso: '', hasClock: false, dateOnly: '' };
}

function classifyBankNonDataMetaRow(row) {
  const nonEmpty = row.cells.map((c) => String(c.text || '').trim()).filter(Boolean);
  if (!nonEmpty.length) return { kind: 'empty' };
  const first = nonEmpty[0];
  if (nonEmpty.length === 1 && (/^[-=─━_*]{5,}$/.test(first) || /^-{4,}.*-{4,}$/.test(first))) {
    return { kind: 'separator' };
  }
  if (nonEmpty.length >= 4 && parseExactTimestamp(row.cells[0]).iso) {
    return { kind: 'data' };
  }
  if (nonEmpty.length <= 2) {
    if (/^(?:共\s*\d+\s*笔|合计[:：]|总计[:：]|本页小计|导出时间[:：]|打印时间[:：]|起止日期[:：]|起始日期[:：]|终止日期[:：]|特别提示[:：]|注[:：]|账单说明[:：])/.test(first)) {
      return { kind: 'footer_or_meta' };
    }
    if (/^(?:个人银行账户|个人借记卡|银行账号[:：]|银行卡号[:：]|卡号尾号[:：]|卡号[:：]|账号[:：])/i.test(first)) {
      return { kind: 'section_preamble' };
    }
  }
  return { kind: 'data' };
}

function parseBankMoneyCell(rawAmountStr, { headerText = '', explicitCurrencyRaw = '', allowNegative = false } = {}) {
  const str = String(rawAmountStr ?? '').replace(/\uFEFF/g, '').trim();
  if (!str) return { ok: false, code: 'amount_empty', detail: '金额为空' };

  let headerCurrency = '';
  if (/\(元\)|人民币|CNY/i.test(headerText)) headerCurrency = 'CNY';

  let explicitCurrency = '';
  if (explicitCurrencyRaw && !isPlaceholderEmpty(explicitCurrencyRaw)) {
    const low = String(explicitCurrencyRaw).trim().toUpperCase();
    const alias = { '人民币': 'CNY', 'RMB': 'CNY', '元': 'CNY', '美元': 'USD', '港币': 'HKD', '港元': 'HKD', '欧元': 'EUR', '英镑': 'GBP', '日元': 'JPY' };
    const mapped = alias[low] || low;
    try {
      explicitCurrency = normalizeCurrency(mapped);
    } catch {
      return { ok: false, code: 'currency_invalid', detail: `未知币种: ${explicitCurrencyRaw}` };
    }
  }

  let numStr = str;
  let explicitSign = '';
  if (/^[+-]/.test(numStr)) {
    explicitSign = numStr[0];
    numStr = numStr.slice(1).trim();
  }
  let symbolCurrency = '';
  const symMatch = /^(HK\$|US\$|CN¥|RMB|¥|￥|\$|€|£)\s*(.+)$/i.exec(numStr);
  if (symMatch) {
    const sym = symMatch[1].toUpperCase();
    const symMap = { '¥': 'CNY', '￥': 'CNY', 'CN¥': 'CNY', 'RMB': 'CNY', '$': 'USD', 'US$': 'USD', 'HK$': 'HKD', '€': 'EUR', '£': 'GBP' };
    symbolCurrency = symMap[sym] || '';
    numStr = symMatch[2].trim();
  }
  if (!explicitSign && /^[+-]/.test(numStr)) {
    explicitSign = numStr[0];
    numStr = numStr.slice(1).trim();
  }

  const declared = explicitCurrency || headerCurrency;
  if (declared && symbolCurrency && declared !== symbolCurrency) {
    return { ok: false, code: 'currency_conflict', detail: `币种冲突: 声明 ${declared} vs 符号 ${symbolCurrency}` };
  }
  const currency = explicitCurrency || symbolCurrency || headerCurrency || 'CNY';

  const signedStr = explicitSign === '-' ? `-${numStr}` : numStr;
  try {
    const signedMinor = parseMinorUnitsStrict(signedStr, { currency, allowNegative });
    return { ok: true, currency, signedMinor, absMinor: Math.abs(signedMinor), explicitSign };
  } catch (err) {
    return { ok: false, code: err.code || 'amount_format_invalid', detail: err.message };
  }
}

const BANK_FAILED_STATUS_RE = /^(?:交易失败|失败|已撤销|撤销|已取消|退票|扣款失败|转账失败|入账失败)$/;
const BANK_IN_PROGRESS_RE = /(?:处理中|待入账|未入账|冻结|预授权|在途|等待确认|待清算)/;
const BANK_REVERSAL_RE = /(?:冲正|回冲|撤销冲正|交易冲正|消费冲正)/;
const BANK_SETTLED_STATUS_RE = /^(?:交易成功|已入账|记账成功|成功|已完成|已结算|正常|入账成功|已冲正|)$/;

function classifyBankRow({ flowDir, statusRaw, txTypeRaw, summaryRaw, merchantRaw, noteRaw }) {
  const status = String(statusRaw || '').trim();
  const txType = String(txTypeRaw || '').trim();
  const summary = String(summaryRaw || '').trim();
  const merchant = String(merchantRaw || '').trim();
  const note = String(noteRaw || '').trim();
  const combined = `${txType} ${summary} ${merchant} ${note}`;

  if (BANK_FAILED_STATUS_RE.test(status)) {
    return { disposition: 'excluded', reason: 'status_failed_or_cancelled' };
  }
  if (BANK_IN_PROGRESS_RE.test(status)) {
    return { disposition: 'pending', reviewKind: 'status_in_progress', reason: `bank_status_in_progress:${status}` };
  }
  if (BANK_REVERSAL_RE.test(status) || BANK_REVERSAL_RE.test(txType) || BANK_REVERSAL_RE.test(summary)) {
    return { disposition: 'pending', reviewKind: 'bank_reversal_needs_review', reason: `bank_reversal:${status || txType || summary}` };
  }
  if (status && !BANK_SETTLED_STATUS_RE.test(status)) {
    return { disposition: 'pending', reviewKind: 'status_unknown', reason: `bank_status_unknown:${status}` };
  }

  // 手续费/年费/管理费
  if (/(?:手续费|年费|账户管理费|短信费|工本费|汇款费|汇划费|滞纳金|银行收费)/.test(combined)) {
    if (flowDir === 'debit') return { disposition: 'event', eventType: 'expense', category: 'bank_fee' };
    return { disposition: 'pending', reviewKind: 'direction_ambiguous', reason: 'bank_fee_credit_unexpected' };
  }

  // 信用卡 / 贷款还款（负债偿还，不计消费）
  if (/(?:信用卡还款|还信用卡|自动还款|花呗还款|借呗还款|白条还款|贷款还款|按揭还款|本息还款)/.test(combined)) {
    if (flowDir === 'debit') return { disposition: 'event', eventType: 'repayment', category: 'repayment' };
    return { disposition: 'pending', reviewKind: 'direction_ambiguous', reason: 'repayment_credit_unexpected' };
  }

  // 明确自转/理财/钱包充值提现 -> 内部转账（绝不计入消费或外部收入）
  if (/(?:零钱充值|零钱提现|余额宝|零钱通|本人转账|同名转账|行内本人|银证转账|理财申购|理财赎回|基金申购|基金赎回|活期转定期|定期转活期)/.test(combined)) {
    return {
      disposition: 'event',
      eventType: flowDir === 'debit' ? 'transfer_out' : 'transfer_in',
      category: 'internal_transfer',
    };
  }

  // 一般转账/汇款（对象与性质不明确，绝不盲目计入消费）
  if (/(?:跨行转账|行内转账|网银转账|手机银行转账|转账|汇款|他行汇入|他行转出)/.test(`${txType} ${summary}`)) {
    return {
      disposition: 'pending',
      reviewKind: 'bank_transfer_needs_review',
      reason: `bank_transfer_unclassified:${flowDir}`,
    };
  }

  // 退款/退货入账
  if (flowDir === 'credit' && /(?:退款|退货|消费退货|退回|银联退货)/.test(combined)) {
    return { disposition: 'event', eventType: 'refund', category: 'refund' };
  }

  // 明确消费类借记
  if (flowDir === 'debit' && /(?:消费|POS|快捷支付|网上支付|扫码支付|刷卡|财付通|微信支付|支付宝|银联消费|代扣|缴费|美团|京东|拼多多|网联扣款)/.test(combined)) {
    return { disposition: 'event', eventType: 'expense', category: txType || 'bank_expense' };
  }

  // 明确收入类贷记
  if (flowDir === 'credit' && /(?:工资|薪资|薪酬|奖金|绩效|利息|结息|分红|报销|补贴|津贴|劳务|稿费|房租收入)/.test(combined)) {
    return { disposition: 'event', eventType: 'income', category: txType || 'bank_income' };
  }

  // 其余未知借记/贷记：绝不把全部借记盲目当消费，统一入待核
  return {
    disposition: 'pending',
    reviewKind: 'bank_category_unknown',
    reason: `bank_category_unknown:${flowDir}:${txType || summary || 'empty'}`,
  };
}

export function parseBankStatement(rawBytes, { material = {}, limits = {} } = {}) {
  const wb = readTabularBuffer(rawBytes, { limits });
  const materialId = String(material.materialId || 'inline');
  const materialSha256 = String(material.contentSha256 || sha256Hex(rawBytes));
  const matCode = makeMaterialCode(materialId);

  const rows = [];
  const balanceSnapshots = [];
  const excludedRows = [];
  const reviewRows = [];
  const errors = [];
  const reviewHints = [];
  const ignoredMetaRows = [];
  const matchedSheets = [];
  const skippedSheets = [];

  let totalRawNonEmptyRows = 0;
  let preambleRowCount = 0;
  let headerRowCount = 0;
  let totalDataRows = 0;
  let validSourceRowCount = 0;

  for (const sheet of wb.sheets) {
    const firstHeader = detectFirstBankHeader(sheet.rows);
    if (!firstHeader) {
      skippedSheets.push({ sheetName: sheet.name, rowCount: sheet.rows.length, reason: 'no_bank_header' });
      continue;
    }

    for (const r of sheet.rows) {
      if (r.cells.some((c) => String(c.text || '').trim() !== '')) totalRawNonEmptyRows += 1;
    }

    const initialClues = [];
    let initialCardLast4 = '';
    for (let i = 0; i < firstHeader.headerArrayIndex; i += 1) {
      const r = sheet.rows[i];
      if (!r.cells.some((c) => String(c.text || '').trim() !== '')) continue;
      preambleRowCount += 1;
      const ex = extractBankPreambleClues(r);
      initialClues.push(...ex.clues);
      if (ex.cardLast4) initialCardLast4 = ex.cardLast4;
    }

    headerRowCount += 1;
    let activeHeader = firstHeader;
    let activeAcct = resolveBankAccountIdentity(initialClues, initialCardLast4);

    const recordSectionAcctHint = (acct, rowIndex) => {
      if (acct.accountStatus === 'formula_forbidden') {
        errors.push({
          code: 'formula_cell_forbidden',
          sourceChannel: 'bank',
          materialCode: matCode,
          sheetName: sheet.name,
          rowIndex: acct.formulaRowIndex || rowIndex,
          detail: '银行账户前导行含禁止的公式单元格',
        });
      } else if (acct.accountStatus === 'conflict') {
        reviewHints.push({
          kind: 'account_identity_conflict',
          reason: acct.accountEvidence,
          sourceChannel: 'bank',
          materialCode: matCode,
          sheetName: sheet.name,
          rowIndex,
        });
      }
    };
    recordSectionAcctHint(activeAcct, activeHeader.headerRowIndex);

    matchedSheets.push({
      sheetName: sheet.name,
      platform: 'bank',
      variant: activeHeader.variant,
      headerRowIndex: activeHeader.headerRowIndex,
      accountStatus: activeAcct.accountStatus,
      accountId: activeAcct.accountId,
      accountHint: activeAcct.accountHint,
      cardLast4: activeAcct.cardLast4,
      accountEvidence: activeAcct.accountEvidence,
    });

    // Partition by statement section before sorting; never reorder source rows.
    let segment = 0;
    const histories = new Map();
    let pendingSectionClues = [];
    let pendingCardLast4 = '';
    let sawNewSectionTitle = false;

    for (let i = firstHeader.headerArrayIndex + 1; i < sheet.rows.length; i += 1) {
      const r = sheet.rows[i];
      const metaCls = classifyBankNonDataMetaRow(r);
      if (metaCls.kind === 'empty') continue;

      if (metaCls.kind === 'separator') {
        ignoredMetaRows.push({ kind: 'separator', sheetName: sheet.name, rowIndex: r.rowIndex });
        continue;
      }

      const nextHeader = detectBankHeaderOnRow(r);
      if (nextHeader) {
        ignoredMetaRows.push({ kind: 'repeated_header', sheetName: sheet.name, rowIndex: r.rowIndex, platform: 'bank' });
        activeHeader = nextHeader;
        if (pendingSectionClues.length > 0 || sawNewSectionTitle) {
          activeAcct = resolveBankAccountIdentity(pendingSectionClues, pendingCardLast4);
          recordSectionAcctHint(activeAcct, r.rowIndex);
          pendingSectionClues = [];
          pendingCardLast4 = '';
          sawNewSectionTitle = false;
          segment++;
        }
        continue;
      }

      if (metaCls.kind === 'section_preamble' || metaCls.kind === 'footer_or_meta') {
        const ex = extractBankPreambleClues(r);
        if (ex.isTitle) sawNewSectionTitle = true;
        if (ex.clues.length > 0) pendingSectionClues.push(...ex.clues);
        if (ex.cardLast4) pendingCardLast4 = ex.cardLast4;
        ignoredMetaRows.push({ kind: metaCls.kind, sheetName: sheet.name, rowIndex: r.rowIndex });
        continue;
      }

      if (sawNewSectionTitle || pendingSectionClues.length > 0) {
        activeAcct = resolveBankAccountIdentity(pendingSectionClues, pendingCardLast4);
        recordSectionAcctHint(activeAcct, r.rowIndex);
        pendingSectionClues = [];
        pendingCardLast4 = '';
        sawNewSectionTitle = false;
        segment++;
      }

      totalDataRows += 1;

      const col = activeHeader.colMap;
      const cellAt = (key) => (col[key] !== undefined ? r.cells[col[key]] : null);

      if (wb.container === 'csv' && r.cells.length > activeHeader.headerColCount) {
        const hasExtraNonEmpty = r.cells.slice(activeHeader.headerColCount).some((c) => String(c?.text || '').trim() !== '');
        if (hasExtraNonEmpty) {
          errors.push({
            code: 'csv_column_count_mismatch',
            sourceChannel: 'bank',
            materialCode: matCode,
            sheetName: sheet.name,
            rowIndex: r.rowIndex,
            detail: `银行 CSV 列数超出表头 (${r.cells.length} > ${activeHeader.headerColCount})`,
          });
          continue;
        }
      }

      const txTimeCell = cellAt('txTime');
      const postingCell = cellAt('postingDate');
      const debitCell = cellAt('debitAmount');
      const creditCell = cellAt('creditAmount');
      const amountCell = cellAt('amount');
      const dirCell = cellAt('direction');
      const balanceCell = cellAt('balance');
      const currencyCell = cellAt('currency');
      const statusCell = cellAt('status');
      const txTypeCell = cellAt('txType');
      const summaryCell = cellAt('summary');
      const merchantCell = cellAt('merchant');
      const rawTxIdCell = cellAt('rawTxId');
      const clearingRefCell = cellAt('clearingRef');
      const mchOrderCell = cellAt('merchantOrderId');
      const parentCell = cellAt('parentTxId');
      const cardNoCell = cellAt('cardNo');
      const noteCell = cellAt('note');

      const criticalCells = [
        txTimeCell, postingCell, debitCell, creditCell, amountCell, dirCell,
        balanceCell, currencyCell, statusCell, txTypeCell, summaryCell, merchantCell,
        rawTxIdCell, clearingRefCell, mchOrderCell, parentCell, cardNoCell,
      ].filter(Boolean);
      const idCells = [rawTxIdCell, clearingRefCell, mchOrderCell, parentCell].filter(Boolean);

      if (criticalCells.some((c) => c.hasFormula) || idCells.some((c) => isFormulaLikeIdCell(c))) {
        errors.push({
          code: 'formula_cell_forbidden',
          sourceChannel: 'bank',
          materialCode: matCode,
          sheetName: sheet.name,
          rowIndex: r.rowIndex,
          detail: '银行流水关键财务/身份/余额列含禁止的公式单元格或公式引用',
        });
        continue;
      }

      if (criticalCells.some((c) => String(c.text || '').includes('\uFFFD'))) {
        errors.push({
          code: 'garbled_row_encoding',
          sourceChannel: 'bank',
          materialCode: matCode,
          sheetName: sheet.name,
          rowIndex: r.rowIndex,
          detail: '银行流水关键列含乱码替换符 U+FFFD',
        });
        continue;
      }

      // 严格区分交易时间与记账日期
      const parsedTxTime = parseExactTimestamp(txTimeCell);
      const parsedPostDate = parseExactTimestamp(postingCell);
      let occurredAt = '';
      let timePrecision = 'exact_tx_time';
      const postingDate = parsedPostDate.dateOnly || '';

      if (parsedTxTime.iso && parsedTxTime.hasClock) {
        occurredAt = parsedTxTime.iso;
        timePrecision = 'exact_tx_time';
      } else if (parsedPostDate.iso) {
        occurredAt = parsedPostDate.iso;
        timePrecision = parsedPostDate.hasClock ? 'exact_tx_time' : 'posting_date_only';
      } else if (parsedTxTime.iso) {
        occurredAt = parsedTxTime.iso;
        timePrecision = 'posting_date_only';
      } else {
        errors.push({
          code: 'occurred_at_invalid',
          sourceChannel: 'bank',
          materialCode: matCode,
          sheetName: sheet.name,
          rowIndex: r.rowIndex,
          detail: '银行流水缺少有效的交易时间或记账日期',
        });
        continue;
      }

      // 金额与方向解析（Layout A 双列 vs Layout B 单列+方向/符号）
      let flowDir = '';
      let amountMinor = 0;
      let currency = 'CNY';

      if (activeHeader.variant === 'bank_dual_column_v1') {
        const hasDebit = debitCell && !isPlaceholderEmpty(debitCell.text);
        const hasCredit = creditCell && !isPlaceholderEmpty(creditCell.text);
        let dRes = null;
        let cRes = null;
        if (hasDebit) {
          dRes = parseBankMoneyCell(debitCell.text, {
            headerText: activeHeader.rawHeaders.debitAmount || '',
            explicitCurrencyRaw: currencyCell?.text || '',
            allowNegative: false,
          });
          if (!dRes.ok) {
            errors.push({ code: dRes.code, sourceChannel: 'bank', materialCode: matCode, sheetName: sheet.name, rowIndex: r.rowIndex, detail: `借方金额解析失败: ${dRes.detail}` });
            continue;
          }
        }
        if (hasCredit) {
          cRes = parseBankMoneyCell(creditCell.text, {
            headerText: activeHeader.rawHeaders.creditAmount || '',
            explicitCurrencyRaw: currencyCell?.text || '',
            allowNegative: false,
          });
          if (!cRes.ok) {
            errors.push({ code: cRes.code, sourceChannel: 'bank', materialCode: matCode, sheetName: sheet.name, rowIndex: r.rowIndex, detail: `贷方金额解析失败: ${cRes.detail}` });
            continue;
          }
        }
        const dPos = Boolean(dRes && dRes.absMinor > 0);
        const cPos = Boolean(cRes && cRes.absMinor > 0);
        if (dPos && cPos) {
          errors.push({
            code: 'amount_direction_conflict',
            sourceChannel: 'bank',
            materialCode: matCode,
            sheetName: sheet.name,
            rowIndex: r.rowIndex,
            detail: '同一银行流水行的借方与贷方发生额同时为正，方向冲突',
          });
          continue;
        }
        if (!dPos && !cPos) {
          errors.push({
            code: 'amount_empty',
            sourceChannel: 'bank',
            materialCode: matCode,
            sheetName: sheet.name,
            rowIndex: r.rowIndex,
            detail: '银行流水借方与贷方发生额均为空或 0',
          });
          continue;
        }
        if (dPos) {
          flowDir = 'debit';
          amountMinor = dRes.absMinor;
          currency = dRes.currency;
        } else {
          flowDir = 'credit';
          amountMinor = cRes.absMinor;
          currency = cRes.currency;
        }
      } else {
        const aRes = parseBankMoneyCell(amountCell?.text, {
          headerText: activeHeader.rawHeaders.amount || '',
          explicitCurrencyRaw: currencyCell?.text || '',
          allowNegative: true,
        });
        if (!aRes.ok) {
          errors.push({ code: aRes.code, sourceChannel: 'bank', materialCode: matCode, sheetName: sheet.name, rowIndex: r.rowIndex, detail: `银行发生额解析失败: ${aRes.detail}` });
          continue;
        }
        if (aRes.absMinor === 0) {
          errors.push({ code: 'amount_zero_not_allowed', sourceChannel: 'bank', materialCode: matCode, sheetName: sheet.name, rowIndex: r.rowIndex, detail: '银行流水发生额不能为 0' });
          continue;
        }
        const dirText = cleanText(dirCell?.text, 30);
        let dirFromCol = '';
        if (/^(?:借|借方|支出|出|D|DR|DEBIT)$/i.test(dirText)) dirFromCol = 'debit';
        else if (/^(?:贷|贷方|收入|入|C|CR|CREDIT)$/i.test(dirText)) dirFromCol = 'credit';
        else if (dirText && !isPlaceholderEmpty(dirText)) {
          errors.push({ code: 'direction_unknown', sourceChannel: 'bank', materialCode: matCode, sheetName: sheet.name, rowIndex: r.rowIndex, detail: `未知借贷标志: ${dirText}` });
          continue;
        }

        const dirFromSign = aRes.explicitSign === '-' ? 'debit' : (aRes.explicitSign === '+' ? 'credit' : '');
        if (dirFromCol && dirFromSign && dirFromCol !== dirFromSign) {
          errors.push({
            code: 'direction_amount_sign_conflict',
            sourceChannel: 'bank',
            materialCode: matCode,
            sheetName: sheet.name,
            rowIndex: r.rowIndex,
            detail: `借贷标志(${dirText})与金额符号(${aRes.explicitSign})冲突`,
          });
          continue;
        }
        flowDir = dirFromCol || dirFromSign;
        if (!flowDir) {
          errors.push({
            code: 'direction_missing',
            sourceChannel: 'bank',
            materialCode: matCode,
            sheetName: sheet.name,
            rowIndex: r.rowIndex,
            detail: '单列金额既无明确正负号也无借贷标志，无法确定收支方向',
          });
          continue;
        }
        amountMinor = aRes.absMinor;
        currency = aRes.currency;
      }

      // 余额列解析与连续性检查
      let rowBalanceMinor = null;
      if (balanceCell && !isPlaceholderEmpty(balanceCell.text)) {
        const balRes = parseBankMoneyCell(balanceCell.text, {
          headerText: activeHeader.rawHeaders.balance || '',
          explicitCurrencyRaw: currencyCell?.text || '',
          allowNegative: true,
        });
        if (!balRes.ok) {
          errors.push({ code: `balance_${balRes.code}`, sourceChannel: 'bank', materialCode: matCode, sheetName: sheet.name, rowIndex: r.rowIndex, detail: `余额列解析失败: ${balRes.detail}` });
          continue;
        }
        if (balRes.currency !== currency) {
          errors.push({ code: 'currency_conflict', sourceChannel: 'bank', materialCode: matCode, sheetName: sheet.name, rowIndex: r.rowIndex, detail: `余额币种(${balRes.currency})与交易币种(${currency})冲突` });
          continue;
        }
        rowBalanceMinor = balRes.signedMinor;
      }

      const statusText = cleanText(statusCell?.text, 60);
      const txTypeText = cleanText(txTypeCell?.text, 80);
      const summaryText = cleanText(summaryCell?.text, 120);
      const merchantText = cleanText(merchantCell?.text, 120);
      const noteText = cleanText(noteCell?.text, 200);
      const rowCardLast4 = extractCardLast4FromStr(cardNoCell?.text) || activeAcct.cardLast4;

      const rawTxIdClean = cleanIdValue(rawTxIdCell?.text);
      const clearingRefClean = cleanIdValue(clearingRefCell?.text);
      const mchOrderClean = cleanIdValue(mchOrderCell?.text);
      const parentClean = cleanIdValue(parentCell?.text);

      if (!BANK_FAILED_STATUS_RE.test(statusText) && !BANK_IN_PROGRESS_RE.test(statusText)) {
        const key = JSON.stringify([segment,activeAcct.accountId,currency]);
        if (!histories.has(key)) histories.set(key, []);
        histories.get(key).push({ time: Date.parse(occurredAt), day: parsedTxTime.dateOnly || postingDate, currency, rowIndex: r.rowIndex,
          exact: timePrecision === 'exact_tx_time' && BANK_SETTLED_STATUS_RE.test(statusText),
          balance: rowBalanceMinor, delta: flowDir === 'credit' ? amountMinor : -amountMinor });
      }

      const cls = classifyBankRow({
        flowDir,
        statusRaw: statusText,
        txTypeRaw: txTypeText,
        summaryRaw: summaryText,
        merchantRaw: merchantText,
        noteRaw: noteText,
      });

      if (cls.disposition === 'excluded') {
        excludedRows.push({
          sourceChannel: 'bank',
          accountStatus: activeAcct.accountStatus,
          accountId: activeAcct.accountId,
          rawTxId: rawTxIdClean,
          currency,
          amountMinor,
          occurredAt,
          postingDate,
          timePrecision,
          merchant: merchantText || summaryText || txTypeText,
          status: statusText,
          reason: cls.reason,
          materialId,
          materialCode: matCode,
          materialSha256,
          sheetName: sheet.name,
          rowIndex: r.rowIndex,
        });
        continue;
      }

      if (cls.disposition === 'pending') {
        reviewRows.push({
          kind: cls.reviewKind,
          reason: cls.reason,
          sourceChannel: 'bank',
          accountStatus: activeAcct.accountStatus,
          accountId: activeAcct.accountId,
          rawTxId: rawTxIdClean,
          currency,
          amountMinor,
          occurredAt,
          postingDate,
          timePrecision,
          merchant: merchantText || summaryText || txTypeText,
          materialCode: matCode,
          sheetName: sheet.name,
          rowIndex: r.rowIndex,
        });
        continue;
      }

      // S3 关键身份与关联字段精度保护
      const txIdLost = isPrecisionLostId(rawTxIdCell, rawTxIdClean);
      const clearingLost = isPrecisionLostId(clearingRefCell, clearingRefClean);
      const mchLost = isPrecisionLostId(mchOrderCell, mchOrderClean);
      const parentLost = isPrecisionLostId(parentCell, parentClean);

      if (txIdLost) {
        reviewHints.push({
          kind: 'tx_id_precision_lost',
          reason: 'numeric_bank_tx_id_precision_lost',
          field: 'rawTxId',
          sourceChannel: 'bank',
          currency,
          amountMinor,
          rawValue: String(rawTxIdCell?.rawValue || rawTxIdClean).slice(0, 64),
          materialCode: matCode,
          sheetName: sheet.name,
          rowIndex: r.rowIndex,
        });
      }
      if (clearingLost) {
        reviewHints.push({
          kind: 'tx_id_precision_lost',
          reason: 'numeric_bank_clearing_ref_precision_lost',
          field: 'externalRefId',
          sourceChannel: 'bank',
          currency,
          amountMinor,
          rawValue: String(clearingRefCell?.rawValue || clearingRefClean).slice(0, 64),
          materialCode: matCode,
          sheetName: sheet.name,
          rowIndex: r.rowIndex,
        });
      }
      if (mchLost) {
        reviewHints.push({
          kind: 'tx_id_precision_lost',
          reason: 'numeric_merchant_order_id_precision_lost',
          field: 'merchantOrderId',
          sourceChannel: 'bank',
          currency,
          amountMinor,
          rawValue: String(mchOrderCell?.rawValue || mchOrderClean).slice(0, 64),
          materialCode: matCode,
          sheetName: sheet.name,
          rowIndex: r.rowIndex,
        });
      }
      if (parentLost) {
        reviewHints.push({
          kind: 'tx_id_precision_lost',
          reason: 'numeric_parent_tx_id_precision_lost',
          field: 'parentTxId',
          sourceChannel: 'bank',
          currency,
          amountMinor,
          rawValue: String(parentCell?.rawValue || parentClean).slice(0, 64),
          materialCode: matCode,
          sheetName: sheet.name,
          rowIndex: r.rowIndex,
        });
      }

      const safeRawTxId = txIdLost ? '' : rawTxIdClean;
      const safeMchOrderId = mchLost ? '' : mchOrderClean;
      const safeParentTxId = parentLost ? '' : parentClean;
      // 记账日期行严禁将 externalRefId 直接送入强时间窗自动合并，保留待核线索
      let safeExternalRefId = clearingLost ? '' : clearingRefClean;
      if (timePrecision === 'posting_date_only' && safeExternalRefId) {
        reviewHints.push({
          kind: 'cross_platform_posting_date_needs_review',
          reason: 'bank_posting_date_only_cannot_auto_merge',
          sourceChannel: 'bank',
          currency,
          amountMinor,
          rawValue: safeExternalRefId.slice(0, 64),
          materialCode: matCode,
          sheetName: sheet.name,
          rowIndex: r.rowIndex,
        });
        safeExternalRefId = '';
      }

      validSourceRowCount += 1;

      const rec = {
        sourceChannel: 'bank',
        accountStatus: activeAcct.accountStatus,
        accountId: activeAcct.accountId,
        accountHint: activeAcct.accountHint,
        accountEvidence: activeAcct.accountEvidence,
        accountScope: activeAcct.accountStatus === 'known' ? 'personal' : 'unknown_unverified',
        cardLast4: rowCardLast4,
        rawTxId: safeRawTxId,
        rawTxIdOriginal: rawTxIdClean,
        merchantOrderId: safeMchOrderId,
        externalRefId: safeExternalRefId,
        externalRefIdOriginal: clearingRefClean,
        parentTxId: safeParentTxId,
        parentTxIdOriginal: parentClean,
        eventType: cls.eventType,
        currency,
        amountMinor,
        occurredAt,
        postingDate,
        timePrecision,
        rawMerchant: merchantText,
        merchant: merchantText || summaryText || txTypeText,
        category: cls.category,
        note: [
          noteText && !isPlaceholderEmpty(noteText) ? noteText : (summaryText && summaryText !== merchantText ? summaryText : ''),
          timePrecision === 'posting_date_only' ? `仅记账日期:${postingDate}` : (postingDate && !occurredAt.startsWith(postingDate) ? `记账日期:${postingDate}` : ''),
        ].filter(Boolean).join(' | '),
        originalStatus: statusText,
        originalRefundStatus: '',
        declaredRefundColMinor: 0,
        declaredRefundColConflict: false,
        txIdPrecisionLost: txIdLost,
        mchIdPrecisionLost: mchLost,
        parentTxIdPrecisionLost: parentLost,
        bankOrderIdPrecisionLost: clearingLost,
        materialId,
        materialCode: matCode,
        materialSha256,
        sheetName: sheet.name,
        rowIndex: r.rowIndex,
      };
      rows.push(rec);

      if (rowBalanceMinor !== null && activeAcct.accountStatus === 'known') {
        balanceSnapshots.push({
          sourceChannel: 'bank',
          accountStatus: activeAcct.accountStatus,
          accountId: activeAcct.accountId,
          accountScope: 'personal',
          eventType: 'balance_snapshot',
          currency,
          amountMinor: rowBalanceMinor,
          occurredAt,
          postingDate,
          timePrecision,
          merchant: '银行账户余额快照',
          category: 'balance_snapshot',
          note: postingDate ? `记账日期:${postingDate}` : '',
          materialId,
          materialCode: matCode,
          materialSha256,
          sheetName: sheet.name,
          rowIndex: r.rowIndex,
        });
      }
    }
    for (const history of histories.values()) {
      history.sort((a,b) => a.time-b.time);
      const uncertain = new Set(history.filter((x,i) => !x.exact || x.time === history[i-1]?.time).map(x=>x.time));
      const unclearDays = new Set(history.filter(x=>!x.exact).map(x=>x.day));
      // If ordering is ambiguous, two or more impossible predecessors
      // prove a gap even without assigning an order within the day.
      for (const day of unclearDays) {
        const list = history.filter(x=>x.day===day);
        if (list.some(x=>x.balance==null)) continue;
        const balances = new Set(list.map(x=>x.balance));
        const roots = list.filter(x=>!balances.has(x.balance-x.delta));
        if (roots.length>1) for(const x of roots) reviewHints.push({
          kind:'balance_continuity_break',reason:'multiple_disconnected_balances',
          sourceChannel:'bank',currency:x.currency,materialCode:matCode,sheetName:sheet.name,rowIndex:x.rowIndex});
      }
      let prev = null;
      for (const x of history) {
        if (!Number.isFinite(x.time) || uncertain.has(x.time) || unclearDays.has(x.day) || x.balance == null) {
          prev = null;
          continue;
        }
        const expected = prev && prev.balance + x.delta;
        if (prev && expected !== x.balance) reviewHints.push({
          kind:'balance_continuity_break', reason:'bank_running_balance_discontinuity',
          sourceChannel:'bank', currency:x.currency, expectedBalanceMinor:expected,
          actualBalanceMinor:x.balance, diffMinor:x.balance-expected,
          materialCode:matCode, sheetName:sheet.name, rowIndex:x.rowIndex,
        });
        prev=x;
      }
    }
  }

  if (!matchedSheets.length) {
    throw makeErr('unrecognized_statement_format', '未识别到受支持的银行流水表头（候选格式）');
  }

  return {
    parserVersion: BANK_PARSER_VERSION,
    formatStatus: 'candidate_unverified_real_export',
    platform: 'bank',
    container: wb.container,
    encoding: wb.encoding,
    date1904: wb.date1904,
    materialId,
    materialCode: matCode,
    materialSha256,
    matchedSheets,
    skippedSheets,
    ignoredMetaRows,
    rows,
    balanceSnapshots,
    excludedRows,
    reviewRows,
    errors,
    reviewHints,
    summary: {
      platform: 'bank',
      container: wb.container,
      encoding: wb.encoding,
      matchedSheetCount: matchedSheets.length,
      totalRawNonEmptyRows,
      preambleRowCount,
      headerRowCount,
      ignoredMetaRowCount: ignoredMetaRows.length,
      totalDataRows,
      validSourceRowCount,
      rowCount: rows.length,
      balanceSnapshotCount: balanceSnapshots.length,
      excludedCount: excludedRows.length,
      reviewCount: reviewRows.length,
      errorCount: errors.length,
      reviewHintCount: reviewHints.length,
    },
  };
}
