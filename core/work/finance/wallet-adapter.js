/**
 * Phase 2B-2A 微信支付 / 支付宝 CSV & XLSX 原始账单候选格式适配器（wallet-parser-v3）
 *
 * 设计约束：
 * - 独立模块，不替换 createSyntheticLedgerProcessor，不在正式工厂自动启用。
 * - 所有平台格式均为基于公开常见导出结构的候选格式（candidate_unverified_real_export），
 *   严禁宣称已完成真实私人账单兼容验收。
 * - 复用 money.js 与 ledger-kernel-v2，保持 2A/2B-1 的 parseMaterial / computeResult 契约。
 * - 规则版本组合为 wallet-parser-v3+ledger-kernel-v2，跨版本缓存绝不误用。
 * - R2：绝不因中间分隔线或页尾行永久停止扫描；保留后续明细与分段新表头校验，逐行全量可追溯。
 * - R3：微信昵称、脱敏/掩码标识、占位符仅作弱提示，绝不当作强账户身份用于跨文件去重或冲减退款。
 * - R4：不同商户共用相同商户单号绝不自动冲减；可靠父单或编号前缀与商户/商户单号/时间矛盾时均转待核。
 * - R5：显式读取并校验支付宝旧版「成功退款（元）」列（含金额、币种、负值、超额与公式拦截），
 *       与独立退款流水统一核对，防重复冲减且不静默丢失。
 * - S1/S3：对全部关键身份与关联字段（rawTxId/merchantOrderId/parentTxId/bankOrderId）统一执行数值精度、
 *          科学计数法与公式拦截；高风险数值父订单号绝不用于强关联也不回退弱线索自动冲减；
 *          computeResult 接受 allowedPlatforms 兜底拦截越范围平台交易。
 */
import crypto from 'node:crypto';
import {
  normalizeCurrency,
  parseMinorUnitsStrict,
  formatMinorUnits,
} from './money.js';
import {
  LEDGER_RULE_VERSION,
  reconcileLedgerEvents,
} from './ledger-kernel.js';
import { readTabularBuffer } from './tabular-reader.js';

export const WALLET_PARSER_VERSION = 'wallet-parser-v3';
export const WALLET_RULE_VERSION = `${WALLET_PARSER_VERSION}+${LEDGER_RULE_VERSION}`;

export const WALLET_CANDIDATE_FORMATS = Object.freeze({
  wechat: Object.freeze({
    id: 'wechat_pay_v1_candidate',
    platform: 'wechat',
    containers: ['csv', 'xlsx'],
    status: 'candidate_unverified_real_export',
    basis: '公开社区与常见个人微信支付账单导出结构（含说明前导行、微信号/微信昵称元数据、分隔线及 11+ 列明细表头；仅未脱敏微信号/微信账号视为强账户身份，昵称与掩码仅作弱提示）；未经真实私人导出文件实测验证。',
    requiredColumns: ['交易时间', '金额(元)|金额', '收/支'],
    optionalColumns: ['交易类型', '交易对方', '商品', '支付方式', '当前状态', '交易单号', '商户单号', '备注', '原交易单号', '银行流水号', '币种'],
  }),
  alipay: Object.freeze({
    id: 'alipay_v1_candidate',
    platform: 'alipay',
    containers: ['csv', 'xlsx'],
    status: 'candidate_unverified_real_export',
    basis: '公开社区与常见支付宝 App 账单导出（Variant A）及网页版交易记录（Variant B，含服务费（元）与成功退款（元）列、常见 GBK/GB18030 编码、前导账号行、尾注汇总行与尾部制表符）；未经真实私人导出文件实测验证。',
    variants: {
      app_v1: ['交易时间', '交易分类', '交易对方', '对方账号', '商品说明', '收/支', '金额', '收/付款方式', '交易状态', '交易订单号', '商家订单号', '备注'],
      web_legacy_v1: ['交易号', '商家订单号', '交易创建时间', '付款时间', '最近修改时间', '交易来源地', '类型', '交易对方', '商品名称', '金额（元）', '收/支', '交易状态', '服务费（元）', '成功退款（元）', '备注', '资金状态'],
    },
  }),
});

const UNKNOWN_SLOT_PREFIX = '__unknown_acct_slot__:';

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

const GENERIC_MERCHANT_RE = /^(?:未知|商户|商家|个人|用户|默认|无|暂无|匿名|unknown|merchant|default|none|n\/a|[-/]+)$/i;

function normalizeMerchantName(raw) {
  const s = String(raw ?? '').replace(/\s+/g, ' ').trim();
  if (!s || GENERIC_MERCHANT_RE.test(s)) return '';
  return s.toLowerCase();
}

function isWeakOrMaskedAccountValue(raw) {
  const s = String(raw ?? '').trim();
  if (!s || s.length < 3) return true;
  if (/[*•●×]/.test(s)) return true;
  if (/·{2,}|[xX]{3,}|#{3,}/.test(s)) return true;
  if (/^(?:未知|匿名|默认|无|暂无|脱敏|隐藏|已隐藏|用户|本人|个人|账户|账号|null|none|n\/a|unknown|default|anonymous|redacted|masked|[-/]+)$/i.test(s)) {
    return true;
  }
  return false;
}

function isPrecisionLostTxId(cell, cleanedId) {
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
  const raw = String(cell.text ?? '').trim();
  return raw.startsWith('=');
}

/**
 * CSV 单元格安全转义：
 * - 文本单元格若以 = / + / - / @ / \t / \r 开头，前加单引号 ' 防电子表格公式注入；
 * - 数值列（numeric: true）且为合法十进制整数/小数时保留正常负金额语义（如 -500、-12.34）。
 */
export function csvCellSafe(value, { numeric = false } = {}) {
  let s = String(value ?? '');
  if (numeric && /^-?\d+(?:\.\d+)?$/.test(s.trim())) {
    s = s.trim();
  } else if (/^[\t\r]*[=+\-@]/.test(s) || /^[\t\r]/.test(s)) {
    s = `'${s}`;
  }
  if (/[",\r\n]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

// ---------------- 平台前导元数据、表头与分隔/页尾识别 ----------------

const HEADER_ALIASES = Object.freeze({
  wechat: {
    occurredAt: ['交易时间'],
    txType: ['交易类型'],
    merchant: ['交易对方'],
    goods: ['商品', '商品名称', '商品说明'],
    direction: ['收/支', '收支'],
    amount: ['金额(元)', '金额'],
    payMethod: ['支付方式'],
    status: ['当前状态', '交易状态'],
    rawTxId: ['交易单号'],
    merchantOrderId: ['商户单号'],
    note: ['备注'],
    parentTxId: ['原交易单号', '原订单号'],
    bankOrderId: ['银行流水号', '银行订单号', '清算编号'],
    currency: ['币种'],
  },
  alipay: {
    occurredAt: ['交易时间', '付款时间', '交易创建时间'],
    createdAt: ['交易创建时间'],
    txType: ['交易分类', '类型'],
    merchant: ['交易对方'],
    counterpartyAccount: ['对方账号'],
    goods: ['商品说明', '商品名称'],
    direction: ['收/支', '收支'],
    amount: ['金额', '金额(元)'],
    payMethod: ['收/付款方式', '支付方式'],
    status: ['交易状态', '当前状态'],
    fundStatus: ['资金状态'],
    rawTxId: ['交易订单号', '交易号'],
    merchantOrderId: ['商家订单号', '商户单号'],
    serviceFee: ['服务费(元)', '服务费'],
    refundCol: ['成功退款(元)', '退款金额(元)'],
    note: ['备注'],
    parentTxId: ['原交易订单号', '原交易单号', '原订单号'],
    bankOrderId: ['银行流水号', '银行订单号', '清算编号'],
    currency: ['币种'],
  },
});

function mapHeaderColumns(cells, aliasSpec) {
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

function detectHeaderOnRow(r) {
  const nonEmpty = r.cells.filter((c) => cleanHeaderCell(c.text) !== '');
  if (nonEmpty.length < 5) return null;

  const wx = mapHeaderColumns(r.cells, HEADER_ALIASES.wechat);
  const wxHasCore = wx.map.occurredAt !== undefined && wx.map.amount !== undefined && wx.map.direction !== undefined;
  const wxSignals = ['txType', 'merchant', 'goods', 'payMethod', 'status', 'rawTxId', 'merchantOrderId']
    .filter((k) => wx.map[k] !== undefined).length;
  const isWechatSpecific = wx.map.rawTxId !== undefined || wx.map.payMethod !== undefined || wx.map.status !== undefined;

  const ali = mapHeaderColumns(r.cells, HEADER_ALIASES.alipay);
  const aliHasCore = ali.map.occurredAt !== undefined && ali.map.amount !== undefined && ali.map.direction !== undefined;
  const aliSpecificCols = [
    ali.norm.includes('交易分类'),
    ali.norm.includes('对方账号'),
    ali.norm.includes('商品说明'),
    ali.norm.includes('收/付款方式'),
    ali.norm.includes('交易订单号'),
    ali.norm.includes('商家订单号'),
    ali.norm.includes('交易号'),
    ali.norm.includes('交易创建时间'),
    ali.norm.includes('资金状态'),
    ali.norm.includes('服务费(元)'),
    ali.norm.includes('成功退款(元)'),
  ].filter(Boolean).length;
  const wxSpecificCols = [
    wx.norm.includes('交易单号'),
    wx.norm.includes('商户单号'),
    wx.norm.includes('当前状态'),
    wx.norm.includes('支付方式'),
    wx.norm.includes('交易类型'),
  ].filter(Boolean).length;

  if (aliHasCore && aliSpecificCols >= 2 && aliSpecificCols >= wxSpecificCols) {
    const variant = ali.norm.includes('交易号') || ali.norm.includes('交易创建时间') ? 'web_legacy_v1' : 'app_v1';
    return {
      platform: 'alipay',
      variant,
      headerRowIndex: r.rowIndex,
      headerColCount: r.cells.length,
      colMap: ali.map,
      rawHeaders: ali.rawHeaders,
    };
  }
  if (wxHasCore && wxSignals >= 3 && isWechatSpecific) {
    return {
      platform: 'wechat',
      variant: 'wechat_pay_v1',
      headerRowIndex: r.rowIndex,
      headerColCount: r.cells.length,
      colMap: wx.map,
      rawHeaders: wx.rawHeaders,
    };
  }
  return null;
}

function detectFirstHeaderRow(rows) {
  const limit = Math.min(rows.length, 60);
  for (let i = 0; i < limit; i += 1) {
    const hit = detectHeaderOnRow(rows[i]);
    if (hit) return { ...hit, headerArrayIndex: i };
  }
  return null;
}

function extractAccountCluesFromRow(row) {
  const cells = row.cells || [];
  const joined = cells.map((c) => String(c.text || '').trim()).filter(Boolean).join(' ');
  const hasFormula = cells.some((c) => c && c.hasFormula);
  const clues = [];
  let platformHint = '';
  let isTitle = false;

  if (!joined) return { joined, clues, platformHint, isTitle, hasFormula: false };

  if (/微信支付账单明细|微信支付/.test(joined)) {
    platformHint = 'wechat';
    if (/微信支付账单明细/.test(joined)) isTitle = true;
  } else if (/支付宝交易记录|支付宝（中国）|支付宝账单/.test(joined)) {
    platformHint = 'alipay';
    if (/支付宝交易记录|支付宝账单/.test(joined)) isTitle = true;
  }

  const wxIdM = /(?:微信号|微信账号|微信ID)\s*[:：]\s*\[([^\]]+)\]|(?:微信号|微信账号|微信ID)\s*[:：]\s*([^\s,;，；]+)/i.exec(joined);
  if (wxIdM) {
    const val = (wxIdM[1] || wxIdM[2] || '').trim();
    if (val && !isPlaceholderEmpty(val)) {
      clues.push({ kind: 'id', platform: 'wechat', value: val, rowIndex: row.rowIndex, hasFormula });
    }
  }
  const wxNickM = /微信昵称\s*[:：]\s*\[([^\]]+)\]|微信昵称\s*[:：]\s*([^\s,;，；]+)/.exec(joined);
  if (wxNickM) {
    const val = (wxNickM[1] || wxNickM[2] || '').trim();
    if (val && !isPlaceholderEmpty(val)) {
      clues.push({ kind: 'nick', platform: 'wechat', value: val, rowIndex: row.rowIndex, hasFormula });
    }
  }
  const aliAcctM = /(?:支付宝账户|支付宝账号|账户名|账号)\s*[:：]\s*\[([^\]]+)\]|(?:支付宝账户|支付宝账号|账户名|账号)\s*[:：]\s*([^\s,;，；]+)/.exec(joined);
  if (aliAcctM) {
    const val = (aliAcctM[1] || aliAcctM[2] || '').trim();
    if (val && !isPlaceholderEmpty(val)) {
      clues.push({ kind: 'acct', platform: 'alipay', value: val, rowIndex: row.rowIndex, hasFormula });
    }
  }
  const nameM = /姓名\s*[:：]\s*\[([^\]]+)\]|姓名\s*[:：]\s*([^\s,;，；]+)/.exec(joined);
  if (nameM) {
    const val = (nameM[1] || nameM[2] || '').trim();
    if (val && !isPlaceholderEmpty(val)) {
      clues.push({ kind: 'nick', platform: platformHint || 'alipay', value: val, rowIndex: row.rowIndex, hasFormula });
    }
  }

  return { joined, clues, platformHint, isTitle, hasFormula: hasFormula && clues.length > 0 };
}

function resolveAccountIdentity(clues, detectedPlatform) {
  const relevant = clues.filter((c) => !detectedPlatform || !c.platform || c.platform === detectedPlatform);
  const formulaClues = relevant.filter((c) => c.hasFormula);
  if (formulaClues.length > 0) {
    return {
      accountStatus: 'formula_forbidden',
      accountId: '',
      accountHint: '',
      accountEvidence: 'formula_in_account_preamble',
      formulaRowIndex: formulaClues[0].rowIndex,
    };
  }

  const strongSet = new Set();
  const weakList = [];
  for (const c of relevant) {
    if ((c.kind === 'id' || c.kind === 'acct') && !isWeakOrMaskedAccountValue(c.value)) {
      strongSet.add(c.value);
    } else {
      weakList.push(c);
    }
  }

  const hint = weakList.length ? weakList.map((w) => `${w.kind}:${w.value}`).join(';') : '';
  if (strongSet.size > 1) {
    return {
      accountStatus: 'conflict',
      accountId: '',
      accountHint: hint,
      accountEvidence: 'conflicting_strong_accounts',
    };
  }
  if (strongSet.size === 1) {
    const [val] = [...strongSet];
    return {
      accountStatus: 'known',
      accountId: `${detectedPlatform}:acct:${val}`,
      accountHint: hint,
      accountEvidence: 'strong_preamble_account_id',
    };
  }
  if (weakList.length > 0) {
    return {
      accountStatus: 'weak',
      accountId: '',
      accountHint: hint,
      accountEvidence: weakList.some((w) => w.kind === 'nick') ? 'weak_nickname_only' : 'weak_masked_or_placeholder_account',
    };
  }
  return {
    accountStatus: 'unknown',
    accountId: '',
    accountHint: '',
    accountEvidence: 'none',
  };
}

function classifyNonDataMetaRow(row) {
  const nonEmpty = row.cells.map((c) => String(c.text || '').trim()).filter(Boolean);
  if (!nonEmpty.length) return { kind: 'empty' };
  const first = nonEmpty[0];
  // 1. 纯装饰分隔线（如 ----------、======、----微信支付账单明细列表----）
  if (nonEmpty.length === 1 && (/^[-=─━_*]{5,}$/.test(first) || /^-{4,}.*-{4,}$/.test(first))) {
    return { kind: 'separator' };
  }
  // 2. 若首列已是合法日期时间且列数 >= 5，直接视为交易明细行（绝不当页尾）
  if (nonEmpty.length >= 5 && parseWalletTimestamp(row.cells[0])) {
    return { kind: 'data' };
  }
  // 3. 明确页尾汇总 / 导出说明 / 分段前导元数据行（仅限 1~2 个非空单元格）
  if (nonEmpty.length <= 2) {
    if (/^(?:共\s*\d+\s*笔|已收入[:：]|已支出[:：]|中性交易[:：]|导出时间[:：]|导出类型[:：]|起始时间[:：]|起始日期[:：]|终止时间[:：]|终止日期[:：]|特别提示[:：]|注[:：]|汇总[:：]|合计[:：]|总计[:：]|账单说明[:：]|电子客户回单)/.test(first)) {
      return { kind: 'footer_or_meta' };
    }
    if (/^(?:微信支付账单明细|支付宝交易记录|支付宝（中国）|微信号[:：]|微信账号[:：]|微信ID[:：]|微信昵称[:：]|支付宝账户[:：]|支付宝账号[:：]|账户名[:：]|账号[:：]|姓名[:：])/i.test(first)) {
      return { kind: 'section_preamble' };
    }
  }
  return { kind: 'data' };
}

// ---------------- 金额、币种、时间、卡号与状态分类 ----------------

function parseWalletTimestamp(cell) {
  if (!cell) return '';
  if (cell.dateText) return `${cell.dateText.replace(' ', 'T')}+08:00`;
  const s = String(cell.text || '').replace(/\uFEFF/g, '').trim();
  if (!s) return '';
  const m = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[T\s](\d{1,2}):(\d{1,2})(?::(\d{1,2})(?:\.(\d{1,3}))?)?)?(Z|[+-]\d{2}:?\d{2})?$/.exec(s);
  if (!m) return '';
  const yyyy = m[1];
  const mm = m[2].padStart(2, '0');
  const dd = m[3].padStart(2, '0');
  const hh = (m[4] || '00').padStart(2, '0');
  const mi = (m[5] || '00').padStart(2, '0');
  const ss = (m[6] || '00').padStart(2, '0');
  const tz = m[8] || '+08:00';
  const iso = `${yyyy}-${mm}-${dd}T${hh}:${mi}:${ss}${tz}`;
  return Number.isFinite(Date.parse(iso)) ? iso : '';
}

function parseWalletCurrencyAndAmount(rawAmountStr, { headerText = '', explicitCurrencyRaw = '' } = {}) {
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

  let symbolCurrency = '';
  let numStr = str;
  const symMatch = /^(HK\$|US\$|CN¥|RMB|¥|￥|\$|€|£)\s*(.+)$/i.exec(str);
  if (symMatch) {
    const sym = symMatch[1].toUpperCase();
    const symMap = { '¥': 'CNY', '￥': 'CNY', 'CN¥': 'CNY', 'RMB': 'CNY', '$': 'USD', 'US$': 'USD', 'HK$': 'HKD', '€': 'EUR', '£': 'GBP' };
    symbolCurrency = symMap[sym] || '';
    numStr = symMatch[2].trim();
  }

  const declared = explicitCurrency || headerCurrency;
  if (declared && symbolCurrency && declared !== symbolCurrency) {
    return { ok: false, code: 'currency_conflict', detail: `币种冲突: 声明 ${declared} vs 符号 ${symbolCurrency}` };
  }
  const currency = explicitCurrency || symbolCurrency || headerCurrency || 'CNY';

  try {
    const amountMinor = parseMinorUnitsStrict(numStr, { currency, allowNegative: false });
    return { ok: true, currency, amountMinor };
  } catch (err) {
    return { ok: false, code: err.code || 'amount_format_invalid', detail: err.message };
  }
}

function extractCardLast4(payMethod) {
  const s = String(payMethod || '');
  const m = /[（(](\d{4})[）)]/.exec(s) || /尾号\s*(\d{4})/.exec(s);
  return m ? m[1] : '';
}

const FAILED_STATUS_RE = /^(?:支付失败|交易失败|失败|已取消|已撤销|转账失败|提现失败|充值失败|还款失败|扣款失败)$/;
const CLOSED_STATUS_RE = /^(?:交易关闭|已关闭|订单关闭)$/;
const IN_PROGRESS_STATUS_RE = /(?:处理中|等待付款|待付款|待确认|等待对方收款|退款中|进行中|冻结|等待买家付款|等待卖家发货|确认中)/;
const REFUND_STATUS_RE = /(?:已全额退款|已部分退款|已退款|部分退款|全额退款|退款成功|退款已到账|已退回)/;
const SETTLED_STATUS_RE = /^(?:支付成功|交易成功|已存入零钱|已收钱|对方已收钱|已转账|已到账|充值成功|提现已到账|提现成功|还款成功|扣款成功|已收款|对方已退还|退款成功|退款已到账|已退回银行卡|已退回零钱|确认收货|已完成|已全额退款|已部分退款|已退款(?:\([^)]*\)|（[^）]*）)?)$/;

function classifyWalletRow({ platform, directionRaw, statusRaw, txTypeRaw, goodsRaw, merchantRaw }) {
  const dir = String(directionRaw || '').trim();
  const status = String(statusRaw || '').trim();
  const txType = String(txTypeRaw || '').trim();
  const goods = String(goodsRaw || '').trim();
  const merchant = String(merchantRaw || '').trim();

  const isOut = dir === '支出';
  const isIn = dir === '收入';
  const isNeutral = !dir || dir === '/' || dir === '-' || dir === '不计收支' || dir === '其他' || dir === '中性交易';
  if (!isOut && !isIn && !isNeutral) {
    return { disposition: 'pending', reviewKind: 'direction_unknown', reason: `direction_unknown:${dir}` };
  }

  if (FAILED_STATUS_RE.test(status)) {
    return { disposition: 'excluded', reason: 'status_failed_or_cancelled' };
  }
  if (IN_PROGRESS_STATUS_RE.test(status)) {
    return { disposition: 'pending', reviewKind: 'status_in_progress', reason: `status_in_progress:${status}` };
  }
  if (CLOSED_STATUS_RE.test(status)) {
    if (isNeutral) {
      return { disposition: 'excluded', reason: 'status_closed_no_settlement' };
    }
    return { disposition: 'pending', reviewKind: 'status_closed_ambiguous', reason: `status_closed_with_direction:${dir}` };
  }
  if (!status || !SETTLED_STATUS_RE.test(status)) {
    return { disposition: 'pending', reviewKind: 'status_unknown', reason: `status_unknown:${status || 'empty'}` };
  }

  const typeOrGoodsRefund = /退款|退货/.test(txType) || /^退款[-:：\s]?/.test(goods) || /红包退回/.test(txType);
  const statusIsRefundOnly = /^(?:退款成功|退款已到账|已退回银行卡|已退回零钱)$/.test(status);
  const isRefundRow = (isIn && (typeOrGoodsRefund || REFUND_STATUS_RE.test(status)))
    || (isNeutral && (typeOrGoodsRefund || statusIsRefundOnly));

  if (isRefundRow) {
    return { disposition: 'event', eventType: 'refund', category: 'refund', originalRefundStatus: '' };
  }

  const originalRefundStatus = (isOut && REFUND_STATUS_RE.test(status)) ? status : '';

  if (/手续费|服务费/.test(txType) || /提现手续费|转账手续费/.test(goods)) {
    if (isOut) return { disposition: 'event', eventType: 'expense', category: 'fee', originalRefundStatus };
    return { disposition: 'pending', reviewKind: 'direction_ambiguous', reason: 'fee_non_outflow_direction' };
  }
  if (/信用卡还款|花呗还款|借呗还款|白条还款|还款/.test(txType)) {
    if (isOut || isNeutral) return { disposition: 'event', eventType: 'repayment', category: 'repayment', originalRefundStatus };
    return { disposition: 'pending', reviewKind: 'direction_ambiguous', reason: 'repayment_unexpected_inflow' };
  }
  if (/零钱充值|余额充值|充值/.test(txType) && !/话费|流量|游戏|会员|视频|电费|水费|燃气|校园卡|公交/.test(txType + goods + merchant)) {
    return { disposition: 'event', eventType: 'transfer_in', category: 'recharge', originalRefundStatus: '' };
  }
  if (/零钱提现|余额提现|提现/.test(txType) && !/手续费/.test(txType + goods)) {
    return { disposition: 'event', eventType: 'transfer_out', category: 'withdrawal', originalRefundStatus: '' };
  }
  if (/(?:零钱通|余额宝|理财通)转入|转入(?:零钱通|余额宝|理财通)/.test(txType + goods)) {
    return { disposition: 'event', eventType: 'transfer_out', category: 'internal_investment_transfer', originalRefundStatus: '' };
  }
  if (/(?:零钱通|余额宝|理财通)转出|转出(?:零钱通|余额宝|理财通)/.test(txType + goods)) {
    return { disposition: 'event', eventType: 'transfer_in', category: 'internal_investment_transfer', originalRefundStatus: '' };
  }
  if (/红包/.test(txType)) {
    if (isOut) return { disposition: 'event', eventType: 'expense', category: 'red_packet', originalRefundStatus };
    if (isIn) return { disposition: 'event', eventType: 'income', category: 'red_packet', originalRefundStatus: '' };
    return { disposition: 'pending', reviewKind: 'direction_ambiguous', reason: 'red_packet_neutral_direction' };
  }
  if (/转账/.test(txType)) {
    if (isOut) return { disposition: 'event', eventType: 'expense', category: 'transfer_expense', originalRefundStatus };
    if (isIn) return { disposition: 'event', eventType: 'income', category: 'transfer_income', originalRefundStatus: '' };
    return { disposition: 'pending', reviewKind: 'direction_ambiguous', reason: 'transfer_neutral_direction' };
  }

  if (isOut) {
    return { disposition: 'event', eventType: 'expense', category: txType || `${platform}_expense`, originalRefundStatus };
  }
  if (isIn) {
    return { disposition: 'event', eventType: 'income', category: txType || `${platform}_income`, originalRefundStatus: '' };
  }
  return { disposition: 'pending', reviewKind: 'direction_ambiguous', reason: `neutral_direction_unclassified:${txType || 'unknown'}` };
}

// ---------------- 主解析函数 ----------------

export function parseWalletStatement(rawBytes, { material = {}, limits = {} } = {}) {
  const wb = readTabularBuffer(rawBytes, { limits });
  const materialId = String(material.materialId || 'inline');
  const materialSha256 = String(material.contentSha256 || sha256Hex(rawBytes));
  const matCode = makeMaterialCode(materialId);

  const rows = [];
  const excludedRows = [];
  const reviewRows = [];
  const errors = [];
  const reviewHints = [];
  const ignoredMetaRows = [];
  const matchedSheets = [];
  const skippedSheets = [];
  const platformsFound = new Set();

  let totalRawNonEmptyRows = 0;
  let preambleRowCount = 0;
  let headerRowCount = 0;
  let totalDataRows = 0;
  let validSourceRowCount = 0;

  for (const sheet of wb.sheets) {
    const firstHeader = detectFirstHeaderRow(sheet.rows);
    if (!firstHeader) {
      skippedSheets.push({ sheetName: sheet.name, rowCount: sheet.rows.length, reason: 'no_wallet_header' });
      continue;
    }

    // 统计本表非空总行数，确保逐行全量可对账
    for (const r of sheet.rows) {
      if (r.cells.some((c) => String(c.text || '').trim() !== '')) totalRawNonEmptyRows += 1;
    }

    // 收集首表头之前的前导线索
    const initialClues = [];
    for (let i = 0; i < firstHeader.headerArrayIndex; i += 1) {
      const r = sheet.rows[i];
      if (!r.cells.some((c) => String(c.text || '').trim() !== '')) continue;
      preambleRowCount += 1;
      const ex = extractAccountCluesFromRow(r);
      initialClues.push(...ex.clues);
    }

    headerRowCount += 1;
    let activeHeader = firstHeader;
    let activeAcct = resolveAccountIdentity(initialClues, activeHeader.platform);
    platformsFound.add(activeHeader.platform);

    const recordSectionAccountHint = (acct, rowIndex, sectionPlatform = activeHeader.platform) => {
      if (acct.accountStatus === 'formula_forbidden') {
        errors.push({
          code: 'formula_cell_forbidden',
          sourceChannel: sectionPlatform,
          materialCode: matCode,
          sheetName: sheet.name,
          rowIndex: acct.formulaRowIndex || rowIndex,
          detail: '前导账户身份行含禁止的公式单元格',
        });
      } else if (acct.accountStatus === 'conflict') {
        reviewHints.push({
          kind: 'account_identity_conflict',
          reason: acct.accountEvidence,
          sourceChannel: sectionPlatform,
          materialCode: matCode,
          sheetName: sheet.name,
          rowIndex,
        });
      }
    };
    recordSectionAccountHint(activeAcct, activeHeader.headerRowIndex, activeHeader.platform);

    matchedSheets.push({
      sheetName: sheet.name,
      platform: activeHeader.platform,
      variant: activeHeader.variant,
      headerRowIndex: activeHeader.headerRowIndex,
      accountStatus: activeAcct.accountStatus,
      accountId: activeAcct.accountId,
      accountHint: activeAcct.accountHint,
      accountEvidence: activeAcct.accountEvidence,
    });

    // R2：绝不使用永久停止扫描的 inFooter 标志！每行逐一判定，支持中间分隔线、真页尾后新增明细、重复表头与分段重校验
    let pendingSectionClues = [];
    let sawNewSectionTitle = false;

    for (let i = firstHeader.headerArrayIndex + 1; i < sheet.rows.length; i += 1) {
      const r = sheet.rows[i];
      const metaCls = classifyNonDataMetaRow(r);
      if (metaCls.kind === 'empty') continue;

      if (metaCls.kind === 'separator') {
        ignoredMetaRows.push({ kind: 'separator', sheetName: sheet.name, rowIndex: r.rowIndex });
        continue;
      }

      // 检查是否为重复表头或新分段表头
      const nextHeader = detectHeaderOnRow(r);
      if (nextHeader) {
        ignoredMetaRows.push({ kind: 'repeated_header', sheetName: sheet.name, rowIndex: r.rowIndex, platform: nextHeader.platform });
        const platformChanged = nextHeader.platform !== activeHeader.platform;
        activeHeader = nextHeader;
        platformsFound.add(activeHeader.platform);
        if (pendingSectionClues.length > 0 || sawNewSectionTitle || platformChanged) {
          activeAcct = resolveAccountIdentity(pendingSectionClues, activeHeader.platform);
          recordSectionAccountHint(activeAcct, r.rowIndex);
          pendingSectionClues = [];
          sawNewSectionTitle = false;
        }
        continue;
      }

      if (metaCls.kind === 'section_preamble' || metaCls.kind === 'footer_or_meta') {
        const ex = extractAccountCluesFromRow(r);
        if (ex.isTitle) sawNewSectionTitle = true;
        if (ex.clues.length > 0) pendingSectionClues.push(...ex.clues);
        ignoredMetaRows.push({ kind: metaCls.kind, sheetName: sheet.name, rowIndex: r.rowIndex });
        continue;
      }

      // 若此前遇到了新的分段标题或账户声明但中间未重排表头，立刻按新分段线索重估账户身份，绝不盲目沿用上段强账号
      if (sawNewSectionTitle || pendingSectionClues.length > 0) {
        activeAcct = resolveAccountIdentity(pendingSectionClues, activeHeader.platform);
        recordSectionAccountHint(activeAcct, r.rowIndex);
        pendingSectionClues = [];
        sawNewSectionTitle = false;
      }

      totalDataRows += 1;

      const col = activeHeader.colMap;
      const headerColCount = activeHeader.headerColCount;
      const cellAt = (key) => (col[key] !== undefined ? r.cells[col[key]] : null);

      if (wb.container === 'csv' && r.cells.length > headerColCount) {
        const hasExtraNonEmpty = r.cells.slice(headerColCount).some((c) => String(c?.text || '').trim() !== '');
        if (hasExtraNonEmpty) {
          errors.push({
            code: 'csv_column_count_mismatch',
            sourceChannel: activeHeader.platform,
            materialCode: matCode,
            sheetName: sheet.name,
            rowIndex: r.rowIndex,
            detail: `CSV 列数超出表头 (${r.cells.length} > ${headerColCount})`,
          });
          continue;
        }
      }

      const primaryTimeCell = cellAt('occurredAt');
      const fallbackTimeCell = cellAt('createdAt');
      const hasCellTime = (c) => Boolean(c && (c.dateText || String(c.text || '').trim()));
      const timeCell = hasCellTime(primaryTimeCell) ? primaryTimeCell : (hasCellTime(fallbackTimeCell) ? fallbackTimeCell : primaryTimeCell);
      const amtCell = cellAt('amount');
      const dirCell = cellAt('direction');
      const statusCell = cellAt('status');
      const fundStatusCell = cellAt('fundStatus');
      const txIdCell = cellAt('rawTxId');
      const mchIdCell = cellAt('merchantOrderId');
      const typeCell = cellAt('txType');
      const merchantCell = cellAt('merchant');
      const goodsCell = cellAt('goods');
      const payCell = cellAt('payMethod');
      const noteCell = cellAt('note');
      const parentCell = cellAt('parentTxId');
      const bankCell = cellAt('bankOrderId');
      const currencyCell = cellAt('currency');
      const feeCell = cellAt('serviceFee');
      const refundColCell = cellAt('refundCol');

      // R5 + S3：凡参与身份、币种、金额、状态、费用、退款判定的列，严禁公式单元格；关键 ID 列同时拦截 CSV 中的 = 公式引用
      const criticalCells = [
        timeCell, amtCell, dirCell, statusCell, fundStatusCell,
        txIdCell, mchIdCell, parentCell, bankCell, currencyCell,
        feeCell, refundColCell, merchantCell, typeCell,
      ].filter(Boolean);
      const idCells = [txIdCell, mchIdCell, parentCell, bankCell].filter(Boolean);

      if (criticalCells.some((c) => c.hasFormula) || idCells.some((c) => isFormulaLikeIdCell(c))) {
        errors.push({
          code: 'formula_cell_forbidden',
          sourceChannel: activeHeader.platform,
          materialCode: matCode,
          sheetName: sheet.name,
          rowIndex: r.rowIndex,
          detail: '关键财务/身份/币种/退款判定列含禁止的公式单元格或公式引用，禁止求值并转入待核',
        });
        continue;
      }

      if (criticalCells.some((c) => String(c.text || '').includes('\uFFFD'))) {
        errors.push({
          code: 'garbled_row_encoding',
          sourceChannel: activeHeader.platform,
          materialCode: matCode,
          sheetName: sheet.name,
          rowIndex: r.rowIndex,
          detail: '关键财务列含乱码替换符 U+FFFD',
        });
        continue;
      }

      const occurredAt = parseWalletTimestamp(timeCell);
      if (!occurredAt) {
        errors.push({
          code: 'occurred_at_invalid',
          sourceChannel: activeHeader.platform,
          materialCode: matCode,
          sheetName: sheet.name,
          rowIndex: r.rowIndex,
          detail: `无法解析交易时间: ${cleanText(timeCell?.text, 40)}`,
        });
        continue;
      }

      const amtRes = parseWalletCurrencyAndAmount(amtCell?.text, {
        headerText: activeHeader.rawHeaders.amount || '',
        explicitCurrencyRaw: currencyCell?.text || '',
      });
      if (!amtRes.ok) {
        errors.push({
          code: amtRes.code,
          sourceChannel: activeHeader.platform,
          materialCode: matCode,
          sheetName: sheet.name,
          rowIndex: r.rowIndex,
          detail: amtRes.detail,
        });
        continue;
      }

      // R5：显式读取并严格校验支付宝旧版「成功退款（元）」列
      let declaredRefundColMinor = 0;
      let declaredRefundColConflict = false;
      if (refundColCell && !isPlaceholderEmpty(refundColCell.text)) {
        const refColRes = parseWalletCurrencyAndAmount(refundColCell.text, {
          headerText: activeHeader.rawHeaders.refundCol || '成功退款(元)',
          explicitCurrencyRaw: currencyCell?.text || '',
        });
        if (!refColRes.ok) {
          errors.push({
            code: refColRes.code === 'currency_conflict' ? 'currency_conflict' : `refund_column_${refColRes.code}`,
            sourceChannel: activeHeader.platform,
            materialCode: matCode,
            sheetName: sheet.name,
            rowIndex: r.rowIndex,
            detail: `成功退款列解析失败: ${refColRes.detail}`,
          });
          continue;
        }
        if (refColRes.currency !== amtRes.currency) {
          errors.push({
            code: 'currency_conflict',
            sourceChannel: activeHeader.platform,
            materialCode: matCode,
            sheetName: sheet.name,
            rowIndex: r.rowIndex,
            detail: `成功退款列币种 (${refColRes.currency}) 与主金额币种 (${amtRes.currency}) 冲突`,
          });
          continue;
        }
        if (refColRes.amountMinor > amtRes.amountMinor) {
          declaredRefundColConflict = true;
          reviewHints.push({
            kind: 'refund_column_exceeds_original',
            reason: 'legacy_refund_column_exceeds_original_amount',
            sourceChannel: activeHeader.platform,
            currency: refColRes.currency,
            amountMinor: refColRes.amountMinor,
            originalAmountMinor: amtRes.amountMinor,
            materialCode: matCode,
            sheetName: sheet.name,
            rowIndex: r.rowIndex,
          });
        } else if (refColRes.amountMinor > 0) {
          declaredRefundColMinor = refColRes.amountMinor;
        }
      }

      const merchantText = cleanText(merchantCell?.text, 120);
      const goodsText = cleanText(goodsCell?.text, 160);
      const txTypeText = cleanText(typeCell?.text, 80);
      const statusText = cleanText(statusCell?.text, 80);
      const dirText = cleanText(dirCell?.text, 40);
      const noteText = cleanText(noteCell?.text, 200);
      const payText = cleanText(payCell?.text, 80);
      const cardLast4 = extractCardLast4(payText);

      const rawTxIdClean = cleanIdValue(txIdCell?.text);
      const merchantOrderId = cleanIdValue(mchIdCell?.text);
      const parentTxId = cleanIdValue(parentCell?.text);
      const bankOrderId = cleanIdValue(bankCell?.text);

      const cls = classifyWalletRow({
        platform: activeHeader.platform,
        directionRaw: dirText,
        statusRaw: statusText,
        txTypeRaw: txTypeText,
        goodsRaw: goodsText,
        merchantRaw: merchantText,
      });

      if (cls.disposition === 'excluded') {
        excludedRows.push({
          sourceChannel: activeHeader.platform,
          accountStatus: activeAcct.accountStatus,
          accountId: activeAcct.accountId,
          rawTxId: rawTxIdClean,
          merchantOrderId,
          currency: amtRes.currency,
          amountMinor: amtRes.amountMinor,
          occurredAt,
          merchant: merchantText,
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
          sourceChannel: activeHeader.platform,
          accountStatus: activeAcct.accountStatus,
          accountId: activeAcct.accountId,
          rawTxId: rawTxIdClean,
          currency: amtRes.currency,
          amountMinor: amtRes.amountMinor,
          occurredAt,
          merchant: merchantText,
          materialCode: matCode,
          sheetName: sheet.name,
          rowIndex: r.rowIndex,
        });
        continue;
      }

      const txIdLost = isPrecisionLostTxId(txIdCell, rawTxIdClean);
      const mchIdLost = isPrecisionLostTxId(mchIdCell, merchantOrderId);
      const parentIdLost = isPrecisionLostTxId(parentCell, parentTxId);
      const bankIdLost = isPrecisionLostTxId(bankCell, bankOrderId);
      const safeRawTxId = txIdLost ? '' : rawTxIdClean;
      const safeMchOrderId = mchIdLost ? '' : merchantOrderId;
      const safeParentTxId = parentIdLost ? '' : parentTxId;
      const safeBankOrderId = bankIdLost ? '' : bankOrderId;

      if (txIdLost) {
        reviewHints.push({
          kind: 'tx_id_precision_lost',
          reason: 'numeric_tx_id_precision_lost',
          field: 'rawTxId',
          sourceChannel: activeHeader.platform,
          currency: amtRes.currency,
          amountMinor: amtRes.amountMinor,
          rawValue: String(txIdCell?.rawValue || rawTxIdClean).slice(0, 64),
          materialCode: matCode,
          sheetName: sheet.name,
          rowIndex: r.rowIndex,
        });
      }
      if (mchIdLost) {
        reviewHints.push({
          kind: 'tx_id_precision_lost',
          reason: 'numeric_merchant_order_id_precision_lost',
          field: 'merchantOrderId',
          sourceChannel: activeHeader.platform,
          currency: amtRes.currency,
          amountMinor: amtRes.amountMinor,
          rawValue: String(mchIdCell?.rawValue || merchantOrderId).slice(0, 64),
          materialCode: matCode,
          sheetName: sheet.name,
          rowIndex: r.rowIndex,
        });
      }
      if (parentIdLost) {
        reviewHints.push({
          kind: 'tx_id_precision_lost',
          reason: 'numeric_parent_tx_id_precision_lost',
          field: 'parentTxId',
          sourceChannel: activeHeader.platform,
          currency: amtRes.currency,
          amountMinor: amtRes.amountMinor,
          rawValue: String(parentCell?.rawValue || parentTxId).slice(0, 64),
          materialCode: matCode,
          sheetName: sheet.name,
          rowIndex: r.rowIndex,
        });
      }
      if (bankIdLost) {
        reviewHints.push({
          kind: 'tx_id_precision_lost',
          reason: 'numeric_bank_order_id_precision_lost',
          field: 'bankOrderId',
          sourceChannel: activeHeader.platform,
          currency: amtRes.currency,
          amountMinor: amtRes.amountMinor,
          rawValue: String(bankCell?.rawValue || bankOrderId).slice(0, 64),
          materialCode: matCode,
          sheetName: sheet.name,
          rowIndex: r.rowIndex,
        });
      }

      // 服务费列先做前置校验（若服务费坏值则整行入错，不部分漏报）
      let parsedFeeMinor = 0;
      let parsedFeeCurrency = amtRes.currency;
      if (feeCell && !isPlaceholderEmpty(feeCell.text)) {
        const feeRes = parseWalletCurrencyAndAmount(feeCell.text, {
          headerText: activeHeader.rawHeaders.serviceFee || '服务费(元)',
          explicitCurrencyRaw: currencyCell?.text || '',
        });
        if (!feeRes.ok) {
          errors.push({
            code: feeRes.code,
            sourceChannel: activeHeader.platform,
            materialCode: matCode,
            sheetName: sheet.name,
            rowIndex: r.rowIndex,
            detail: `服务费解析失败: ${feeRes.detail}`,
          });
          continue;
        }
        parsedFeeMinor = feeRes.amountMinor;
        parsedFeeCurrency = feeRes.currency;
      }

      validSourceRowCount += 1;

      const rec = {
        sourceChannel: activeHeader.platform,
        accountStatus: activeAcct.accountStatus,
        accountId: activeAcct.accountId,
        accountHint: activeAcct.accountHint,
        accountEvidence: activeAcct.accountEvidence,
        accountScope: activeAcct.accountStatus === 'known' ? 'personal' : 'unknown_unverified',
        cardLast4,
        rawTxId: safeRawTxId,
        rawTxIdOriginal: rawTxIdClean,
        merchantOrderId: safeMchOrderId,
        externalRefId: safeBankOrderId,
        bankOrderIdOriginal: bankOrderId,
        parentTxId: safeParentTxId,
        parentTxIdOriginal: parentTxId,
        eventType: cls.eventType,
        currency: amtRes.currency,
        amountMinor: amtRes.amountMinor,
        occurredAt,
        // 区分原始交易对方（严格用于 R4 商户校验）与展示商户名
        rawMerchant: merchantText,
        merchant: merchantText || goodsText || txTypeText,
        category: cls.category,
        note: noteText && !isPlaceholderEmpty(noteText) ? noteText : (goodsText && goodsText !== merchantText ? goodsText : ''),
        originalStatus: statusText,
        originalRefundStatus: cls.originalRefundStatus || '',
        declaredRefundColMinor,
        declaredRefundColConflict,
        txIdPrecisionLost: txIdLost,
        mchIdPrecisionLost: mchIdLost,
        parentTxIdPrecisionLost: parentIdLost,
        bankOrderIdPrecisionLost: bankIdLost,
        materialId,
        materialCode: matCode,
        materialSha256,
        sheetName: sheet.name,
        rowIndex: r.rowIndex,
      };
      rows.push(rec);

      if (parsedFeeMinor > 0) {
        rows.push({
          ...rec,
          rawTxId: safeRawTxId ? `${safeRawTxId}:fee` : '',
          rawTxIdOriginal: safeRawTxId ? `${safeRawTxId}:fee` : '',
          parentTxId: '',
          parentTxIdOriginal: '',
          parentTxIdPrecisionLost: false,
          eventType: 'expense',
          currency: parsedFeeCurrency,
          amountMinor: parsedFeeMinor,
          category: 'fee',
          note: '平台服务费',
          originalRefundStatus: '',
          declaredRefundColMinor: 0,
          declaredRefundColConflict: false,
        });
      }
    }
  }

  if (!matchedSheets.length) {
    throw makeErr('unrecognized_statement_format', '未识别到受支持的微信支付或支付宝账单表头（候选格式）');
  }

  const platform = platformsFound.size === 1 ? [...platformsFound][0] : 'mixed';
  return {
    parserVersion: WALLET_PARSER_VERSION,
    formatStatus: 'candidate_unverified_real_export',
    platform,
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
    excludedRows,
    reviewRows,
    errors,
    reviewHints,
    summary: {
      platform,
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
      excludedCount: excludedRows.length,
      reviewCount: reviewRows.length,
      errorCount: errors.length,
      reviewHintCount: reviewHints.length,
    },
  };
}

// ---------------- 输出 CSV 与文字摘要 ----------------

function stripUnknownAccountDisplay(acct) {
  const s = String(acct || '');
  if (!s || s.startsWith(UNKNOWN_SLOT_PREFIX)) return 'UNKNOWN';
  return s;
}

export function buildWalletOutputCsv(reconciled, { extraMetaByEventId = new Map() } = {}) {
  const header = [
    'event_id',
    'identity_kind',
    'occurred_at',
    'source_channel',
    'account_id',
    'card_last4',
    'raw_tx_id',
    'merchant_order_id',
    'bank_order_id',
    'parent_tx_id',
    'event_type',
    'direction',
    'currency',
    'amount_minor',
    'merchant',
    'category',
    'note',
    'excluded',
    'excluded_reason',
    'linked_duplicate_of',
    'source_count',
    'correction_count',
    'material_code',
    'sheet',
    'source_line',
    'review_id',
    'review_kind',
    'reason',
    'related_events',
  ];
  const lines = [header.join(',')];

  for (const r of reconciled.ledgerRows) {
    const meta = extraMetaByEventId.get(r.eventId) || {};
    const displayAcct = stripUnknownAccountDisplay(r.source.accountId);
    const matCode = meta.materialCode || makeMaterialCode(r.source.materialId);
    const rawCells = [
      csvCellSafe(r.eventId),
      csvCellSafe(r.identityKind),
      csvCellSafe(r.occurredAt),
      csvCellSafe(r.source.sourceChannel),
      csvCellSafe(displayAcct),
      csvCellSafe(r.source.cardLast4),
      csvCellSafe(r.source.rawTxId),
      csvCellSafe(meta.merchantOrderId || ''),
      csvCellSafe(r.source.externalRefId || ''),
      csvCellSafe(r.source.parentTxId || ''),
      csvCellSafe(r.eventType),
      csvCellSafe(r.direction),
      csvCellSafe(r.currency),
      csvCellSafe(r.amountMinor, { numeric: true }),
      csvCellSafe(r.merchant),
      csvCellSafe(r.category),
      csvCellSafe(r.note),
      csvCellSafe(r.excluded ? 'true' : 'false'),
      csvCellSafe(r.excludedReason),
      csvCellSafe(r.linkedDuplicateOf),
      csvCellSafe(r.sources.length, { numeric: true }),
      csvCellSafe(r.correctionHistory.length, { numeric: true }),
      csvCellSafe(matCode),
      csvCellSafe(r.source.sheetName),
      csvCellSafe(r.source.rowIndex, { numeric: true }),
      '', '', '', '',
    ];
    lines.push(rawCells.join(','));
  }

  for (const item of reconciled.pendingReviewItems) {
    const pad = Array(header.length - 7).fill('');
    const tail = [
      csvCellSafe(item.materialCode || ''),
      csvCellSafe(item.sheetName || ''),
      item.rowIndex !== undefined && item.rowIndex !== '' ? csvCellSafe(item.rowIndex, { numeric: true }) : '',
      csvCellSafe(item.reviewId || ''),
      csvCellSafe(item.kind || ''),
      csvCellSafe(item.reason || item.kind || ''),
      csvCellSafe((item.eventIds || []).join('|')),
    ];
    lines.push([...pad, ...tail].join(','));
  }

  return Buffer.from(lines.join('\n') + '\n', 'utf8');
}

export function buildWalletSummaryText(reconciled) {
  const statusLabel = reconciled.approvalStatus === 'reconciled_ready'
    ? '核对试算就绪（待核项 0 条）'
    : `试算结果（存在 ${reconciled.pendingReviewItems.length} 条待核项，非已核准终版）`;
  const parts = [`[账本核算 ${reconciled.ruleVersion}] ${statusLabel}。`];

  for (const [currency, s] of Object.entries(reconciled.currencySummaries)) {
    const balText = s.availableBalance.status === 'known'
      ? `合并可用余额 ${s.availableBalance.formatted}`
      : '合并可用余额未知（缺少完整账户余额证据）';
    parts.push(
      `${currency}：净消费 ${formatMinorUnits(s.consumptionAfterVerifiedRefundsMinor, currency)}（总消费 ${formatMinorUnits(s.consumptionGrossMinor, currency)}，已冲减退款 ${formatMinorUnits(s.refundsAppliedMinor, currency)}，待核退款 ${formatMinorUnits(s.refundPendingMinor, currency)}），收入 ${formatMinorUnits(s.incomeMinor, currency)}，净现金流 ${formatMinorUnits(s.cashflow.netCashflowMinor, currency)}，内部转账出/入 ${formatMinorUnits(s.internalTransferOutMinor, currency)}/${formatMinorUnits(s.internalTransferInMinor, currency)}；${balText}。`,
    );
  }

  if (reconciled.pendingReviewItems.length > 0) {
    const labels = {
      parse_error: '坏行',
      formula_cell_forbidden: '禁止公式单元格',
      garbled_row_encoding: '乱码坏行',
      tx_id_precision_lost: '长交易号精度丢失',
      account_identity_missing: '缺少账户归属证据',
      account_identity_weak: '账户身份证据不足（仅昵称/脱敏）',
      account_identity_conflict: '账户归属冲突',
      status_in_progress: '处理中交易',
      status_unknown: '未知交易状态',
      status_closed_ambiguous: '关闭状态方向冲突',
      direction_ambiguous: '收支方向不明',
      direction_unknown: '未知收支方向',
      currency_conflict: '币种冲突',
      refund_status_without_refund_row: '原单标退款但缺独立退款流水',
      refund_column_unverified_without_refund_row: '旧版退款列未见独立退款流水',
      refund_column_amount_conflict: '旧版退款列金额冲突',
      refund_column_exceeds_original: '旧版退款列超过原单金额',
      refund_clue_conflict: '退款关联线索冲突',
      refund_weak_clue_needs_review: '退款线索不足待核',
      refund_parent_missing: '退款缺原单',
      refund_parent_ambiguous: '退款原单不唯一',
      refund_exceeds_original: '退款超过原单',
      balance_snapshot_conflict: '余额冲突',
      cross_platform_candidate_needs_review: '跨平台关联待核',
      unpaired_internal_transfer: '未配对内部转账',
      missing_source: '缺少来源',
    };
    const preview = reconciled.pendingReviewItems.slice(0, 5).map((x) => {
      const lbl = labels[x.kind] || x.kind;
      return x.materialCode && x.rowIndex ? `${x.materialCode} ${x.sheetName || ''} 第${x.rowIndex}行 ${lbl}` : lbl;
    });
    parts.push(`待核项（${reconciled.pendingReviewItems.length} 条）：${preview.join('、')}。详见表格待核记录。`);
  }

  return parts.join('\n');
}

// ---------------- DelegationService 处理器工厂 ----------------

export function createWalletLedgerProcessor({
  parserVersion = WALLET_PARSER_VERSION,
  kernelRuleVersion = LEDGER_RULE_VERSION,
  ruleVersion = '',
  declaredAccounts = [],
  missingSources = [],
  limits = {},
} = {}) {
  const effectiveRuleVersion = String(ruleVersion || `${parserVersion}+${kernelRuleVersion}`);

  return {
    ruleVersion: effectiveRuleVersion,
    parserVersion,
    kernelRuleVersion,

    async parseMaterial({ material = {}, rawBytes }) {
      const parsed = parseWalletStatement(rawBytes, { material, limits });
      if (!parsed.rows.length) {
        throw makeErr('no_valid_rows', '账单未包含任何有效可核算交易行', {
          platform: parsed.platform,
          container: parsed.container,
          errorCount: parsed.errors.length,
          excludedCount: parsed.excludedRows.length,
          reviewCount: parsed.reviewRows.length,
        });
      }
      return parsed;
    },

    async computeResult({ parsedMaterials = [], corrections = [], ruleVersion: rv = effectiveRuleVersion, allowedPlatforms = [] }) {
      const allowedPlatformSet = new Set(
        (Array.isArray(allowedPlatforms) ? allowedPlatforms : [])
          .map((p) => String(p || '').trim().toLowerCase())
          .filter(Boolean),
      );
      if (allowedPlatformSet.size > 0) {
        const outOfScope = new Set();
        const collectOutOfScope = (ch) => {
          const norm = String(ch || '').trim().toLowerCase();
          if (norm && norm !== 'mixed' && !allowedPlatformSet.has(norm)) outOfScope.add(norm);
        };
        for (const pm of parsedMaterials) {
          const out = pm?.output || {};
          for (const s of (Array.isArray(out.matchedSheets) ? out.matchedSheets : [])) collectOutOfScope(s?.platform);
          for (const r of (Array.isArray(out.rows) ? out.rows : [])) collectOutOfScope(r?.sourceChannel);
          for (const ex of (Array.isArray(out.excludedRows) ? out.excludedRows : [])) collectOutOfScope(ex?.sourceChannel);
          for (const rev of (Array.isArray(out.reviewRows) ? out.reviewRows : [])) collectOutOfScope(rev?.sourceChannel);
          for (const err of (Array.isArray(out.errors) ? out.errors : [])) collectOutOfScope(err?.sourceChannel);
          for (const h of (Array.isArray(out.reviewHints) ? out.reviewHints : [])) collectOutOfScope(h?.sourceChannel);
        }
        if (outOfScope.size > 0) {
          throw makeErr(
            'out_of_scope_platform_mixed',
            `核算输入包含超出限定范围的平台数据（限定: ${[...allowedPlatformSet].sort().join(',')}；越界: ${[...outOfScope].sort().join(',')}）`,
            { allowedPlatforms: [...allowedPlatformSet].sort(), unexpectedPlatforms: [...outOfScope].sort() },
          );
        }
      }

      const allWalletRows = [];
      const adapterPending = [];
      const adapterExcluded = [];
      const adapterParseErrors = [];
      let totalInputDataRows = 0;
      let totalRawNonEmptyRows = 0;
      let totalIgnoredMetaRows = 0;

      for (const pm of parsedMaterials) {
        const out = pm?.output || {};
        totalInputDataRows += Number(out?.summary?.totalDataRows || 0);
        totalRawNonEmptyRows += Number(out?.summary?.totalRawNonEmptyRows || 0);
        totalIgnoredMetaRows += Number(out?.summary?.ignoredMetaRowCount || 0);
        const rows = Array.isArray(out.rows) ? out.rows : [];
        for (const r of rows) allWalletRows.push({ ...r });

        for (const ex of (Array.isArray(out.excludedRows) ? out.excludedRows : [])) {
          adapterExcluded.push({
            eventId: '',
            reason: ex.reason,
            source: {
              materialId: ex.materialId,
              materialSha256: ex.materialSha256,
              sheetName: ex.sheetName,
              rowIndex: ex.rowIndex,
              sourceChannel: ex.sourceChannel,
              accountId: ex.accountId || 'UNKNOWN',
              rawTxId: ex.rawTxId || '',
            },
            currency: ex.currency,
            amountMinor: ex.amountMinor,
            merchant: ex.merchant,
          });
        }

        for (const err of (Array.isArray(out.errors) ? out.errors : [])) {
          adapterParseErrors.push(err);
          const kind = ['formula_cell_forbidden', 'garbled_row_encoding', 'currency_conflict'].includes(err.code)
            ? err.code
            : (String(err.code || '').startsWith('refund_column_') ? 'refund_column_invalid' : 'parse_error');
          adapterPending.push({
            reviewId: 'rev_' + sha256Hex(JSON.stringify([kind, err.materialCode, err.sheetName, err.rowIndex, err.code])).slice(0, 16),
            kind,
            reason: err.code,
            materialCode: err.materialCode,
            sheetName: err.sheetName,
            rowIndex: err.rowIndex,
            eventIds: [],
          });
        }

        for (const rev of (Array.isArray(out.reviewRows) ? out.reviewRows : [])) {
          adapterPending.push({
            reviewId: 'rev_' + sha256Hex(JSON.stringify([rev.kind, rev.materialCode, rev.sheetName, rev.rowIndex, rev.reason])).slice(0, 16),
            kind: rev.kind,
            reason: rev.reason,
            currency: rev.currency,
            amountMinor: rev.amountMinor,
            materialCode: rev.materialCode,
            sheetName: rev.sheetName,
            rowIndex: rev.rowIndex,
            eventIds: [],
          });
        }

        for (const hint of (Array.isArray(out.reviewHints) ? out.reviewHints : [])) {
          adapterPending.push({
            reviewId: 'rev_' + sha256Hex(JSON.stringify([hint.kind, hint.materialCode, hint.sheetName, hint.rowIndex, hint.reason])).slice(0, 16),
            kind: hint.kind,
            reason: hint.reason,
            ...(hint.field ? { field: hint.field } : {}),
            ...(hint.rawValue ? { rawValue: hint.rawValue } : {}),
            ...(hint.currency ? { currency: hint.currency } : {}),
            ...(hint.amountMinor !== undefined ? { amountMinor: hint.amountMinor } : {}),
            ...(hint.originalAmountMinor !== undefined ? { originalAmountMinor: hint.originalAmountMinor } : {}),
            materialCode: hint.materialCode,
            sheetName: hint.sheetName,
            rowIndex: hint.rowIndex,
            eventIds: [],
          });
        }
      }

      // 确定性预排序
      allWalletRows.sort((a, b) => (
        String(a.occurredAt || '').localeCompare(String(b.occurredAt || ''))
        || String(a.sourceChannel || '').localeCompare(String(b.sourceChannel || ''))
        || String(a.accountId || '').localeCompare(String(b.accountId || ''))
        || String(a.eventType || '').localeCompare(String(b.eventType || ''))
        || String(a.currency || '').localeCompare(String(b.currency || ''))
        || (Number(a.amountMinor || 0) - Number(b.amountMinor || 0))
        || String(a.rawTxId || '').localeCompare(String(b.rawTxId || ''))
        || String(a.merchantOrderId || '').localeCompare(String(b.merchantOrderId || ''))
        || String(a.materialSha256 || '').localeCompare(String(b.materialSha256 || ''))
        || (Number(a.rowIndex || 0) - Number(b.rowIndex || 0))
      ));

      // 阶段 A（R3 + R4）：仅为强账户身份（accountStatus === 'known'）的消费建索引，严格核对商户与矛盾线索
      const knownExpenseByTx = new Map();
      const knownExpenseByMch = new Map();
      for (const r of allWalletRows) {
        if (r.accountStatus !== 'known' || r.eventType !== 'expense' || !r.rawTxId) continue;
        const scope = `${r.sourceChannel}|${r.accountId}|${r.currency}`;
        const txKey = `${scope}|${r.rawTxId}`;
        if (!knownExpenseByTx.has(txKey)) knownExpenseByTx.set(txKey, r);
        if (r.merchantOrderId) {
          const mk = `${scope}|${r.merchantOrderId}`;
          if (!knownExpenseByMch.has(mk)) knownExpenseByMch.set(mk, new Map());
          if (!knownExpenseByMch.get(mk).has(r.rawTxId)) {
            knownExpenseByMch.get(mk).set(r.rawTxId, r);
          }
        }
      }

      const checkClueConsistency = (refRow, expRow, mode) => {
        const rMerch = normalizeMerchantName(refRow.rawMerchant ?? refRow.merchant);
        const eMerch = normalizeMerchantName(expRow.rawMerchant ?? expRow.merchant);
        if (rMerch && eMerch && rMerch !== eMerch) {
          return { ok: false, reason: `${mode}_merchant_mismatch` };
        }
        if (refRow.merchantOrderId && expRow.merchantOrderId && refRow.merchantOrderId !== expRow.merchantOrderId) {
          return { ok: false, reason: `${mode}_merchant_order_mismatch` };
        }
        const rMs = Date.parse(refRow.occurredAt);
        const eMs = Date.parse(expRow.occurredAt);
        if (Number.isFinite(rMs) && Number.isFinite(eMs) && rMs < eMs) {
          return { ok: false, reason: 'refund_before_parent_expense' };
        }
        return { ok: true };
      };

      for (const r of allWalletRows) {
        if (r.eventType !== 'refund') continue;
        if (r.accountStatus !== 'known') {
          // R3：弱账户/未知账户绝不自动跨文件匹配退款
          r.parentTxId = '';
          continue;
        }
        if (r.parentTxIdPrecisionLost) {
          // S3：数值型/科学计数法原交易单号存在精度截断风险，严禁作为强关联依据，也绝不清空后借其他弱线索自动确认
          r.parentTxId = '';
          continue;
        }
        const scope = `${r.sourceChannel}|${r.accountId}|${r.currency}`;

        // 1. 显式原交易单号（仍须校验线索矛盾）
        if (r.parentTxId) {
          const exp = knownExpenseByTx.get(`${scope}|${r.parentTxId}`);
          if (exp) {
            const chk = checkClueConsistency(r, exp, 'parent_tx');
            if (!chk.ok) {
              r.parentTxId = '';
              adapterPending.push({
                reviewId: 'rev_' + sha256Hex(JSON.stringify(['refund_clue_conflict', r.materialCode, r.sheetName, r.rowIndex, chk.reason])).slice(0, 16),
                kind: 'refund_clue_conflict',
                reason: chk.reason,
                currency: r.currency,
                amountMinor: r.amountMinor,
                materialCode: r.materialCode,
                sheetName: r.sheetName,
                rowIndex: r.rowIndex,
                eventIds: [],
              });
            }
          }
          continue;
        }

        // 2. 支付宝结构化退款编号前缀 <parentTxId>_<suffix>（须 >=16 位且与商户/商户单号/时间无矛盾）
        if (r.sourceChannel === 'alipay' && r.rawTxId && r.rawTxId.includes('_')) {
          const prefix = r.rawTxId.split('_')[0];
          const exp = prefix.length >= 16 ? knownExpenseByTx.get(`${scope}|${prefix}`) : null;
          if (exp) {
            const chk = checkClueConsistency(r, exp, 'prefix_tx');
            if (chk.ok) {
              r.parentTxId = prefix;
              continue;
            }
            adapterPending.push({
              reviewId: 'rev_' + sha256Hex(JSON.stringify(['refund_clue_conflict', r.materialCode, r.sheetName, r.rowIndex, chk.reason])).slice(0, 16),
              kind: 'refund_clue_conflict',
              reason: chk.reason,
              currency: r.currency,
              amountMinor: r.amountMinor,
              materialCode: r.materialCode,
              sheetName: r.sheetName,
              rowIndex: r.rowIndex,
              eventIds: [],
            });
            continue;
          }
        }

        // 3. R4：商户单号回退匹配 —— 严禁跨商户或缺失商户自动关联；必须同商户且在全部同号候选中无冲突且唯一
        if (r.merchantOrderId) {
          const candMap = knownExpenseByMch.get(`${scope}|${r.merchantOrderId}`);
          if (candMap && candMap.size > 0) {
            const allCands = [...candMap.values()];
            const rMerch = normalizeMerchantName(r.rawMerchant ?? r.merchant);
            if (!rMerch) {
              adapterPending.push({
                reviewId: 'rev_' + sha256Hex(JSON.stringify(['refund_weak_clue', r.materialCode, r.sheetName, r.rowIndex, 'merchant_missing'])).slice(0, 16),
                kind: 'refund_weak_clue_needs_review',
                reason: 'merchant_missing_for_merchant_order_match',
                currency: r.currency,
                amountMinor: r.amountMinor,
                materialCode: r.materialCode,
                sheetName: r.sheetName,
                rowIndex: r.rowIndex,
                eventIds: [],
              });
              continue;
            }
            const sameMerch = allCands.filter((e) => normalizeMerchantName(e.rawMerchant ?? e.merchant) === rMerch);
            const diffMerch = allCands.filter((e) => {
              const em = normalizeMerchantName(e.rawMerchant ?? e.merchant);
              return em && em !== rMerch;
            });
            const missingMerch = allCands.filter((e) => !normalizeMerchantName(e.rawMerchant ?? e.merchant));

            if (sameMerch.length === 0) {
              const isConflict = diffMerch.length > 0;
              adapterPending.push({
                reviewId: 'rev_' + sha256Hex(JSON.stringify([isConflict ? 'refund_clue_conflict' : 'refund_weak_clue', r.materialCode, r.sheetName, r.rowIndex, r.merchantOrderId])).slice(0, 16),
                kind: isConflict ? 'refund_clue_conflict' : 'refund_weak_clue_needs_review',
                reason: isConflict ? 'same_merchant_order_different_merchant' : 'expense_merchant_missing_for_order_match',
                currency: r.currency,
                amountMinor: r.amountMinor,
                materialCode: r.materialCode,
                sheetName: r.sheetName,
                rowIndex: r.rowIndex,
                eventIds: [],
              });
            } else if (sameMerch.length > 1 || diffMerch.length > 0 || missingMerch.length > 0) {
              adapterPending.push({
                reviewId: 'rev_' + sha256Hex(JSON.stringify(['refund_parent_ambiguous', r.materialCode, r.sheetName, r.rowIndex, r.merchantOrderId])).slice(0, 16),
                kind: 'refund_parent_ambiguous',
                reason: 'multiple_or_conflicting_expenses_share_merchant_order_id',
                currency: r.currency,
                amountMinor: r.amountMinor,
                materialCode: r.materialCode,
                sheetName: r.sheetName,
                rowIndex: r.rowIndex,
                eventIds: [],
              });
            } else {
              const exp = sameMerch[0];
              const chk = checkClueConsistency(r, exp, 'merchant_order');
              if (chk.ok) {
                r.parentTxId = exp.rawTxId;
              } else {
                adapterPending.push({
                  reviewId: 'rev_' + sha256Hex(JSON.stringify(['refund_clue_conflict', r.materialCode, r.sheetName, r.rowIndex, chk.reason])).slice(0, 16),
                  kind: 'refund_clue_conflict',
                  reason: chk.reason,
                  currency: r.currency,
                  amountMinor: r.amountMinor,
                  materialCode: r.materialCode,
                  sheetName: r.sheetName,
                  rowIndex: r.rowIndex,
                  eventIds: [],
                });
              }
            }
          }
        }
      }

      // 阶段 B：准备送入 ledger-kernel-v2 的事件；对非强账户（unknown / weak / conflict / formula_forbidden）隔离槽位
      let unknownSlotSeq = 0;
      const kernelEvents = [];
      const rowMetaByFingerprint = new Map();
      const nonKnownAccountSections = new Set();

      for (const r of allWalletRows) {
        let kernelAccountId = r.accountId;
        if (r.accountStatus !== 'known') {
          unknownSlotSeq += 1;
          kernelAccountId = `${UNKNOWN_SLOT_PREFIX}${unknownSlotSeq}`;
          const secKey = `${r.materialCode}|${r.sheetName}|${r.accountStatus}`;
          if (!nonKnownAccountSections.has(secKey) && r.accountStatus !== 'formula_forbidden') {
            nonKnownAccountSections.add(secKey);
            const kind = r.accountStatus === 'conflict'
              ? 'account_identity_conflict'
              : (r.accountStatus === 'weak' ? 'account_identity_weak' : 'account_identity_missing');
            const reason = r.accountStatus === 'conflict'
              ? 'conflicting_account_metadata'
              : (r.accountStatus === 'weak' ? (r.accountEvidence || 'weak_or_masked_account_evidence_not_merged') : 'missing_account_metadata_not_merged');
            adapterPending.push({
              reviewId: 'rev_' + sha256Hex(JSON.stringify([kind, r.materialCode, r.sheetName, reason])).slice(0, 16),
              kind,
              reason,
              materialCode: r.materialCode,
              sheetName: r.sheetName,
              rowIndex: r.rowIndex,
              eventIds: [],
            });
          }
        }

        const ev = {
          sourceChannel: r.sourceChannel,
          accountId: kernelAccountId,
          accountScope: r.accountScope,
          cardLast4: r.cardLast4,
          rawTxId: r.rawTxId,
          externalRefId: r.externalRefId,
          parentTxId: r.parentTxId,
          eventType: r.eventType,
          currency: r.currency,
          amountMinor: r.amountMinor,
          occurredAt: r.occurredAt,
          merchant: r.merchant,
          category: r.category,
          note: r.note,
          materialId: r.materialId,
          materialSha256: r.materialSha256,
          sheetName: r.sheetName,
          rowIndex: r.rowIndex,
        };
        kernelEvents.push(ev);
        const fp = `${r.materialId}|${r.sheetName}|${r.rowIndex}|${r.eventType}|${r.amountMinor}|${r.rawTxId}`;
        rowMetaByFingerprint.set(fp, r);
      }

      const reconciled = reconcileLedgerEvents({
        events: kernelEvents,
        corrections,
        declaredAccounts,
        missingSources,
        ruleVersion: rv || effectiveRuleVersion,
      });

      // 统计每个活跃原单已关联的独立退款总额（基于去重后的活跃 ledgerRows，防重复导入重复计）
      const linkedRefundTotalByParent = new Map();
      for (const lr of reconciled.ledgerRows) {
        if (lr.excluded || lr.eventType !== 'refund') continue;
        const pId = lr.source.parentTxId;
        const acct = lr.source.accountId;
        if (!pId || String(acct || '').startsWith(UNKNOWN_SLOT_PREFIX)) continue;
        const pk = `${lr.source.sourceChannel}|${acct}|${lr.currency}|${pId}`;
        linkedRefundTotalByParent.set(pk, (linkedRefundTotalByParent.get(pk) || 0) + lr.amountMinor);
      }

      // 阶段 C（R5）：统一核对原单退款状态、旧版「成功退款（元）」列与独立退款流水，绝不重复冲减
      const extraMetaByEventId = new Map();
      for (const lr of reconciled.ledgerRows) {
        const matchedOrigs = [];
        for (const s of (lr.sources || [lr.source])) {
          const fp = `${s.materialId}|${s.sheetName}|${s.rowIndex}|${lr.eventType}|${lr.amountMinor}|${s.rawTxId}`;
          const o = rowMetaByFingerprint.get(fp);
          if (o) matchedOrigs.push(o);
        }
        const primaryOrig = matchedOrigs[0] || null;

        if (primaryOrig) {
          extraMetaByEventId.set(lr.eventId, {
            materialCode: primaryOrig.materialCode,
            merchantOrderId: primaryOrig.merchantOrderId,
            originalRefundStatus: primaryOrig.originalRefundStatus,
            declaredRefundColMinor: primaryOrig.declaredRefundColMinor || 0,
            accountStatus: primaryOrig.accountStatus,
          });

          if (lr.eventType === 'expense' && !lr.excluded) {
            const pk = primaryOrig.accountStatus === 'known' && primaryOrig.rawTxId
              ? `${primaryOrig.sourceChannel}|${primaryOrig.accountId}|${primaryOrig.currency}|${primaryOrig.rawTxId}`
              : '';
            const indepRefundMinor = pk ? (linkedRefundTotalByParent.get(pk) || 0) : 0;

            // 1. 校验旧版「成功退款（元）」列（含重复导入一致性与独立退款对账）
            const declaredSet = new Set(matchedOrigs.map((o) => Number(o.declaredRefundColMinor || 0)));
            const positiveDeclared = [...declaredSet].filter((v) => v > 0);
            const hasDeclaredConflictAcrossImports = declaredSet.size > 1;
            let handledByRefundCol = false;

            if (hasDeclaredConflictAcrossImports) {
              handledByRefundCol = true;
              adapterPending.push({
                reviewId: 'rev_' + sha256Hex(JSON.stringify(['refund_col_dup_conflict', lr.eventId])).slice(0, 16),
                kind: 'refund_column_amount_conflict',
                reason: 'duplicate_import_refund_column_mismatch',
                currency: lr.currency,
                declaredValuesMinor: [...declaredSet].sort((a, b) => a - b),
                materialCode: primaryOrig.materialCode,
                sheetName: lr.source.sheetName,
                rowIndex: lr.source.rowIndex,
                eventIds: [lr.eventId],
              });
            } else if (positiveDeclared.length === 1) {
              handledByRefundCol = true;
              const declMinor = positiveDeclared[0];
              if (indepRefundMinor === 0) {
                adapterPending.push({
                  reviewId: 'rev_' + sha256Hex(JSON.stringify(['refund_col_unverified', lr.eventId, declMinor])).slice(0, 16),
                  kind: 'refund_column_unverified_without_refund_row',
                  reason: 'legacy_refund_column_without_independent_refund_row',
                  currency: lr.currency,
                  amountMinor: declMinor,
                  originalAmountMinor: lr.amountMinor,
                  materialCode: primaryOrig.materialCode,
                  sheetName: lr.source.sheetName,
                  rowIndex: lr.source.rowIndex,
                  eventIds: [lr.eventId],
                });
              } else if (indepRefundMinor !== declMinor) {
                adapterPending.push({
                  reviewId: 'rev_' + sha256Hex(JSON.stringify(['refund_col_mismatch', lr.eventId, declMinor, indepRefundMinor])).slice(0, 16),
                  kind: 'refund_column_amount_conflict',
                  reason: 'declared_refund_column_mismatch_independent_refunds',
                  currency: lr.currency,
                  amountMinor: declMinor,
                  independentRefundMinor: indepRefundMinor,
                  originalAmountMinor: lr.amountMinor,
                  materialCode: primaryOrig.materialCode,
                  sheetName: lr.source.sheetName,
                  rowIndex: lr.source.rowIndex,
                  eventIds: [lr.eventId],
                });
              }
              // 若 indepRefundMinor === declMinor：已由独立退款流水精准冲减，绝不重复冲减
            }

            // 2. 原单状态标为已退款但无独立退款流水（且未被旧版退款列待核覆盖）
            if (!handledByRefundCol && primaryOrig.originalRefundStatus && indepRefundMinor === 0) {
              adapterPending.push({
                reviewId: 'rev_' + sha256Hex(JSON.stringify(['refund_status_no_row', lr.eventId])).slice(0, 16),
                kind: 'refund_status_without_refund_row',
                reason: `original_status_${primaryOrig.originalRefundStatus}_without_refund_row`,
                currency: lr.currency,
                originalAmountMinor: lr.amountMinor,
                materialCode: primaryOrig.materialCode,
                sheetName: lr.source.sheetName,
                rowIndex: lr.source.rowIndex,
                eventIds: [lr.eventId],
              });
            }
          }
        }

        if (String(lr.source.accountId || '').startsWith(UNKNOWN_SLOT_PREFIX)) {
          lr.source.accountId = 'UNKNOWN';
        }
        for (const s of (lr.sources || [])) {
          if (String(s.accountId || '').startsWith(UNKNOWN_SLOT_PREFIX)) {
            s.accountId = 'UNKNOWN';
          }
        }
      }

      for (const cs of Object.values(reconciled.currencySummaries)) {
        if (cs.availableBalance && Array.isArray(cs.availableBalance.missingAccounts)) {
          cs.availableBalance.missingAccounts = [...new Set(cs.availableBalance.missingAccounts.map(stripUnknownAccountDisplay))];
        }
      }

      const seenRev = new Set(reconciled.pendingReviewItems.map((x) => x.reviewId));
      for (const item of adapterPending) {
        if (!seenRev.has(item.reviewId)) {
          seenRev.add(item.reviewId);
          reconciled.pendingReviewItems.push(item);
        }
      }
      reconciled.pendingReviewItems.sort((a, b) => String(a.reviewId || '').localeCompare(String(b.reviewId || '')));

      reconciled.excludedItems.push(...adapterExcluded);
      reconciled.parseErrors.push(...adapterParseErrors);

      const hasUnresolved = reconciled.pendingReviewItems.length > 0
        || reconciled.missingSources.length > 0
        || reconciled.discrepancies.length > 0
        || reconciled.parseErrors.length > 0;
      reconciled.approvalStatus = hasUnresolved ? 'provisional_pending_review' : 'reconciled_ready';
      reconciled.metrics = {
        ...reconciled.metrics,
        totalRawNonEmptyRows,
        totalIgnoredMetaRows,
        totalInputDataRows,
        excludedCount: reconciled.excludedItems.length,
        pendingReviewCount: reconciled.pendingReviewItems.length,
        parseErrorCount: reconciled.parseErrors.length,
      };

      const fileBytes = buildWalletOutputCsv(reconciled, { extraMetaByEventId });
      const summaryText = buildWalletSummaryText(reconciled);
      const tableRows = reconciled.ledgerRows.map((r) => {
        const meta = extraMetaByEventId.get(r.eventId) || {};
        return {
          eventId: r.eventId,
          identityKind: r.identityKind,
          occurredAt:r.occurredAt, merchant:r.merchant, category:r.category, note:r.note,
          direction:r.direction, linkedDuplicateOf:r.linkedDuplicateOf,
          materialCode:r.source.materialCode, sourceChannel: r.source.sourceChannel,
          accountId: stripUnknownAccountDisplay(r.source.accountId),
          rawTxId: r.source.rawTxId,
          merchantOrderId: meta.merchantOrderId || '',
          eventType: r.eventType,
          currency: r.currency,
          amountMinor: r.amountMinor,
          excluded: r.excluded,
          excludedReason: r.excludedReason,
          sheetName: r.source.sheetName,
          rowIndex: r.source.rowIndex,
        };
      });

      return {
        summaryText,
        tableRows,
        fileBytes,
        filename: 'wallet-reconciled-ledger.csv',
        mimeType: 'text/csv',
        ruleVersion: reconciled.ruleVersion,
        accountingBasis: `${reconciled.accountingBasis};wallet_candidate_formats_v3`,
        approvalStatus: reconciled.approvalStatus,
        pendingReviewItems: reconciled.pendingReviewItems,
        missingSources: reconciled.missingSources,
        discrepancies: reconciled.discrepancies,
        currencySummaries: reconciled.currencySummaries,
        metrics: reconciled.metrics,
        sources: parsedMaterials.map((pm) => ({
          materialId: pm.materialId,
          contentSha256: pm.contentSha256,
          platform: pm.output?.platform || 'unknown',
          container: pm.output?.container || 'unknown',
        })),
        correctionsApplied: reconciled.correctionsApplied,
        excludedItems: reconciled.excludedItems,
        correctionsRejected: reconciled.correctionsRejected,
      };
    },
  };
}
