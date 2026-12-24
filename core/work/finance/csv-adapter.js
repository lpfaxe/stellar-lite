/**
 * Phase 2B-1 受控合成 CSV 解析器与 DelegationService 适配器
 * 仅用于隔离测试与可控接入验证；禁止直接注册到在线生产实例。
 */
import { formatMinorUnits } from './money.js';
import { LEDGER_RULE_VERSION, reconcileLedgerEvents } from './ledger-kernel.js';

function parseCsvLines(text) {
  const clean = String(text || '').replace(/^\uFEFF/, '');
  const rows = [];
  let line = 1;
  let row = [];
  row.startLine = line;
  let field = '';
  let inQuotes = false;
  for (let i = 0; i < clean.length; i += 1) {
    const ch = clean[i];
    if (ch === '\n' || (ch === '\r' && clean[i + 1] !== '\n')) line++;
    if (inQuotes) {
      if (ch === '"') {
        if (clean[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\r') {
      if (clean[i + 1] === '\n') { i++; line++; }
      row.push(field);
      rows.push(row);
      row = [];
      row.startLine = line;
      field = '';
    } else if (ch === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      row.startLine = line;
      field = '';
    } else {
      field += ch;
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((r) => r.some((cell) => String(cell).trim() !== ''));
}

function csvEscape(v) {
  const s = String(v ?? '');
  if (/[",\r\n]/.test(s)) return `"${s.replace(/"/g, '""')}"`;
  return s;
}

export function parseControlledCsv(rawBytes, { material = {} } = {}) {
  const text = Buffer.isBuffer(rawBytes) ? rawBytes.toString('utf8') : String(rawBytes || '');
  const lines = parseCsvLines(text);
  if (!lines.length) {
    throw Object.assign(new Error('csv_empty'), { code: 'csv_empty' });
  }
  const headers = lines[0].map((h) => String(h || '').trim().toLowerCase());
  const hasAmount = headers.includes('amount') || headers.includes('amount_fen') || headers.includes('amount_minor');
  if (!hasAmount || !headers.includes('event_type')) {
    throw Object.assign(new Error('csv_headers_missing'), { code: 'csv_headers_missing' });
  }

  const rows = [];
  const errors = [];
  for (let i = 1; i < lines.length; i += 1) {
    const cells = lines[i];
    const obj = {};
    for (let c = 0; c < headers.length; c += 1) {
      obj[headers[c]] = cells[c] !== undefined ? String(cells[c]).trim() : '';
    }
    const rec = {
      sourceChannel: obj.source_channel || 'csv',
      accountId: obj.account_id || '',
      accountScope: obj.account_scope || 'personal',
      cardLast4: obj.card_last4 || '',
      rawTxId: obj.raw_tx_id || obj.tx_id || '',
      externalRefId: obj.external_ref_id || '',
      parentTxId: obj.parent_tx_id || '',
      transferGroupId: obj.transfer_group_id || '',
      installmentPlanId: obj.installment_plan_id || '',
      installmentSeq: obj.installment_seq || '',
      installmentTotal: obj.installment_total || '',
      advanceGroupId: obj.advance_group_id || '',
      eventType: obj.event_type || '',
      currency: obj.currency || 'CNY',
      amount: obj.amount !== undefined && obj.amount !== '' ? obj.amount : undefined,
      amountMinor: obj.amount_minor !== undefined && obj.amount_minor !== '' ? obj.amount_minor : (obj.amount_fen !== undefined && obj.amount_fen !== '' ? obj.amount_fen : undefined),
      occurredAt: obj.occurred_at || '',
      merchant: obj.merchant || '',
      category: obj.category || '',
      note: obj.note || '',
      materialId: String(material.materialId || 'inline'),
      materialSha256: String(material.contentSha256 || ''),
      sheetName: 'csv',
      rowIndex: cells.startLine,
    };
    rows.push(rec);
  }
  return {
    rows,
    errors,
    summary: { rowCount: rows.length, errorCount: errors.length },
  };
}

function buildDeterministicOutputCsv(reconciled) {
  const header = [
    'event_id',
    'identity_kind',
    'occurred_at',
    'source_channel',
    'account_id',
    'card_last4',
    'raw_tx_id',
    'event_type',
    'direction',
    'currency',
    'amount_minor',
    'merchant',
    'excluded',
    'excluded_reason',
    'linked_duplicate_of',
    'source_count',
    'correction_count',
    'review_id', 'review_kind', 'reason', 'material_code', 'sheet', 'source_line', 'related_events',
  ];
  const lines = [header.join(',')];
  for (const r of reconciled.ledgerRows) {
    lines.push([
      r.eventId,
      r.identityKind,
      r.occurredAt,
      r.source.sourceChannel,
      r.source.accountId,
      r.source.cardLast4,
      r.source.rawTxId,
      r.eventType,
      r.direction,
      r.currency,
      r.amountMinor,
      r.merchant,
      r.excluded ? 'true' : 'false',
      r.excludedReason,
      r.linkedDuplicateOf,
      r.sources.length,
      r.correctionHistory.length, '', '', '', '', '', '', '',
    ].map(csvEscape).join(','));
  }
  for (const item of reconciled.pendingReviewItems) {
    const row = Array(header.length - 7).fill('');
    row.push(item.reviewId, item.kind, item.reason || item.kind, item.materialCode,
      item.sheetName, item.rowIndex, (item.eventIds || []).join('|'));
    lines.push(row.map(csvEscape).join(','));
  }
  return Buffer.from(lines.join('\n') + '\n', 'utf8');
}

function buildSummaryText(reconciled) {
  const statusLabel = reconciled.approvalStatus === 'reconciled_ready'
    ? '核对试算就绪（待核项 0 条）'
    : `试算结果（存在 ${reconciled.pendingReviewItems.length} 条待核项，非已核准终版）`;
  const parts = [`[账本核算 ${reconciled.ruleVersion}] ${statusLabel}。`];
  for (const [currency, s] of Object.entries(reconciled.currencySummaries)) {
    const balText = s.availableBalance.status === 'known'
      ? `合并可用余额 ${s.availableBalance.formatted}`
      : '合并可用余额未知（缺少完整账户余额证据）';
    parts.push(
      `${currency}：净消费 ${formatMinorUnits(s.consumptionAfterVerifiedRefundsMinor, currency)}（总消费 ${formatMinorUnits(s.consumptionGrossMinor, currency)}，已冲减退款 ${formatMinorUnits(s.refundsAppliedMinor, currency)}，待核退款 ${formatMinorUnits(s.refundPendingMinor, currency)}），收入 ${formatMinorUnits(s.incomeMinor, currency)}，净现金流 ${formatMinorUnits(s.cashflow.netCashflowMinor, currency)}，内部转账出/入 ${formatMinorUnits(s.internalTransferOutMinor, currency)}/${formatMinorUnits(s.internalTransferInMinor, currency)}，未收回垫付 ${formatMinorUnits(s.advance.unrecoveredMinor, currency)}；${balText}。`,
    );
  }
  if (reconciled.pendingReviewItems.length > 0) {
    const labels = {
      parse_error: '坏行', refund_parent_missing: '退款缺原单', refund_parent_ambiguous: '退款原单不唯一',
      refund_exceeds_original: '退款超过原单', balance_snapshot_conflict: '余额冲突',
      cross_platform_candidate_needs_review: '跨平台关联待核', missing_source: '缺少来源',
    };
    parts.push(`待核项（${reconciled.pendingReviewItems.length} 条）：${reconciled.pendingReviewItems.slice(0, 5).map(x => x.kind === 'parse_error' ? `${x.materialCode} 第${x.rowIndex}行 ${x.reason}` : (labels[x.kind] || x.kind)).join('、')}。详见表格待核记录。`);
  }
  return parts.join('\n');
}

export function createSyntheticLedgerProcessor({
  ruleVersion = LEDGER_RULE_VERSION,
  declaredAccounts = [],
  missingSources = [],
} = {}) {
  return {
    ruleVersion,
    async parseMaterial({ material, rawBytes }) {
      return parseControlledCsv(rawBytes, { material });
    },
    async computeResult({ parsedMaterials = [], corrections = [], ruleVersion: rv = ruleVersion }) {
      const allEvents = [];
      for (const pm of parsedMaterials) {
        const rows = Array.isArray(pm?.output?.rows) ? pm.output.rows : [];
        for (const r of rows) allEvents.push(r);
      }
      const reconciled = reconcileLedgerEvents({
        events: allEvents,
        corrections,
        declaredAccounts,
        missingSources,
        ruleVersion: rv || ruleVersion,
      });
      const fileBytes = buildDeterministicOutputCsv(reconciled);
      const summaryText = buildSummaryText(reconciled);
      const tableRows = reconciled.ledgerRows.map((r) => ({
        eventId: r.eventId,
        identityKind: r.identityKind,
        rawTxId: r.source.rawTxId,
        eventType: r.eventType,
        currency: r.currency,
        amountMinor: r.amountMinor,
        excluded: r.excluded,
        excludedReason: r.excludedReason,
      }));
      return {
        summaryText,
        tableRows,
        fileBytes,
        filename: 'reconciled-ledger.csv',
        mimeType: 'text/csv',
        ruleVersion: reconciled.ruleVersion,
        accountingBasis: reconciled.accountingBasis,
        approvalStatus: reconciled.approvalStatus,
        pendingReviewItems: reconciled.pendingReviewItems,
        missingSources: reconciled.missingSources,
        discrepancies: reconciled.discrepancies,
        currencySummaries: reconciled.currencySummaries,
        metrics: reconciled.metrics,
        sources: parsedMaterials.map((pm) => ({ materialId: pm.materialId, contentSha256: pm.contentSha256 })),
        correctionsApplied: reconciled.correctionsApplied,
      };
    },
  };
}
