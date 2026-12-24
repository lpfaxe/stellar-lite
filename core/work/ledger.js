import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

export class WorkError extends Error {
  constructor(message, code = 'work_error', details = null) {
    super(message);
    this.name = 'WorkError';
    this.code = code;
    this.details = details;
  }
}

const STATUSES = ['open', 'running', 'waiting_owner', 'retry_wait', 'blocked', 'done', 'cancelled', 'paused'];
const TERMINAL = new Set(['done', 'cancelled']);
const MAX_TEXT = 8000;
function cleanOneLine(v, max) {
  if (typeof v !== 'string') return '';
  return v.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').replace(/\s+/g, ' ').trim().slice(0, max);
}
function finiteNumber(v, label, min, max) {
  const n = Number(v);
  if (!Number.isFinite(n) || n < min || n > max) throw new WorkError(label + ' 超出允许范围', 'work_invalid_input');
  return n;
}
export function normalizeWorkTime(value, label = 'nextCheckAt') {
  if (value === null || value === undefined || value === '') return null;
  let n;
  if (value instanceof Date) n = value.getTime();
  else if (typeof value === 'number') n = value;
  else if (typeof value === 'string') n = Date.parse(value);
  else n = NaN;
  if (!Number.isFinite(n) || n < 0) throw new WorkError(label + ' 不是有效时间', 'work_invalid_input');
  return Math.round(n);
}
function parseJson(text, fallback) {
  try { return JSON.parse(text); } catch { return fallback; }
}
function cleanStringArray(raw, label, minItems, maxItems, maxChars) {
  let arr = raw;
  if (typeof arr === 'string') arr = arr.split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
  if (!Array.isArray(arr)) throw new WorkError(label + ' 必须是字符串数组', 'work_invalid_input');
  const out = [];
  for (const v of arr) {
    if (typeof v !== 'string') throw new WorkError(label + ' 必须只包含文本', 'work_invalid_input');
    const s = v.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim();
    if (!s) continue;
    if (s.length > maxChars) throw new WorkError(label + ' 单项超过 ' + maxChars + ' 字符', 'work_invalid_input');
    if (!out.includes(s)) out.push(s);
    if (out.length > maxItems) throw new WorkError(label + ' 最多 ' + maxItems + ' 项', 'work_invalid_input');
  }
  if (out.length < minItems) throw new WorkError(label + ' 至少需要 ' + minItems + ' 项', 'work_invalid_input');
  return out;
}

export class WorkLedger {
  constructor({ filePath, now = () => Date.now(), idGenerator = null, logger = null } = {}) {
    if (!filePath) throw new WorkError('工作台账缺少数据库路径', 'work_config_error');
    this.filePath = path.resolve(filePath);
    this.now = now;
    this.logger = logger;
    this._idGenerator = typeof idGenerator === 'function' ? idGenerator : (prefix) => prefix + '_' + this.now().toString(36) + '_' + crypto.randomBytes(5).toString('hex');
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(this.filePath);
    this.db.exec('PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;');
    this._schema();
    this._recoverInterrupted();
  }

  _schema() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS work_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS work_items (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        source_text TEXT NOT NULL,
        source_channel TEXT NOT NULL,
        acceptance_criteria_json TEXT NOT NULL,
        status TEXT NOT NULL,
        paused_from TEXT,
        auto_follow_up INTEGER NOT NULL DEFAULT 0,
        next_step TEXT NOT NULL DEFAULT '',
        next_check_at INTEGER,
        priority INTEGER NOT NULL DEFAULT 0,
        attempts INTEGER NOT NULL DEFAULT 0,
        max_rounds_per_run INTEGER NOT NULL DEFAULT 4,
        time_budget_ms INTEGER NOT NULL DEFAULT 120000,
        max_cost_per_run_cny REAL NOT NULL DEFAULT 0.05,
        consecutive_failures INTEGER NOT NULL DEFAULT 0,
        evidence_json TEXT NOT NULL DEFAULT '[]',
        artifact_ids_json TEXT NOT NULL DEFAULT '[]',
        result_summary TEXT NOT NULL DEFAULT '',
        last_error TEXT NOT NULL DEFAULT '',
        last_run_id TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        completed_at INTEGER,
        cancelled_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_work_items_due ON work_items(status, next_check_at, priority);
      CREATE TABLE IF NOT EXISTS work_runs (
        run_id TEXT PRIMARY KEY,
        item_id TEXT NOT NULL REFERENCES work_items(id) ON DELETE RESTRICT,
        trigger TEXT NOT NULL,
        attempt_no INTEGER NOT NULL,
        status TEXT NOT NULL,
        outcome TEXT NOT NULL DEFAULT '',
        started_at INTEGER,
        finished_at INTEGER,
        error_code TEXT NOT NULL DEFAULT '',
        error_message TEXT NOT NULL DEFAULT '',
        tool_calls INTEGER NOT NULL DEFAULT 0,
        model_rounds INTEGER NOT NULL DEFAULT 0,
        cost_cny REAL NOT NULL DEFAULT 0,
        summary TEXT NOT NULL DEFAULT '',
        report_json TEXT NOT NULL DEFAULT '{}',
        verification_json TEXT NOT NULL DEFAULT '[]',
        counted INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_work_runs_item ON work_runs(item_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_work_runs_started ON work_runs(counted, started_at);
      CREATE TABLE IF NOT EXISTS work_receipts (
        receipt_id TEXT PRIMARY KEY,
        item_id TEXT NOT NULL,
        run_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        summary TEXT NOT NULL,
        confirmed INTEGER NOT NULL DEFAULT 0,
        metadata_json TEXT NOT NULL DEFAULT '{}',
        created_at INTEGER NOT NULL,
        confirmed_at INTEGER
      );
      CREATE TABLE IF NOT EXISTS work_audit (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        at INTEGER NOT NULL,
        item_id TEXT,
        run_id TEXT,
        event TEXT NOT NULL,
        detail_json TEXT NOT NULL DEFAULT '{}'
      );
    `);
    const row = this.db.prepare("SELECT value FROM work_meta WHERE key = 'schema_version'").get();
    if (!row) this.db.prepare("INSERT INTO work_meta(key, value) VALUES ('schema_version', '1')").run();
    else if (!['1', '2'].includes(String(row.value))) throw new WorkError('工作台账结构版本不受支持：' + row.value, 'work_schema_unsupported');
  }

  _tx(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try { const out = fn(); this.db.exec('COMMIT'); return out; }
    catch (err) { try { this.db.exec('ROLLBACK'); } catch {} throw err; }
  }
  _audit(itemId, runId, event, detail = {}) {
    this.db.prepare('INSERT INTO work_audit(at, item_id, run_id, event, detail_json) VALUES (?,?,?,?,?)')
      .run(this.now(), itemId || null, runId || null, String(event).slice(0, 80), JSON.stringify(detail).slice(0, 6000));
  }
  _item(row) {
    if (!row) return null;
    return {
      id: row.id, title: row.title, sourceText: row.source_text, sourceChannel: row.source_channel,
      acceptanceCriteria: parseJson(row.acceptance_criteria_json, []), status: row.status, pausedFrom: row.paused_from || '',
      autoFollowUp: row.auto_follow_up === 1, nextStep: row.next_step, nextCheckAt: row.next_check_at,
      priority: row.priority, attempts: row.attempts, maxRoundsPerRun: row.max_rounds_per_run,
      timeBudgetMs: row.time_budget_ms, maxCostPerRunCny: row.max_cost_per_run_cny,
      consecutiveFailures: row.consecutive_failures, evidence: parseJson(row.evidence_json, []),
      artifactIds: parseJson(row.artifact_ids_json, []), resultSummary: row.result_summary, lastError: row.last_error,
      lastRunId: row.last_run_id || '', createdAt: row.created_at, updatedAt: row.updated_at,
      completedAt: row.completed_at || null, cancelledAt: row.cancelled_at || null,
    };
  }
  _run(row) {
    if (!row) return null;
    return {
      runId: row.run_id, itemId: row.item_id, trigger: row.trigger, attemptNo: row.attempt_no, status: row.status,
      outcome: row.outcome, startedAt: row.started_at || null, finishedAt: row.finished_at || null,
      errorCode: row.error_code, errorMessage: row.error_message, toolCalls: row.tool_calls,
      modelRounds: row.model_rounds, costCny: row.cost_cny, summary: row.summary,
      report: parseJson(row.report_json, {}), verification: parseJson(row.verification_json, []),
      counted: row.counted === 1, createdAt: row.created_at,
    };
  }
  _receipt(row) {
    if (!row) return null;
    return { receiptId: row.receipt_id, itemId: row.item_id, runId: row.run_id, kind: row.kind, summary: row.summary,
      confirmed: row.confirmed === 1, metadata: parseJson(row.metadata_json, {}), createdAt: row.created_at, confirmedAt: row.confirmed_at || null };
  }

  _recoverInterrupted() {
    const rows = this.db.prepare("SELECT run_id, item_id FROM work_runs WHERE status IN ('reserved','running')").all();
    if (!rows.length) return 0;
    this._tx(() => {
      const at = this.now();
      for (const r of rows) {
        this.db.prepare("UPDATE work_runs SET status='interrupted', outcome='interrupted', finished_at=?, error_code='process_interrupted', error_message=COALESCE(NULLIF(error_message,''), '进程中断：执行或投递结果待主人核对，不自动重试') WHERE run_id=? AND status IN ('reserved','running')").run(at, r.run_id);
        this.db.prepare("UPDATE work_items SET status='waiting_owner', next_check_at=NULL, last_error='process_interrupted', updated_at=? WHERE id=? AND status='running'").run(at, r.item_id);
        this._audit(r.item_id, r.run_id, 'interrupted', { reason: 'process_interrupted' });
      }
    });
    return rows.length;
  }

  create(input = {}) {
    const title = cleanOneLine(input.title, 160);
    if (!title) throw new WorkError('工作项需要标题', 'work_invalid_input');
    if (typeof input.sourceText !== 'string' || !input.sourceText.trim()) throw new WorkError('需要保留主人的原始要求 sourceText', 'work_invalid_input');
    const sourceText = input.sourceText.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').trim();
    if (sourceText.length > MAX_TEXT) throw new WorkError('原始要求超过 ' + MAX_TEXT + ' 字符，请拆分工作项', 'work_invalid_input');
    const criteria = cleanStringArray(input.acceptanceCriteria ?? input.acceptance_criteria, '验收标准', 1, 12, 500).map((text, i) => ({ id: 'C' + (i + 1), text }));
    const sourceChannel = cleanOneLine(input.sourceChannel || 'owner_console', 40) || 'owner_console';
    const autoFollowUp = input.autoFollowUp === true;
    const priority = Math.round(finiteNumber(input.priority ?? 0, '优先级', -10, 10));
    const maxRounds = Math.round(finiteNumber(input.maxRoundsPerRun ?? 4, '每轮模型步数', 1, 8));
    const budgetMs = Math.round(finiteNumber(input.timeBudgetMs ?? 120000, '单次时长预算', 1000, 600000));
    const maxCost = finiteNumber(input.maxCostPerRunCny ?? 0.05, '单次费用预算', 0, 5);
    const nextAt = normalizeWorkTime(input.nextCheckAt);
    const nextStep = cleanOneLine(input.nextStep || '', 500);
    const now = this.now();
    const id = this._idGenerator('wi');
    this._tx(() => {
      this.db.prepare("INSERT INTO work_items(id,title,source_text,source_channel,acceptance_criteria_json,status,auto_follow_up,next_step,next_check_at,priority,max_rounds_per_run,time_budget_ms,max_cost_per_run_cny,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
        .run(id, title, sourceText, sourceChannel, JSON.stringify(criteria), autoFollowUp ? 'open' : 'waiting_owner', autoFollowUp ? 1 : 0, nextStep || (autoFollowUp ? '核对原始要求并推进可验证的下一步' : ''), autoFollowUp ? (nextAt ?? now) : null, priority, maxRounds, budgetMs, maxCost, now, now);
      this._audit(id, null, 'created', { autoFollowUp, criteria: criteria.length });
    });
    return this.get(id);
  }

  get(id) {
    const row = this.db.prepare('SELECT * FROM work_items WHERE id=?').get(String(id || ''));
    if (!row) throw new WorkError('找不到工作项', 'work_not_found');
    return this._item(row);
  }
  getRun(runId) {
    const row = this.db.prepare('SELECT * FROM work_runs WHERE run_id=?').get(String(runId || ''));
    if (!row) throw new WorkError('找不到工作运行记录', 'work_run_not_found');
    return this._run(row);
  }
  getReceipt(receiptId) {
    const row = this.db.prepare('SELECT * FROM work_receipts WHERE receipt_id=?').get(String(receiptId || ''));
    if (!row) throw new WorkError('找不到回执', 'work_receipt_not_found');
    return this._receipt(row);
  }
  list({ status = '', limit = 50 } = {}) {
    const lim = Math.max(1, Math.min(100, Number(limit) || 50));
    let rows;
    if (status) rows = this.db.prepare('SELECT * FROM work_items WHERE status=? ORDER BY priority DESC, updated_at DESC LIMIT ?').all(String(status), lim);
    else rows = this.db.prepare('SELECT * FROM work_items ORDER BY CASE WHEN status IN (\'open\',\'retry_wait\',\'running\') THEN 0 ELSE 1 END, priority DESC, updated_at DESC LIMIT ?').all(lim);
    return rows.map((r) => this._item(r));
  }
  counts() {
    const out = {}; for (const s of STATUSES) out[s] = 0;
    for (const r of this.db.prepare('SELECT status, COUNT(*) AS n FROM work_items GROUP BY status').all()) out[r.status] = Number(r.n);
    return out;
  }
  listRuns(itemId, limit = 20) {
    return this.db.prepare('SELECT * FROM work_runs WHERE item_id=? ORDER BY created_at DESC LIMIT ?').all(String(itemId), Math.max(1, Math.min(100, Number(limit) || 20))).map((r) => this._run(r));
  }
  recentRuns(limit = 20) {
    return this.db.prepare('SELECT * FROM work_runs ORDER BY created_at DESC LIMIT ?').all(Math.max(1, Math.min(100, Number(limit) || 20))).map((r) => this._run(r));
  }
  auditTrail(itemId, limit = 50) {
    return this.db.prepare('SELECT seq, at, item_id AS itemId, run_id AS runId, event, detail_json AS detailJson FROM work_audit WHERE item_id=? ORDER BY seq DESC LIMIT ?').all(String(itemId), Math.max(1, Math.min(200, Number(limit) || 50))).map((r) => ({ seq: r.seq, at: r.at, itemId: r.itemId, runId: r.runId || '', event: r.event, detail: parseJson(r.detailJson, {}) }));
  }
  updateItem(id, patch = {}) {
    const item = this.get(id);
    if (TERMINAL.has(item.status) || item.status === 'running') throw new WorkError('运行中或已结束的工作项不能这样修改', 'work_invalid_state');
    // 主人明确“同意跟进”时，待主人确认的草稿才进入可到期队列；不会自动把其他 waiting_owner 重排。
    const authorizeFollowUp = patch.autoFollowUp === true && item.autoFollowUp === false && item.status === 'waiting_owner';
    const sets = []; const vals = [];
    const add = (col, v) => { sets.push(col + '=?'); vals.push(v); };
    if (patch.nextStep !== undefined) add('next_step', cleanOneLine(patch.nextStep, 500));
    if (patch.nextCheckAt !== undefined) {
      const next = normalizeWorkTime(patch.nextCheckAt);
      add('next_check_at', authorizeFollowUp && next === null ? this.now() : next);
    }
    if (patch.priority !== undefined) add('priority', Math.round(finiteNumber(patch.priority, '优先级', -10, 10)));
    if (patch.maxRoundsPerRun !== undefined) add('max_rounds_per_run', Math.round(finiteNumber(patch.maxRoundsPerRun, '每轮模型步数', 1, 8)));
    if (patch.timeBudgetMs !== undefined) add('time_budget_ms', Math.round(finiteNumber(patch.timeBudgetMs, '单次时长预算', 1000, 600000)));
    if (patch.maxCostPerRunCny !== undefined) add('max_cost_per_run_cny', finiteNumber(patch.maxCostPerRunCny, '单次费用预算', 0, 5));
    if (patch.autoFollowUp !== undefined) add('auto_follow_up', patch.autoFollowUp === true ? 1 : 0);
    if (authorizeFollowUp) {
      add('status', 'open');
      if (patch.nextCheckAt === undefined) add('next_check_at', this.now());
    }
    if (!sets.length) throw new WorkError('没有可更新的字段', 'work_invalid_input');
    add('updated_at', this.now()); vals.push(item.id);
    this._tx(() => { this.db.prepare('UPDATE work_items SET ' + sets.join(',') + ' WHERE id=?').run(...vals); this._audit(item.id, null, 'owner_updated', { fields: Object.keys(patch).slice(0, 12), authorized: authorizeFollowUp }); });
    return this.get(item.id);
  }
  setStatusByOwner(id, target, { by = 'owner', note = '' } = {}) {
    const item = this.get(id);
    const now = this.now();
    const cleanNote = cleanOneLine(note, 500);
    if (target === 'paused') {
      if (item.status === 'paused') return item;
      if (TERMINAL.has(item.status)) throw new WorkError('已结束的工作项不能暂停', 'work_invalid_state');
      const from = item.status === 'running' ? 'open' : item.status;
      this._tx(() => { this.db.prepare("UPDATE work_items SET paused_from=?, status='paused', updated_at=? WHERE id=?").run(from, now, id); this._audit(id, item.lastRunId || null, 'owner_paused', { from: item.status, note: cleanNote }); });
      return this.get(id);
    }
    if (target === 'open') {
      if (item.status !== 'paused') throw new WorkError('只有已暂停的工作项可以恢复', 'work_invalid_state');
      const to = item.pausedFrom || 'open';
      this._tx(() => { this.db.prepare('UPDATE work_items SET status=?, paused_from=NULL, updated_at=? WHERE id=?').run(to, now, id); this._audit(id, null, 'owner_resumed', { to, note: cleanNote }); });
      return this.get(id);
    }
    if (target === 'cancelled') {
      if (item.status === 'cancelled') return item;
      if (item.status === 'done') throw new WorkError('已完成工作项不能取消', 'work_invalid_state');
      this._tx(() => { this.db.prepare("UPDATE work_items SET status='cancelled', cancelled_at=?, next_check_at=NULL, updated_at=? WHERE id=?").run(now, now, id); this._audit(id, null, 'owner_cancelled', { note: cleanNote }); });
      return this.get(id);
    }
    if (target === 'done') {
      if (item.status === 'done') return item;
      if (item.status !== 'waiting_owner') throw new WorkError('只有等待主人验收的工作项可人工验收', 'work_invalid_state');
      const ev = [...item.evidence, { kind: 'owner_acceptance', by: cleanOneLine(by, 40) || 'owner', note: cleanNote || '主人确认验收', verifiedAt: now, verifiedBy: 'owner' }];
      this._tx(() => {
        this.db.prepare("UPDATE work_items SET status='done', evidence_json=?, next_check_at=NULL, completed_at=?, updated_at=?, last_error='' WHERE id=?").run(JSON.stringify(ev), now, now, id);
        this._audit(id, null, 'owner_accepted', { note: cleanNote });
      });
      return this.get(id);
    }
    throw new WorkError('不支持的主人操作', 'work_invalid_input');
  }

  countModelRuns(fromMs, toMs = this.now() + 1) {
    const r = this.db.prepare('SELECT COUNT(*) AS n FROM work_runs WHERE counted=1 AND started_at>=? AND started_at<?').get(fromMs, toMs);
    return Number(r?.n || 0);
  }
  nextDue(now = this.now()) {
    const row = this.db.prepare("SELECT * FROM work_items WHERE status IN ('open','retry_wait') AND auto_follow_up=1 AND next_check_at IS NOT NULL AND next_check_at<=? ORDER BY priority DESC, next_check_at ASC, created_at ASC LIMIT 1").get(now);
    return row ? this._item(row) : null;
  }
  claimNextDue(now = this.now(), trigger = 'due') {
    return this._tx(() => {
      const row = this.db.prepare("SELECT * FROM work_items WHERE status IN ('open','retry_wait') AND auto_follow_up=1 AND next_check_at IS NOT NULL AND next_check_at<=? ORDER BY priority DESC, next_check_at ASC, created_at ASC LIMIT 1").get(now);
      if (!row) return null;
      const item = this._item(row);
      const runId = this._idGenerator('wr');
      const attemptNo = item.attempts + 1;
      this.db.prepare("INSERT INTO work_runs(run_id,item_id,trigger,attempt_no,status,counted,created_at) VALUES (?,?,?,?, 'reserved',0,?)").run(runId, item.id, String(trigger).slice(0, 40), attemptNo, now);
      this.db.prepare("UPDATE work_items SET status='running', last_run_id=?, updated_at=? WHERE id=?").run(runId, now, item.id);
      this._audit(item.id, runId, 'claimed', { attempt: attemptNo, trigger: String(trigger).slice(0, 40) });
      return { item: this.get(item.id), run: this.getRun(runId) };
    });
  }
  beginExecution(runId, now = this.now()) {
    return this._tx(() => {
      const run = this.db.prepare('SELECT * FROM work_runs WHERE run_id=?').get(runId);
      if (!run || run.status !== 'reserved') throw new WorkError('运行未处于待开始状态', 'work_invalid_state');
      this.db.prepare("UPDATE work_runs SET status='running', counted=1, started_at=? WHERE run_id=?").run(now, runId);
      this.db.prepare('UPDATE work_items SET attempts=attempts+1, updated_at=? WHERE id=?').run(now, run.item_id);
      this._audit(run.item_id, runId, 'model_run_started', { attempt: run.attempt_no });
      return this.getRun(runId);
    });
  }
  deferItem(id, { nextCheckAt, reason = '', now = this.now() } = {}) {
    const item = this.get(id);
    if (!['open', 'retry_wait'].includes(item.status)) return item;
    const at = normalizeWorkTime(nextCheckAt);
    this._tx(() => { this.db.prepare('UPDATE work_items SET next_check_at=?, last_error=?, updated_at=? WHERE id=?').run(at, cleanOneLine(reason, 240), now, id); this._audit(id, null, 'deferred', { reason: cleanOneLine(reason, 120), nextCheckAt: at }); });
    return this.get(id);
  }
  saveRunReport(runId, report) {
    const run = this.getRun(runId);
    if (!['reserved', 'running'].includes(run.status)) throw new WorkError('运行已结束，不能写入报告', 'work_invalid_state');
    this.db.prepare('UPDATE work_runs SET report_json=? WHERE run_id=?').run(JSON.stringify(report || {}), runId);
    return this.getRun(runId);
  }
  finalizeRun(runId, patch = {}) {
    const now = patch.finishedAt ?? this.now();
    return this._tx(() => {
      const run = this.getRun(runId);
      if (!['running', 'reserved'].includes(run.status)) throw new WorkError('运行已结束，不能重复结算', 'work_invalid_state');
      const item = this.get(run.itemId);
      const outcome = cleanOneLine(patch.outcome || '', 60);
      if (!outcome) throw new WorkError('运行结算缺少 outcome', 'work_invalid_input');
      const report = patch.report !== undefined ? patch.report : run.report;
      this.db.prepare('UPDATE work_runs SET status=?, outcome=?, finished_at=?, error_code=?, error_message=?, tool_calls=?, model_rounds=?, cost_cny=?, summary=?, report_json=?, verification_json=? WHERE run_id=?').run(
        patch.status || 'finished', outcome, now, cleanOneLine(patch.errorCode || '', 100), cleanOneLine(patch.errorMessage || '', 500), Math.max(0, Number(patch.toolCalls) || 0), Math.max(0, Number(patch.modelRounds) || 0), Math.max(0, Number(patch.costCny) || 0), cleanOneLine(patch.summary || '', 2000), JSON.stringify(report || {}), JSON.stringify(Array.isArray(patch.verification) ? patch.verification : []), runId);
      if (item.status === 'running') {
        const target = patch.itemStatus || 'waiting_owner';
        if (!STATUSES.includes(target) || ['running', 'paused', 'cancelled'].includes(target)) throw new WorkError('非法的运行结算状态', 'work_invalid_input');
        const nextStep = patch.nextStep !== undefined ? cleanOneLine(patch.nextStep, 500) : item.nextStep;
        const nextCheckAt = target === 'open' || target === 'retry_wait' ? normalizeWorkTime(patch.nextCheckAt ?? now) : null;
        const summary = patch.summary !== undefined ? String(patch.summary).slice(0, 2000) : item.resultSummary;
        const evidence = Array.isArray(patch.evidence) ? patch.evidence : item.evidence;
        const ids = Array.isArray(patch.artifactIds) ? [...new Set(patch.artifactIds.map(String))] : item.artifactIds;
        const failures = Number.isFinite(Number(patch.consecutiveFailures)) ? Math.max(0, Math.round(Number(patch.consecutiveFailures))) : item.consecutiveFailures;
        const lastError = patch.lastError !== undefined ? cleanOneLine(patch.lastError, 400) : (target === 'open' ? '' : item.lastError);
        const completedAt = target === 'done' ? now : null;
        this.db.prepare('UPDATE work_items SET status=?, next_step=?, next_check_at=?, consecutive_failures=?, evidence_json=?, artifact_ids_json=?, result_summary=?, last_error=?, completed_at=COALESCE(completed_at, ?), updated_at=? WHERE id=?').run(target, nextStep, nextCheckAt, failures, JSON.stringify(evidence), JSON.stringify(ids), summary, lastError, completedAt, now, item.id);
      }
      this._audit(item.id, runId, 'finalized', { outcome, itemStatus: this.get(item.id).status });
      return { run: this.getRun(runId), item: this.get(item.id) };
    });
  }

  issueReceipt({ itemId, runId, kind, summary, metadata = {}, confirmed = false, createdAt = null } = {}) {
    this.get(itemId); this.getRun(runId);
    const k = cleanOneLine(kind, 40);
    if (!/^[a-z][a-z0-9_]{1,39}$/.test(k)) throw new WorkError('回执 kind 非法', 'work_invalid_input');
    const sum = cleanOneLine(summary, 500);
    if (!sum) throw new WorkError('回执需要摘要', 'work_invalid_input');
    let meta; try { meta = JSON.stringify(metadata ?? {}); } catch { throw new WorkError('回执元数据无法序列化', 'work_invalid_input'); }
    if (meta.length > 4000) throw new WorkError('回执元数据过大', 'work_invalid_input');
    const id = this._idGenerator('wrc'); const at = createdAt ?? this.now();
    this._tx(() => { this.db.prepare('INSERT INTO work_receipts(receipt_id,item_id,run_id,kind,summary,confirmed,metadata_json,created_at,confirmed_at) VALUES (?,?,?,?,?,?,?,?,?)').run(id, itemId, runId, k, sum, confirmed === true ? 1 : 0, meta, at, confirmed === true ? at : null); this._audit(itemId, runId, 'receipt_recorded', { receiptId: id, confirmed: confirmed === true }); });
    return this.getReceipt(id);
  }
  confirmReceipt(receiptId, { by = 'host', metadata = null, at = null } = {}) {
    if (by !== 'host') throw new WorkError('只有宿主可确认回执', 'work_receipt_forbidden');
    const r = this.getReceipt(receiptId);
    if (r.confirmed) return r;
    const now = at ?? this.now();
    let meta = r.metadata;
    if (metadata && typeof metadata === 'object') { meta = { ...meta, ...metadata }; if (JSON.stringify(meta).length > 4000) throw new WorkError('回执元数据过大', 'work_invalid_input'); }
    this._tx(() => { this.db.prepare('UPDATE work_receipts SET confirmed=1, confirmed_at=?, metadata_json=? WHERE receipt_id=?').run(now, JSON.stringify(meta), receiptId); this._audit(r.itemId, r.runId, 'receipt_confirmed_by_host', { receiptId }); });
    return this.getReceipt(receiptId);
  }
  close() { try { this.db.close(); } catch {} }
}
