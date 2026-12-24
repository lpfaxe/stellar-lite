/**
 * Phase 2B-2B 统一离线账单导入处理器（statement-processor）
 *
 * 组合：
 * - 微信/支付宝 CSV & XLSX（wallet-adapter.js, wallet-parser-v3）
 * - 银行 CSV & XLSX（bank-adapter.js, bank-parser-v1）
 * - 后续 Stage B2 本地 PDF 与 Stage B3 ZIP 批量材料扩展挂点
 *
 * 设计约束：
 * - 保持 createWalletLedgerProcessor 与 createSyntheticLedgerProcessor 独立不破坏。
 * - 不在正式应用工厂自动注册，仅由隔离测试或显式受控调用注入。
 * - 全程复用 money.js 与 ledger-kernel-v2，严格执行跨渠道强证据去重、余额快照核算、
 *   S1 平台范围 fail-closed 守卫与 R2–R5 / S3 全部精度与身份保护。
 */
import crypto from 'node:crypto';
import {
  formatMinorUnits,
} from './money.js';
import {
  LEDGER_RULE_VERSION,
  reconcileLedgerEvents,
} from './ledger-kernel.js';
import {
  WALLET_PARSER_VERSION,
  parseWalletStatement,
  csvCellSafe,
  createWalletLedgerProcessor,
} from './wallet-adapter.js';
import {
  BANK_PARSER_VERSION,
  parseBankStatement,
} from './bank-adapter.js';
import {
  PDF_PARSER_VERSION,
  parsePdfStatement,
} from './pdf-adapter.js';
import {
  ZIP_PARSER_VERSION,
  parseZipBatchMaterial,
} from './zip-adapter.js';

export const STATEMENT_PROCESSOR_VERSION = 'statement-import-v2';
export const STATEMENT_RULE_VERSION = `${STATEMENT_PROCESSOR_VERSION}+${WALLET_PARSER_VERSION}+${BANK_PARSER_VERSION}+${PDF_PARSER_VERSION}+${ZIP_PARSER_VERSION}+${LEDGER_RULE_VERSION}`;

const UNKNOWN_SLOT_PREFIX = '__unknown_acct_slot__:';

function sha256Hex(str) {
  return crypto.createHash('sha256').update(String(str ?? '')).digest('hex');
}

function makeErr(code, message, extra = {}) {
  const text = message && !String(message).startsWith(`${code}:`) ? `${code}: ${message}` : (message || code);
  return Object.assign(new Error(text), { code, ...extra });
}

function stripUnknownAccountDisplay(acct) {
  const s = String(acct || '');
  if (!s || s.startsWith(UNKNOWN_SLOT_PREFIX)) return 'UNKNOWN';
  return s;
}

function mergeParsedParts(parts, { materialId, materialSha256, container, encoding, date1904 }) {
  const matchedSheets = [];
  const skippedSheets = [];
  const ignoredMetaRows = [];
  const rows = [];
  const balanceSnapshots = [];
  const excludedRows = [];
  const reviewRows = [];
  const errors = [];
  const reviewHints = [];
  const platforms = new Set();

  let totalRawNonEmptyRows = 0;
  let preambleRowCount = 0;
  let headerRowCount = 0;
  let totalDataRows = 0;
  let validSourceRowCount = 0;

  for (const p of parts) {
    for (const s of (p.matchedSheets || [])) {
      matchedSheets.push(s);
      if (s.platform) platforms.add(s.platform);
    }
    for (const r of (p.rows || [])) {
      rows.push(r);
      if (r.sourceChannel) platforms.add(r.sourceChannel);
    }
    for (const b of (p.balanceSnapshots || [])) balanceSnapshots.push(b);
    for (const ex of (p.excludedRows || [])) excludedRows.push(ex);
    for (const rev of (p.reviewRows || [])) reviewRows.push(rev);
    for (const err of (p.errors || [])) errors.push(err);
    for (const h of (p.reviewHints || [])) reviewHints.push(h);
    for (const m of (p.ignoredMetaRows || [])) ignoredMetaRows.push(m);
    totalRawNonEmptyRows += Number(p.summary?.totalRawNonEmptyRows || 0);
    preambleRowCount += Number(p.summary?.preambleRowCount || 0);
    headerRowCount += Number(p.summary?.headerRowCount || 0);
    totalDataRows += Number(p.summary?.totalDataRows || 0);
    validSourceRowCount += Number(p.summary?.validSourceRowCount || 0);
  }

  const matchedSheetNames = new Set(matchedSheets.map((s) => s.sheetName));
  for (const p of parts) {
    for (const sk of (p.skippedSheets || [])) {
      if (!matchedSheetNames.has(sk.sheetName) && !skippedSheets.some((x) => x.sheetName === sk.sheetName)) {
        skippedSheets.push(sk);
      }
    }
  }

  const platform = platforms.size === 1 ? [...platforms][0] : 'mixed';
  const matCode = parts[0]?.materialCode || ('M-' + sha256Hex(String(materialId || 'inline')).slice(0, 6).toUpperCase());

  return {
    parserVersion: STATEMENT_PROCESSOR_VERSION,
    formatStatus: 'candidate_unverified_real_export',
    platform,
    container,
    encoding,
    date1904,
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
      platform,
      container,
      encoding,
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

export function parseTabularStatementUnified(rawBytes, { material = {}, limits = {} } = {}) {
  let walletRes = null;
  let bankRes = null;
  let walletErr = null;
  let bankErr = null;

  try {
    walletRes = parseWalletStatement(rawBytes, { material, limits });
  } catch (err) {
    walletErr = err;
    if (err?.code && err.code !== 'unrecognized_statement_format') {
      throw err;
    }
  }
  try {
    bankRes = parseBankStatement(rawBytes, { material, limits });
  } catch (err) {
    bankErr = err;
    if (err?.code && err.code !== 'unrecognized_statement_format') {
      throw err;
    }
  }

  if (walletRes && bankRes) {
    return mergeParsedParts([walletRes, bankRes], {
      materialId: walletRes.materialId,
      materialSha256: walletRes.materialSha256,
      container: walletRes.container,
      encoding: walletRes.encoding,
      date1904: walletRes.date1904,
    });
  }
  if (walletRes) return walletRes;
  if (bankRes) return bankRes;
  throw walletErr || bankErr || makeErr('unrecognized_statement_format', '未识别到受支持的微信、支付宝或银行流水格式（候选格式）');
}

export function createStatementLedgerProcessor({
  ruleVersion = STATEMENT_RULE_VERSION,
  declaredAccounts = [],
  missingSources = [],
  limits = {},
  pdfOptions = {},
  pdfParser = null,
  zipParser = null,
} = {}) {
  const walletProc = createWalletLedgerProcessor({
    ruleVersion,
    declaredAccounts,
    missingSources,
    limits,
  });

  const runPdfParse = async ({ material, rawBytes, limits: lim }) => {
    if (typeof pdfParser === 'function') {
      return pdfParser({ material, rawBytes, limits: lim });
    }
    return parsePdfStatement(rawBytes, { material, limits: lim, ...pdfOptions });
  };

  return {
    ruleVersion: String(ruleVersion || STATEMENT_RULE_VERSION),
    processorVersion: STATEMENT_PROCESSOR_VERSION,
    walletParserVersion: WALLET_PARSER_VERSION,
    bankParserVersion: BANK_PARSER_VERSION,
    pdfParserVersion: PDF_PARSER_VERSION,
    zipParserVersion: ZIP_PARSER_VERSION,
    kernelRuleVersion: LEDGER_RULE_VERSION,

    async parseMaterial({ material = {}, rawBytes }) {
      if (!Buffer.isBuffer(rawBytes) || rawBytes.length === 0) {
        throw makeErr('file_empty', '账单材料内容为空');
      }
      // B2 PDF 挂点（全程纯本地，绝不调用外部 OCR）
      if (rawBytes.length >= 5 && rawBytes.subarray(0, 5).toString('latin1') === '%PDF-') {
        const parsedPdf = await runPdfParse({ material, rawBytes, limits });
        if (!parsedPdf.rows.length && !parsedPdf.reviewRows.length && !parsedPdf.errors.length) {
          throw makeErr('no_valid_rows', 'PDF 账单未包含任何有效或待核交易行', {
            platform: parsedPdf.platform,
            container: 'pdf',
          });
        }
        return parsedPdf;
      }
      // B3 通用 ZIP 挂点（自动区分 XLSX 与通用 ZIP；XLSX 返回 null 交表格路径）
      if (rawBytes.length >= 4 && rawBytes[0] === 0x50 && rawBytes[1] === 0x4b && (rawBytes[2] === 0x03 || rawBytes[2] === 0x05)) {
        const runZip = typeof zipParser === 'function'
          ? () => zipParser({ material, rawBytes, limits, parseTabular: (b, m) => parseTabularStatementUnified(b, { material: m, limits }) })
          : () => parseZipBatchMaterial(rawBytes, {
            material,
            limits,
            parseMember: async ({ memberBytes, material: memMat }) => {
              if (memberBytes.length >= 5 && memberBytes.subarray(0, 5).toString('latin1') === '%PDF-') {
                return runPdfParse({ material: memMat, rawBytes: memberBytes, limits });
              }
              return parseTabularStatementUnified(memberBytes, { material: memMat, limits });
            },
          });
        const maybeZip = await runZip();
        if (maybeZip !== null) {
          if (!maybeZip.rows.length && !maybeZip.partialFailure && !maybeZip.reviewRows.length && !maybeZip.errors.length) {
            throw makeErr('no_valid_rows', 'ZIP 压缩包内未包含任何有效可核算交易行', {
              platform: maybeZip.platform,
              container: 'zip',
            });
          }
          return maybeZip;
        }
      }

      const parsed = parseTabularStatementUnified(rawBytes, { material, limits });
      if (!parsed.rows.length && !(parsed.balanceSnapshots && parsed.balanceSnapshots.length)) {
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

    async computeResult({ parsedMaterials = [], corrections = [], ruleVersion: rv = ruleVersion, allowedPlatforms = [] }) {
      // B3 跨材料同内容去重：若某独立上传材料的 contentSha256 已在同批 ZIP 内部有效成员中出现，绝不重复核算
      const zipMemberDigests = new Set();
      for (const pm of parsedMaterials) {
        const digests = pm?.output?.archiveManifest?.distinctStatementDigests;
        if (Array.isArray(digests)) {
          for (const d of digests) if (d) zipMemberDigests.add(d);
        }
      }
      const dedupedMaterials = [];
      const seenStandaloneDigests = new Set();
      for (const pm of parsedMaterials) {
        const isZip = pm?.output?.container === 'zip';
        const sha = String(pm?.contentSha256 || pm?.output?.materialSha256 || '');
        if (!isZip && sha && (zipMemberDigests.has(sha) || seenStandaloneDigests.has(sha))) {
          continue;
        }
        if (!isZip && sha) seenStandaloneDigests.add(sha);
        dedupedMaterials.push(pm);
      }

      // 将 balanceSnapshots 以标准 balance_snapshot 事件混入 parsedMaterials 的 rows（保留所有原字段不修改调用方对象）
      const hasBankSnapshots = dedupedMaterials.some((pm) => Array.isArray(pm?.output?.balanceSnapshots) && pm.output.balanceSnapshots.length > 0);
      if (!hasBankSnapshots) {
        return walletProc.computeResult({ parsedMaterials: dedupedMaterials, corrections, ruleVersion: rv, allowedPlatforms });
      }

      const enrichedMaterials = dedupedMaterials.map((pm) => {
        const out = pm?.output || {};
        const snaps = Array.isArray(out.balanceSnapshots) ? out.balanceSnapshots : [];
        if (!snaps.length) return pm;
        return {
          ...pm,
          output: {
            ...out,
            rows: [...(Array.isArray(out.rows) ? out.rows : []), ...snaps],
          },
        };
      });

      const res = await walletProc.computeResult({
        parsedMaterials: enrichedMaterials,
        corrections,
        ruleVersion: rv,
        allowedPlatforms,
      });

      return {
        ...res,
        filename: 'statement-reconciled-ledger.csv',
        accountingBasis: `${res.accountingBasis};bank_candidate_formats_v1`,
      };
    },
  };
}
