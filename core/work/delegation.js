import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { quietHoursAt, quietHoursEnd } from '../background/budget.js';
import { safeFetchBuffer, fetchAuthorizedQqFile } from '../security/safe-fetch.js';
import { sniffLedgerContentSignal, sniffWalletPlatformFromBytes } from './finance/tabular-reader.js';

export const DELEGATION_RULE_VERSION = 'delegation-rule-v1';
const NEGATION_RE = /(?:不要|别|不用|先不|不需要|取消|算了|暂停|停止|不用管|别管)/;
const QUOTE_RE = /(?:^\s*>|转发[:：]|引用[:：]|他说|她说|别人说)/;
const RECONCILE_ACTION_RE = /(?:纠正重复|纠重|去重|查重|核对|对账)/;
const TABLE_OUTPUT_RE = /(?:给我表格|出表|生成表格|交表|做表|表格)/;
const FILE_ONLY_RE = /^\s*\[文件:[^\]]*\]\s*$/;
const TABULAR_EXTS = new Set(['.csv', '.tsv', '.xlsx', '.xls', '.ods']);
const INPUT_STATEMENT_EXTS = new Set(['.csv', '.tsv', '.xlsx', '.xls', '.ods', '.pdf', '.zip']);
const SPREADSHEET_EXTS = new Set(['.xlsx', '.xls', '.ods']);
const LEDGER_FILENAME_SIGNAL_RE = /(?:账单|流水|明细|对账|消费|收支|微信|支付宝|银行|信用卡|卡账|支出|收入|bill|statement|ledger|reconcil|invoice|expense|tx|bank|alipay|wechat)/i;
const LEDGER_HEADER_SIGNAL_RE = /(?:tx_id|transaction_id|amount_fen|amount|merchant|currency|account|balance|direction|counterparty|交易号|交易单号|订单号|金额|收支|支出|收入|商户|交易对方|账户|余额|借贷|账单)/i;

export function requiredPartsForIntent(intentKind = 'reconcile_table') {
  if (intentKind === 'text_only') return ['text'];
  return ['text', 'table_file'];
}

export function isDelegationEnabled(cfg = {}) {
  return cfg?.work?.delegation?.enabled === true;
}

export function sha256Hex(input) {
  return crypto.createHash('sha256').update(input).digest('hex');
}

function nowSafe(fn) {
  try {
    const v = Number(fn());
    return Number.isFinite(v) && v > 0 ? v : Date.now();
  } catch {
    return Date.now();
  }
}

function makeId(prefix, now) {
  return `${prefix}_${now.toString(36)}_${crypto.randomBytes(5).toString('hex')}`;
}

export function delegationCode(delegationId) {
  return `D-${sha256Hex(String(delegationId || '')).slice(0, 6).toUpperCase()}`;
}

export function materialCode(materialId) {
  return `M-${sha256Hex(String(materialId || '')).slice(0, 6).toUpperCase()}`;
}

function sanitizeCode(err, fallback = 'error') {
  const combined = `${err?.code || ''} ${err?.message || fallback}`;
  if (/too_large|超过大小/i.test(combined)) return 'attachment_too_large';
  if (/etimedout|timeout|timed out|超时/i.test(combined)) return 'attachment_timeout';
  if (/url_policy_denied|内网|本机|凭据|仅允许|URL 无效/i.test(combined)) return 'attachment_url_rejected';
  if (/重定向|redirect/i.test(combined)) return 'attachment_redirect_blocked';
  if (/vault_integrity|Unsupported state|unable to authenticate/i.test(combined)) return 'vault_integrity_failed';
  const raw = String(err?.code || err?.message || fallback);
  const clean = raw.replace(/[^a-zA-Z0-9_:-]/g, '_').slice(0, 48);
  return clean || fallback;
}

function tableColumns(db, table) {
  try {
    return new Set(db.prepare(`PRAGMA table_info(${table})`).all().map((c) => String(c.name)));
  } catch {
    return new Set();
  }
}

function addColumnIfMissing(db, table, col, ddl) {
  const cols = tableColumns(db, table);
  if (!cols.has(col)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${ddl}`);
  }
}

export function ensureDelegationSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS work_delegations (
      delegation_id TEXT PRIMARY KEY,
      work_item_id TEXT NOT NULL REFERENCES work_items(id) ON DELETE RESTRICT,
      role_id TEXT NOT NULL,
      owner_qq TEXT NOT NULL,
      conversation_key TEXT NOT NULL,
      source_message_id TEXT NOT NULL,
      dedup_key TEXT NOT NULL UNIQUE,
      intent_kind TEXT NOT NULL,
      rule_version TEXT NOT NULL,
      input_version INTEGER NOT NULL DEFAULT 1,
      result_version INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL,
      corrections_json TEXT NOT NULL DEFAULT '[]',
      missing_json TEXT NOT NULL DEFAULT '[]',
      ambiguity_json TEXT NOT NULL DEFAULT '[]',
      last_error_code TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      cancelled_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_work_delegations_role_status ON work_delegations(role_id, status, updated_at);

    CREATE TABLE IF NOT EXISTS work_materials (
      material_id TEXT PRIMARY KEY,
      role_id TEXT NOT NULL,
      owner_qq TEXT NOT NULL,
      conversation_key TEXT NOT NULL,
      delegation_id TEXT,
      source_message_id TEXT NOT NULL,
      filename_enc TEXT NOT NULL DEFAULT '',
      filename_hash TEXT NOT NULL,
      content_sha256 TEXT NOT NULL,
      byte_size INTEGER NOT NULL DEFAULT 0,
      mime_type TEXT NOT NULL DEFAULT 'application/octet-stream',
      storage_tier TEXT NOT NULL DEFAULT 'staging',
      vault_key TEXT NOT NULL DEFAULT '',
      alias_of_material_id TEXT NOT NULL DEFAULT '',
      version_no INTEGER NOT NULL DEFAULT 1,
      parse_status TEXT NOT NULL DEFAULT 'pending',
      missing_reason TEXT NOT NULL DEFAULT '',
      parsed_text_sha256 TEXT NOT NULL DEFAULT '',
      parsed_summary_json TEXT NOT NULL DEFAULT '{}',
      expires_at INTEGER,
      deleted_at INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_work_materials_scope ON work_materials(role_id, owner_qq, conversation_key, delegation_id, deleted_at);
    CREATE INDEX IF NOT EXISTS idx_work_materials_dedup ON work_materials(role_id, conversation_key, source_message_id, content_sha256);

    CREATE TABLE IF NOT EXISTS work_checkpoints (
      checkpoint_id TEXT PRIMARY KEY,
      delegation_id TEXT NOT NULL,
      step_key TEXT NOT NULL,
      input_digest TEXT NOT NULL,
      rule_version TEXT NOT NULL,
      input_version INTEGER NOT NULL DEFAULT 1,
      output_json TEXT NOT NULL,
      completed_at INTEGER NOT NULL,
      UNIQUE(delegation_id, step_key, input_digest, rule_version)
    );

    CREATE TABLE IF NOT EXISTS work_result_versions (
      result_id TEXT PRIMARY KEY,
      delegation_id TEXT NOT NULL,
      result_version INTEGER NOT NULL,
      input_version INTEGER NOT NULL,
      rule_version TEXT NOT NULL,
      is_current INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL,
      summary_text TEXT NOT NULL DEFAULT '',
      table_json TEXT NOT NULL DEFAULT '[]',
      artifact_id TEXT NOT NULL DEFAULT '',
      artifact_version INTEGER NOT NULL DEFAULT 0,
      content_sha256 TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      UNIQUE(delegation_id, result_version)
    );

    CREATE TABLE IF NOT EXISTS work_deliveries (
      delivery_id TEXT PRIMARY KEY,
      delegation_id TEXT NOT NULL,
      work_item_id TEXT NOT NULL,
      result_version INTEGER NOT NULL DEFAULT 0,
      input_version INTEGER NOT NULL DEFAULT 0,
      part_kind TEXT NOT NULL,
      part_key TEXT NOT NULL,
      dedup_key TEXT NOT NULL UNIQUE,
      target_role_id TEXT NOT NULL,
      target_owner_qq TEXT NOT NULL,
      target_conversation_key TEXT NOT NULL,
      status TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      max_attempts INTEGER NOT NULL DEFAULT 3,
      next_attempt_at INTEGER NOT NULL DEFAULT 0,
      claim_token TEXT NOT NULL DEFAULT '',
      claim_at INTEGER,
      payload_json TEXT NOT NULL DEFAULT '{}',
      receipt_id TEXT NOT NULL DEFAULT '',
      receipt_raw_json TEXT NOT NULL DEFAULT '{}',
      last_error_code TEXT NOT NULL DEFAULT '',
      last_error_summary TEXT NOT NULL DEFAULT '',
      confirmed_at INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_work_deliveries_due ON work_deliveries(target_role_id, status, next_attempt_at);
  `);

  db.exec('CREATE TABLE IF NOT EXISTS book_commands(digest TEXT PRIMARY KEY,created_at INTEGER NOT NULL)');
  addColumnIfMissing(db, 'work_delegations', 'processing_claim_token', "processing_claim_token TEXT NOT NULL DEFAULT ''");
  addColumnIfMissing(db, 'work_delegations', 'processing_claimed_at', 'processing_claimed_at INTEGER');
  addColumnIfMissing(db, 'work_delegations', 'processing_lease_until', 'processing_lease_until INTEGER');
  addColumnIfMissing(db, 'work_delegations', 'processing_attempts', 'processing_attempts INTEGER NOT NULL DEFAULT 0');
  addColumnIfMissing(db, 'work_delegations', 'next_process_at', 'next_process_at INTEGER NOT NULL DEFAULT 0');
  addColumnIfMissing(db, 'work_delegations', 'paused_from_status', "paused_from_status TEXT NOT NULL DEFAULT ''");
  addColumnIfMissing(db, 'work_delegations', 'required_parts_json', "required_parts_json TEXT NOT NULL DEFAULT ''");
  addColumnIfMissing(db, 'work_delegations', 'expected_material_count', 'expected_material_count INTEGER NOT NULL DEFAULT 1');
  addColumnIfMissing(db, 'work_delegations', 'required_platforms_json', "required_platforms_json TEXT NOT NULL DEFAULT '{}'");
  addColumnIfMissing(db, 'work_delegations', 'requires_physical_attachments', 'requires_physical_attachments INTEGER NOT NULL DEFAULT 0');
  addColumnIfMissing(db, 'work_materials', 'ref_code', "ref_code TEXT NOT NULL DEFAULT ''");
  addColumnIfMissing(db, 'work_materials', 'purpose_tag', "purpose_tag TEXT NOT NULL DEFAULT 'general'");
  addColumnIfMissing(db, 'work_result_versions', 'output_vault_key', "output_vault_key TEXT NOT NULL DEFAULT ''");
  addColumnIfMissing(db, 'work_deliveries', 'output_vault_key', "output_vault_key TEXT NOT NULL DEFAULT ''");
  db.exec('CREATE INDEX IF NOT EXISTS idx_work_materials_expires ON work_materials(deleted_at, expires_at)');
}

const CN_DIGIT_MAP = Object.freeze({
  '零': 0, '〇': 0, '一': 1, '二': 2, '两': 2, '俩': 2,
  '三': 3, '四': 4, '五': 5, '六': 6, '七': 7, '八': 8, '九': 9,
});

function parseChineseOrArabicInt(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  if (/^\d+$/.test(s)) {
    const n = Number.parseInt(s, 10);
    return Number.isSafeInteger(n) && n >= 1 ? n : null;
  }
  if (Object.prototype.hasOwnProperty.call(CN_DIGIT_MAP, s)) {
    const n = CN_DIGIT_MAP[s];
    return n >= 1 ? n : null;
  }
  // 支持 十/十二/二十/二十五/一百/一百零五/一百二十 等常见中文整数
  let total = 0;
  let rest = s;
  const hIdx = rest.indexOf('百');
  if (hIdx >= 0) {
    const hHead = rest.slice(0, hIdx);
    const hVal = hHead ? CN_DIGIT_MAP[hHead] : 1;
    if (hVal === undefined) return null;
    total += hVal * 100;
    rest = rest.slice(hIdx + 1).replace(/^零/, '');
  }
  const tIdx = rest.indexOf('十');
  if (tIdx >= 0) {
    const tHead = rest.slice(0, tIdx);
    const tVal = tHead ? CN_DIGIT_MAP[tHead] : 1;
    if (tVal === undefined) return null;
    total += tVal * 10;
    rest = rest.slice(tIdx + 1);
  }
  if (rest) {
    if (Object.prototype.hasOwnProperty.call(CN_DIGIT_MAP, rest)) {
      total += CN_DIGIT_MAP[rest];
    } else {
      return null;
    }
  }
  return total >= 1 ? total : null;
}

const NUM_TOKEN_RE_SRC = '(?:(?<!\\d)\\d{1,4}|[一二两俩三四五六七八九十百]{1,6})';
const MATERIAL_UNIT_RE_SRC = '(?:份|个|张)';
const MATERIAL_NOUN_RE_SRC = '(?:对账单|账单|流水|明细|文件|表格|工作簿|表单|表|文档|附件|记录|清单|csv|xlsx|xls)';
const OUTPUT_NOUN_RE_SRC = '(?:表格|总表|汇总表|对账表|核对表|明细表|结果表|工作簿|表单|清单|报表|表|csv|xlsx|结果|文件|账单)';
// 输出数量短语（如“整理成一个表格”“合并成2份总表”“生成一张表”“出一份表”），剥离后不污染输入材料数量识别
const OUTPUT_CLAUSE_RE = new RegExp(
  `(?:(?:整理|汇总|合并|整合|归集|核对|对账|导出|转|做|制|生)(?:成|为)|生成|输出|导出|做出|出一|给我(?:整理成|汇总成|合并成|生成|做|出)?)\\s*(?:${NUM_TOKEN_RE_SRC})\\s*${MATERIAL_UNIT_RE_SRC}(?:\\s*[^\\s，,。；;、！？?!]{0,8}?${OUTPUT_NOUN_RE_SRC})?`,
  'gi',
);
// 紧跟量词后的明确非材料实体（时间/金额/交易笔数/银行卡/账号/商户/人物等），防止把“3个月的账单”“2张银行卡的账单”误当文件数
const NON_MATERIAL_AFTER_UNIT_RE = /^\s*(?:月|个月|季度|星期|礼拜|周|天|日|小时|钟头|分钟|秒|年|人|个人|位|笔|条|项|次|行|单|款|交易|退款|商品|商户|商家|门店|店铺|银行卡|信用卡|储蓄卡|借记卡|卡|账户|账号|户|截图|图片|照片|图|问题|错误|地方|点|元|块|毛|角|分)/i;
const CLAUSE_BREAK_VERBS_RE = /(?:整理成|汇总成|合并成|生成|输出|并且|然后|如果|但是|不过|顺便)/;
const MATERIAL_NOUN_RE = new RegExp(MATERIAL_NOUN_RE_SRC, 'i');
const INDEFINITE_PLURAL_RE = new RegExp(
  `(?:这|那)?(?:好几|几|多|若干|数|一些)\\s*${MATERIAL_UNIT_RE_SRC}(?:[^，,。；;！？?!]{0,16})?(?=${MATERIAL_NOUN_RE_SRC}|的|微信|支付宝|，|,|。|；|;|\\s|$)`,
  'i',
);
const RANGE_QUANTITY_RE = new RegExp(
  `(?:(?:(?<!\\d)\\d{1,3}|[一二两俩三四五六七八九十]{1,3})\\s*[-~～到至]\\s*(?:\\d{1,3}|[一二两俩三四五六七八九十]{1,3})|[一二两俩三四五六七八九]{2})\\s*${MATERIAL_UNIT_RE_SRC}`,
  'i',
);

export function parseMaterialRequirements(rawText) {
  const text = String(rawText || '');
  const hasWechat = /微信/.test(text);
  const hasAlipay = /支付宝/.test(text);
  const hasBank = /(?:银行卡|银行|储蓄卡|借记卡|信用卡)/.test(text);
  const mentionedPlatforms = [];
  if (hasWechat) mentionedPlatforms.push('wechat');
  if (hasAlipay) mentionedPlatforms.push('alipay');
  if (hasBank) mentionedPlatforms.push('bank');

  // 剥离“整理成一个表格”等输出成果数量短语（保留平台名、输入数量与修饰语）
  const inputText = text.replace(OUTPUT_CLAUSE_RE, (m) => ' '.repeat(m.length));

  const requiredPlatforms = {};
  const consumedSpans = [];
  const isInConsumed = (idx) => consumedSpans.some(([s, e]) => idx >= s && idx < e);

  let quantityAmbiguous = false;
  let quantityAmbiguityReason = '';

  // 0. 检查输入侧模糊数量（范围型“2-3份/两三份”或不定复数“这几份/多份/若干份”）
  const rangeM = RANGE_QUANTITY_RE.exec(inputText);
  if (rangeM) {
    const afterTail = inputText.slice(rangeM.index + rangeM[0].length).split(/[，,。；;！？?!\r\n]/)[0];
    if (!NON_MATERIAL_AFTER_UNIT_RE.test(afterTail)) {
      quantityAmbiguous = true;
      quantityAmbiguityReason = 'range_material_quantity';
    }
  }
  if (!quantityAmbiguous) {
    const indefM = INDEFINITE_PLURAL_RE.exec(inputText);
    if (indefM) {
      const unitEnd = indefM.index + indefM[0].length;
      const afterUnit = inputText.slice(indefM.index).replace(/^(?:这|那)?(?:好几|几|多|若干|数|一些)\s*(?:份|个|张)/, '');
      const clauseTail = afterUnit.split(/[，,。；;！？?!\r\n]/)[0];
      if (!NON_MATERIAL_AFTER_UNIT_RE.test(clauseTail) && unitEnd >= 0) {
        quantityAmbiguous = true;
        quantityAmbiguityReason = 'indefinite_material_quantity';
      }
    }
  }

  // 1. 显式“各N份/各N个/各N张”
  const eachRe = new RegExp(`各\\s*(${NUM_TOKEN_RE_SRC})\\s*${MATERIAL_UNIT_RE_SRC}`, 'gi');
  let eachCount = null;
  let eachM;
  while ((eachM = eachRe.exec(inputText))) {
    const val = parseChineseOrArabicInt(eachM[1]);
    if (val) {
      eachCount = val;
      consumedSpans.push([eachM.index, eachM.index + eachM[0].length]);
      break;
    }
  }
  if (eachCount && mentionedPlatforms.length > 0) {
    for (const p of mentionedPlatforms) requiredPlatforms[p] = eachCount;
  }

  // 2. 分平台显式数量，如“两份微信”“微信2份”“支付宝两份”“3个微信电子账单”“银行卡2份”
  //    但排除并列多平台修饰（如“这两份微信和支付宝账单”中“两份”指两平台合计而非微信独占 2 份）
  if (!eachCount) {
    const platSpec = [
      ['wechat', '微信(?:支付)?', '(?:支付宝|银行卡|银行|储蓄卡|借记卡|信用卡)'],
      ['alipay', '支付宝', '(?:微信(?:支付)?|银行卡|银行|储蓄卡|借记卡|信用卡)'],
      ['bank', '(?:银行卡|银行|储蓄卡|借记卡|信用卡)', '(?:微信(?:支付)?|支付宝)'],
    ];
    for (const [key, pat, otherPat] of platSpec) {
      const beforeRe = new RegExp(
        `(${NUM_TOKEN_RE_SRC})\\s*${MATERIAL_UNIT_RE_SRC}(?:[^，,。；;！？?!、和与及跟\\r\\n]{0,8}?)${pat}(?![\\s的]*(?:和|与|及|跟|、)\\s*${otherPat})`,
        'gi',
      );
      const afterRe = new RegExp(
        `${pat}(?:[^，,。；;！？?!、\\r\\n]{0,8}?)(${NUM_TOKEN_RE_SRC})\\s*${MATERIAL_UNIT_RE_SRC}`,
        'gi',
      );
      let val = null;
      let hitSpan = null;
      let m1;
      while ((m1 = beforeRe.exec(inputText))) {
        if (isInConsumed(m1.index)) continue;
        const between = m1[0].slice(m1[1].length);
        if (!new RegExp(otherPat).test(between) && !NON_MATERIAL_AFTER_UNIT_RE.test(between.replace(/^\s*(?:份|个|张)/, ''))) {
          val = parseChineseOrArabicInt(m1[1]);
          if (val) {
            hitSpan = [m1.index, m1.index + m1[0].length];
            break;
          }
        }
      }
      if (!val) {
        let m2;
        const coordBeforeRe = new RegExp(`${otherPat}[\\s的]*(?:和|与|及|跟|、)\\s*$`, 'i');
        while ((m2 = afterRe.exec(inputText))) {
          if (isInConsumed(m2.index)) continue;
          const preContext = inputText.slice(Math.max(0, m2.index - 16), m2.index);
          if (coordBeforeRe.test(preContext)) continue;
          const between = m2[0];
          const numPos = between.lastIndexOf(m2[1]);
          const preBetween = between.slice(0, Math.max(0, numPos));
          if (!new RegExp(otherPat).test(preBetween)) {
            const afterM2 = inputText.slice(m2.index + m2[0].length).split(/[，,。；;！？?!\r\n]/)[0];
            if (!NON_MATERIAL_AFTER_UNIT_RE.test(afterM2)) {
              val = parseChineseOrArabicInt(m2[1]);
              if (val) {
                hitSpan = [m2.index, m2.index + m2[0].length];
                break;
              }
            }
          }
        }
      }
      if (val && hitSpan) {
        requiredPlatforms[key] = val;
        consumedSpans.push(hitSpan);
      }
    }
  }

  // 3. 一般性输入材料总数量扫描：支持量词与材料名词之间任意合法修饰语（如“这两份电子账单”“这两份银行账单”“这两份支付流水”），
  //    同时排除日期/月份/金额/笔数/银行卡/商户与输出表格数量
  const unitScanRe = new RegExp(`(${NUM_TOKEN_RE_SRC})\\s*(${MATERIAL_UNIT_RE_SRC})`, 'gi');
  const matchedTotals = [];
  let tm;
  while ((tm = unitScanRe.exec(inputText))) {
    if (isInConsumed(tm.index)) continue;
    const prevCh = tm.index > 0 ? inputText[tm.index - 1] : '';
    if (prevCh === '各') continue;
    const beforeCtx = inputText.slice(Math.max(0, tm.index - 4), tm.index);
    if (/(?:\d|[一二两俩三四五六七八九十])\s*[-~～到至]\s*$/.test(beforeCtx)) continue;

    const rawNumToken = tm[1];
    const unitChar = tm[2];
    const val = parseChineseOrArabicInt(rawNumToken);
    if (!val) continue;

    const afterIdx = tm.index + tm[0].length;
    const clauseTail = inputText.slice(afterIdx).split(/[，,。；;！？?!\r\n]/)[0];
    if (NON_MATERIAL_AFTER_UNIT_RE.test(clauseTail)) continue;

    let connectsMaterial = false;
    const nounMatch = MATERIAL_NOUN_RE.exec(clauseTail);
    if (nounMatch) {
      const modifier = clauseTail.slice(0, nounMatch.index);
      if (modifier.length <= 16 && !CLAUSE_BREAK_VERBS_RE.test(modifier)) {
        connectsMaterial = true;
      }
    }
    if (!connectsMaterial) {
      const hasDemonstrative = /(?:这|那|共|总共|一共|合计)\s*$/.test(beforeCtx);
      const boundaryTail = /^\s*(?:的|微信|支付宝|$)/.test(clauseTail);
      if (boundaryTail && (unitChar === '份' || hasDemonstrative)) {
        connectsMaterial = true;
      } else if (unitChar === '份' && hasDemonstrative && !CLAUSE_BREAK_VERBS_RE.test(clauseTail.slice(0, 6))) {
        connectsMaterial = true;
      }
    }
    if (connectsMaterial) {
      matchedTotals.push(val);
    }
  }

  const distinctTotals = [...new Set(matchedTotals)];
  if (!quantityAmbiguous && distinctTotals.length > 1) {
    quantityAmbiguous = true;
    quantityAmbiguityReason = 'conflicting_material_quantity';
  }
  const explicitTotal = matchedTotals.length ? Math.max(...matchedTotals) : null;

  // 4. 若明确提及平台但未给出分平台数量，为提及的每个平台设置至少 1 份（单平台且带总份数时归到该单平台）
  if (mentionedPlatforms.length > 0) {
    if (mentionedPlatforms.length === 1 && !requiredPlatforms[mentionedPlatforms[0]]) {
      requiredPlatforms[mentionedPlatforms[0]] = explicitTotal || 1;
    } else {
      for (const p of mentionedPlatforms) {
        if (!requiredPlatforms[p]) requiredPlatforms[p] = 1;
      }
    }
  }

  const platformSum = Object.values(requiredPlatforms).reduce((a, b) => a + Number(b || 0), 0);
  if (!quantityAmbiguous && explicitTotal !== null && platformSum > 0 && explicitTotal < platformSum) {
    quantityAmbiguous = true;
    quantityAmbiguityReason = 'conflicting_total_and_platform_quantity';
  }
  const expectedMaterialCount = Math.max(1, explicitTotal || 0, platformSum || 0);
  const allowedPlatforms = Object.keys(requiredPlatforms).filter((k) => Number(requiredPlatforms[k]) > 0).sort();
  // B3：区分“两个附件”与“压缩包里的两份账单”
  const requiresPhysicalAttachments = expectedMaterialCount >= 2
    && /附件/.test(inputText)
    && !/(?:压缩包|zip|打包|包里|包内)/i.test(inputText);

  return {
    expectedMaterialCount,
    requiredPlatforms,
    allowedPlatforms,
    requiresPhysicalAttachments,
    quantityAmbiguous,
    quantityAmbiguityReason,
  };
}

export function detectDelegationIntent(rawText, {
  isOwner = false,
  isDirectPrivate = false,
  isGroup = false,
  isQuoted = false,
  isForwarded = false,
} = {}) {
  if (!isOwner) return { matched: false, reason: 'not_owner' };
  if (isGroup || !isDirectPrivate) return { matched: false, reason: 'not_direct_private' };
  if (isQuoted) return { matched: false, reason: 'quoted' };
  if (isForwarded) return { matched: false, reason: 'forwarded' };
  const text = String(rawText || '').trim();
  if (!text) return { matched: false, reason: 'empty' };
  if (FILE_ONLY_RE.test(text)) return { matched: false, reason: 'file_only' };
  if (QUOTE_RE.test(text)) return { matched: false, reason: 'quoted_text' };
  if (NEGATION_RE.test(text)) return { matched: false, reason: 'negated' };
  if (/[？?]\s*$/.test(text) && !/(?:给我表格|交表|出表|生成表格)/.test(text)) {
    return { matched: false, reason: 'question' };
  }
  if (RECONCILE_ACTION_RE.test(text) && TABLE_OUTPUT_RE.test(text)) {
    const reqs = parseMaterialRequirements(text);
    return {
      matched: true,
      kind: 'reconcile_table',
      ruleVersion: DELEGATION_RULE_VERSION,
      expectedMaterialCount: reqs.expectedMaterialCount,
      requiredPlatforms: reqs.requiredPlatforms,
      allowedPlatforms: reqs.allowedPlatforms,
      requiresPhysicalAttachments: Boolean(reqs.requiresPhysicalAttachments),
      quantityAmbiguous: reqs.quantityAmbiguous,
      quantityAmbiguityReason: reqs.quantityAmbiguityReason,
    };
  }
  return { matched: false, reason: 'not_explicit_delegation' };
}

function classifyMaterialForIntent(fileName, rawBytes = null, intentKind = 'reconcile_table') {
  const safeName = String(fileName || 'unnamed').trim();
  const ext = path.extname(safeName).toLowerCase();
  if (intentKind === 'reconcile_table') {
    const isPdfMagic = Buffer.isBuffer(rawBytes) && rawBytes.length >= 5 && rawBytes.subarray(0, 5).toString('latin1') === '%PDF-';
    if (!INPUT_STATEMENT_EXTS.has(ext) && !isPdfMagic) {
      return { compatible: false, purposeTag: 'non_tabular', ext };
    }
    let hasLedgerSignal = LEDGER_FILENAME_SIGNAL_RE.test(safeName);
    if (!hasLedgerSignal && Buffer.isBuffer(rawBytes) && rawBytes.length > 0 && !isPdfMagic && ext !== '.zip') {
      if (sniffLedgerContentSignal(rawBytes, LEDGER_HEADER_SIGNAL_RE)) {
        hasLedgerSignal = true;
      }
    }
    return {
      compatible: true,
      purposeTag: hasLedgerSignal ? 'ledger_tabular' : 'tabular',
      ext,
    };
  }
  return { compatible: false, purposeTag: 'general', ext };
}

export class EncryptedMaterialVault {
  constructor({ rootDir }) {
    this.rootDir = path.resolve(rootDir);
    this.vaultDir = path.join(this.rootDir, 'blobs');
    this.keyFile = path.join(this.rootDir, 'vault.key');
  }

  _ensureDirs() {
    fs.mkdirSync(this.vaultDir, { recursive: true, mode: 0o700 });
  }

  _key() {
    this._ensureDirs();
    if (fs.existsSync(this.keyFile)) {
      const buf = fs.readFileSync(this.keyFile);
      if (buf.length === 32) return buf;
      throw Object.assign(new Error('vault_key_invalid'), { code: 'vault_key_invalid' });
    }
    const key = crypto.randomBytes(32);
    fs.writeFileSync(this.keyFile, key, { mode: 0o600 });
    return key;
  }

  encryptString(text, aad = '') {
    const key = this._key();
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    if (aad) cipher.setAAD(Buffer.from(String(aad), 'utf8'));
    const enc = Buffer.concat([cipher.update(Buffer.from(String(text ?? ''), 'utf8')), cipher.final()]);
    const tag = cipher.getAuthTag();
    return Buffer.concat([iv, tag, enc]).toString('base64');
  }

  decryptString(b64, aad = '') {
    if (!b64) return '';
    const key = this._key();
    const buf = Buffer.from(String(b64), 'base64');
    if (buf.length < 28) throw Object.assign(new Error('vault_integrity_failed'), { code: 'vault_integrity_failed' });
    const iv = buf.subarray(0, 12);
    const tag = buf.subarray(12, 28);
    const enc = buf.subarray(28);
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    if (aad) decipher.setAAD(Buffer.from(String(aad), 'utf8'));
    decipher.setAuthTag(tag);
    try {
      return Buffer.concat([decipher.update(enc), decipher.final()]).toString('utf8');
    } catch {
      throw Object.assign(new Error('vault_integrity_failed'), { code: 'vault_integrity_failed' });
    }
  }

  encryptJson(obj, aad = '') {
    return JSON.stringify({
      __enc: 1,
      v: 1,
      ct: this.encryptString(JSON.stringify(obj), aad),
    });
  }

  decryptJson(raw, aad = '', { allowLegacyPlaintext = false } = {}) {
    let parsed;
    try {
      parsed = JSON.parse(String(raw || ''));
    } catch {
      throw Object.assign(new Error('vault_integrity_failed'), { code: 'vault_integrity_failed' });
    }
    if (parsed && typeof parsed === 'object' && parsed.__enc === 1 && typeof parsed.ct === 'string') {
      const plain = this.decryptString(parsed.ct, aad);
      try {
        return { legacy: false, value: JSON.parse(plain) };
      } catch {
        throw Object.assign(new Error('vault_integrity_failed'), { code: 'vault_integrity_failed' });
      }
    }
    if (allowLegacyPlaintext && parsed !== null && parsed !== undefined) {
      return { legacy: true, value: parsed };
    }
    throw Object.assign(new Error('vault_integrity_failed'), { code: 'vault_integrity_failed' });
  }

  writeBlob(vaultKey, rawBytes) {
    this._ensureDirs();
    if (!/^[a-zA-Z0-9_-]{8,80}$/.test(String(vaultKey || ''))) throw new Error('invalid_vault_key');
    const key = this._key();
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const plain = Buffer.isBuffer(rawBytes) ? rawBytes : Buffer.from(rawBytes);
    const enc = Buffer.concat([cipher.update(plain), cipher.final()]);
    const tag = cipher.getAuthTag();
    const file = path.join(this.vaultDir, `${vaultKey}.enc`);
    const tmp = `${file}.tmp.${crypto.randomBytes(4).toString('hex')}`;
    fs.writeFileSync(tmp, Buffer.concat([iv, tag, enc]), { mode: 0o600 });
    fs.renameSync(tmp, file);
    return { vaultKey, sha256: sha256Hex(plain), byteSize: plain.length };
  }

  readBlob(vaultKey, expectedSha256 = '') {
    if (!/^[a-zA-Z0-9_-]{8,80}$/.test(String(vaultKey || ''))) return null;
    const file = path.join(this.vaultDir, `${vaultKey}.enc`);
    if (!fs.existsSync(file)) return null;
    const key = this._key();
    const buf = fs.readFileSync(file);
    if (buf.length < 28) throw Object.assign(new Error('vault_blob_corrupted'), { code: 'vault_integrity_failed' });
    const iv = buf.subarray(0, 12);
    const tag = buf.subarray(12, 28);
    const enc = buf.subarray(28);
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    let plain;
    try {
      plain = Buffer.concat([decipher.update(enc), decipher.final()]);
    } catch {
      throw Object.assign(new Error('vault_integrity_failed'), { code: 'vault_integrity_failed' });
    }
    if (expectedSha256 && sha256Hex(plain) !== expectedSha256) {
      throw Object.assign(new Error('vault_integrity_mismatch'), { code: 'vault_integrity_failed' });
    }
    return plain;
  }

  deleteBlob(vaultKey) {
    if (!/^[a-zA-Z0-9_-]{8,80}$/.test(String(vaultKey || ''))) return false;
    const file = path.join(this.vaultDir, `${vaultKey}.enc`);
    if (!fs.existsSync(file)) return false;
    try { fs.unlinkSync(file); return true; } catch { return false; }
  }
}

function purgeExpiredWithDbAndVault(db, vault, at) {
  let purgedCount = 0;
  let blobsRemoved = 0;
  const expired = db.prepare('SELECT * FROM work_materials WHERE deleted_at IS NULL AND expires_at IS NOT NULL AND expires_at <= ?').all(at);
  if (!expired.length) return { purgedCount: 0, blobsRemoved: 0 };

  for (const row of expired) {
    const res = purgeSingleMaterialRecord(db, vault, row, at, 'expired');
    purgedCount += 1;
    if (res.blobRemoved) blobsRemoved += 1;
  }
  return { purgedCount, blobsRemoved };
}

function purgeSingleMaterialRecord(db, vault, row, at, reason = 'expired') {
  let blobRemoved = false;
  const othersWithBlob = row.vault_key
    ? Number(db.prepare('SELECT COUNT(*) AS n FROM work_materials WHERE vault_key=? AND material_id!=? AND deleted_at IS NULL').get(row.vault_key, row.material_id)?.n || 0)
    : 0;
  if (row.vault_key && othersWithBlob === 0) {
    blobRemoved = vault.deleteBlob(row.vault_key);
  }

  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare("UPDATE work_materials SET deleted_at=?, parse_status='missing', missing_reason=?, filename_enc='', parsed_summary_json='{}', parsed_text_sha256='', vault_key='', updated_at=? WHERE material_id=?")
      .run(at, reason, at, row.material_id);

    const activeAliases = Number(db.prepare('SELECT COUNT(*) AS n FROM work_materials WHERE alias_of_material_id=? AND deleted_at IS NULL').get(row.material_id)?.n || 0);
    if (activeAliases === 0) {
      db.prepare('DELETE FROM work_checkpoints WHERE step_key=?').run(`parse:${row.material_id}`);
    }
    if (row.alias_of_material_id) {
      const remCanon = Number(db.prepare('SELECT COUNT(*) AS n FROM work_materials WHERE (material_id=? OR alias_of_material_id=?) AND deleted_at IS NULL').get(row.alias_of_material_id, row.alias_of_material_id)?.n || 0);
      if (remCanon === 0) {
        db.prepare('DELETE FROM work_checkpoints WHERE step_key=?').run(`parse:${row.alias_of_material_id}`);
      }
    }

    if (row.delegation_id) {
      db.prepare("DELETE FROM work_checkpoints WHERE delegation_id=? AND step_key LIKE 'compute:%'").run(row.delegation_id);

      const remainingMats = Number(db.prepare('SELECT COUNT(*) AS n FROM work_materials WHERE delegation_id=? AND deleted_at IS NULL').get(row.delegation_id)?.n || 0);
      const outputKeys = new Set();
      for (const r of db.prepare("SELECT output_vault_key FROM work_result_versions WHERE delegation_id=? AND output_vault_key!=''").all(row.delegation_id)) {
        if (r.output_vault_key) outputKeys.add(r.output_vault_key);
      }
      for (const d of db.prepare("SELECT output_vault_key FROM work_deliveries WHERE delegation_id=? AND output_vault_key!=''").all(row.delegation_id)) {
        if (d.output_vault_key) outputKeys.add(d.output_vault_key);
      }

      db.prepare("UPDATE work_deliveries SET status='cancelled', payload_json='{}', output_vault_key='', last_error_code=?, updated_at=? WHERE delegation_id=? AND status IN ('pending','failed_retryable','claiming')")
        .run(reason, at, row.delegation_id);

      if (remainingMats === 0 || reason === 'expired') {
        db.prepare("UPDATE work_deliveries SET payload_json='{}', output_vault_key='', updated_at=? WHERE delegation_id=?").run(at, row.delegation_id);
        db.prepare("UPDATE work_result_versions SET summary_text='', table_json='{}', output_vault_key='', status='expired' WHERE delegation_id=?").run(row.delegation_id);
        for (const outVk of outputKeys) {
          const stillUsed = Number(db.prepare("SELECT COUNT(*) AS n FROM work_deliveries WHERE output_vault_key=? AND status IN ('pending','failed_retryable','claiming','sending')").get(outVk)?.n || 0);
          if (stillUsed === 0) vault.deleteBlob(outVk);
        }
      }

      const dlg = db.prepare('SELECT status FROM work_delegations WHERE delegation_id=?').get(row.delegation_id);
      if (reason==='expired' && remainingMats===0 && dlg) {
        db.prepare("UPDATE work_delegations SET status=CASE WHEN status='cancelled' THEN status ELSE 'expired' END, corrections_json='[]', missing_json='[]', ambiguity_json='[]', processing_claim_token='', processing_lease_until=NULL, updated_at=? WHERE delegation_id=?").run(at,row.delegation_id);
      } else if (dlg && !['cancelled', 'delivered', 'expired'].includes(dlg.status)) {
        if (remainingMats === 0 && reason === 'expired') {
          db.prepare("UPDATE work_delegations SET status='expired', corrections_json='[]', missing_json='[]', ambiguity_json='[]', last_error_code='material_expired', processing_claim_token='', processing_lease_until=NULL, updated_at=? WHERE delegation_id=?")
            .run(at, row.delegation_id);
        } else {
          db.prepare("UPDATE work_delegations SET status='needs_materials', input_version=input_version+1, last_error_code=?, processing_claim_token='', processing_lease_until=NULL, updated_at=? WHERE delegation_id=?")
            .run(reason === 'expired' ? 'material_expired' : 'material_deleted', at, row.delegation_id);
        }
      }
    }
    db.exec('COMMIT');
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch {}
    throw err;
  }

  return { blobRemoved };
}

export function purgeExpiredDelegationMaterials({ dataDir, db, now = Date.now() } = {}) {
  if (!db || !dataDir) return { purgedCount: 0, blobsRemoved: 0 };
  const hasTable = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='work_materials'").get();
  if (!hasTable) return { purgedCount: 0, blobsRemoved: 0 };
  const vault = new EncryptedMaterialVault({ rootDir: path.join(dataDir, 'work', 'vault') });
  ensureDelegationSchema(db);
  return purgeExpiredWithDbAndVault(db, vault, Number(now) || Date.now());
}

export class DelegationService {
  constructor({
    workLedger,
    dataDir,
    getConfig = () => ({}),
    onebot = null,
    isStopped = () => false,
    logger = null,
    now = () => Date.now(),
    processor = null,
    governor = null,
    checkBudget = null,
    fetchBuffer = null,
  } = {}) {
    if (!workLedger) throw new Error('DelegationService 需要 workLedger');
    this.ledger = workLedger;
    this.db = workLedger.db;
    this.dataDir = path.resolve(dataDir);
    this.getConfig = getConfig;
    this.onebot = onebot;
    this.isStopped = isStopped;
    this.logger = logger;
    this.now = now;
    this._processor = processor || null;
    this.governor = governor || null;
    this.checkBudget = typeof checkBudget === 'function' ? checkBudget : null;
    this.fetchAuthorizedQqFile = fetchAuthorizedQqFile;
    this.fetchBuffer = typeof fetchBuffer === 'function' ? fetchBuffer : safeFetchBuffer;
    this._inflightStaging = new Map();
    this.vault = new EncryptedMaterialVault({ rootDir: path.join(this.dataDir, 'work', 'vault') });
    ensureDelegationSchema(this.db);
    this._migrateLegacyPlaintext();
    this._recoverSendingDeliveries();
  }

  registerProcessor(processor) {
    this._processor = processor && typeof processor.parseMaterial === 'function' && typeof processor.computeResult === 'function' ? processor : null;
  }

  isEnabled(cfg = this.getConfig()) {
    return isDelegationEnabled(cfg);
  }

  _roleId(cfg = this.getConfig()) {
    return String(cfg?.characterId || cfg?.role || 'default').trim();
  }

  _ownerQQ(cfg = this.getConfig()) {
    return String(cfg?.ownerQQ || '').trim();
  }

  _delegationCfg(cfg = this.getConfig()) {
    const d = cfg?.work?.delegation || {};
    const stagingTtlMs = Math.max(1000, Number(d.stagingTtlMs) || 24 * 3600_000);
    const longTermRetentionApproved = d.longTermRetentionApproved === true;
    const defaultAuthorizedTtlMs = Math.min(24 * 3600_000, stagingTtlMs);
    const rawArchiveTtl = Number(d.archiveTtlMs);
    const archiveTtlMs = longTermRetentionApproved
      ? Math.max(1000, rawArchiveTtl || 30 * 86400_000)
      : Math.max(1000, Math.min(7 * 86400_000, rawArchiveTtl || defaultAuthorizedTtlMs));
    return {
      enabled: d.enabled === true,
      ownerQqFileFallback: d.bookMode === true && d.ownerQqFileFallback === true,
      stagingTtlMs,
      archiveTtlMs,
      longTermRetentionApproved,
      recentAttachWindowMs: Math.max(1000, Number(d.recentAttachWindowMs) || 30 * 60_000),
      maxSendAttempts: Math.max(1, Math.min(5, Math.floor(Number(d.maxSendAttempts) || 3))),
      maxComputeAttempts: Math.max(1, Math.min(5, Math.floor(Number(d.maxComputeAttempts) || 3))),
      retryBackoffMs: Math.max(1000, Number(d.retryBackoffMs) || 60_000),
      processingLeaseMs: Math.max(5000, Number(d.processingLeaseMs) || 120_000),
      maxFileBytes: Math.max(1024, Math.min(64 * 1024 * 1024, Math.floor(Number(d.maxFileBytes) || 16 * 1024 * 1024))),
      maxExpectedMaterials: Math.max(2, Math.min(100, Math.floor(Number(d.maxExpectedMaterials) || 20))),
      fetchTimeoutMs: Math.max(1000, Math.min(60_000, Math.floor(Number(d.fetchTimeoutMs) || 25_000))),
      maxRedirects: Math.max(0, Math.min(5, Math.floor(Number(d.maxRedirects ?? 5)))),
      allowedHosts: Array.isArray(d.allowedHosts) ? d.allowedHosts.map((x) => String(x || '').toLowerCase().trim()).filter(Boolean) : [],
    };
  }

  _attachmentUrlAllowed(urlObj, dCfg) {
    if (!urlObj || urlObj.protocol !== 'https:') return false;
    if (dCfg.allowedHosts.length) {
      const host = String(urlObj.hostname || '').toLowerCase();
      return dCfg.allowedHosts.some((allowed) => host === allowed || host.endsWith('.' + allowed));
    }
    return true;
  }

  _encJson(obj, aad) {
    return this.vault.encryptJson(obj, aad);
  }

  _decJson(raw, aad) {
    return this.vault.decryptJson(raw, aad, { allowLegacyPlaintext: false }).value;
  }

  _safeReadCorrections(row) {
    const raw = String(row?.corrections_json || '').trim();
    if (!raw || raw === '[]') return [];
    return this._decJson(raw, `corr:${row.delegation_id}`);
  }

  _safeReadParsedSummary(row) {
    const raw = String(row?.parsed_summary_json || '').trim();
    if (!raw || raw === '{}') return {};
    try {
      return this._decJson(raw, `mat_summary:${row.material_id}`);
    } catch {
      return { integrityError: true };
    }
  }

  _migrateLegacyPlaintext() {
    try {
      this._tx(() => {
        const dlgs = this.db.prepare('SELECT delegation_id, corrections_json FROM work_delegations').all();
        for (const d of dlgs) {
          const raw = String(d.corrections_json || '').trim();
          if (!raw) continue;
          try {
            const dec = this.vault.decryptJson(raw, `corr:${d.delegation_id}`, { allowLegacyPlaintext: true });
            if (dec.legacy) {
              this.db.prepare('UPDATE work_delegations SET corrections_json=? WHERE delegation_id=?')
                .run(this._encJson(Array.isArray(dec.value) ? dec.value : [], `corr:${d.delegation_id}`), d.delegation_id);
            }
          } catch {}
        }

        const mats = this.db.prepare('SELECT material_id, ref_code, parsed_summary_json, deleted_at FROM work_materials').all();
        for (const m of mats) {
          if (!m.ref_code) {
            this.db.prepare('UPDATE work_materials SET ref_code=? WHERE material_id=?').run(materialCode(m.material_id), m.material_id);
          }
          if (m.deleted_at) continue;
          const raw = String(m.parsed_summary_json || '').trim();
          if (!raw || raw === '{}') continue;
          try {
            const dec = this.vault.decryptJson(raw, `mat_summary:${m.material_id}`, { allowLegacyPlaintext: true });
            if (dec.legacy) {
              this.db.prepare('UPDATE work_materials SET parsed_summary_json=? WHERE material_id=?')
                .run(this._encJson(dec.value, `mat_summary:${m.material_id}`), m.material_id);
            }
          } catch {}
        }

        const cps = this.db.prepare('SELECT * FROM work_checkpoints').all();
        for (const cp of cps) {
          const aad = `cp:${cp.delegation_id}:${cp.step_key}:${cp.input_digest}`;
          try {
            const dec = this.vault.decryptJson(cp.output_json, aad, { allowLegacyPlaintext: true });
            if (dec.legacy) {
              const val = { ...(dec.value || {}) };
              if (val.fileBase64 && !val.outputVaultKey) {
                const buf = Buffer.from(String(val.fileBase64), 'base64');
                const outVk = makeId('out', Number(cp.completed_at) || nowSafe(this.now));
                this.vault.writeBlob(outVk, buf);
                val.outputVaultKey = outVk;
                val.contentSha256 = val.contentSha256 || sha256Hex(buf);
                delete val.fileBase64;
              }
              this.db.prepare('UPDATE work_checkpoints SET output_json=? WHERE checkpoint_id=?')
                .run(this._encJson(val, aad), cp.checkpoint_id);
            }
          } catch {}
        }

        const results = this.db.prepare('SELECT * FROM work_result_versions').all();
        for (const rv of results) {
          if (rv.status === 'expired') continue;
          const aad = `res:${rv.delegation_id}:v${rv.result_version}`;
          const rawTable = String(rv.table_json || '').trim();
          if (!rawTable || rawTable === '{}') continue;
          try {
            const dec = this.vault.decryptJson(rawTable, aad, { allowLegacyPlaintext: true });
            if (dec.legacy) {
              const payload = { summaryText: String(rv.summary_text || ''), tableRows: Array.isArray(dec.value) ? dec.value : [] };
              this.db.prepare("UPDATE work_result_versions SET summary_text='', table_json=? WHERE result_id=?")
                .run(this._encJson(payload, aad), rv.result_id);
            }
          } catch {}
        }

        const dlvs = this.db.prepare('SELECT * FROM work_deliveries').all();
        for (const dlv of dlvs) {
          const rawP = String(dlv.payload_json || '').trim();
          if (!rawP || rawP === '{}') continue;
          const aad = `dlv:${dlv.delegation_id}:${dlv.part_key}`;
          try {
            const dec = this.vault.decryptJson(rawP, aad, { allowLegacyPlaintext: true });
            if (dec.legacy) {
              const val = { ...(dec.value || {}) };
              let outVk = String(dlv.output_vault_key || '');
              if (val.fileBase64 && !outVk) {
                const buf = Buffer.from(String(val.fileBase64), 'base64');
                outVk = makeId('out', Number(dlv.created_at) || nowSafe(this.now));
                this.vault.writeBlob(outVk, buf);
                val.outputVaultKey = outVk;
                val.contentSha256 = val.contentSha256 || sha256Hex(buf);
                delete val.fileBase64;
              }
              this.db.prepare('UPDATE work_deliveries SET payload_json=?, output_vault_key=? WHERE delivery_id=?')
                .run(this._encJson(val, aad), outVk, dlv.delivery_id);
            }
          } catch {}
        }
      });
    } catch (err) {
      this.logger?.warn?.('delegation', 'legacy_migrate_failed', { code: sanitizeCode(err) });
    }
  }

  _recoverSendingDeliveries() {
    const at = nowSafe(this.now);
    try {
      this.db.prepare("UPDATE work_deliveries SET status='unknown_frozen', last_error_code='crash_while_sending', last_error_summary='进程重启时处于发送中状态，已冻结待核实，不自动重发', updated_at=? WHERE status='sending'").run(at);
      this.db.prepare("UPDATE work_deliveries SET status='pending', claim_token='', claim_at=NULL, updated_at=? WHERE status='claiming'").run(at);
    } catch {}
  }

  _tx(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const out = fn();
      this.db.exec('COMMIT');
      return out;
    } catch (err) {
      try { this.db.exec('ROLLBACK'); } catch {}
      throw err;
    }
  }

  _mapDelegation(r) {
    if (!r) return null;
    let corrections = [];
    try {
      corrections = this._safeReadCorrections(r);
    } catch {
      corrections = [];
    }
    return {
      delegationId: r.delegation_id,
      refCode: delegationCode(r.delegation_id),
      workItemId: r.work_item_id,
      roleId: r.role_id,
      ownerQQ: r.owner_qq,
      conversationKey: r.conversation_key,
      sourceMessageId: r.source_message_id,
      intentKind: r.intent_kind,
      ruleVersion: r.rule_version,
      inputVersion: Number(r.input_version) || 1,
      resultVersion: Number(r.result_version) || 0,
      expectedMaterialCount: Math.max(1, Number(r.expected_material_count) || 1),
      requiredPlatforms: safeJson(r.required_platforms_json, {}),
      status: r.status,
      corrections,
      missing: safeJson(r.missing_json, []),
      ambiguity: safeJson(r.ambiguity_json, []),
      lastErrorCode: r.last_error_code || '',
      createdAt: Number(r.created_at) || 0,
      updatedAt: Number(r.updated_at) || 0,
      cancelledAt: r.cancelled_at || null,
    };
  }

  _mapMaterial(r) {
    if (!r) return null;
    return {
      materialId: r.material_id,
      refCode: r.ref_code || materialCode(r.material_id),
      roleId: r.role_id,
      ownerQQ: r.owner_qq,
      conversationKey: r.conversation_key,
      delegationId: r.delegation_id || '',
      sourceMessageId: r.source_message_id,
      filenameHash: r.filename_hash,
      contentSha256: r.content_sha256,
      byteSize: Number(r.byte_size) || 0,
      mimeType: r.mime_type,
      storageTier: r.storage_tier,
      purposeTag: r.purpose_tag || 'general',
      vaultKey: r.vault_key,
      aliasOfMaterialId: r.alias_of_material_id || '',
      versionNo: Number(r.version_no) || 1,
      parseStatus: r.parse_status,
      missingReason: r.missing_reason || '',
      parsedTextSha256: r.parsed_text_sha256 || '',
      parsedSummary: this._safeReadParsedSummary(r),
      expiresAt: r.expires_at || null,
      deletedAt: r.deleted_at || null,
      createdAt: Number(r.created_at) || 0,
      updatedAt: Number(r.updated_at) || 0,
    };
  }

  _mapDelivery(r) {
    if (!r) return null;
    return {
      deliveryId: r.delivery_id,
      delegationId: r.delegation_id,
      workItemId: r.work_item_id,
      resultVersion: Number(r.result_version) || 0,
      inputVersion: Number(r.input_version) || 0,
      partKind: r.part_kind,
      partKey: r.part_key,
      targetRoleId: r.target_role_id,
      targetOwnerQQ: r.target_owner_qq,
      targetConversationKey: r.target_conversation_key,
      status: r.status,
      attempts: Number(r.attempts) || 0,
      maxAttempts: Number(r.max_attempts) || 3,
      nextAttemptAt: Number(r.next_attempt_at) || 0,
      receiptId: r.receipt_id || '',
      lastErrorCode: r.last_error_code || '',
      lastErrorSummary: r.last_error_summary || '',
      confirmedAt: r.confirmed_at || null,
      createdAt: Number(r.created_at) || 0,
      updatedAt: Number(r.updated_at) || 0,
    };
  }

  _decryptMaterialName(row) {
    if (!row?.filename_enc) return '';
    try {
      return this.vault.decryptString(row.filename_enc, `mat_name:${row.material_id}`);
    } catch {
      try {
        return this.vault.decryptString(row.filename_enc);
      } catch {
        return '';
      }
    }
  }

  _invalidateNoticesTx(delegationId, at, kinds = ['status_notice']) {
    const ph = kinds.map(() => '?').join(',');
    this.db.prepare(`UPDATE work_deliveries SET status='superseded', updated_at=? WHERE delegation_id=? AND status IN ('pending','failed_retryable','claiming') AND part_kind IN (${ph})`)
      .run(at, delegationId, ...kinds);
  }

  _reconcileWorkItemsTx(roleId, at) {
    const rows = this.db.prepare(`
      SELECT d.delegation_id, d.work_item_id, d.status AS d_status, d.paused_from_status, w.status AS w_status
      FROM work_delegations d
      JOIN work_items w ON w.id = d.work_item_id
      WHERE d.role_id = ? AND d.status NOT IN ('cancelled','expired')
    `).all(roleId);

    for (const r of rows) {
      if (r.w_status === 'cancelled' && r.d_status !== 'cancelled') {
        this.db.prepare("UPDATE work_delegations SET status='cancelled', cancelled_at=COALESCE(cancelled_at, ?), last_error_code='owner_cancelled', processing_claim_token='', processing_lease_until=NULL, updated_at=? WHERE delegation_id=?")
          .run(at, at, r.delegation_id);
        this.db.prepare("UPDATE work_deliveries SET status='cancelled', updated_at=? WHERE delegation_id=? AND status IN ('pending','failed_retryable','claiming')")
          .run(at, r.delegation_id);
      } else if (r.w_status === 'paused' && r.d_status !== 'paused' && r.d_status !== 'delivered') {
        this.db.prepare("UPDATE work_delegations SET paused_from_status=?, status='paused', processing_claim_token='', processing_lease_until=NULL, updated_at=? WHERE delegation_id=?")
          .run(r.d_status, at, r.delegation_id);
        this.db.prepare("UPDATE work_deliveries SET status='pending', claim_token='', claim_at=NULL, updated_at=? WHERE delegation_id=? AND status='claiming'")
          .run(at, r.delegation_id);
      } else if (r.w_status !== 'paused' && r.w_status !== 'cancelled' && r.d_status === 'paused') {
        const restore = r.paused_from_status && r.paused_from_status !== 'paused' ? r.paused_from_status : 'pending';
        this.db.prepare("UPDATE work_delegations SET status=?, paused_from_status='', updated_at=? WHERE delegation_id=?")
          .run(restore, at, r.delegation_id);
      }
    }
  }

  syncWorkItemStatus(workItemId, targetStatus, { reason = '' } = {}) {
    const at = nowSafe(this.now);
    const id = String(workItemId || '').trim();
    if (!id) return null;
    this._tx(() => {
      const dlgs = this.db.prepare('SELECT * FROM work_delegations WHERE work_item_id=?').all(id);
      for (const dlg of dlgs) {
        if (targetStatus === 'cancelled') {
          this.db.prepare("UPDATE work_delegations SET status='cancelled', cancelled_at=COALESCE(cancelled_at, ?), last_error_code=?, processing_claim_token='', processing_lease_until=NULL, updated_at=? WHERE delegation_id=?")
            .run(at, String(reason || 'owner_cancelled').slice(0, 60), at, dlg.delegation_id);
          this.db.prepare("UPDATE work_deliveries SET status='cancelled', updated_at=? WHERE delegation_id=? AND status IN ('pending','failed_retryable','claiming')")
            .run(at, dlg.delegation_id);
        } else if (targetStatus === 'paused') {
          if (!['cancelled', 'delivered', 'expired', 'paused'].includes(dlg.status)) {
            this.db.prepare("UPDATE work_delegations SET paused_from_status=?, status='paused', processing_claim_token='', processing_lease_until=NULL, updated_at=? WHERE delegation_id=?")
              .run(dlg.status, at, dlg.delegation_id);
          }
          this.db.prepare("UPDATE work_deliveries SET status='pending', claim_token='', claim_at=NULL, updated_at=? WHERE delegation_id=? AND status='claiming'")
            .run(at, dlg.delegation_id);
        } else if (['open', 'waiting_owner', 'retry_wait'].includes(targetStatus) && dlg.status === 'paused') {
          const restore = dlg.paused_from_status && dlg.paused_from_status !== 'paused' ? dlg.paused_from_status : 'pending';
          this.db.prepare("UPDATE work_delegations SET status=?, paused_from_status='', updated_at=? WHERE delegation_id=?")
            .run(restore, at, dlg.delegation_id);
        }
      }
    });
    const updated = this.db.prepare('SELECT * FROM work_delegations WHERE work_item_id=? ORDER BY created_at DESC LIMIT 1').get(id);
    return updated ? this._mapDelegation(updated) : null;
  }

  getSafeByWorkItem(workItemId) {
    const row = this.db.prepare('SELECT * FROM work_delegations WHERE work_item_id=? ORDER BY created_at DESC LIMIT 1').get(String(workItemId || ''));
    if (!row) return null;
    const mapped = this._mapDelegation(row);
    const deliveries = this.db.prepare('SELECT * FROM work_deliveries WHERE delegation_id=? AND result_version=? ORDER BY created_at ASC')
      .all(row.delegation_id, Number(row.result_version) || 0)
      .map((d) => this._mapDelivery(d));
    return {
      delegationId: mapped.delegationId,
      refCode: mapped.refCode,
      status: mapped.status,
      inputVersion: mapped.inputVersion,
      resultVersion: mapped.resultVersion,
      deliveries: deliveries.map((d) => ({ deliveryId: d.deliveryId, partKind: d.partKind, status: d.status, resultVersion: d.resultVersion, receiptId: d.receiptId })),
    };
  }

  listSafeByWorkItems(workItemIds = []) {
    const out = {};
    for (const id of Array.isArray(workItemIds) ? workItemIds : []) {
      const info = this.getSafeByWorkItem(id);
      if (info) out[id] = info;
    }
    return out;
  }

  async awaitInflightStaging(conversationKey) {
    const cfg = this.getConfig();
    const roleId = this._roleId(cfg);
    const scopeKey = `${roleId}:${conversationKey}`;
    const set = this._inflightStaging.get(scopeKey);
    if (!set || !set.size) return;
    await Promise.allSettled([...set]);
  }

  async _resolveAttachmentBytes({ userId, messageId, file, dCfg }) {
    let mimeType = String(file?.mimeType || 'application/octet-stream');
    if (Buffer.isBuffer(file?.bytes)) {
      if (!file.bytes.length) return { bytes: null, mimeType, missingReason: 'attachment_empty' };
      if (file.bytes.length > dCfg.maxFileBytes) return { bytes: null, mimeType, missingReason: 'attachment_too_large' };
      return { bytes: file.bytes, mimeType, missingReason: '' };
    }

    let fileUrl = String(file?.url || '').trim();
    if (!fileUrl && file?.fileId && typeof this.onebot?.getPrivateFileUrl === 'function') {
      try {
        const resolved = await this.onebot.getPrivateFileUrl(userId, file.fileId, file.fileHash || '');
        if (resolved && Buffer.isBuffer(resolved.bytes)) {
          if (resolved.mimeType) mimeType = String(resolved.mimeType);
          if (!resolved.bytes.length) return { bytes: null, mimeType, missingReason: 'attachment_empty' };
          if (resolved.bytes.length > dCfg.maxFileBytes) return { bytes: null, mimeType, missingReason: 'attachment_too_large' };
          return { bytes: resolved.bytes, mimeType, missingReason: '' };
        }
        if (resolved && typeof resolved.url === 'string' && resolved.url.trim()) {
          fileUrl = resolved.url.trim();
        }
        if (resolved?.mimeType) mimeType = String(resolved.mimeType);
      } catch (err) {
        return { bytes: null, mimeType, missingReason: sanitizeCode(err, 'attachment_fetch_failed') };
      }
    }

    if (!fileUrl && messageId && typeof this.onebot?.getMsg === 'function') {
      try {
        const msg = await this.onebot.getMsg(messageId);
        const segs = Array.isArray(msg?.message) ? msg.message : [];
        const match = segs.find((s) => s?.type === 'file' && s.data && (
          (file?.fileId && String(s.data.file_id || s.data.id || '') === String(file.fileId))
          || (file?.name && String(s.data.name || s.data.file || '') === String(file.name))
        ));
        if (match?.data) {
          fileUrl = String(match.data.url || match.data.file_url || '').trim();
          const freshId = String(match.data.file_id || match.data.id || '');
          if (!fileUrl && freshId && typeof this.onebot?.getPrivateFileUrl === 'function') {
            const resolved = await this.onebot.getPrivateFileUrl(userId, freshId, String(match.data.file_hash || file?.fileHash || ''));
            if (resolved?.url) fileUrl = String(resolved.url).trim();
          }
        }
      } catch {}
    }

    if (!fileUrl) {
      return {
        bytes: null,
        mimeType,
        missingReason: file?.fileId ? 'attachment_bytes_unavailable' : 'attachment_source_unavailable',
      };
    }

    if (/^base64:\/\//i.test(fileUrl)) {
      const b64 = fileUrl.slice(9).replace(/\s+/g, '');
      if (!b64) return { bytes: null, mimeType, missingReason: 'attachment_empty' };
      const maxEncodedLen = Math.ceil((dCfg.maxFileBytes * 4) / 3) + 16;
      if (b64.length > maxEncodedLen) return { bytes: null, mimeType, missingReason: 'attachment_too_large' };
      if (!/^[A-Za-z0-9+/]*={0,2}$/.test(b64) || b64.length % 4 === 1) {
        return { bytes: null, mimeType, missingReason: 'attachment_base64_invalid' };
      }
      const buf = Buffer.from(b64, 'base64');
      if (!buf.length) return { bytes: null, mimeType, missingReason: 'attachment_empty' };
      if (buf.length > dCfg.maxFileBytes) return { bytes: null, mimeType, missingReason: 'attachment_too_large' };
      return { bytes: buf, mimeType, missingReason: '' };
    }

    if (/^https:\/\//i.test(fileUrl)) {
      try {
        const dl = await this.fetchBuffer(fileUrl, dCfg.maxFileBytes, {
          allowNonImage: true,
          timeoutMs: dCfg.fetchTimeoutMs,
          maxRedirects: dCfg.maxRedirects,
          urlPolicy: (u) => this._attachmentUrlAllowed(u, dCfg),
        });
        const buf = dl?.buffer;
        if (!Buffer.isBuffer(buf) || !buf.length) return { bytes: null, mimeType, missingReason: 'attachment_empty' };
        if (buf.length > dCfg.maxFileBytes) return { bytes: null, mimeType, missingReason: 'attachment_too_large' };
        return { bytes: buf, mimeType, missingReason: '' };
      } catch (err) {
        return { bytes: null, mimeType, missingReason: sanitizeCode(err, 'attachment_fetch_failed') };
      }
    }

    if (dCfg.ownerQqFileFallback && this._processor?.bookMode && file?.fileId && messageId && /^http:\/\//i.test(fileUrl))
      return {bytes:null,mimeType,missingReason:'qq_deferred'};
    return { bytes: null, mimeType, missingReason: 'attachment_url_rejected' };
  }

  _findNoticeDelegationByMessageId(roleId, ownerQQ, conversationKey, replyToMessageId) {
    const rid = String(replyToMessageId || '').trim();
    if (!rid) return null;
    const dlv = this.db.prepare("SELECT delegation_id FROM work_deliveries WHERE target_role_id=? AND target_owner_qq=? AND target_conversation_key=? AND part_kind='status_notice' AND receipt_id=? ORDER BY created_at DESC LIMIT 1")
      .get(roleId, ownerQQ, conversationKey, rid);
    if (!dlv) return null;
    return this.db.prepare('SELECT * FROM work_delegations WHERE delegation_id=?').get(dlv.delegation_id) || null;
  }

  _findDelegationBySafeCode(roleId, ownerQQ, conversationKey, text) {
    const m = /\b(D-[A-F0-9]{6})\b/i.exec(String(text || ''));
    if (!m) return null;
    const wanted = m[1].toUpperCase();
    const list = this.db.prepare('SELECT * FROM work_delegations WHERE role_id=? AND owner_qq=? AND conversation_key=?').all(roleId, ownerQQ, conversationKey);
    return list.find((d) => delegationCode(d.delegation_id) === wanted) || null;
  }

  async stageInboundAttachment({ userId, conversationKey, messageId, file, targetDelegationId = '', targetMaterialId = '', replyToMessageId = '', captionText = '' }) {
    const cfg = this.getConfig();
    const dCfg = this._delegationCfg(cfg);
    if (!dCfg.enabled) return { ok: false, reason: 'disabled' };
    const roleId = this._roleId(cfg);
    const ownerQQ = this._ownerQQ(cfg);
    if (!ownerQQ || String(userId) !== ownerQQ || conversationKey !== `private:${ownerQQ}`) {
      return { ok: false, reason: 'unauthorized_scope' };
    }

    const scopeKey = `${roleId}:${conversationKey}`;
    if (!this._inflightStaging.has(scopeKey)) this._inflightStaging.set(scopeKey, new Set());
    const set = this._inflightStaging.get(scopeKey);

    const task = (async () => {
      const resolved = await this._resolveAttachmentBytes({ userId, messageId, file, dCfg });
      const rawBytes = resolved.bytes;
      const mimeType = resolved.mimeType;
      const missingReason = resolved.missingReason;
      const deferred = missingReason === 'qq_deferred';
      const at = nowSafe(this.now);
      const safeName = String(file?.name || 'unnamed').slice(0, 200);
      const cls = classifyMaterialForIntent(safeName, rawBytes, 'reconcile_table');

      const contentSha256 = rawBytes ? sha256Hex(rawBytes) : `missing_${sha256Hex(`${messageId}:${file?.fileId || ''}:${safeName}`)}`;
      const filenameHash = sha256Hex(safeName.trim().toLowerCase());

      let outMaterialRow = null;
      let duplicate = false;
      let noticeCandidate = null;

      this._tx(() => {
        const dupRow = this.db.prepare('SELECT * FROM work_materials WHERE role_id=? AND conversation_key=? AND source_message_id=? AND content_sha256=? AND deleted_at IS NULL LIMIT 1')
          .get(roleId, conversationKey, String(messageId || ''), contentSha256);
        if (dupRow) {
          outMaterialRow = dupRow;
          duplicate = true;
          return;
        }

        const sameContent = rawBytes
          ? this.db.prepare("SELECT material_id, vault_key FROM work_materials WHERE role_id=? AND owner_qq=? AND conversation_key=? AND content_sha256=? AND deleted_at IS NULL AND alias_of_material_id='' ORDER BY created_at ASC LIMIT 1").get(roleId, ownerQQ, conversationKey, contentSha256)
          : null;
        const sameNameCount = Number(this.db.prepare('SELECT COUNT(*) AS n FROM work_materials WHERE role_id=? AND owner_qq=? AND conversation_key=? AND filename_hash=? AND deleted_at IS NULL').get(roleId, ownerQQ, conversationKey, filenameHash)?.n || 0);
        const materialId = makeId('mat', at);
        const refCode = materialCode(materialId);
        let vaultKey = '';
        if (rawBytes && !sameContent) {
          vaultKey = makeId('vk', at);
          this.vault.writeBlob(vaultKey, rawBytes);
        } else if (rawBytes && sameContent) {
          vaultKey = String(sameContent.vault_key || '');
        }
        const filenameEnc = this.vault.encryptString(safeName, `mat_name:${materialId}`);
        const expiresAt = at + dCfg.stagingTtlMs;
        this.db.prepare(`INSERT INTO work_materials(material_id,ref_code,role_id,owner_qq,conversation_key,delegation_id,source_message_id,filename_enc,filename_hash,content_sha256,byte_size,mime_type,storage_tier,purpose_tag,vault_key,alias_of_material_id,version_no,parse_status,missing_reason,expires_at,created_at,updated_at)
          VALUES (?,?,?,?,?,NULL,?,?,?,?,?,?,'staging',?,?,?,?,?,?,?,?,?)`)
          .run(
            materialId, refCode, roleId, ownerQQ, conversationKey, String(messageId || ''),
            filenameEnc, filenameHash, contentSha256, rawBytes ? rawBytes.length : 0, mimeType,
            cls.purposeTag, vaultKey, sameContent ? sameContent.material_id : '', sameNameCount + 1,
            rawBytes || deferred ? 'pending' : 'missing', missingReason, expiresAt, at, at,
          );

        // 仅在有明确指向或唯一匹配缺失槽位时绑定到 needs_materials 委托；绝不按最近一单兜底、不升级无关文件。
        this._reconcileWorkItemsTx(roleId, at);
        const waitingList = this.db.prepare(`
          SELECT d.* FROM work_delegations d
          JOIN work_items w ON w.id = d.work_item_id
          WHERE d.role_id=? AND d.owner_qq=? AND d.conversation_key=? AND d.status='needs_materials'
            AND w.status NOT IN ('cancelled','paused','done')
          ORDER BY d.updated_at DESC
        `).all(roleId, ownerQQ, conversationKey);

        let chosen = null;
        if (targetDelegationId) {
          chosen = waitingList.find((w) => w.delegation_id === targetDelegationId) || null;
        } else if (captionText) {
          const byCode = this._findDelegationBySafeCode(roleId, ownerQQ, conversationKey, captionText);
          if (byCode && waitingList.some((w) => w.delegation_id === byCode.delegation_id)) {
            chosen = byCode;
          } else {
            const matM = /\b(M-[A-F0-9]{6})\b/i.exec(String(captionText || ''));
            if (matM) {
              const targetMat = this.db.prepare('SELECT delegation_id FROM work_materials WHERE role_id=? AND owner_qq=? AND conversation_key=? AND ref_code=? LIMIT 1')
                .get(roleId, ownerQQ, conversationKey, matM[1].toUpperCase());
              if (targetMat?.delegation_id) {
                chosen = waitingList.find((w) => w.delegation_id === targetMat.delegation_id) || null;
              }
            }
          }
        }
        if (!chosen && replyToMessageId) {
          const byReply = this._findNoticeDelegationByMessageId(roleId, ownerQQ, conversationKey, replyToMessageId);
          if (byReply && waitingList.some((w) => w.delegation_id === byReply.delegation_id)) {
            chosen = byReply;
          }
        }
        if (!chosen && targetMaterialId) {
          const tMat = this.db.prepare('SELECT delegation_id FROM work_materials WHERE material_id=?').get(String(targetMaterialId));
          if (tMat?.delegation_id) {
            chosen = waitingList.find((w) => w.delegation_id === tMat.delegation_id) || null;
          }
        }

        const isExplicitTarget = Boolean(chosen);
        if (!chosen && waitingList.length === 1) {
          const only = waitingList[0];
          const missingArr = safeJson(only.missing_json, []);
          const onlyNoMaterials = missingArr.includes('no_materials') || missingArr.some((x) => x && x.kind === 'no_materials');
          const needsMoreExpected = missingArr.some((x) => x && (
            x.kind === 'missing_expected_material'
            || x.kind === 'missing_required_platform'
            || x.kind === 'out_of_scope_platform_material'
            || x.kind === 'zip_partial_member_failed'
            || x.kind === 'archive_attachment_count_ambiguous'
          ));
          const missingPlatSet = new Set(missingArr.filter((x) => x && x.kind === 'missing_required_platform' && x.platform).map((x) => String(x.platform)));
          const reqPlats = safeJson(only.required_platforms_json, {});
          const reqPlatKeys = Object.keys(reqPlats).filter((k) => Number(reqPlats[k]) > 0);
          const sniffedPlat = rawBytes ? sniffWalletPlatformFromBytes(rawBytes) : '';
          const platformFits = (() => {
            if (!sniffedPlat) return true;
            if (sniffedPlat === 'mixed') return reqPlatKeys.length === 0;
            if (missingPlatSet.size > 0) return missingPlatSet.has(sniffedPlat);
            if (reqPlatKeys.length > 0) return reqPlatKeys.includes(sniffedPlat);
            return true;
          })();
          const matchesMissingSlot = missingArr.some((x) => x && typeof x === 'object' && x.filenameHash && x.filenameHash === filenameHash);
          const validCount = Number(this.db.prepare("SELECT COUNT(*) AS n FROM work_materials WHERE delegation_id=? AND deleted_at IS NULL AND parse_status NOT IN ('missing','corrupted','superseded')").get(only.delegation_id)?.n || 0);
          if (cls.compatible && (matchesMissingSlot || (platformFits && (onlyNoMaterials || (needsMoreExpected && cls.purposeTag === 'ledger_tabular') || validCount === 0)))) {
            chosen = only;
          }
        } else if (!chosen && waitingList.length > 1 && cls.compatible) {
          noticeCandidate = {
            kind: 'multi_waiting_clarify',
            waitingCodes: waitingList.map((w) => delegationCode(w.delegation_id)),
            materialRefCode: refCode,
          };
        }

        if (chosen && (cls.compatible || isExplicitTarget)) {
          const priorMissing = safeJson(chosen.missing_json, []);
          // S1：若此前因混合/越范围平台材料被阻断，补交合格新材料时将原越范围材料标为 superseded，保留其他合法已解析材料检查点
          if (rawBytes) {
            for (const gap of priorMissing) {
              if (gap && gap.kind === 'out_of_scope_platform_material' && gap.materialId) {
                this.db.prepare("UPDATE work_materials SET storage_tier='superseded', parse_status='superseded', updated_at=? WHERE material_id=? AND delegation_id=?")
                  .run(at, String(gap.materialId), chosen.delegation_id);
              }
            }
          }
          this.db.prepare("UPDATE work_materials SET delegation_id=?, storage_tier='authorized', expires_at=?, updated_at=? WHERE material_id=?")
            .run(chosen.delegation_id, at + dCfg.archiveTtlMs, at, materialId);
          const curMissing = priorMissing.filter((x) => x && x !== 'no_materials' && x.kind !== 'no_materials' && x.kind !== 'missing_expected_material' && x.kind !== 'missing_required_platform' && x.kind !== 'out_of_scope_platform_material' && x.kind !== 'zip_partial_member_failed' && x.kind !== 'archive_attachment_count_ambiguous');
          if (rawBytes || deferred) {
            const remainingMissing = curMissing.filter((x) => x.filenameHash && x.filenameHash !== filenameHash && (!targetMaterialId || x.materialId !== targetMaterialId));
            if (remainingMissing.length > 0) {
              this.db.prepare("UPDATE work_delegations SET input_version=input_version+1, status='needs_materials', missing_json=?, updated_at=? WHERE delegation_id=?")
                .run(JSON.stringify(remainingMissing), at, chosen.delegation_id);
            } else {
              this.db.prepare("UPDATE work_delegations SET input_version=input_version+1, status='pending', missing_json='[]', ambiguity_json='[]', next_process_at=0, updated_at=? WHERE delegation_id=?")
                .run(at, chosen.delegation_id);
              this._invalidateNoticesTx(chosen.delegation_id, at, ['status_notice']);
            }
          } else {
            curMissing.push({ materialId, refCode, filenameHash, reason: missingReason || 'missing' });
            this.db.prepare("UPDATE work_delegations SET input_version=input_version+1, status='needs_materials', missing_json=?, updated_at=? WHERE delegation_id=?")
              .run(JSON.stringify(curMissing), at, chosen.delegation_id);
          }
        } else if (noticeCandidate && waitingList[0]) {
          const codes = noticeCandidate.waitingCodes.join('、');
          this._enqueueNoticeTx({
            dlg: waitingList[0],
            partKey: `clarify:sup:${refCode}`,
            text: `收到新材料 ${refCode}，但当前有多个待补交委托（${codes}），未自动归入。请回复注明委托代号。`,
            at,
            maxAttempts: dCfg.maxSendAttempts,
          });
        }

        outMaterialRow = this.db.prepare('SELECT * FROM work_materials WHERE material_id=?').get(materialId);
      });

      this.logger?.info?.('delegation', 'material.staged', {
        materialId: outMaterialRow?.material_id,
        refCode: outMaterialRow?.ref_code,
        alias: Boolean(outMaterialRow?.alias_of_material_id),
        status: outMaterialRow?.parse_status,
        purpose: outMaterialRow?.purpose_tag,
      });
      return { ok: true, duplicate, material: this._mapMaterial(outMaterialRow) };
    })();

    set.add(task);
    try {
      return await task;
    } finally {
      set.delete(task);
    }
  }

  // Only the authenticated owner-private inbound path calls this handler.
  handleBookCommand({userId,conversationKey,messageId,text,isQuoted=false,isForwarded=false}) {
    const cfg=this.getConfig(), role=this._roleId(cfg), owner=this._ownerQQ(cfg), at=nowSafe(this.now);
    const raw=String(text||'').trim();
    if (!this._processor?.bookMode || !this.isEnabled(cfg) || !owner || !messageId ||
      String(userId)!==owner || conversationKey!=='private:'+owner || isQuoted || isForwarded ||
      this.isStopped() || NEGATION_RE.test(raw) || QUOTE_RE.test(raw) || /[?？]/.test(raw)) return false;
    const codes=raw.match(/\bD-[A-F0-9]{6}\b/ig)||[];
    const body=raw.replace(/\bD-[A-F0-9]{6}\b/ig,'').replace(/^[，,：:\s]+|[。！!\s]+$/g,'');
    const merge=/^(?:请|帮我)?(?:还有一份[，,]?|把这(?:一|两|三)?份(?:账单|流水|文件)?[，,]?)?(?:合进去|合并到账本|追加到账本|更新账本|补入账本)$/.test(body);
    const undo=/^(?:撤销|撤回)(?:上次|上一条|最后一次)修正$/.test(body);
    const progress=/^(?:账本进度|查询账本|账本状态|账本版本)$/.test(body);
    const change=/^(?:请|帮我)?(?:把|那笔|这笔)?\s*(ev_[a-f0-9]{16}|\d{1,10}(?:\.\d{1,2})?元)(?:的|那笔|这笔|是|，|,|\s)*(?:给朋友)?(垫付(?:的)?(?:[，,]?不算我的消费)?|不算(?:我的)?消费|改为[\u4e00-\u9fa5A-Za-z0-9]{1,20}|改成[\u4e00-\u9fa5A-Za-z0-9]{1,20})$/i.exec(body);
    if (!merge && !undo && !change && !progress) return false;
    const key=sha256Hex(JSON.stringify([role,owner,conversationKey,String(messageId)]));
    const active=this.db.prepare("SELECT d.* FROM work_delegations d JOIN work_items w ON d.work_item_id=w.id WHERE d.role_id=? AND d.owner_qq=? AND d.conversation_key=? AND d.status NOT IN ('cancelled','expired') AND w.status NOT IN ('cancelled','done','paused') ORDER BY d.updated_at DESC").all(role,owner,conversationKey);
    if(!active.length) return false;
    const matched=codes.length ? active.filter(d=>delegationCode(d.delegation_id)===codes[0].toUpperCase()) : active;
    return this._tx(()=>{
      if(!this.db.prepare('INSERT OR IGNORE INTO book_commands(digest,created_at) VALUES(?,?)').run(key,at).changes) return true;
      const dlg=matched.length===1?matched[0]:active[0], id=dlg.delegation_id;
      const notice=msg=>{
        this._enqueueNoticeTx({dlg,partKey:'book:'+key,text:msg,at,maxAttempts:3});
        return true;
      };
      if(matched.length!==1 || codes.length>1) return notice('请在指令前指定一个账本编号：'+active.slice(0,8).map(d=>delegationCode(d.delegation_id)).join('、'));
      const code=delegationCode(id);
      if(progress || dlg.status!=='delivered') return notice(code+' 第 '+dlg.result_version+' 版，状态 '+dlg.status+'。');
      const materials=this.db.prepare("SELECT * FROM work_materials WHERE delegation_id=? AND parse_status!='superseded'").all(id);
      if(!materials.length || materials.some(m=>m.deleted_at||m.expires_at<=at))return notice('材料已过期，请重新提交。');
      if(merge){
        const recent=this.db.prepare("SELECT * FROM work_materials WHERE role_id=? AND owner_qq=? AND conversation_key=? AND storage_tier='staging' AND deleted_at IS NULL AND delegation_id IS NULL AND expires_at>? AND created_at>=?").all(role,owner,conversationKey,at,at-this._delegationCfg(cfg).recentAttachWindowMs);
        const hashes=new Set(materials.map(m=>m.content_sha256));
        const next=recent.filter(m=>!hashes.has(m.content_sha256));
        if(!next.length)return notice(recent.length?'相同材料已在账本中，未重新核算。':'请先发送要合并的账单。');
        if(next.length!==1 || next[0].purpose_tag!=='ledger_tabular' || next[0].parse_status==='missing')
          return notice('请每次追加一份明确的账单。多份候选请发起独立核对，避免并入无关文件。');
        this.db.prepare("UPDATE work_materials SET delegation_id=?,storage_tier='authorized',expires_at=?,updated_at=? WHERE material_id=?")
          .run(id,at+this._delegationCfg(cfg).archiveTtlMs,at,next[0].material_id);
      }else{
        const edits=this._safeReadCorrections(dlg);
        const entry={correctionId:makeId('corr',at),version:edits.length+1,by:'owner',at};
        if(undo){
          const revoked=new Set(edits.map(e=>e.targetCorrectionId));
          const target=edits.findLast(e=>e.action==='apply'&&!revoked.has(e.correctionId));
          if(!target)return notice('没有可撤销的修正。');
          Object.assign(entry,{action:'revoke',targetCorrectionId:target.correctionId});
        }else{
          const ref=change[1].toLowerCase(), action=change[2];
          const rows=this.getResultDetails(id).tableRows.filter(r=>!r.excluded && r.eventType!=='balance_snapshot' &&
            (ref.startsWith('ev_') ? r.eventId===ref : r.currency==='CNY' && r.amountMinor===Number(ref.slice(0,-1).split('.')[0])*100+Number((ref.slice(0,-1).split('.')[1]||'').padEnd(2,'0'))));
          if(rows.length!==1 || rows[0].identityKind==='ambiguous_non_unique')return notice('未找到唯一交易，请使用明细中的 ev_ 交易编号指定。');
          const category=action.startsWith('改')?action.slice(2):action;
          const advance=category.startsWith('垫付'), exclude=category.startsWith('不算');
          if((advance||exclude)&&rows[0].eventType!=='expense')return notice('该笔不是消费，未自动更改收支方向。');
          const patch=advance?{eventType:'advance_out',category:'垫付'}:exclude?{exclude:true,reason:'owner_excluded'}:{category};
          Object.assign(entry,{action:'apply',targetEventId:rows[0].eventId,patch});
        }
        this.db.prepare('UPDATE work_delegations SET corrections_json=? WHERE delegation_id=?').run(this._encJson([...edits,entry],'corr:'+id),id);
      }
      this.db.prepare("UPDATE work_delegations SET input_version=input_version+1,status='pending',next_process_at=0,processing_attempts=0,updated_at=? WHERE delegation_id=?").run(at,id);
      return true;
    });
  }


  createFromTrustedInbound({ userId, conversationKey, messageId, text, isQuoted = false, isForwarded = false, replyToMessageId = '' }) {
    const cfg = this.getConfig();
    const dCfg = this._delegationCfg(cfg);
    if (!dCfg.enabled) return { created: false, reason: 'disabled' };
    const roleId = this._roleId(cfg);
    const ownerQQ = this._ownerQQ(cfg);
    const isOwner = Boolean(ownerQQ && String(userId) === ownerQQ);
    const isDirectPrivate = isOwner && conversationKey === `private:${ownerQQ}`;
    if(this._processor?.bookMode && /账单|账本|流水/.test(text) && /整理|核对|对账|查重|去重/.test(text) && !/[?？]/.test(text)) {
      text = String(text).replace(/整理成(?:一个)?(?:Excel|表格)/ig,'整理成表格');
      if(!TABLE_OUTPUT_RE.test(text) && /出表|做成表|发给我|Excel|(?:帮我|请).*(?:整理|核对|对账)/i.test(text)) text+=' 给我表格';
      if(TABLE_OUTPUT_RE.test(text) && !RECONCILE_ACTION_RE.test(text)) text+=' 核对';
    }
    const intent = detectDelegationIntent(text, {
      isOwner,
      isDirectPrivate,
      isGroup: String(conversationKey || '').startsWith('group:'),
      isQuoted,
      isForwarded,
    });
    if (this._processor?.bookMode && /(?:能否|可不可以|能不能|可以吗|怎么|如何|能吗|能帮|如果|假如|等我|稍后再|暂不|不要|不想|不许|禁止|无需|先不|别|吗)/.test(text)) return {created:false,reason:'not_explicit_delegation'};
    if (!intent.matched) return { created: false, reason: intent.reason };

    const msgId = String(messageId || '').trim();
    if (!msgId) return { created: false, reason: 'missing_message_id' };
    const dedupKey = `${roleId}:${conversationKey}:${msgId}`;
    const existing = this.db.prepare('SELECT * FROM work_delegations WHERE dedup_key=?').get(dedupKey);
    if (existing) {
      return { created: false, duplicate: true, delegation: this._mapDelegation(existing) };
    }

    const at = nowSafe(this.now);
    const item = this.ledger.create({
      title: '受托核对纠重并出表',
      sourceText: this._processor?.bookMode ? '主人私聊账本核对委托' : String(text || '').slice(0,500),
      acceptanceCriteria: ['核对获准材料并去重', '交付可核验表格结果或明确缺口说明'],
      autoFollowUp: false,
      sourceChannel: 'owner_private_verified',
    });
    const delegationId = makeId('dlg', at);
    const rawText = String(text || '');
    const requiredParts = requiredPartsForIntent(intent.kind);
    const expectedMaterialCount = Math.max(1, Number(intent.expectedMaterialCount) || 1);
    const requiredPlatforms = intent.requiredPlatforms && typeof intent.requiredPlatforms === 'object' ? intent.requiredPlatforms : {};
    const requiredPlatformKeys = Object.keys(requiredPlatforms).filter((k) => Number(requiredPlatforms[k]) > 0);
    const requiresPhysicalAttachments = intent.requiresPhysicalAttachments ? 1 : 0;

    this._tx(() => {
      this._reconcileWorkItemsTx(roleId, at);
      this.db.prepare(`INSERT INTO work_delegations(delegation_id,work_item_id,role_id,owner_qq,conversation_key,source_message_id,dedup_key,intent_kind,rule_version,input_version,result_version,status,corrections_json,required_parts_json,expected_material_count,required_platforms_json,requires_physical_attachments,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,1,0,'pending',?,?,?,?,?,?,?)`)
        .run(delegationId, item.id, roleId, ownerQQ, conversationKey, msgId, dedupKey, intent.kind, intent.ruleVersion, this._encJson([], `corr:${delegationId}`), JSON.stringify(requiredParts), expectedMaterialCount, JSON.stringify(requiredPlatforms), requiresPhysicalAttachments, at, at);

      // 仅读取尚未过期且未归属的 staging 材料，绝不从长期 authorized 池推定授权。
      const staged = this.db.prepare(`
        SELECT * FROM work_materials
        WHERE role_id=? AND owner_qq=? AND conversation_key=? AND delegation_id IS NULL AND storage_tier='staging'
          AND deleted_at IS NULL AND (expires_at IS NULL OR expires_at>?)
        ORDER BY created_at ASC
      `).all(roleId, ownerQQ, conversationKey, at);

      const enqueueClarify = (amb, partKey, noticeText) => {
        this.db.prepare("UPDATE work_delegations SET status='needs_materials', ambiguity_json=?, updated_at=? WHERE delegation_id=?")
          .run(JSON.stringify(amb), at, delegationId);
        const curDlg = this.db.prepare('SELECT * FROM work_delegations WHERE delegation_id=?').get(delegationId);
        if (curDlg) {
          this._enqueueNoticeTx({
            dlg: curDlg,
            partKey,
            text: noticeText,
            at,
            maxAttempts: dCfg.maxSendAttempts,
          });
        }
      };

      const authorizeMaterials = (list) => {
        for (const m of list) {
          this.db.prepare("UPDATE work_materials SET delegation_id=?, storage_tier='authorized', expires_at=?, updated_at=? WHERE material_id=?")
            .run(delegationId, at + dCfg.archiveTtlMs, at, m.material_id);
        }
      };

      const mentionedCodes = [...new Set([...rawText.matchAll(/\b(M-[A-F0-9]{6})\b/gi)].map((x) => x[1].toUpperCase()))];
      const mentionedCodeSet = new Set(mentionedCodes);
      const explicitSelected = [];
      for (const m of staged) {
        const code = m.ref_code || materialCode(m.material_id);
        const decName = this._decryptMaterialName(m);
        const byCode = mentionedCodeSet.has(code);
        const byName = decName && rawText.includes(decName);
        const byReply = replyToMessageId && m.source_message_id === String(replyToMessageId);
        if (byCode || byName || byReply) explicitSelected.push(m);
      }

      if (mentionedCodes.length > 0) {
        const foundCodes = new Set(explicitSelected.map((m) => m.ref_code || materialCode(m.material_id)));
        const unknownCodes = mentionedCodes.filter((c) => !foundCodes.has(c));
        if (unknownCodes.length > 0) {
          const availableCodes = staged.map((m) => m.ref_code || materialCode(m.material_id));
          enqueueClarify(
            [{ reason: 'unknown_material_code', unknownCodes, candidateMaterialCodes: availableCodes }],
            `clarify:unknown:${delegationCode(delegationId)}`,
            `委托 ${delegationCode(delegationId)} 中引用的材料代号不存在或已失效（${unknownCodes.join('、')}）。${availableCodes.length ? `当前可用暂存材料：${availableCodes.join('、')}，请回复「确认使用 M-代号」指定。` : '请重新发送需要核对的表格材料。'}`,
          );
        } else {
          authorizeMaterials(explicitSelected);
        }
      } else if (explicitSelected.length > 0) {
        authorizeMaterials(explicitSelected);
      } else if (intent.quantityAmbiguous) {
        // S2：输入材料数量表达存在歧义（如“这几份”“多份”“2-3份”“两三份”或总份数与分平台数量冲突）时保守澄清，绝不按 1 份误交付
        const candCodes = staged
          .filter((m) => m.purpose_tag === 'ledger_tabular' || m.purpose_tag === 'tabular')
          .map((m) => m.ref_code || materialCode(m.material_id));
        enqueueClarify(
          [{
            reason: 'ambiguous_material_quantity',
            detail: intent.quantityAmbiguityReason || 'ambiguous_quantity',
            candidateMaterialCodes: candCodes,
          }],
          `clarify:qty:${delegationCode(delegationId)}`,
          `委托 ${delegationCode(delegationId)} 中指定的材料数量不明确（${intent.quantityAmbiguityReason || 'ambiguous_quantity'}），暂未自动核算。${candCodes.length ? `当前暂存材料：${candCodes.join('、')}，请回复「确认使用 M-代号」明确选择，或重新说明准确份数。` : '请补充准确材料份数并发送对应账单文件。'}`,
        );
      } else if (staged.length) {
        // 检查同会话是否已存在尚未进入结果阶段的活跃委托（pending/needs_materials）；若并存，先澄清归属，不盲目吞入暂存件。
        const otherActive = this.db.prepare(`
          SELECT d.delegation_id FROM work_delegations d
          JOIN work_items w ON w.id = d.work_item_id
          WHERE d.role_id=? AND d.owner_qq=? AND d.conversation_key=? AND d.delegation_id!=?
            AND d.status IN ('pending','needs_materials')
            AND w.status NOT IN ('cancelled','paused','done')
        `).all(roleId, ownerQQ, conversationKey, delegationId);

        const isTabularTag = (tag) => tag === 'ledger_tabular' || tag === 'tabular';
        const readable = staged.filter((m) => isTabularTag(m.purpose_tag));
        const recentReadable = readable.filter((m) => (at - Number(m.created_at || 0)) <= dCfg.recentAttachWindowMs);
        const historicalReadable = readable.filter((m) => (at - Number(m.created_at || 0)) > dCfg.recentAttachWindowMs);
        const strongRecent = recentReadable.filter((m) => m.purpose_tag === 'ledger_tabular');
        const neutralRecent = recentReadable.filter((m) => m.purpose_tag === 'tabular');

        if (otherActive.length > 0 && readable.length > 0) {
          const matCodes = readable.map((m) => m.ref_code || materialCode(m.material_id));
          const dlgCodes = otherActive.map((d) => delegationCode(d.delegation_id));
          enqueueClarify(
            [{ reason: 'multiple_active_delegations', candidateMaterialCodes: matCodes, activeDelegationCodes: dlgCodes }],
            `clarify:multi:${delegationCode(delegationId)}`,
            `新建委托 ${delegationCode(delegationId)} 时发现另有待处理委托（${dlgCodes.join('、')}）与未归属材料（${matCodes.join('、')}），请回复确认使用哪组材料。`,
          );
        } else if (recentReadable.length === 0 && historicalReadable.length > 0) {
          const matCodes = historicalReadable.map((m) => m.ref_code || materialCode(m.material_id));
          enqueueClarify(
            [{ reason: 'historical_materials_need_confirmation', candidateMaterialCodes: matCodes }],
            `clarify:hist:${delegationCode(delegationId)}`,
            `委托 ${delegationCode(delegationId)} 未发现刚发送的表格材料，仅找到较早暂存文件（${matCodes.join('、')}），未自动授权。请回复「确认使用 M-代号」指定要纳入的文件。`,
          );
        } else if (strongRecent.length > 0 && neutralRecent.length > 0) {
          // 同时存在强账单特征与弱关联/未确认用途的表格文件时，不自动扩大授权范围，保留在 staging 并列安全代号澄清。
          const allCodes = recentReadable.map((m) => m.ref_code || materialCode(m.material_id));
          const strongCodes = strongRecent.map((m) => m.ref_code || materialCode(m.material_id));
          const unconfirmedCodes = neutralRecent.map((m) => m.ref_code || materialCode(m.material_id));
          enqueueClarify(
            [{
              reason: 'mixed_material_candidates',
              candidateMaterialCodes: allCodes,
              strongMaterialCodes: strongCodes,
              unconfirmedMaterialCodes: unconfirmedCodes,
            }],
            `clarify:mixed:${delegationCode(delegationId)}`,
            `委托 ${delegationCode(delegationId)} 检测到多份候选表格（疑似账单：${strongCodes.join('、')}；用途未确认：${unconfirmedCodes.join('、')}），未自动授权。请回复「确认使用 M-代号」明确选择要核对的材料。`,
          );
        } else if (strongRecent.length > 0) {
          // S1/B1：若指令仅明确指向特定平台（如“只核对微信账单”“只核对银行账单”），仅排除明确属于其他纯平台的独立文件；
          // 混合工作簿（sniffed === 'mixed'）或未知嗅探仍进入解析阶段做权威明细校验并保守阻断，绝不静默丢弃或越范围核算
          const scopedStrong = requiredPlatformKeys.length > 0
            ? strongRecent.filter((m) => {
              try {
                const blob = m.vault_key ? this.vault.readBlob(m.vault_key, m.content_sha256 || '') : null;
                const sniffed = blob ? sniffWalletPlatformFromBytes(blob) : '';
                if (sniffed === 'wechat' || sniffed === 'alipay' || sniffed === 'bank') {
                  return requiredPlatformKeys.includes(sniffed);
                }
                return true;
              } catch {
                return true;
              }
            })
            : strongRecent;
          if (scopedStrong.some(m=>['qq_deferred','attachment_url_rejected'].includes(m.missing_reason)) &&
              intent.expectedMaterialCount>0 && scopedStrong.length>intent.expectedMaterialCount && dCfg.ownerQqFileFallback) {
            const codes=scopedStrong.map(m=>m.ref_code);
            enqueueClarify([{reason:'ambiguous_material_candidates',candidateMaterialCodes:codes}], 'clarify:deferred:'+delegationCode(delegationId),
              '待取附件多于指定份数，请回复「确认使用 M-代号」选择材料。按接收顺序的代号为 '+codes.join('、'));
          } else if (scopedStrong.length > 0) authorizeMaterials(scopedStrong);
        } else if (neutralRecent.length > 0) {
          const distinctContents = new Set(neutralRecent.map((m) => m.content_sha256)).size;
          const extFamilies = new Set(neutralRecent.map((m) => {
            const name = this._decryptMaterialName(m);
            const ext = path.extname(name).toLowerCase();
            return SPREADSHEET_EXTS.has(ext) ? 'sheet' : 'delimited';
          }));
          if (distinctContents <= 2 && extFamilies.size === 1 && historicalReadable.length === 0) {
            authorizeMaterials(neutralRecent);
          } else {
            const allCodes = readable.map((m) => m.ref_code || materialCode(m.material_id));
            enqueueClarify(
              [{ reason: 'ambiguous_material_candidates', candidateMaterialCodes: allCodes }],
              `clarify:ambcand:${delegationCode(delegationId)}`,
              `委托 ${delegationCode(delegationId)} 检测到多份用途未确认的候选表格（${allCodes.join('、')}），未自动授权。请回复「确认使用 M-代号」明确选择要纳入的材料。`,
            );
          }
        }
      }
    });

    this.logger?.info?.('delegation', 'created', { delegationId, refCode: delegationCode(delegationId), workItemId: item.id, kind: intent.kind });
    return { created: true, duplicate: false, delegation: this._mapDelegation(this.db.prepare('SELECT * FROM work_delegations WHERE delegation_id=?').get(delegationId)) };
  }

  resolveTrustedInbound({ userId, conversationKey, messageId, text, replyToMessageId = '' }) {
    const cfg = this.getConfig();
    const dCfg = this._delegationCfg(cfg);
    if (!dCfg.enabled) return { handled: false, reason: 'disabled' };
    const roleId = this._roleId(cfg);
    const ownerQQ = this._ownerQQ(cfg);
    if (!ownerQQ || String(userId) !== ownerQQ || conversationKey !== `private:${ownerQQ}`) {
      return { handled: false, reason: 'unauthorized_scope' };
    }
    const rawText = String(text || '').trim();
    if (!rawText) return { handled: false };

    const at = nowSafe(this.now);
    let targetDlg = this._findDelegationBySafeCode(roleId, ownerQQ, conversationKey, rawText);
    if (!targetDlg && replyToMessageId) {
      targetDlg = this._findNoticeDelegationByMessageId(roleId, ownerQQ, conversationKey, replyToMessageId);
    }

    // 1. 确认歧义材料：支持单选或多选子集，例如「确认使用 M-XXXXXX」或「确认使用 M-XXXXXX M-YYYYYY」
    if (/(?:确认使用|确认|选择|选用|使用|用)\s*M-[A-F0-9]{6}/i.test(rawText)) {
      const chosenCodes = [...new Set([...rawText.matchAll(/\b(M-[A-F0-9]{6})\b/gi)].map((x) => x[1].toUpperCase()))];
      if (!targetDlg) {
        const candidates = this.db.prepare(`
          SELECT d.* FROM work_delegations d
          JOIN work_items w ON w.id = d.work_item_id
          WHERE d.role_id=? AND d.owner_qq=? AND d.conversation_key=? AND d.status='needs_materials'
            AND w.status NOT IN ('cancelled','paused','done')
          ORDER BY d.updated_at DESC
        `).all(roleId, ownerQQ, conversationKey);
        targetDlg = candidates.find((d) => {
          const mats = this.db.prepare('SELECT ref_code FROM work_materials WHERE delegation_id=? AND deleted_at IS NULL').all(d.delegation_id);
          const ambList = safeJson(d.ambiguity_json, []);
          return chosenCodes.some((code) => (
            mats.some((m) => m.ref_code === code)
            || ambList.some((a) => Array.isArray(a.candidateMaterialCodes) && a.candidateMaterialCodes.includes(code))
          ));
        }) || (candidates.length === 1 ? candidates[0] : null);
      }
      if (!targetDlg) return { handled: false, reason: 'delegation_not_found' };
      const wi = this.db.prepare('SELECT status FROM work_items WHERE id=?').get(targetDlg.work_item_id);
      if (!wi || ['cancelled', 'paused', 'done'].includes(wi.status) || targetDlg.status === 'cancelled') {
        return { handled: false, reason: 'delegation_inactive' };
      }

      let resolved = false;
      let unknownCodes = [];
      this._tx(() => {
        const chosenMats = [];
        for (const code of chosenCodes) {
          const mat = this.db.prepare('SELECT * FROM work_materials WHERE role_id=? AND owner_qq=? AND conversation_key=? AND ref_code=? AND deleted_at IS NULL AND (expires_at IS NULL OR expires_at>?) LIMIT 1')
            .get(roleId, ownerQQ, conversationKey, code, at);
          if (!mat || (mat.delegation_id && mat.delegation_id !== targetDlg.delegation_id)) {
            unknownCodes.push(code);
          } else {
            chosenMats.push(mat);
          }
        }
        if (unknownCodes.length > 0 || chosenMats.length === 0) return;

        const chosenByName = new Map();
        for (const m of chosenMats) {
          if (!chosenByName.has(m.filename_hash)) chosenByName.set(m.filename_hash, new Set());
          chosenByName.get(m.filename_hash).add(m.material_id);
        }
        for (const chosenMat of chosenMats) {
          if (chosenMat.delegation_id === targetDlg.delegation_id) {
            const keepIds = chosenByName.get(chosenMat.filename_hash);
            const siblings = this.db.prepare('SELECT material_id FROM work_materials WHERE delegation_id=? AND filename_hash=? AND deleted_at IS NULL')
              .all(targetDlg.delegation_id, chosenMat.filename_hash);
            for (const sib of siblings) {
              if (!keepIds.has(sib.material_id)) {
                this.db.prepare("UPDATE work_materials SET storage_tier='superseded', parse_status='superseded', updated_at=? WHERE material_id=?")
                  .run(at, sib.material_id);
              }
            }
          } else if (!chosenMat.delegation_id) {
            this.db.prepare("UPDATE work_materials SET delegation_id=?, storage_tier='authorized', expires_at=?, updated_at=? WHERE material_id=?")
              .run(targetDlg.delegation_id, at + dCfg.archiveTtlMs, at, chosenMat.material_id);
          }
        }
        this.db.prepare("UPDATE work_delegations SET input_version=input_version+1, status='pending', ambiguity_json='[]', missing_json='[]', next_process_at=0, updated_at=? WHERE delegation_id=?")
          .run(at, targetDlg.delegation_id);
        this._invalidateNoticesTx(targetDlg.delegation_id, at, ['status_notice']);
        resolved = true;
      });
      if (unknownCodes.length > 0) {
        return { handled: false, reason: 'unknown_material_code', unknownCodes };
      }
      if (resolved) {
        return { handled: true, action: 'confirm_material', delegationId: targetDlg.delegation_id, refCode: chosenCodes[0], refCodes: chosenCodes };
      }
    }

    // 2. 通过可信 QQ 私聊提交纠正：例如「纠正 G_2=fixed」/「把 G_2 改为 fixed」
    const corrM = /(?:纠正|修正|更正)\s*(?:D-[A-F0-9]{6}\s+)?([A-Za-z0-9_.-]{1,64})\s*(?:=|改为|->|为)\s*([^\s，。；;]{1,64})/i.exec(rawText)
      || /把\s*([A-Za-z0-9_.-]{1,64})\s*(?:改为|改成|纠正为)\s*([^\s，。；;]{1,64})/i.exec(rawText);
    if (corrM && !this._processor?.bookMode) {
      if (!targetDlg) {
        const actives = this.db.prepare(`
          SELECT d.* FROM work_delegations d
          JOIN work_items w ON w.id = d.work_item_id
          WHERE d.role_id=? AND d.owner_qq=? AND d.conversation_key=? AND d.status IN ('pending','needs_materials','ready','delivered')
            AND w.status NOT IN ('cancelled','paused','done')
          ORDER BY d.updated_at DESC
        `).all(roleId, ownerQQ, conversationKey);
        if (actives.length === 1) targetDlg = actives[0];
      }
      if (targetDlg) {
        const updated = this.addCorrection({
          delegationId: targetDlg.delegation_id,
          rowId: corrM[1],
          newTag: corrM[2],
          by: `owner_qq:${messageId || ''}`,
        });
        return { handled: true, action: 'add_correction', delegation: updated };
      }
    }

    return { handled: false };
  }

  findActiveByScope({ roleId, ownerQQ, conversationKey, sourceMessageId = '' }) {
    if (sourceMessageId) {
      const r = this.db.prepare("SELECT * FROM work_delegations WHERE role_id=? AND owner_qq=? AND conversation_key=? AND source_message_id=? AND status!='cancelled' LIMIT 1")
        .get(roleId, ownerQQ, conversationKey, sourceMessageId);
      if (r) return this._mapDelegation(r);
    }
    const r = this.db.prepare("SELECT * FROM work_delegations WHERE role_id=? AND owner_qq=? AND conversation_key=? AND status IN ('pending','needs_materials','ready') ORDER BY created_at DESC LIMIT 1")
      .get(roleId, ownerQQ, conversationKey);
    return r ? this._mapDelegation(r) : null;
  }

  addCorrection(correction = {}) {
    const delegationId = String(correction.delegationId || '').trim();
    const row = this.db.prepare('SELECT * FROM work_delegations WHERE delegation_id=?').get(delegationId);
    if (!row) throw new Error('delegation_not_found');
    if (row.status === 'cancelled') throw new Error('delegation_cancelled');
    const wi = this.db.prepare('SELECT status FROM work_items WHERE id=?').get(row.work_item_id);
    if (wi && wi.status === 'cancelled') throw new Error('work_item_cancelled');
    if (wi && wi.status === 'done') throw new Error('work_item_done');

    const at = nowSafe(this.now);
    const list = this._safeReadCorrections(row);
    const entry = {
      correctionId: String(correction.correctionId || makeId('corr', at)),
      version: Number(correction.version) || (list.length + 1),
      action: String(correction.action || 'apply').trim().toLowerCase() === 'revoke' ? 'revoke' : 'apply',
      rowId: String(correction.rowId || ''),
      newTag: String(correction.newTag || ''),
      ...(correction.targetEventId ? { targetEventId: String(correction.targetEventId) } : {}),
      ...(correction.targetCorrectionId ? { targetCorrectionId: String(correction.targetCorrectionId) } : {}),
      ...(correction.patch && typeof correction.patch === 'object' ? { patch: correction.patch } : {}),
      by: String(correction.by || 'owner'),
      at,
    };
    list.push(entry);
    const encList = this._encJson(list, `corr:${delegationId}`);

    this._tx(() => {
      const isPaused = wi?.status === 'paused' || row.status === 'paused';
      const nextStatus = isPaused ? 'paused' : 'pending';
      const nextPausedFrom = isPaused ? 'pending' : '';
      this.db.prepare('UPDATE work_delegations SET corrections_json=?, input_version=input_version+1, status=?, paused_from_status=?, next_process_at=0, updated_at=? WHERE delegation_id=?')
        .run(encList, nextStatus, nextPausedFrom, at, delegationId);
      this.db.prepare("UPDATE work_deliveries SET status='superseded', updated_at=? WHERE delegation_id=? AND status IN ('pending','failed_retryable','claiming') AND part_kind IN ('text','table_file','status_notice')")
        .run(at, delegationId);
    });
    return this._mapDelegation(this.db.prepare('SELECT * FROM work_delegations WHERE delegation_id=?').get(delegationId));
  }

  cancelDelegation(delegationId, { by = 'owner', reason = '' } = {}) {
    const row = this.db.prepare('SELECT * FROM work_delegations WHERE delegation_id=?').get(String(delegationId || ''));
    if (!row) throw new Error('delegation_not_found');
    const at = nowSafe(this.now);
    this._tx(() => {
      this.db.prepare("UPDATE work_delegations SET status='cancelled', cancelled_at=?, last_error_code=?, processing_claim_token='', processing_lease_until=NULL, updated_at=? WHERE delegation_id=?")
        .run(at, String(reason || 'cancelled').slice(0, 60), at, row.delegation_id);
      this.db.prepare("UPDATE work_deliveries SET status='cancelled', updated_at=? WHERE delegation_id=? AND status IN ('pending','failed_retryable','claiming')")
        .run(at, row.delegation_id);
    });
    try { this.ledger.setStatusByOwner(row.work_item_id, 'cancelled', { by, note: reason }); } catch {}
    return this._mapDelegation(this.db.prepare('SELECT * FROM work_delegations WHERE delegation_id=?').get(row.delegation_id));
  }

  deleteMaterial(materialId) {
    const row = this.db.prepare('SELECT * FROM work_materials WHERE material_id=?').get(String(materialId || ''));
    if (!row) return { ok: false, reason: 'not_found' };
    const at = nowSafe(this.now);
    const res = purgeSingleMaterialRecord(this.db, this.vault, row, at, 'deleted_by_owner');
    return { ok: true, materialId: row.material_id, blobRemoved: res.blobRemoved };
  }

  purgeExpired({ now = null } = {}) {
    const at = now === null || now === undefined ? nowSafe(this.now) : Number(now);
    return purgeExpiredWithDbAndVault(this.db, this.vault, at);
  }

  _enqueueNoticeTx({ dlg, partKey, text, at, maxAttempts }) {
    const dedupKey = `${dlg.delegation_id}:${partKey}`;
    const existing = this.db.prepare('SELECT delivery_id FROM work_deliveries WHERE dedup_key=?').get(dedupKey);
    if (existing) return existing.delivery_id;
    const deliveryId = makeId('dlv', at);
    const payloadEnc = this._encJson({ text }, `dlv:${dlg.delegation_id}:${partKey}`);
    this.db.prepare(`INSERT INTO work_deliveries(delivery_id,delegation_id,work_item_id,result_version,input_version,part_kind,part_key,dedup_key,target_role_id,target_owner_qq,target_conversation_key,status,attempts,max_attempts,next_attempt_at,payload_json,created_at,updated_at)
      VALUES (?,?,?,?,?,'status_notice',?,?,?,?,?,'pending',0,?,?,?,?,?)`)
      .run(deliveryId, dlg.delegation_id, dlg.work_item_id, Number(dlg.result_version) || 0, Number(dlg.input_version) || 1, partKey, dedupKey, dlg.role_id, dlg.owner_qq, dlg.conversation_key, maxAttempts, at, payloadEnc, at, at);
    return deliveryId;
  }

  _claimDelegationForProcessing(delegationId, at, dCfg) {
    const claimToken = makeId('pclaim', at);
    return this._tx(() => {
      const dlg = this.db.prepare('SELECT * FROM work_delegations WHERE delegation_id=?').get(delegationId);
      if (!dlg || dlg.status !== 'pending') return null;
      if (Number(dlg.next_process_at) > at) return null;
      const wi = this.db.prepare('SELECT status FROM work_items WHERE id=?').get(dlg.work_item_id);
      if (!wi || ['paused', 'cancelled', 'done'].includes(wi.status)) return null;
      if (dlg.processing_claim_token && dlg.processing_lease_until && Number(dlg.processing_lease_until) > at) {
        return null;
      }
      const leaseUntil = at + dCfg.processingLeaseMs;
      const info = this.db.prepare(`
        UPDATE work_delegations
        SET processing_claim_token=?, processing_claimed_at=?, processing_lease_until=?, processing_attempts=processing_attempts+1, updated_at=?
        WHERE delegation_id=? AND status='pending' AND next_process_at<=?
          AND (processing_claim_token='' OR processing_lease_until IS NULL OR processing_lease_until<=?)
      `).run(claimToken, at, leaseUntil, at, delegationId, at, at);
      if (!info || Number(info.changes) !== 1) return null;
      return { row: this.db.prepare('SELECT * FROM work_delegations WHERE delegation_id=?').get(delegationId), claimToken };
    });
  }

  _releaseProcessingClaim(delegationId, claimToken, at, patch = {}) {
    this._tx(() => {
      const cur = this.db.prepare('SELECT * FROM work_delegations WHERE delegation_id=?').get(delegationId);
      if (!cur || cur.processing_claim_token !== claimToken) return;
      const status = patch.status || cur.status;
      const nextProcessAt = patch.nextProcessAt !== undefined ? patch.nextProcessAt : cur.next_process_at;
      const errCode = patch.lastErrorCode !== undefined ? patch.lastErrorCode : cur.last_error_code;
      this.db.prepare(`
        UPDATE work_delegations
        SET status=?, next_process_at=?, last_error_code=?, processing_claim_token='', processing_lease_until=NULL, updated_at=?
        WHERE delegation_id=? AND processing_claim_token=?
      `).run(status, nextProcessAt, errCode, at, delegationId, claimToken);
      if (patch.noticeText && patch.noticeKey) {
        this._enqueueNoticeTx({
          dlg: cur,
          partKey: patch.noticeKey,
          text: patch.noticeText,
          at,
          maxAttempts: patch.maxAttempts || 3,
        });
      }
    });
  }

  _isDelegationActiveForCommit(cur, wi, claimToken, expectedInputVersion, cfg, dCfg) {
    if (!dCfg.enabled || this.isStopped()) return false;
    if (!cur || cur.status !== 'pending') return false;
    if (!wi || ['paused', 'cancelled', 'done'].includes(wi.status)) return false;
    if (cur.processing_claim_token !== claimToken) return false;
    if (Number(cur.input_version) !== expectedInputVersion) return false;
    if (cur.role_id !== this._roleId(cfg) || cur.owner_qq !== this._ownerQQ(cfg)) return false;
    return true;
  }

  async _loadAuthorizedQqMaterial(m, dlg, token, limits) {
    const db=this.db, id=dlg.delegation_id, owner=dlg.owner_qq;
    const active=()=>{
      const cfg=this.getConfig(), policy=this._delegationCfg(cfg);
      const cur=db.prepare('SELECT * FROM work_delegations WHERE delegation_id=?').get(id);
      const wi=db.prepare('SELECT status FROM work_items WHERE id=?').get(dlg.work_item_id);
      const now=nowSafe(this.now);
      return policy.ownerQqFileFallback && !policy.allowedHosts.length && this._processor?.bookMode &&
        this._isDelegationActiveForCommit(cur,wi,token,Number(dlg.input_version),cfg,policy) &&
        cur.processing_lease_until>now && cur.conversation_key==='private:'+owner &&
        !!db.prepare("SELECT 1 FROM work_materials WHERE material_id=? AND delegation_id=? AND role_id=? AND owner_qq=? AND conversation_key=? AND storage_tier='authorized' AND deleted_at IS NULL AND expires_at>? AND content_sha256=?")
          .get(m.material_id,id,dlg.role_id,owner,cur.conversation_key,now,m.content_sha256);
    };
    if (!active()) return;
    try {
      const msg=await this.onebot.getMsg(m.source_message_id);
      if (!active() || String(msg?.sender?.user_id ?? msg?.user_id)!==owner ||
          (msg.user_id!=null && String(msg.user_id)!==owner) || msg.message_type!=='private' ||
          String(msg.message_id)!==m.source_message_id || !Array.isArray(msg.message)) throw new Error('scope');
      const matches=msg.message.filter(seg=>{
        const d=seg.data, fid=d?.file_id||d?.id;
        if(seg.type!=='file'||!fid)return false;
        const name=String(d.name||d.file||'').slice(0,200);
        return 'missing_'+sha256Hex([m.source_message_id,fid,name].join(':'))===m.content_sha256;
      });
      if(matches.length!==1) throw new Error('identity');
      const d=matches[0].data, expectedSize=Number(d.file_size||d.size);
      if(!Number.isSafeInteger(expectedSize)||expectedSize<1||expectedSize>limits.maxFileBytes) throw new Error('size');
      const fresh=await this.onebot.getPrivateFileUrl(owner,d.file_id||d.id,d.file_hash||'');
      if(!active())return;
      const bytes=await this.fetchAuthorizedQqFile(fresh?.url,{active,expectedSize,maxBytes:limits.maxFileBytes,timeoutMs:limits.fetchTimeoutMs});
      if(!Buffer.isBuffer(bytes)||bytes.length!==expectedSize)throw new Error('size');
      if(!active())return;
      const digest=sha256Hex(bytes);
      this._tx(()=>{
        if(!active())return;
        const same=db.prepare("SELECT material_id,vault_key FROM work_materials WHERE delegation_id=? AND content_sha256=? AND deleted_at IS NULL AND vault_key!='' AND alias_of_material_id='' AND parse_status IN ('pending','parsed')").get(id,digest);
        const now=nowSafe(this.now), vk=same?.vault_key||makeId('vk',now);
        if(!same)this.vault.writeBlob(vk,bytes);
        db.prepare("UPDATE work_materials SET content_sha256=?,byte_size=?,vault_key=?,alias_of_material_id=?,parse_status='pending',missing_reason='',updated_at=? WHERE material_id=?")
          .run(digest,bytes.length,vk,same?.material_id||'',now,m.material_id);
      });
    } catch {
      if(active())db.prepare("UPDATE work_materials SET parse_status='missing',missing_reason='qq_file_unavailable',updated_at=? WHERE material_id=?").run(nowSafe(this.now),m.material_id);
    }
  }

  async _processClaimedDelegation(dlgRow, claimToken, at, dCfg) {
    const dlgCode = delegationCode(dlgRow.delegation_id);
    try {
      const freshCfg0 = this.getConfig();
      const freshDCfg0 = this._delegationCfg(freshCfg0);
      const wi0 = this.db.prepare('SELECT status FROM work_items WHERE id=?').get(dlgRow.work_item_id);
      if (!this._isDelegationActiveForCommit(dlgRow, wi0, claimToken, Number(dlgRow.input_version) || 1, freshCfg0, freshDCfg0)) {
        this._releaseProcessingClaim(dlgRow.delegation_id, claimToken, at);
        return { ok: false, reason: 'inactive_before_process' };
      }

      if (!this._processor) {
        this._tx(() => {
          const cur = this.db.prepare('SELECT * FROM work_delegations WHERE delegation_id=?').get(dlgRow.delegation_id);
          if (!cur || cur.processing_claim_token !== claimToken || cur.status !== 'pending') return;
          this.db.prepare("UPDATE work_delegations SET status='failed', last_error_code='processor_unavailable', processing_claim_token='', processing_lease_until=NULL, updated_at=? WHERE delegation_id=? AND processing_claim_token=?")
            .run(at, dlgRow.delegation_id, claimToken);
          this._enqueueNoticeTx({
            dlg: cur,
            partKey: 'blocked:processor_unavailable',
            text: `委托 ${dlgCode} 已收到并保存材料清单，但当前未接入正式核算器，未执行计算。`,
            at,
            maxAttempts: dCfg.maxSendAttempts,
          });
        });
        return { ok: false, reason: 'processor_unavailable' };
      }

      const expectedInputVersion = Number(dlgRow.input_version) || 1;
      const ruleVersion = this._processor.ruleVersion || dlgRow.rule_version || DELEGATION_RULE_VERSION;
      const getMats = ()=>this.db.prepare('SELECT * FROM work_materials WHERE delegation_id=? AND deleted_at IS NULL ORDER BY created_at ASC').all(dlgRow.delegation_id);
      let mats = getMats();
      const deferred=mats.filter(m=>['qq_deferred','attachment_url_rejected'].includes(m.missing_reason) && m.content_sha256.startsWith('missing_') && m.storage_tier==='authorized');
      if(deferred.length && freshDCfg0.ownerQqFileFallback && !freshDCfg0.allowedHosts.length){
        for(const m of deferred)await this._loadAuthorizedQqMaterial(m,dlgRow,claimToken,freshDCfg0);
        mats=getMats();
        if(mats.some(m=>m.missing_reason==='qq_deferred' && m.expires_at>nowSafe(this.now))){
          this._releaseProcessingClaim(dlgRow.delegation_id,claimToken,at);
          return {ok:false,reason:'qq_deferred'};
        }
      }

      if (Number(dlgRow.result_version)>0 && deferred.length===1 && mats.some(m=>
          m.material_id===deferred[0].material_id && m.alias_of_material_id && m.parse_status==='pending')) {
        const skipped=this._tx(()=>{
          const cur=this.db.prepare('SELECT * FROM work_delegations WHERE delegation_id=?').get(dlgRow.delegation_id);
          const wi=this.db.prepare('SELECT status FROM work_items WHERE id=?').get(dlgRow.work_item_id);
          const cfg=this.getConfig();
          if(!this._isDelegationActiveForCommit(cur,wi,claimToken,expectedInputVersion,cfg,this._delegationCfg(cfg)))return false;
          const prev=this.db.prepare("SELECT input_version,rule_version FROM work_result_versions WHERE delegation_id=? AND is_current=1").get(cur.delegation_id);
          if(!prev || prev.input_version+1!==expectedInputVersion || prev.rule_version!==ruleVersion)return false;
          this.db.prepare("UPDATE work_materials SET parse_status='superseded',storage_tier='superseded' WHERE material_id=?").run(deferred[0].material_id);
          this.db.prepare("UPDATE work_delegations SET status='delivered',input_version=?,processing_claim_token='',processing_lease_until=NULL,updated_at=? WHERE delegation_id=?").run(prev.input_version,at,cur.delegation_id);
          this._enqueueNoticeTx({dlg:{...cur,input_version:prev.input_version},partKey:'book:dup:'+deferred[0].material_id,text:dlgCode+' 相同材料已在账本中，未重新核算。',at,maxAttempts:dCfg.maxSendAttempts});
          return true;
        });
        if(skipped)return {ok:true,duplicate:true};
      }
      if (!mats.length) {
        this._tx(() => {
          const cur = this.db.prepare('SELECT * FROM work_delegations WHERE delegation_id=?').get(dlgRow.delegation_id);
          if (!cur || cur.processing_claim_token !== claimToken || Number(cur.input_version) !== expectedInputVersion) return;
          this.db.prepare("UPDATE work_delegations SET status='needs_materials', missing_json=?, processing_claim_token='', processing_lease_until=NULL, updated_at=? WHERE delegation_id=? AND input_version=?")
            .run(JSON.stringify([{ kind: 'no_materials', code: 'G-NONE' }]), at, dlgRow.delegation_id, expectedInputVersion);
          this._enqueueNoticeTx({
            dlg: cur,
            partKey: `gap:no_materials:v${expectedInputVersion}`,
            text: `委托 ${dlgCode} 暂未关联有效表格材料，请回复本消息并附表格文件（或注明代号 ${dlgCode}）。`,
            at,
            maxAttempts: dCfg.maxSendAttempts,
          });
        });
        return { ok: false, reason: 'no_materials' };
      }

      const validByName = new Map();
      for (const m of mats) {
        if (m.parse_status !== 'corrupted' && m.parse_status !== 'missing' && m.parse_status !== 'superseded') {
          const list = validByName.get(m.filename_hash) || [];
          if (!list.some((x) => x.content_sha256 === m.content_sha256)) list.push(m);
          validByName.set(m.filename_hash, list);
        }
      }
      const latestValidByName = new Map();
      const ambiguity = [];
      for (const [fnHash, list] of validByName.entries()) {
        latestValidByName.set(fnHash, list[list.length - 1]);
        if (list.length > 1) {
          ambiguity.push({
            filenameHash: fnHash.slice(0, 12),
            candidateMaterialIds: list.map((x) => x.material_id),
            candidateMaterialCodes: list.map((x) => x.ref_code || materialCode(x.material_id)),
            details: list.map((x) => ({
              code: x.ref_code || materialCode(x.material_id),
              versionNo: Number(x.version_no) || 1,
              byteSize: Number(x.byte_size) || 0,
              digest: String(x.content_sha256 || '').slice(0, 8),
            })),
            reason: 'same_name_different_content',
          });
        }
      }

      if (ambiguity.length) {
        const ambDigest = sha256Hex(JSON.stringify(ambiguity)).slice(0, 12);
        const desc = ambiguity.map((g) => g.details.map((d) => `${d.code}(v${d.versionNo},${d.byteSize}B,#${d.digest})`).join(' / ')).join('；');
        this._tx(() => {
          const cur = this.db.prepare('SELECT * FROM work_delegations WHERE delegation_id=?').get(dlgRow.delegation_id);
          if (!cur || cur.processing_claim_token !== claimToken || Number(cur.input_version) !== expectedInputVersion || cur.status === 'cancelled') return;
          this.db.prepare("UPDATE work_delegations SET status='needs_materials', ambiguity_json=?, processing_claim_token='', processing_lease_until=NULL, updated_at=? WHERE delegation_id=? AND input_version=?")
            .run(JSON.stringify(ambiguity), at, dlgRow.delegation_id, expectedInputVersion);
          this._enqueueNoticeTx({
            dlg: cur,
            partKey: `amb:${ambDigest}`,
            text: `委托 ${dlgCode} 检测到同名但内容不同的多份材料：${desc}。请回复「确认 M-代号」指定以哪一版为准，暂不自动覆盖或合并。`,
            at,
            maxAttempts: dCfg.maxSendAttempts,
          });
        });
        return { ok: false, reason: 'needs_confirmation', ambiguity };
      }

      const activeMats = [];
      const missing = [];
      for (const m of mats) {
        if (m.parse_status === 'superseded') continue;
        const latestForName = latestValidByName.get(m.filename_hash);
        if ((m.parse_status === 'corrupted' || m.parse_status === 'missing') && latestForName && latestForName.material_id !== m.material_id && Number(latestForName.version_no) > Number(m.version_no)) {
          continue;
        }
        if (m.expires_at && Number(m.expires_at) <= at) {
          this.db.prepare("UPDATE work_materials SET parse_status='missing', missing_reason='expired', updated_at=? WHERE material_id=?").run(at, m.material_id);
          missing.push({ materialId: m.material_id, refCode: m.ref_code || materialCode(m.material_id), filenameHash: m.filename_hash, reason: 'expired' });
          continue;
        }
        if (m.parse_status === 'missing' || m.parse_status === 'corrupted') {
          missing.push({ materialId: m.material_id, refCode: m.ref_code || materialCode(m.material_id), filenameHash: m.filename_hash, reason: m.missing_reason || m.parse_status });
          continue;
        }
        activeMats.push(m);
      }

      const parsedByCanonical = new Map();
      const sourceRowByCanonical = new Map();
      for (const m of activeMats) {
        const canonicalId = m.alias_of_material_id || m.material_id;
        if (parsedByCanonical.has(canonicalId)) continue;
        const canonRow = canonicalId === m.material_id ? m : this.db.prepare('SELECT * FROM work_materials WHERE material_id=?').get(canonicalId);
        const sourceRow = (canonRow && !canonRow.deleted_at) ? canonRow : m;
        sourceRowByCanonical.set(canonicalId, sourceRow);
        const stepKey = `parse:${canonicalId}`;
        const cp = this.db.prepare('SELECT * FROM work_checkpoints WHERE delegation_id=? AND step_key=? AND input_digest=? AND rule_version=?')
          .get(dlgRow.delegation_id, stepKey, sourceRow.content_sha256, ruleVersion);
        if (cp) {
          const decCp = this._decJson(cp.output_json, `cp:${dlgRow.delegation_id}:${stepKey}:${sourceRow.content_sha256}`);
          parsedByCanonical.set(canonicalId, { materialId: canonicalId, contentSha256: sourceRow.content_sha256, output: decCp });
          continue;
        }

        let rawBytes = null;
        try {
          rawBytes = this.vault.readBlob(sourceRow.vault_key, sourceRow.content_sha256);
        } catch {
          this.db.prepare("UPDATE work_materials SET parse_status='corrupted', missing_reason='vault_integrity_failed', updated_at=? WHERE material_id=?").run(at, m.material_id);
          missing.push({ materialId: m.material_id, refCode: m.ref_code || materialCode(m.material_id), filenameHash: m.filename_hash, reason: 'vault_integrity_failed' });
          continue;
        }
        if (!rawBytes) {
          this.db.prepare("UPDATE work_materials SET parse_status='missing', missing_reason='vault_blob_missing', updated_at=? WHERE material_id=?").run(at, m.material_id);
          missing.push({ materialId: m.material_id, refCode: m.ref_code || materialCode(m.material_id), filenameHash: m.filename_hash, reason: 'vault_blob_missing' });
          continue;
        }
        try {
          const parsed = await this._processor.parseMaterial({ material: this._mapMaterial(sourceRow), rawBytes });
          const cpAad = `cp:${dlgRow.delegation_id}:${stepKey}:${sourceRow.content_sha256}`;
          const outEnc = this._encJson(parsed || {}, cpAad);
          const sumEnc = this._encJson(parsed?.summary || {}, `mat_summary:${sourceRow.material_id}`);
          this.db.prepare(`INSERT OR IGNORE INTO work_checkpoints(checkpoint_id,delegation_id,step_key,input_digest,rule_version,input_version,output_json,completed_at)
            VALUES (?,?,?,?,?,?,?,?)`)
            .run(makeId('cp', at), dlgRow.delegation_id, stepKey, sourceRow.content_sha256, ruleVersion, expectedInputVersion, outEnc, at);
          this.db.prepare("UPDATE work_materials SET parse_status='parsed', missing_reason='', parsed_text_sha256=?, parsed_summary_json=?, updated_at=? WHERE material_id=?")
            .run(sha256Hex(JSON.stringify(parsed || {})), sumEnc, at, sourceRow.material_id);
          parsedByCanonical.set(canonicalId, { materialId: canonicalId, contentSha256: sourceRow.content_sha256, output: parsed });
        } catch (err) {
          const reason = sanitizeCode(err, 'parse_failed');
          this.db.prepare("UPDATE work_materials SET parse_status='corrupted', missing_reason=?, updated_at=? WHERE material_id=?").run(reason, at, sourceRow.material_id);
          missing.push({ materialId: sourceRow.material_id, refCode: sourceRow.ref_code || materialCode(sourceRow.material_id), filenameHash: sourceRow.filename_hash, reason });
        }
      }

      const expectedMaterialCount = Math.max(1, Number(dlgRow.expected_material_count) || 1);
      const requiredPlatforms = safeJson(dlgRow.required_platforms_json, {});
      const reqPlatEntries = Object.entries(requiredPlatforms).filter(([, n]) => Number(n) > 0);
      const allowedPlatforms = reqPlatEntries.map(([p]) => String(p).trim().toLowerCase()).filter(Boolean).sort();
      const allowedPlatformSet = new Set(allowedPlatforms);
      const requiresPhysicalAttachments = Number(dlgRow.requires_physical_attachments) === 1;

      if (expectedMaterialCount > dCfg.maxExpectedMaterials) {
        const exceedMissing = [{
          kind: 'expected_material_count_exceeded',
          refCode: `G-MAX-${dCfg.maxExpectedMaterials}`,
          expectedCount: expectedMaterialCount,
          maxAllowed: dCfg.maxExpectedMaterials,
          reason: `expected_count_${expectedMaterialCount}_exceeds_limit_${dCfg.maxExpectedMaterials}`,
        }];
        this._tx(() => {
          const cur = this.db.prepare('SELECT * FROM work_delegations WHERE delegation_id=?').get(dlgRow.delegation_id);
          if (!cur || cur.processing_claim_token !== claimToken || Number(cur.input_version) !== expectedInputVersion || cur.status === 'cancelled') return;
          this.db.prepare("UPDATE work_delegations SET status='needs_materials', missing_json=?, processing_claim_token='', processing_lease_until=NULL, updated_at=? WHERE delegation_id=? AND input_version=?")
            .run(JSON.stringify(exceedMissing), at, dlgRow.delegation_id, expectedInputVersion);
          this._enqueueNoticeTx({
            dlg: cur,
            partKey: `gap:max:${expectedMaterialCount}`,
            text: `委托 ${dlgCode} 要求核对 ${expectedMaterialCount} 份材料，超出单次处理上限（最多 ${dCfg.maxExpectedMaterials} 份），未执行核算。请分批提交或取消本委托。`,
            at,
            maxAttempts: dCfg.maxSendAttempts,
          });
        });
        return { ok: false, reason: 'expected_material_count_exceeded', missing: exceedMissing };
      }

      // B3：统计所有独立有效账单摘要（区分物理附件数、ZIP 内部独立账单数、重复副本与部分失败成员）
      const distinctStatementDigests = new Set();
      const countedPlatDigests = new Map(); // plat -> Set(digest)
      let hasZipMaterial = false;
      // A replacement may cover exactly one gap across the entire delegation.
      const failedNames = new Map();
      const knownDigests = new Set();
      const basename = name => path.posix.basename(String(name || '').replaceAll('\\','/'));
      for (const item of parsedByCanonical.values()) {
        const manifest = item.output?.archiveManifest;
        for (const digest of manifest?.distinctStatementDigests || []) knownDigests.add(digest);
        for (const failed of manifest?.failedMembers || []) {
          const key = basename(failed.memberPath);
          failedNames.set(key,(failedNames.get(key)||0)+1);
        }
      }
      const standaloneSupplements = [];
      for (const [cid, pm] of parsedByCanonical.entries()) {
        const srcRow = sourceRowByCanonical.get(cid);
        if (pm?.output?.container !== 'zip' && pm.contentSha256 && !knownDigests.has(pm.contentSha256) && pm.output?.rows?.length) {
          const baseName = path.posix.basename(String(this._decryptMaterialName(srcRow) || '').replace(/\\/g, '/'));
          standaloneSupplements.push({
            materialId: cid,
            baseName,
            createdAt: Number(srcRow?.created_at || 0),
            contentSha256: pm.contentSha256,
          });
        }
      }

      for (const [cid, pm] of parsedByCanonical.entries()) {
        const out = pm?.output || {};
        const srcRow = sourceRowByCanonical.get(cid);
        if (out.container === 'zip' && out.archiveManifest) {
          hasZipMaterial = true;
          const failedList = Array.isArray(out.archiveManifest.failedMembers) ? out.archiveManifest.failedMembers : [];
          if (failedList.length > 0) {
            const zipCreatedAt = Number(srcRow?.created_at || 0);
            const uncovered = failedList.filter((fm) => {
              const failBase = path.posix.basename(String(fm?.memberPath || '').replace(/\\/g, '/'));
              if (!failBase || failedNames.get(failBase) !== 1) return true;
              return standaloneSupplements.filter(sup => sup.createdAt > zipCreatedAt && sup.baseName === failBase).length !== 1;
            });
            if (uncovered.length > 0) {
              missing.push({
                kind: 'zip_partial_member_failed',
                materialId: pm.materialId,
                refCode: out.materialCode || materialCode(pm.materialId),
                failedMembers: uncovered,
                validCount: Number(out.archiveManifest.validStatementMembers || 0),
                reason: `zip_partial_failed:${uncovered.map((x) => `${path.posix.basename(String(x.memberPath || ''))}:${x.code}`).join(',')}`,
              });
            }
          }
          for (const mem of (Array.isArray(out.archiveManifest.members) ? out.archiveManifest.members : [])) {
            if (mem.status === 'parsed' && mem.contentSha256) {
              distinctStatementDigests.add(mem.contentSha256);
              for (const ch of (Array.isArray(mem.validRowPlatforms) ? mem.validRowPlatforms : [])) {
                if (!countedPlatDigests.has(ch)) countedPlatDigests.set(ch, new Set());
                countedPlatDigests.get(ch).add(mem.contentSha256);
              }
            }
          }
        } else {
          const sha = pm.contentSha256 || out.materialSha256 || pm.materialId;
          distinctStatementDigests.add(sha);
          const rows = Array.isArray(out.rows) ? out.rows : [];
          const validRowPlats = new Set();
          for (const r of rows) {
            const ch = String(r?.sourceChannel || r?.source_channel || '').trim().toLowerCase();
            if (ch) validRowPlats.add(ch);
          }
          for (const ch of validRowPlats) {
            if (!countedPlatDigests.has(ch)) countedPlatDigests.set(ch, new Set());
            countedPlatDigests.get(ch).add(sha);
          }
        }
      }

      if (!missing.length && allowedPlatforms.length > 0) {
        // S1/B1：平台存在性与核算范围分开核验。
        // 1) 范围越界检查：任意已解析材料的任意工作表/明细/排除/待核/错误中包含超出限定范围的平台时，保守阻断，绝不交付越范围交易。
        // 2) 平台满足检查：指定平台必须由解析后的独立有效交易明细满足，绝不仅看文件名、空表头、说明页或同内容副本。
        for (const pm of parsedByCanonical.values()) {
          const out = pm?.output || {};
          const allDetectedPlats = new Set();
          const collectPlat = (p) => {
            const norm = String(p || '').trim().toLowerCase();
            if (norm && norm !== 'mixed' && norm !== 'unknown') allDetectedPlats.add(norm);
          };
          for (const s of (Array.isArray(out.matchedSheets) ? out.matchedSheets : [])) collectPlat(s?.platform);
          for (const r of (Array.isArray(out.rows) ? out.rows : [])) collectPlat(r?.sourceChannel || r?.source_channel);
          for (const ex of (Array.isArray(out.excludedRows) ? out.excludedRows : [])) collectPlat(ex?.sourceChannel);
          for (const rev of (Array.isArray(out.reviewRows) ? out.reviewRows : [])) collectPlat(rev?.sourceChannel);
          for (const err of (Array.isArray(out.errors) ? out.errors : [])) collectPlat(err?.sourceChannel);
          for (const h of (Array.isArray(out.reviewHints) ? out.reviewHints : [])) collectPlat(h?.sourceChannel);

          const unexpectedPlatforms = [...allDetectedPlats].filter((p) => !allowedPlatformSet.has(p)).sort();
          if (unexpectedPlatforms.length > 0) {
            missing.push({
              kind: 'out_of_scope_platform_material',
              materialId: pm.materialId,
              refCode: out.materialCode || materialCode(pm.materialId),
              allowedPlatforms,
              detectedPlatforms: [...allDetectedPlats].sort(),
              unexpectedPlatforms,
              reason: `out_of_scope_platform_in_material:${unexpectedPlatforms.join('+')}`,
            });
          }
        }
        if (!missing.length) {
          for (const [plat, need] of reqPlatEntries) {
            const got = countedPlatDigests.get(plat)?.size || 0;
            if (got < Number(need)) {
              missing.push({
                kind: 'missing_required_platform',
                refCode: `G-PLAT-${plat.toUpperCase()}`,
                platform: plat,
                expectedCount: Number(need),
                actualCount: got,
                reason: `missing_platform_${plat}_${got}_of_${need}`,
              });
            }
          }
        }
      }

      // B3：明确提及“两个附件”但仅收到 1 个 ZIP（包内虽有 >=2 份账单）时保守澄清，避免误把单压缩包当双物理附件
      if (!missing.length && requiresPhysicalAttachments && hasZipMaterial && parsedByCanonical.size < expectedMaterialCount && distinctStatementDigests.size >= expectedMaterialCount) {
        missing.push({
          kind: 'archive_attachment_count_ambiguous',
          refCode: `G-ZIP-ATT-${expectedMaterialCount}`,
          physicalCount: parsedByCanonical.size,
          logicalStatementCount: distinctStatementDigests.size,
          expectedCount: expectedMaterialCount,
          reason: `expected_${expectedMaterialCount}_attachments_got_${parsedByCanonical.size}_archive_with_${distinctStatementDigests.size}_statements`,
        });
      }

      if (!missing.length && distinctStatementDigests.size < expectedMaterialCount) {
        missing.push({
          kind: 'missing_expected_material',
          refCode: `G-NEED-${expectedMaterialCount}`,
          expectedCount: expectedMaterialCount,
          actualCount: distinctStatementDigests.size,
          reason: `insufficient_materials_${distinctStatementDigests.size}_of_${expectedMaterialCount}`,
        });
      }

      if (missing.length || !parsedByCanonical.size) {
        const gapDigest = sha256Hex(JSON.stringify(missing)).slice(0, 12);
        const zipFailGaps = missing.filter((x) => x.kind === 'zip_partial_member_failed');
        const zipAttGap = missing.find((x) => x.kind === 'archive_attachment_count_ambiguous');
        const scopeGaps = missing.filter((x) => x.kind === 'out_of_scope_platform_material');
        const platGaps = missing.filter((x) => x.kind === 'missing_required_platform');
        const expectedGap = missing.find((x) => x.kind === 'missing_expected_material');
        const platLabel = (p) => (p === 'wechat' ? '微信支付' : (p === 'alipay' ? '支付宝' : (p === 'bank' ? '银行流水' : p)));
        const gapCodes = missing.map((x) => `${x.refCode}(${x.reason})`).join('、');
        const noticeText = zipFailGaps.length
          ? `委托 ${dlgCode} 的压缩包材料存在部分成员失败（${zipFailGaps.map((g) => `${g.refCode}: ${g.reason}`).join('；')}），已保留成功成员检查点但暂未生成完整账本。请补交修复后的对应文件并注明 ${dlgCode}。若多个成员同名，请重新打包为不同文件名后发起新委托。`
          : (zipAttGap
            ? `委托 ${dlgCode} 要求核对 ${zipAttGap.expectedCount} 个附件，当前仅收到 ${zipAttGap.physicalCount} 个压缩包（内含 ${zipAttGap.logicalStatementCount} 份独立账单），暂未自动核算。请补发其余附件或明确说明按该压缩包内核对。`
            : (scopeGaps.length
              ? `委托 ${dlgCode} 限定仅核对 ${allowedPlatforms.map(platLabel).join('、')} 账单，但材料 ${scopeGaps.map((g) => `${g.refCode}(含越范围平台：${(g.unexpectedPlatforms || []).map(platLabel).join('、')})`).join('、')} 包含超出指定范围的跨平台数据，暂未核算或生成结果文件。请将账单拆分为仅含 ${allowedPlatforms.map(platLabel).join('、')} 的文件后补交（注明 ${dlgCode}），或重新发起包含全部平台的委托。`
              : (platGaps.length
                ? `委托 ${dlgCode} 缺少指定平台的有效交易账单：${platGaps.map((g) => `${platLabel(g.platform)}(${g.actualCount}/${g.expectedCount})`).join('、')}，暂未生成完整账本。请补交对应平台账单并注明 ${dlgCode}。`
                : (expectedGap
                  ? `委托 ${dlgCode} 预期核对 ${expectedGap.expectedCount} 份独立账单，当前仅有 ${expectedGap.actualCount} 份有效材料，暂未生成完整账本。请补交其余材料并注明 ${dlgCode}。`
                  : `委托 ${dlgCode} 有材料无法使用：${gapCodes || '缺失'}。请补交对应文件并注明 ${dlgCode}。`))));
        this._tx(() => {
          const cur = this.db.prepare('SELECT * FROM work_delegations WHERE delegation_id=?').get(dlgRow.delegation_id);
          if (!cur || cur.processing_claim_token !== claimToken || Number(cur.input_version) !== expectedInputVersion || cur.status === 'cancelled') return;
          this.db.prepare("UPDATE work_delegations SET status='needs_materials', missing_json=?, processing_claim_token='', processing_lease_until=NULL, updated_at=? WHERE delegation_id=? AND input_version=?")
            .run(JSON.stringify(missing.map(m=>m.kind!=='zip_partial_member_failed'?m:{
              ...m,reason:'zip_partial_failed',failedMembers:m.failedMembers.map(x=>({code:x.code,ref:sha256Hex(String(x.memberPath)).slice(0,12)}))
            })), at, dlgRow.delegation_id, expectedInputVersion);
          this._enqueueNoticeTx({
            dlg: cur,
            partKey: `gap:${gapDigest}`,
            text: noticeText,
            at,
            maxAttempts: dCfg.maxSendAttempts,
          });
        });
        return { ok: false, reason: 'needs_materials', missing };
      }

      const requiredParts = (() => {
        const parsedReq = safeJson(dlgRow.required_parts_json, null);
        if (Array.isArray(parsedReq) && parsedReq.length) return parsedReq;
        return requiredPartsForIntent(dlgRow.intent_kind);
      })();
      const requireTableFile = requiredParts.includes('table_file');
      const requireTextSummary = requiredParts.includes('text');

      const corrections = this._safeReadCorrections(dlgRow);
      const parsedList = [...parsedByCanonical.values()].sort((a, b) => a.materialId.localeCompare(b.materialId));
      const computeDigest = sha256Hex(JSON.stringify({
        materials: parsedList.map((p) => [p.materialId, p.contentSha256]),
        corrections,
        ruleVersion,
        requiredParts,
        allowedPlatforms,
      }));
      const computeStepKey = `compute:${ruleVersion}`;
      const computeAad = `cp:${dlgRow.delegation_id}:${computeStepKey}:${computeDigest}`;
      const existingCp = this.db.prepare('SELECT * FROM work_checkpoints WHERE delegation_id=? AND step_key=? AND input_digest=? AND rule_version=?')
        .get(dlgRow.delegation_id, computeStepKey, computeDigest, ruleVersion);

      const isComputedValidForRequired = (cand) => {
        if (!cand || typeof cand !== 'object') return false;
        if (requireTextSummary && !String(cand.summaryText || '').trim()) return false;
        if (requireTableFile) {
          if (!cand.outputVaultKey) return false;
          const ext = path.extname(String(cand.filename || '')).toLowerCase();
          if (!TABULAR_EXTS.has(ext)) return false;
          try {
            const bytes = this.vault.readBlob(cand.outputVaultKey, cand.contentSha256 || '');
            if (!Buffer.isBuffer(bytes) || bytes.length === 0) return false;
          } catch {
            return false;
          }
        }
        return true;
      };

      let computed = null;
      if (existingCp) {
        try {
          const dec = this._decJson(existingCp.output_json, computeAad);
          if (isComputedValidForRequired(dec)) {
            computed = dec;
          } else {
            this.db.prepare('DELETE FROM work_checkpoints WHERE checkpoint_id=?').run(existingCp.checkpoint_id);
          }
        } catch {
          this.db.prepare('DELETE FROM work_checkpoints WHERE checkpoint_id=?').run(existingCp.checkpoint_id);
        }
      }
      if (!computed) {
        const book = this._processor.bookMode ? {
          version:Number(dlgRow.result_version)+1, code:dlgCode,
          previous:dlgRow.result_version ? this.getResultDetails(dlgRow.delegation_id)?.tableRows || [] : [],
        } : undefined;
        const rawComputed = await this._processor.computeResult({ parsedMaterials: parsedList, corrections, ruleVersion, requiredParts, allowedPlatforms, book });
        const summaryText = String(rawComputed?.summaryText || '');
        if (requireTextSummary && !summaryText.trim()) {
          throw Object.assign(new Error('required_summary_missing'), { code: 'required_summary_missing' });
        }
        let outVk = '';
        let fileSha = '';
        let filename = String(rawComputed?.filename || '').trim();
        let mimeType = String(rawComputed?.mimeType || 'text/csv').trim() || 'text/csv';
        const hasFileBytes = Buffer.isBuffer(rawComputed?.fileBytes) && rawComputed.fileBytes.length > 0;
        if (requireTableFile) {
          if (!hasFileBytes) {
            throw Object.assign(new Error('required_artifact_missing'), { code: 'required_artifact_missing' });
          }
          if (!filename) filename = 'result.csv';
          const ext = path.extname(filename).toLowerCase();
          if (!TABULAR_EXTS.has(ext)) {
            throw Object.assign(new Error('required_artifact_invalid'), { code: 'required_artifact_invalid' });
          }
        }
        if (hasFileBytes) {
          if (!filename) filename = 'result.csv';
          outVk = makeId('out', at);
          try {
            const written = this.vault.writeBlob(outVk, rawComputed.fileBytes);
            fileSha = written.sha256;
            const readback = this.vault.readBlob(outVk, fileSha);
            if (!Buffer.isBuffer(readback) || readback.length !== rawComputed.fileBytes.length) {
              throw Object.assign(new Error('artifact_write_failed'), { code: 'artifact_write_failed' });
            }
          } catch (writeErr) {
            try { this.vault.deleteBlob(outVk); } catch {}
            throw Object.assign(new Error('artifact_write_failed'), { code: 'artifact_write_failed', cause: writeErr });
          }
        }
        computed = {
          summaryText,
          tableRows: Array.isArray(rawComputed?.tableRows) ? rawComputed.tableRows : [],
          filename: filename || 'result.csv',
          mimeType,
          outputVaultKey: outVk,
          contentSha256: fileSha || sha256Hex(summaryText),
          ruleVersion: String(rawComputed?.ruleVersion || ruleVersion),
          accountingBasis: rawComputed?.accountingBasis ?? null,
          approvalStatus: String(rawComputed?.approvalStatus || (Array.isArray(rawComputed?.pendingReviewItems) && rawComputed.pendingReviewItems.length > 0 ? 'provisional_pending_review' : 'ready')),
          pendingReviewItems: Array.isArray(rawComputed?.pendingReviewItems) ? rawComputed.pendingReviewItems : [],
          missingSources: Array.isArray(rawComputed?.missingSources) ? rawComputed.missingSources : [],
          discrepancies: Array.isArray(rawComputed?.discrepancies) ? rawComputed.discrepancies : [],
          currencySummaries: rawComputed?.currencySummaries ?? null,
          metrics: rawComputed?.metrics ?? null,
          sources: Array.isArray(rawComputed?.sources) ? rawComputed.sources : [],
          correctionsApplied: Array.isArray(rawComputed?.correctionsApplied) ? rawComputed.correctionsApplied : [],
          requiredParts,
        };
        this.db.prepare(`INSERT OR IGNORE INTO work_checkpoints(checkpoint_id,delegation_id,step_key,input_digest,rule_version,input_version,output_json,completed_at)
          VALUES (?,?,?,?,?,?,?,?)`)
          .run(makeId('cp', at), dlgRow.delegation_id, computeStepKey, computeDigest, ruleVersion, expectedInputVersion, this._encJson(computed, computeAad), at);
      }

      const commitAt = nowSafe(this.now);
      const commitRes = this._tx(() => {
        const cur = this.db.prepare('SELECT * FROM work_delegations WHERE delegation_id=?').get(dlgRow.delegation_id);
        const wi = cur ? this.db.prepare('SELECT status FROM work_items WHERE id=?').get(cur.work_item_id) : null;
        const freshCfg = this.getConfig();
        const freshDCfg = this._delegationCfg(freshCfg);
        if (!this._isDelegationActiveForCommit(cur, wi, claimToken, expectedInputVersion, freshCfg, freshDCfg)) {
          if (cur && cur.processing_claim_token === claimToken) {
            this.db.prepare("UPDATE work_delegations SET processing_claim_token='', processing_lease_until=NULL, updated_at=? WHERE delegation_id=? AND processing_claim_token=?")
              .run(commitAt, cur.delegation_id, claimToken);
          }
          return { stale: true };
        }
        if (requireTableFile && !computed.outputVaultKey) {
          throw Object.assign(new Error('required_artifact_missing'), { code: 'required_artifact_missing' });
        }

        const nextVersion = (Number(cur.result_version) || 0) + 1;
        this.db.prepare('UPDATE work_result_versions SET is_current=0 WHERE delegation_id=?').run(cur.delegation_id);
        const resPayloadEnc = this._encJson(
          {
            summaryText: computed.summaryText,
            tableRows: computed.tableRows,
            filename: computed.filename,
            mimeType: computed.mimeType,
            ruleVersion: computed.ruleVersion || ruleVersion,
            accountingBasis: computed.accountingBasis ?? null,
            approvalStatus: computed.approvalStatus || 'ready',
            pendingReviewItems: Array.isArray(computed.pendingReviewItems) ? computed.pendingReviewItems : [],
            missingSources: Array.isArray(computed.missingSources) ? computed.missingSources : [],
            discrepancies: Array.isArray(computed.discrepancies) ? computed.discrepancies : [],
            currencySummaries: computed.currencySummaries ?? null,
            metrics: computed.metrics ?? null,
            sources: Array.isArray(computed.sources) ? computed.sources : [],
            correctionsApplied: Array.isArray(computed.correctionsApplied) ? computed.correctionsApplied : [],
            requiredParts,
          },
          `res:${cur.delegation_id}:v${nextVersion}`,
        );
        this.db.prepare(`INSERT INTO work_result_versions(result_id,delegation_id,result_version,input_version,rule_version,is_current,status,summary_text,table_json,output_vault_key,content_sha256,created_at)
          VALUES (?,?,?,?,?,1,'ready','',?,?,?,?)`)
          .run(makeId('res', commitAt), cur.delegation_id, nextVersion, expectedInputVersion, computed.ruleVersion || ruleVersion, resPayloadEnc, computed.outputVaultKey || '', computed.contentSha256, commitAt);

        this.db.prepare("UPDATE work_delegations SET result_version=?, status='ready', missing_json='[]', ambiguity_json='[]', last_error_code='', processing_claim_token='', processing_lease_until=NULL, processing_attempts=0, next_process_at=0, updated_at=? WHERE delegation_id=?")
          .run(nextVersion, commitAt, cur.delegation_id);

        this._invalidateNoticesTx(cur.delegation_id, commitAt, ['status_notice']);

        if (requireTextSummary) {
          const textKey = `v${nextVersion}:text`;
          const textDedup = `${cur.delegation_id}:${textKey}`;
          this.db.prepare(`INSERT OR IGNORE INTO work_deliveries(delivery_id,delegation_id,work_item_id,result_version,input_version,part_kind,part_key,dedup_key,target_role_id,target_owner_qq,target_conversation_key,status,attempts,max_attempts,next_attempt_at,payload_json,created_at,updated_at)
            VALUES (?,?,?,?,?,'text',?,?,?,?,?,'pending',0,?,?,?,?,?)`)
            .run(makeId('dlv', commitAt), cur.delegation_id, cur.work_item_id, nextVersion, expectedInputVersion, textKey, textDedup, cur.role_id, cur.owner_qq, cur.conversation_key, freshDCfg.maxSendAttempts, commitAt, this._encJson({ text: computed.summaryText }, `dlv:${cur.delegation_id}:${textKey}`), commitAt, commitAt);
        }

        if (computed.outputVaultKey) {
          const fileKey = `v${nextVersion}:table_file`;
          const fileDedup = `${cur.delegation_id}:${fileKey}`;
          this.db.prepare(`INSERT OR IGNORE INTO work_deliveries(delivery_id,delegation_id,work_item_id,result_version,input_version,part_kind,part_key,dedup_key,target_role_id,target_owner_qq,target_conversation_key,status,attempts,max_attempts,next_attempt_at,payload_json,output_vault_key,created_at,updated_at)
            VALUES (?,?,?,?,?,'table_file',?,?,?,?,?,'pending',0,?,?,?,?,?,?)`)
            .run(makeId('dlv', commitAt), cur.delegation_id, cur.work_item_id, nextVersion, expectedInputVersion, fileKey, fileDedup, cur.role_id, cur.owner_qq, cur.conversation_key, freshDCfg.maxSendAttempts, commitAt, this._encJson({ filename: computed.filename, mimeType: computed.mimeType, outputVaultKey: computed.outputVaultKey, contentSha256: computed.contentSha256 }, `dlv:${cur.delegation_id}:${fileKey}`), computed.outputVaultKey, commitAt, commitAt);
        }
        return { stale: false, resultVersion: nextVersion };
      });

      if (commitRes.stale) return { ok: false, stale: true };
      return { ok: true, resultVersion: commitRes.resultVersion };
    } catch (err) {
      const failAt = nowSafe(this.now);
      const errCode = sanitizeCode(err, 'process_failed');
      const cur = this.db.prepare('SELECT processing_attempts, input_version FROM work_delegations WHERE delegation_id=?').get(dlgRow.delegation_id);
      const attempts = Number(cur?.processing_attempts) || 1;
      const inVer = Number(cur?.input_version) || Number(dlgRow.input_version) || 1;
      const isDeliverableGap = ['required_artifact_missing', 'required_artifact_invalid', 'artifact_write_failed', 'required_summary_missing'].includes(errCode);
      if (errCode === 'vault_integrity_failed' || attempts >= dCfg.maxComputeAttempts) {
        this._releaseProcessingClaim(dlgRow.delegation_id, claimToken, failAt, {
          status: 'failed',
          lastErrorCode: errCode,
          noticeKey: isDeliverableGap ? `gap:${errCode}:v${inVer}` : `blocked:${errCode}`,
          noticeText: isDeliverableGap
            ? `委托 ${dlgCode} 未能生成必交成果（${errCode}），未标记完成，请修复后重试。`
            : `委托 ${dlgCode} 处理失败（${errCode}），已停止自动重试，请核对后重试或重新提交。`,
          maxAttempts: dCfg.maxSendAttempts,
        });
      } else {
        const backoff = Math.min(900_000, dCfg.retryBackoffMs * Math.pow(2, Math.max(0, attempts - 1)));
        this._releaseProcessingClaim(dlgRow.delegation_id, claimToken, failAt, {
          status: 'pending',
          nextProcessAt: failAt + backoff,
          lastErrorCode: errCode,
          ...(isDeliverableGap ? {
            noticeKey: `gap:${errCode}:v${inVer}`,
            noticeText: `委托 ${dlgCode} 暂未生成必交成果（${errCode}），未标记完成，将在修复或退避到期后重试。`,
            maxAttempts: dCfg.maxSendAttempts,
          } : {}),
        });
      }
      return { ok: false, reason: errCode };
    }
  }

  claimDelivery(deliveryId, at = nowSafe(this.now)) {
    const token = crypto.randomBytes(8).toString('hex');
    const info = this.db.prepare("UPDATE work_deliveries SET status='claiming', claim_token=?, claim_at=?, attempts=attempts+1, updated_at=? WHERE delivery_id=? AND status IN ('pending','failed_retryable') AND next_attempt_at<=?")
      .run(token, at, at, deliveryId, at);
    if (!info || Number(info.changes) !== 1) return null;
    const row = this.db.prepare('SELECT * FROM work_deliveries WHERE delivery_id=?').get(deliveryId);
    return row ? { ...row, claimToken: token } : null;
  }

  _maybeMarkDelegationDeliveredTx(row, at) {
    if (!row || row.part_kind === 'status_notice') return;
    const postCfg = this.getConfig();
    const postOwner = this._ownerQQ(postCfg);
    const postRole = this._roleId(postCfg);
    const curDlg = this.db.prepare('SELECT status, intent_kind, required_parts_json, result_version, input_version, work_item_id, owner_qq, role_id FROM work_delegations WHERE delegation_id=?').get(row.delegation_id);
    const curWi = curDlg ? this.db.prepare('SELECT status FROM work_items WHERE id=?').get(curDlg.work_item_id) : null;
    if (
      curDlg
      && curDlg.status === 'ready'
      && curWi
      && !['cancelled', 'paused', 'done'].includes(curWi.status)
      && postOwner
      && curDlg.owner_qq === postOwner
      && curDlg.role_id === postRole
      && Number(curDlg.result_version) === Number(row.result_version)
      && Number(curDlg.input_version) === Number(row.input_version)
    ) {
      const reqParts = (() => {
        const p = safeJson(curDlg.required_parts_json, null);
        return Array.isArray(p) && p.length ? p : requiredPartsForIntent(curDlg.intent_kind);
      })();
      const rows = this.db.prepare("SELECT part_kind, status FROM work_deliveries WHERE delegation_id=? AND result_version=? AND part_kind IN ('text','table_file')").all(row.delegation_id, row.result_version);
      const confirmedKinds = new Set(rows.filter((r) => r.status === 'confirmed').map((r) => r.part_kind));
      const allRequiredConfirmed = reqParts.every((k) => confirmedKinds.has(k));
      const anyUnconfirmed = rows.some((r) => r.status !== 'confirmed');
      if (allRequiredConfirmed && !anyUnconfirmed) {
        this.db.prepare("UPDATE work_delegations SET status='delivered', updated_at=? WHERE delegation_id=?").run(at, row.delegation_id);
      }
    }
  }

  _confirmDeliveryTx(deliveryId, claimToken, receiptId, at) {
    const token = String(claimToken || '').trim();
    const rid = String(receiptId || '').trim();
    if (!token) return { ok: false, reason: 'claim_mismatch' };
    const row = this.db.prepare('SELECT * FROM work_deliveries WHERE delivery_id=?').get(deliveryId);
    if (!row || row.status !== 'sending' || row.claim_token !== token) {
      return { ok: false, reason: 'claim_mismatch' };
    }
    if (!rid) {
      this.db.prepare("UPDATE work_deliveries SET status='unknown_frozen', claim_token='', claim_at=NULL, last_error_code='missing_receipt', last_error_summary='回执缺失，已冻结待核实', updated_at=? WHERE delivery_id=? AND status='sending' AND claim_token=?")
        .run(at, deliveryId, token);
      return { ok: false, reason: 'missing_receipt' };
    }
    const info = this.db.prepare("UPDATE work_deliveries SET status='confirmed', claim_token='', claim_at=NULL, receipt_id=?, receipt_raw_json=?, confirmed_at=?, last_error_code='', last_error_summary='', updated_at=? WHERE delivery_id=? AND status='sending' AND claim_token=?")
      .run(rid, JSON.stringify({ receiptId: rid }), at, at, deliveryId, token);
    if (!info || Number(info.changes) !== 1) return { ok: false, reason: 'claim_mismatch' };
    this._maybeMarkDelegationDeliveredTx(row, at);
    return { ok: true, delivery: this._mapDelivery(this.db.prepare('SELECT * FROM work_deliveries WHERE delivery_id=?').get(deliveryId)) };
  }

  _failDeliveryTx(deliveryId, claimToken, { uncertain = false, explicitNotSent = false, errorCode = 'send_failed', at, retryBackoffMs }) {
    const token = String(claimToken || '').trim();
    if (!token) return { ok: false, reason: 'claim_mismatch' };
    const row = this.db.prepare('SELECT * FROM work_deliveries WHERE delivery_id=?').get(deliveryId);
    if (!row || row.status !== 'sending' || row.claim_token !== token) return { ok: false, reason: 'claim_mismatch' };
    if (!uncertain && explicitNotSent && Number(row.attempts) < Number(row.max_attempts)) {
      this.db.prepare("UPDATE work_deliveries SET status='failed_retryable', claim_token='', claim_at=NULL, next_attempt_at=?, last_error_code=?, last_error_summary='明确未出网，等待有限重试', updated_at=? WHERE delivery_id=? AND status='sending' AND claim_token=?")
        .run(at + retryBackoffMs, sanitizeCode({ code: errorCode }), at, deliveryId, token);
    } else if (!uncertain && explicitNotSent) {
      this.db.prepare("UPDATE work_deliveries SET status='failed_terminal', claim_token='', claim_at=NULL, last_error_code=?, last_error_summary='超过重试上限', updated_at=? WHERE delivery_id=? AND status='sending' AND claim_token=?")
        .run(sanitizeCode({ code: errorCode }), at, deliveryId, token);
    } else {
      this.db.prepare("UPDATE work_deliveries SET status='unknown_frozen', claim_token='', claim_at=NULL, last_error_code=?, last_error_summary='发送异常结果不明，已冻结待核实', updated_at=? WHERE delivery_id=? AND status='sending' AND claim_token=?")
        .run(errorCode === 'missing_receipt' ? 'missing_receipt' : 'uncertain_send_error', at, deliveryId, token);
    }
    return { ok: true };
  }

  beginExternalDelivery({
    deliveryId = '',
    delegationId = '',
    workItemId = '',
    resultVersion = undefined,
    inputVersion = undefined,
    partKind = '',
    conversationKey = '',
    contentText = undefined,
    hostQuietHoursOverride = false,
  } = {}) {
    const dlvId = String(deliveryId || '').trim();
    const dlgId = String(delegationId || '').trim();
    const wiId = String(workItemId || '').trim();
    const hasExplicitRv = resultVersion !== undefined && resultVersion !== null && resultVersion !== '';
    const hasExplicitIv = inputVersion !== undefined && inputVersion !== null && inputVersion !== '';
    if (!dlvId && !dlgId && !wiId && !hasExplicitRv && !hasExplicitIv) return { linked: false };

    const wantedKind = String(partKind || '').trim();
    if (wantedKind !== 'text' && wantedKind !== 'table_file') {
      return { linked: true, blocked: true, reason: 'delivery_part_kind_mismatch' };
    }

    const at = nowSafe(this.now);
    const pre = this._checkSendPreconditions(at, { checkQuietHours: hostQuietHoursOverride !== true });
    if (!pre.ok) {
      return {
        linked: true,
        blocked: true,
        temporary: true,
        reason: pre.reason === 'disabled' ? 'delegation_disabled' : pre.reason,
        ...(pre.nextAt ? { nextAt: pre.nextAt } : {}),
      };
    }

    let explicitRv = 0;
    if (hasExplicitRv) {
      explicitRv = Number(resultVersion);
      if (!Number.isInteger(explicitRv) || explicitRv < 1) {
        return { linked: true, blocked: true, reason: 'delivery_version_invalid' };
      }
    }
    let explicitIv = 0;
    if (hasExplicitIv) {
      explicitIv = Number(inputVersion);
      if (!Number.isInteger(explicitIv) || explicitIv < 1) {
        return { linked: true, blocked: true, reason: 'delivery_version_invalid' };
      }
    }

    const cfg = pre.cfg;
    const roleId = this._roleId(cfg);
    const ownerQQ = this._ownerQQ(cfg);

    return this._tx(() => {
      this._reconcileWorkItemsTx(roleId, at);
      let row = null;
      if (dlvId) {
        row = this.db.prepare('SELECT * FROM work_deliveries WHERE delivery_id=?').get(dlvId);
      } else if (dlgId) {
        const dlgSeed = this.db.prepare('SELECT result_version FROM work_delegations WHERE delegation_id=?').get(dlgId);
        if (!dlgSeed) return { linked: true, blocked: true, reason: 'delivery_not_found' };
        const effRv = hasExplicitRv ? explicitRv : (Number(dlgSeed.result_version) || 0);
        if (effRv < 1) return { linked: true, blocked: true, reason: 'delivery_not_found' };
        row = this.db.prepare('SELECT * FROM work_deliveries WHERE delegation_id=? AND result_version=? AND part_kind=? LIMIT 1').get(dlgId, effRv, wantedKind);
      } else {
        return { linked: true, blocked: true, reason: 'delivery_reference_incomplete' };
      }

      if (!row) return { linked: true, blocked: true, reason: 'delivery_not_found' };

      if (row.part_kind === 'status_notice') {
        return { linked: true, blocked: true, reason: 'delivery_notice_forbidden', delivery: this._mapDelivery(row) };
      }
      if (row.part_kind !== wantedKind) {
        return { linked: true, blocked: true, reason: 'delivery_part_kind_mismatch', delivery: this._mapDelivery(row) };
      }
      if (dlgId && row.delegation_id !== dlgId) {
        return { linked: true, blocked: true, reason: 'delivery_identity_mismatch', delivery: this._mapDelivery(row) };
      }
      if (wiId && row.work_item_id !== wiId) {
        return { linked: true, blocked: true, reason: 'delivery_identity_mismatch', delivery: this._mapDelivery(row) };
      }
      if (hasExplicitRv && Number(row.result_version) !== explicitRv) {
        return { linked: true, blocked: true, reason: 'delivery_version_mismatch', delivery: this._mapDelivery(row) };
      }
      if (hasExplicitIv && Number(row.input_version) !== explicitIv) {
        return { linked: true, blocked: true, reason: 'delivery_version_mismatch', delivery: this._mapDelivery(row) };
      }

      const expectedConv = ownerQQ ? `private:${ownerQQ}` : '';
      if (!ownerQQ || row.target_role_id !== roleId || row.target_owner_qq !== ownerQQ || row.target_conversation_key !== expectedConv) {
        return { linked: true, blocked: true, reason: 'recipient_mismatch', delivery: this._mapDelivery(row) };
      }
      if (conversationKey && row.target_conversation_key !== conversationKey) {
        return { linked: true, blocked: true, reason: 'recipient_mismatch', delivery: this._mapDelivery(row) };
      }

      const dlg = this.db.prepare('SELECT * FROM work_delegations WHERE delegation_id=?').get(row.delegation_id);
      const wi = dlg ? this.db.prepare('SELECT status FROM work_items WHERE id=?').get(dlg.work_item_id) : null;
      if (!dlg || !wi) {
        return { linked: true, blocked: true, reason: 'delegation_not_found', delivery: this._mapDelivery(row) };
      }
      if (dlg.role_id !== roleId || dlg.owner_qq !== ownerQQ || dlg.conversation_key !== expectedConv) {
        return { linked: true, blocked: true, reason: 'recipient_mismatch', delivery: this._mapDelivery(row) };
      }
      if (dlg.status === 'paused' || wi.status === 'paused') {
        return { linked: true, blocked: true, temporary: true, reason: 'paused', delivery: this._mapDelivery(row) };
      }
      if (dlg.status === 'cancelled' || wi.status === 'cancelled') {
        return { linked: true, blocked: true, reason: 'cancelled', delivery: this._mapDelivery(row) };
      }
      if (dlg.status === 'expired') {
        return { linked: true, blocked: true, reason: 'expired', delivery: this._mapDelivery(row) };
      }
      if (wi.status === 'done') {
        return { linked: true, blocked: true, reason: 'work_item_done', delivery: this._mapDelivery(row) };
      }
      if (Number(dlg.result_version) !== Number(row.result_version) || Number(dlg.input_version) !== Number(row.input_version)) {
        return { linked: true, blocked: true, reason: 'superseded', delivery: this._mapDelivery(row) };
      }

      let payload;
      let fileBytes = null;
      try {
        payload = this._decJson(row.payload_json, `dlv:${row.delegation_id}:${row.part_key}`);
        if (wantedKind === 'text') {
          const approvedText = String(payload?.text ?? '');
          if (!approvedText.trim()) {
            return { linked: true, blocked: true, reason: 'delivery_payload_empty', delivery: this._mapDelivery(row) };
          }
          if (typeof contentText !== 'string' || !contentText.trim() || contentText !== approvedText) {
            return { linked: true, blocked: true, reason: 'delivery_content_mismatch', delivery: this._mapDelivery(row) };
          }
        }
      } catch {
        return { linked: true, blocked: true, reason: 'vault_integrity_failed', delivery: this._mapDelivery(row) };
      }

      if (row.status === 'confirmed') {
        return { linked: true, alreadyConfirmed: true, delivery: this._mapDelivery(row) };
      }
      if (['sending', 'claiming', 'unknown_frozen', 'cancelled', 'superseded', 'failed_terminal'].includes(row.status)) {
        return { linked: true, blocked: true, status: row.status, reason: row.status, delivery: this._mapDelivery(row) };
      }
      if (dlg.status !== 'ready') {
        return { linked: true, blocked: true, reason: 'delegation_not_ready', delivery: this._mapDelivery(row) };
      }

      if (wantedKind === 'table_file') {
        try {
          const outVk = payload.outputVaultKey || row.output_vault_key;
          fileBytes = this.vault.readBlob(outVk, payload.contentSha256 || '');
          if (!fileBytes) return { linked: true, blocked: true, reason: 'vault_blob_missing', delivery: this._mapDelivery(row) };
        } catch {
          return { linked: true, blocked: true, reason: 'vault_integrity_failed', delivery: this._mapDelivery(row) };
        }
      }

      const token = crypto.randomBytes(8).toString('hex');
      const info = this.db.prepare("UPDATE work_deliveries SET status='sending', claim_token=?, claim_at=?, attempts=attempts+1, updated_at=? WHERE delivery_id=? AND status IN ('pending','failed_retryable')")
        .run(token, at, at, row.delivery_id);
      if (!info || Number(info.changes) !== 1) {
        return { linked: true, blocked: true, reason: 'claim_conflict', delivery: this._mapDelivery(row) };
      }
      return {
        linked: true,
        claimed: true,
        claimToken: token,
        delivery: this._mapDelivery(this.db.prepare('SELECT * FROM work_deliveries WHERE delivery_id=?').get(row.delivery_id)),
        payload,
        fileBytes,
      };
    });
  }

  verifyClaimBeforeSend(deliveryId, claimToken, { hostQuietHoursOverride = false } = {}) {
    const token = String(claimToken || '').trim();
    if (!token) return { ok: false, reason: 'claim_mismatch' };
    const at = nowSafe(this.now);
    const pre = this._checkSendPreconditions(at, { checkQuietHours: hostQuietHoursOverride !== true });
    return this._tx(() => {
      const row = this.db.prepare('SELECT * FROM work_deliveries WHERE delivery_id=?').get(deliveryId);
      if (!row || row.status !== 'sending' || row.claim_token !== token) {
        return { ok: false, reason: 'claim_mismatch' };
      }
      if (!pre.ok) {
        const reason = pre.reason === 'disabled' ? 'delegation_disabled' : pre.reason;
        this.db.prepare("UPDATE work_deliveries SET status='pending', attempts=MAX(0,attempts-1), claim_token='', claim_at=NULL, last_error_code=?, updated_at=? WHERE delivery_id=? AND status='sending' AND claim_token=?")
          .run(sanitizeCode({ code: reason }), at, deliveryId, token);
        return { ok: false, temporary: true, reason };
      }
      const cfg = pre.cfg;
      const roleId = this._roleId(cfg);
      const ownerQQ = this._ownerQQ(cfg);
      this._reconcileWorkItemsTx(roleId, at);
      const dlg = this.db.prepare('SELECT * FROM work_delegations WHERE delegation_id=?').get(row.delegation_id);
      const wi = dlg ? this.db.prepare('SELECT status FROM work_items WHERE id=?').get(dlg.work_item_id) : null;
      if (!dlg || dlg.status === 'cancelled' || (wi && wi.status === 'cancelled') || dlg.status === 'expired') {
        this.db.prepare("UPDATE work_deliveries SET status='cancelled', claim_token='', claim_at=NULL, updated_at=? WHERE delivery_id=? AND status='sending' AND claim_token=?")
          .run(at, deliveryId, token);
        return { ok: false, reason: dlg?.status === 'expired' ? 'expired' : 'cancelled' };
      }
      if (dlg.status === 'paused' || (wi && wi.status === 'paused')) {
        this.db.prepare("UPDATE work_deliveries SET status='pending', attempts=MAX(0,attempts-1), claim_token='', claim_at=NULL, last_error_code='paused', updated_at=? WHERE delivery_id=? AND status='sending' AND claim_token=?")
          .run(at, deliveryId, token);
        return { ok: false, temporary: true, reason: 'paused' };
      }
      if (
        Number(dlg.result_version) !== Number(row.result_version)
        || Number(dlg.input_version) !== Number(row.input_version)
        || dlg.status !== 'ready'
        || wi?.status === 'done'
      ) {
        this.db.prepare("UPDATE work_deliveries SET status='superseded', claim_token='', claim_at=NULL, updated_at=? WHERE delivery_id=? AND status='sending' AND claim_token=?")
          .run(at, deliveryId, token);
        return { ok: false, reason: 'superseded' };
      }
      if (!ownerQQ || row.target_owner_qq !== ownerQQ || row.target_conversation_key !== `private:${ownerQQ}` || row.target_role_id !== roleId || dlg.owner_qq !== ownerQQ || dlg.role_id !== roleId) {
        this.db.prepare("UPDATE work_deliveries SET status='failed_terminal', claim_token='', claim_at=NULL, last_error_code='recipient_mismatch', updated_at=? WHERE delivery_id=? AND status='sending' AND claim_token=?")
          .run(at, deliveryId, token);
        return { ok: false, reason: 'recipient_mismatch' };
      }
      return { ok: true, ownerQQ, roleId, cfg };
    });
  }

  releaseExternalDelivery(deliveryId, claimToken, { errorCode = 'temporary_blocked' } = {}) {
    const token = String(claimToken || '').trim();
    if (!token) return { ok: false, reason: 'claim_mismatch' };
    const at = nowSafe(this.now);
    return this._tx(() => {
      const info = this.db.prepare("UPDATE work_deliveries SET status='pending', attempts=MAX(0,attempts-1), claim_token='', claim_at=NULL, last_error_code=?, updated_at=? WHERE delivery_id=? AND status='sending' AND claim_token=?")
        .run(sanitizeCode({ code: errorCode }), at, deliveryId, token);
      return { ok: Number(info?.changes) === 1 };
    });
  }

  completeExternalDelivery(deliveryId, claimToken, { receiptId = '' } = {}) {
    const at = nowSafe(this.now);
    return this._tx(() => this._confirmDeliveryTx(deliveryId, claimToken, receiptId, at));
  }

  failExternalDelivery(deliveryId, claimToken, { uncertain = false, errorCode = 'send_failed', explicitNotSent = false } = {}) {
    const at = nowSafe(this.now);
    const dCfg = this._delegationCfg(this.getConfig());
    return this._tx(() => this._failDeliveryTx(deliveryId, claimToken, {
      uncertain,
      explicitNotSent,
      errorCode,
      at,
      retryBackoffMs: dCfg.retryBackoffMs,
    }));
  }

  _checkSendPreconditions(at, { checkQuietHours = true } = {}) {
    const cfg = this.getConfig();
    const dCfg = this._delegationCfg(cfg);
    if (!dCfg.enabled) return { ok: false, reason: 'disabled', cfg, dCfg };
    if (this.isStopped()) return { ok: false, reason: 'stopped', cfg, dCfg };
    if (this.governor) {
      try { this.governor.assertRunning(); } catch { return { ok: false, reason: 'stopped', cfg, dCfg }; }
    }
    if (checkQuietHours && quietHoursAt(at, cfg)) {
      return { ok: false, reason: 'quiet_hours', nextAt: quietHoursEnd(at, cfg) || (at + 60_000), cfg, dCfg };
    }
    if (this.checkBudget) {
      try {
        const b = this.checkBudget({ at, cfg, roleId: this._roleId(cfg) });
        if (b && b.allowed === false) {
          return { ok: false, reason: 'budget_blocked', detail: b.reason || 'budget_blocked', nextAt: Number(b.nextAt) || (at + dCfg.retryBackoffMs), cfg, dCfg };
        }
      } catch {
        return { ok: false, reason: 'budget_blocked', nextAt: at + dCfg.retryBackoffMs, cfg, dCfg };
      }
    }
    return { ok: true, cfg, dCfg };
  }

  _revertClaimToPending(deliveryId, at, errorCode = '') {
    this.db.prepare("UPDATE work_deliveries SET status='pending', attempts=MAX(0,attempts-1), claim_token='', claim_at=NULL, last_error_code=?, updated_at=? WHERE delivery_id=? AND status='claiming'")
      .run(errorCode, at, deliveryId);
  }

  async _dispatchDeliveries(at) {
    const pre0 = this._checkSendPreconditions(at);
    if (!pre0.ok) {
      if (pre0.reason === 'quiet_hours' || pre0.reason === 'budget_blocked') {
        const roleId0 = this._roleId(pre0.cfg);
        this.db.prepare("UPDATE work_deliveries SET next_attempt_at=?, last_error_code=?, updated_at=? WHERE target_role_id=? AND status IN ('pending','failed_retryable') AND next_attempt_at<=?")
          .run(pre0.nextAt, pre0.reason, at, roleId0, at);
        return { sent: 0, deferred: pre0.reason, nextAt: pre0.nextAt };
      }
      return { sent: 0, deferred: pre0.reason };
    }

    const roleId0 = this._roleId(pre0.cfg);
    const dueRows = this.db.prepare("SELECT delivery_id FROM work_deliveries WHERE target_role_id=? AND status IN ('pending','failed_retryable') AND next_attempt_at<=? ORDER BY created_at ASC LIMIT 10").all(roleId0, at);
    let sent = 0;

    for (const stub of dueRows) {
      const checkAt = Math.max(at, nowSafe(this.now));
      const pre = this._checkSendPreconditions(checkAt);
      if (!pre.ok) {
        if (pre.reason === 'quiet_hours' || pre.reason === 'budget_blocked') {
          this.db.prepare("UPDATE work_deliveries SET next_attempt_at=?, last_error_code=?, updated_at=? WHERE target_role_id=? AND status IN ('pending','failed_retryable') AND next_attempt_at<=?")
            .run(pre.nextAt, pre.reason, checkAt, this._roleId(pre.cfg), checkAt);
        }
        return { sent, deferred: pre.reason };
      }

      const claimed = this.claimDelivery(stub.delivery_id, checkAt);
      if (!claimed) continue;

      const freshCfg = this.getConfig();
      const freshDCfg = this._delegationCfg(freshCfg);
      const roleId = this._roleId(freshCfg);
      const ownerQQ = this._ownerQQ(freshCfg);

      if (!freshDCfg.enabled || this.isStopped()) {
        this._revertClaimToPending(claimed.delivery_id, checkAt, freshDCfg.enabled ? 'stopped' : 'disabled');
        return { sent, deferred: freshDCfg.enabled ? 'stopped' : 'disabled' };
      }
      if (this.governor) {
        try { this.governor.assertRunning(); } catch {
          this._revertClaimToPending(claimed.delivery_id, checkAt, 'stopped');
          return { sent, deferred: 'stopped' };
        }
      }

      this._reconcileWorkItemsTx(roleId, checkAt);
      const dlg = this.db.prepare('SELECT * FROM work_delegations WHERE delegation_id=?').get(claimed.delegation_id);
      const wi = dlg ? this.db.prepare('SELECT status FROM work_items WHERE id=?').get(dlg.work_item_id) : null;

      if (!dlg || dlg.status === 'cancelled' || (wi && wi.status === 'cancelled')) {
        this.db.prepare("UPDATE work_deliveries SET status='cancelled', claim_token='', claim_at=NULL, updated_at=? WHERE delivery_id=?").run(checkAt, claimed.delivery_id);
        continue;
      }
      if (dlg.status === 'paused' || (wi && wi.status === 'paused')) {
        this._revertClaimToPending(claimed.delivery_id, checkAt, 'paused');
        continue;
      }
      if (dlg.status === 'expired') {
        this.db.prepare("UPDATE work_deliveries SET status='cancelled', claim_token='', claim_at=NULL, updated_at=? WHERE delivery_id=?").run(checkAt, claimed.delivery_id);
        continue;
      }
      if (claimed.part_kind === 'status_notice') {
        const allowPendingGap = (dlg.status === 'pending' && Boolean(dlg.last_error_code)) || (claimed.part_key.startsWith('book:') && dlg.status==='delivered' && dlg.input_version===claimed.input_version);
        if (!['needs_materials', 'failed'].includes(dlg.status) && !allowPendingGap) {
          this.db.prepare("UPDATE work_deliveries SET status='superseded', claim_token='', claim_at=NULL, updated_at=? WHERE delivery_id=?").run(checkAt, claimed.delivery_id);
          continue;
        }
      } else if (
        Number(dlg.result_version) !== Number(claimed.result_version)
        || Number(dlg.input_version) !== Number(claimed.input_version)
        || dlg.status !== 'ready'
        || wi?.status === 'done'
      ) {
        this.db.prepare("UPDATE work_deliveries SET status='superseded', claim_token='', claim_at=NULL, updated_at=? WHERE delivery_id=?").run(checkAt, claimed.delivery_id);
        continue;
      }
      if (!ownerQQ || claimed.target_owner_qq !== ownerQQ || claimed.target_conversation_key !== `private:${ownerQQ}` || claimed.target_role_id !== roleId || dlg.owner_qq !== ownerQQ || dlg.role_id !== roleId) {
        this.db.prepare("UPDATE work_deliveries SET status='failed_terminal', claim_token='', claim_at=NULL, last_error_code='recipient_mismatch', updated_at=? WHERE delivery_id=?").run(checkAt, claimed.delivery_id);
        continue;
      }

      let payload;
      let fileBytes = null;
      try {
        payload = this._decJson(claimed.payload_json, `dlv:${claimed.delegation_id}:${claimed.part_key}`);
        if (claimed.part_kind === 'table_file') {
          const outVk = payload.outputVaultKey || claimed.output_vault_key;
          fileBytes = this.vault.readBlob(outVk, payload.contentSha256 || '');
          if (!fileBytes) throw Object.assign(new Error('vault_blob_missing'), { code: 'vault_integrity_failed' });
        }
      } catch (err) {
        this.db.prepare("UPDATE work_deliveries SET status='failed_terminal', claim_token='', claim_at=NULL, last_error_code=?, last_error_summary='载荷完整性校验失败，拒绝发送', updated_at=? WHERE delivery_id=?")
          .run(sanitizeCode(err, 'vault_integrity_failed'), checkAt, claimed.delivery_id);
        continue;
      }

      // 真正出网前落盘 sending 状态；若此时崩溃，重启后冻结为 unknown_frozen
      this.db.prepare("UPDATE work_deliveries SET status='sending', updated_at=? WHERE delivery_id=? AND status='claiming' AND claim_token=?").run(checkAt, claimed.delivery_id, claimed.claimToken);

      const sendCtx = { isOwner: true, trusted: true, executionSource: 'scheduled', conversationKey: `private:${ownerQQ}`, peerId: ownerQQ };
      const doSend = async () => {
        if (claimed.part_kind === 'table_file') {
          return await this.onebot.uploadPrivateFile(ownerQQ, {
            file: `base64://${fileBytes.toString('base64')}`,
            name: payload.filename || 'result.csv',
          });
        }
        return await this.onebot.sendPrivateMsg(ownerQQ, String(payload.text || ''));
      };

      try {
        const rawReceipt = this.governor && typeof this.governor.runSend === 'function'
          ? await this.governor.runSend(sendCtx, { kind: claimed.part_kind === 'table_file' ? 'file' : 'message', target: claimed.target_conversation_key }, doSend)
          : await doSend();
        const receiptId = claimed.part_kind === 'table_file'
          ? String(rawReceipt?.file_id || rawReceipt?.fileId || rawReceipt?.message_id || '').trim()
          : String(rawReceipt?.message_id || rawReceipt?.messageId || '').trim();

        const confirmAt = nowSafe(this.now);
        const comp = this._tx(() => this._confirmDeliveryTx(claimed.delivery_id, claimed.claimToken, receiptId, confirmAt));
        if (comp.ok) sent += 1;
      } catch (err) {
        const failAt = nowSafe(this.now);
        if (err?.code === 'governance_stopped' || err?.code === 'governance_denied') {
          const nextAt = err.code === 'governance_denied' ? failAt + freshDCfg.retryBackoffMs : failAt;
          this.db.prepare("UPDATE work_deliveries SET status='pending', attempts=MAX(0,attempts-1), claim_token='', claim_at=NULL, next_attempt_at=?, last_error_code=?, updated_at=? WHERE delivery_id=? AND status='sending' AND claim_token=?")
            .run(nextAt, err.code, failAt, claimed.delivery_id, claimed.claimToken);
          if (err.code === 'governance_stopped') return { sent, deferred: 'stopped' };
          continue;
        }
        const explicitNotSent = err?.notSent === true;
        this._tx(() => this._failDeliveryTx(claimed.delivery_id, claimed.claimToken, {
          uncertain: !explicitNotSent,
          explicitNotSent,
          errorCode: err?.code || 'pre_send_failed',
          at: failAt,
          retryBackoffMs: freshDCfg.retryBackoffMs,
        }));
      }
    }
    return { sent };
  }

  async tick({ now = null } = {}) {
    const at = now === null || now === undefined ? nowSafe(this.now) : Number(now);
    const purged = this.purgeExpired({ now: at });
    this.db.prepare('DELETE FROM book_commands WHERE created_at<?').run(at-30*86400000);

    const cfg = this.getConfig();
    const dCfg = this._delegationCfg(cfg);
    if (!dCfg.enabled) return { ok: true, disabled: true, purged };
    if (this.isStopped()) return { ok: true, stopped: true, purged };

    const roleId = this._roleId(cfg);
    this._tx(() => {
      this._reconcileWorkItemsTx(roleId, at);
    });

    const candidates = this.db.prepare(`
      SELECT d.delegation_id FROM work_delegations d
      JOIN work_items w ON w.id = d.work_item_id
      WHERE d.role_id=? AND d.status='pending' AND d.next_process_at<=?
        AND w.status NOT IN ('paused','cancelled','done')
        AND (d.processing_claim_token='' OR d.processing_lease_until IS NULL OR d.processing_lease_until<=?)
      ORDER BY d.next_process_at ASC, d.created_at ASC LIMIT 5
    `).all(roleId, at, at);

    const processed = [];
    for (const c of candidates) {
      const claim = this._claimDelegationForProcessing(c.delegation_id, at, dCfg);
      if (!claim) continue;
      processed.push(await this._processClaimedDelegation(claim.row, claim.claimToken, at, dCfg));
    }

    const delivery = await this._dispatchDeliveries(at);
    return { ok: true, purged, processed, delivery };
  }

  retryDelegation(delegationId) {
    const id = String(delegationId || '').trim();
    const at = nowSafe(this.now);
    return this._tx(() => {
      const row = this.db.prepare('SELECT * FROM work_delegations WHERE delegation_id=?').get(id);
      if (!row) return { ok: false, reason: 'delegation_not_found' };
      const wi = this.db.prepare('SELECT status FROM work_items WHERE id=?').get(row.work_item_id);
      if (!wi || ['cancelled', 'paused', 'done'].includes(wi.status) || ['cancelled', 'expired', 'delivered'].includes(row.status)) {
        return { ok: false, reason: 'delegation_not_retryable' };
      }
      this.db.prepare("UPDATE work_delegations SET status='pending', processing_attempts=0, next_process_at=0, processing_claim_token='', processing_lease_until=NULL, last_error_code='', updated_at=? WHERE delegation_id=?")
        .run(at, id);
      return { ok: true, delegation: this._mapDelegation(this.db.prepare('SELECT * FROM work_delegations WHERE delegation_id=?').get(id)) };
    });
  }

  getResultDetails(delegationId, resultVersion = null) {
    const id = String(delegationId || '').trim();
    const row = resultVersion
      ? this.db.prepare('SELECT * FROM work_result_versions WHERE delegation_id=? AND result_version=? LIMIT 1').get(id, Number(resultVersion))
      : this.db.prepare('SELECT * FROM work_result_versions WHERE delegation_id=? AND is_current=1 ORDER BY result_version DESC LIMIT 1').get(id);
    if (!row) return null;
    if (row.status === 'expired' || !row.table_json || row.table_json === '{}') {
      return {
        resultId: row.result_id,
        delegationId: row.delegation_id,
        resultVersion: Number(row.result_version) || 0,
        inputVersion: Number(row.input_version) || 0,
        ruleVersion: row.rule_version,
        status: row.status,
        expired: row.status === 'expired',
      };
    }
    const dec = this._decJson(row.table_json, `res:${row.delegation_id}:v${row.result_version}`);
    let fileBytes = null;
    if (row.output_vault_key) {
      fileBytes = this.vault.readBlob(row.output_vault_key, row.content_sha256 || '');
    }
    return {
      resultId: row.result_id,
      delegationId: row.delegation_id,
      resultVersion: Number(row.result_version) || 0,
      inputVersion: Number(row.input_version) || 0,
      ruleVersion: dec?.ruleVersion || row.rule_version,
      isCurrent: row.is_current === 1,
      status: row.status,
      contentSha256: row.content_sha256,
      createdAt: Number(row.created_at) || 0,
      summaryText: String(dec?.summaryText || ''),
      tableRows: Array.isArray(dec?.tableRows) ? dec.tableRows : [],
      filename: String(dec?.filename || ''),
      mimeType: String(dec?.mimeType || ''),
      accountingBasis: dec?.accountingBasis ?? null,
      approvalStatus: String(dec?.approvalStatus || 'ready'),
      pendingReviewItems: Array.isArray(dec?.pendingReviewItems) ? dec.pendingReviewItems : [],
      missingSources: Array.isArray(dec?.missingSources) ? dec.missingSources : [],
      discrepancies: Array.isArray(dec?.discrepancies) ? dec.discrepancies : [],
      currencySummaries: dec?.currencySummaries ?? null,
      metrics: dec?.metrics ?? null,
      sources: Array.isArray(dec?.sources) ? dec.sources : [],
      correctionsApplied: Array.isArray(dec?.correctionsApplied) ? dec.correctionsApplied : [],
      requiredParts: Array.isArray(dec?.requiredParts) ? dec.requiredParts : [],
      fileBytes,
    };
  }

  summary() {
    return {
      delegations: this.db.prepare('SELECT * FROM work_delegations ORDER BY created_at ASC').all().map((r) => this._mapDelegation(r)),
      materials: this.db.prepare('SELECT * FROM work_materials ORDER BY created_at ASC').all().map((r) => this._mapMaterial(r)),
      results: this.db.prepare('SELECT result_id, delegation_id, result_version, input_version, rule_version, is_current, status, artifact_id, artifact_version, content_sha256, created_at FROM work_result_versions ORDER BY created_at ASC').all(),
      deliveries: this.db.prepare('SELECT * FROM work_deliveries ORDER BY created_at ASC').all().map((r) => this._mapDelivery(r)),
    };
  }
}

function safeJson(raw, fallback) {
  try {
    const v = JSON.parse(String(raw || ''));
    return v === undefined || v === null ? fallback : v;
  } catch {
    return fallback;
  }
}
