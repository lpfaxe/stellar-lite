import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { normalizeSourceInput, sourceOrigin, safeInitiativeReason, cleanInitiativeText } from './candidates.js';
import { localDayKey } from '../autonomy/store.js';

export class InitiativeError extends Error {
  constructor(message, code = 'initiative_error', details = {}) {
    super(message);
    this.name = 'InitiativeError';
    this.code = code;
    this.details = details;
  }
}

function asIntBool(value) { return value ? 1 : 0; }

function publicCandidate(row) {
  if (!row) return null;
  return {
    candidateId: row.candidate_id, sourceId: row.source_id, sourceName: row.source_name || '',
    title: row.title, url: row.url, author: row.author || '', excerpt: row.excerpt || '',
    publishedAt: row.published_at ?? null, fetchedAt: row.fetched_at ?? null, createdAt: row.created_at ?? null,
    status: row.status, screenVerdict: row.screen_verdict || '', screenReason: row.screen_reason || '',
    angle: row.angle || '', score: row.score ?? null, recommended: row.screen_verdict === 'recommend',
    screenedAt: row.screened_at ?? null, ownerDecidedAt: row.owner_decided_at ?? null,
    model: row.model || '', costCny: Number(row.cost_cny || 0),
  };
}

function auditRow(row) {
  return {
    id: row.audit_id, at: row.at, kind: row.kind, action: row.action || '',
    sourceId: row.source_id || '', candidateId: row.candidate_id || '', attemptId: row.attempt_id || '',
    verdict: row.verdict || '', reason: row.reason || '', count: row.count ?? null, costCny: row.cost_cny ?? null,
  };
}

function deliveryRow(row) {
  if (!row) return null;
  return {
    deliveryId: row.delivery_id, candidateId: row.candidate_id, sourceId: row.source_id,
    candidateTitle: row.candidate_title || '', status: row.status, dayKey: row.day_key || '',
    createdAt: row.created_at ?? null, startedAt: row.started_at ?? null, finishedAt: row.finished_at ?? null,
    messageId: row.message_id || '', errorCode: row.error_code || '', errorSummary: row.error_summary || '',
  };
}

export class InitiativeStore {
  constructor({ filePath, now = () => Date.now() } = {}) {
    if (!filePath) throw new InitiativeError('需要倡议台账文件路径', 'initiative_store_path_required');
    fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
    this.filePath = filePath;
    this.db = new DatabaseSync(filePath);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; PRAGMA synchronous = FULL;');
    this._schema();
    this.recoverInterrupted(Number(now()));
  }

  _schema() {
    this.db.exec([
      'CREATE TABLE IF NOT EXISTS initiative_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);',
      'CREATE TABLE IF NOT EXISTS sources (source_id TEXT PRIMARY KEY, url TEXT NOT NULL UNIQUE, name TEXT NOT NULL, kind TEXT NOT NULL DEFAULT \'rss\', enabled INTEGER NOT NULL DEFAULT 1, muted_at INTEGER, created_at INTEGER NOT NULL, last_attempt_at INTEGER, last_success_at INTEGER, last_error_at INTEGER, last_error_code TEXT, last_error_message TEXT, consecutive_errors INTEGER NOT NULL DEFAULT 0, next_fetch_at INTEGER NOT NULL DEFAULT 0, last_filter_counts TEXT);',
      'CREATE TABLE IF NOT EXISTS candidates (candidate_id TEXT PRIMARY KEY, source_id TEXT NOT NULL REFERENCES sources(source_id), title TEXT NOT NULL, url TEXT NOT NULL, canonical_url TEXT NOT NULL UNIQUE, author TEXT, published_at INTEGER, fetched_at INTEGER NOT NULL, excerpt TEXT, excerpt_hash TEXT, fingerprint TEXT NOT NULL UNIQUE, status TEXT NOT NULL DEFAULT \'new\', screen_verdict TEXT, screen_reason TEXT, angle TEXT, score REAL, screened_at INTEGER, owner_decided_at INTEGER, model TEXT, cost_cny REAL NOT NULL DEFAULT 0, created_at INTEGER NOT NULL);',
      'CREATE INDEX IF NOT EXISTS idx_candidates_status_created ON candidates(status, created_at);',
      'CREATE INDEX IF NOT EXISTS idx_candidates_source ON candidates(source_id);',
      'CREATE TABLE IF NOT EXISTS screen_attempts (attempt_id TEXT PRIMARY KEY, started_at INTEGER NOT NULL, finished_at INTEGER, trigger_kind TEXT, status TEXT NOT NULL, candidate_ids TEXT NOT NULL, model TEXT, cost_cny REAL NOT NULL DEFAULT 0, error_code TEXT);',
      'CREATE INDEX IF NOT EXISTS idx_screen_attempts_started ON screen_attempts(started_at);',
      'CREATE TABLE IF NOT EXISTS audit (audit_id INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, kind TEXT NOT NULL, action TEXT, source_id TEXT, candidate_id TEXT, attempt_id TEXT, verdict TEXT, reason TEXT, count INTEGER, cost_cny REAL);',
      'CREATE INDEX IF NOT EXISTS idx_audit_at ON audit(at);',
      'CREATE TABLE IF NOT EXISTS friend_deliveries (delivery_id TEXT PRIMARY KEY, candidate_id TEXT NOT NULL UNIQUE REFERENCES candidates(candidate_id), source_id TEXT NOT NULL REFERENCES sources(source_id), status TEXT NOT NULL, day_key TEXT NOT NULL DEFAULT \'\', created_at INTEGER NOT NULL, started_at INTEGER, finished_at INTEGER, message_id TEXT, error_code TEXT, error_summary TEXT, updated_at INTEGER NOT NULL);',
      'CREATE INDEX IF NOT EXISTS idx_friend_deliveries_created ON friend_deliveries(created_at);',
      'CREATE INDEX IF NOT EXISTS idx_friend_deliveries_status ON friend_deliveries(status);',
    ].join('\n'));
    this.db.prepare('INSERT INTO initiative_meta(key,value) VALUES (?,?) ON CONFLICT(key) DO NOTHING').run('schema_version', '1');
  }

  _tx(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try { const result = fn(); this.db.exec('COMMIT'); return result; }
    catch (err) { try { this.db.exec('ROLLBACK'); } catch {} throw err; }
  }

  close() { try { this.db.close(); } catch {} }

  recoverInterrupted(now = Date.now()) {
    const started = this.db.prepare("SELECT attempt_id FROM screen_attempts WHERE status = 'started'").all();
    if (started.length) {
      this._tx(() => {
        this.db.prepare("UPDATE screen_attempts SET status='interrupted', finished_at=?, error_code='process_interrupted' WHERE status='started'").run(now);
        this.addAudit('screen.interrupted', { verdict: 'interrupted', reason: 'process_interrupted', count: started.length });
      });
    }
    // 进程在真正调用发信前留下的 reserved 尚未发送，可安全释放；已进入 sending 的结果未知，只转为待核对，绝不自动重放。
    this._tx(() => {
      const pending = this.db.prepare("UPDATE friend_deliveries SET status='pending', finished_at=COALESCE(finished_at, ?), error_code=COALESCE(error_code, 'process_interrupted_before_receipt'), updated_at=? WHERE status='sending'").run(now, now);
      const reserved = this.db.prepare("UPDATE friend_deliveries SET status='cancelled', finished_at=COALESCE(finished_at, ?), error_code=COALESCE(error_code, 'process_interrupted_before_send'), updated_at=? WHERE status='reserved'").run(now, now);
      if (Number(pending.changes || 0) + Number(reserved.changes || 0) > 0) this.addAudit('friend.recovered', { verdict: 'pending', reason: 'process_interrupted', count: Number(pending.changes || 0) + Number(reserved.changes || 0) }, now);
    });
    return started.length;
  }

  _publicSource(row) {
    if (!row) return null;
    let lastFilterCounts = null;
    try { lastFilterCounts = row.last_filter_counts ? JSON.parse(row.last_filter_counts) : null; } catch { lastFilterCounts = null; }
    return {
      sourceId: row.source_id, name: row.name, origin: sourceOrigin(row.url), kind: row.kind,
      enabled: Boolean(row.enabled), mutedAt: row.muted_at ?? null, status: row.enabled ? 'enabled' : 'muted',
      createdAt: row.created_at, lastAttemptAt: row.last_attempt_at ?? null, lastSuccessAt: row.last_success_at ?? null,
      lastErrorAt: row.last_error_at ?? null, lastErrorCode: row.last_error_code || '', lastErrorMessage: row.last_error_message || '',
      consecutiveErrors: Number(row.consecutive_errors || 0), nextFetchAt: row.next_fetch_at ?? null, lastFilterCounts,
    };
  }

  addSource(input = {}, now = Date.now()) {
    const normalized = normalizeSourceInput(input, now);
    if (!normalized) throw new InitiativeError('请输入公开的 http/https RSS 或 Atom 来源地址', 'source_invalid_url');
    const existing = this.db.prepare('SELECT source_id FROM sources WHERE url = ?').get(normalized.url);
    if (existing) throw new InitiativeError('这个来源已经在候选箱中', 'source_exists', { sourceId: existing.source_id });
    const sourceId = 'src_' + crypto.randomBytes(8).toString('hex');
    this._tx(() => {
      this.db.prepare('INSERT INTO sources(source_id,url,name,kind,enabled,created_at,next_fetch_at) VALUES(?,?,?,?,1,?,0)').run(sourceId, normalized.url, normalized.name, normalized.kind, now);
      this.addAudit('source.add', { sourceId, action: 'add', verdict: 'enabled' });
    });
    return this._publicSource(this.getSource(sourceId));
  }

  getSource(sourceId) {
    return this.db.prepare('SELECT * FROM sources WHERE source_id = ?').get(String(sourceId || '')) || null;
  }

  listSources() {
    return this.db.prepare('SELECT * FROM sources ORDER BY created_at ASC, source_id ASC').all().map((r) => this._publicSource(r));
  }

  _sourcePublicById(sourceId) { return this._publicSource(this.getSource(sourceId)); }

  listDueSources(now = Date.now(), limit = 2) {
    const n = Math.min(10, Math.max(1, Number.isInteger(limit) ? limit : 2));
    return this.db.prepare('SELECT * FROM sources WHERE enabled = 1 AND next_fetch_at <= ? ORDER BY next_fetch_at ASC, source_id ASC LIMIT ?').all(now, n);
  }

  muteSource(sourceId, now = Date.now()) {
    const row = this.getSource(sourceId);
    if (!row) throw new InitiativeError('找不到这个来源', 'source_not_found');
    let changed = 0;
    this._tx(() => {
      this.db.prepare('UPDATE sources SET enabled = 0, muted_at = COALESCE(muted_at, ?), next_fetch_at = ? WHERE source_id = ?').run(now, now, row.source_id);
      changed = Number(this.db.prepare("UPDATE candidates SET status='muted', owner_decided_at=? WHERE source_id=? AND status IN ('new','screened')").run(now, row.source_id).changes || 0);
      this.addAudit('source.mute', { sourceId: row.source_id, action: 'mute', verdict: 'muted', count: changed });
    });
    return { source: this._sourcePublicById(row.source_id), affectedCandidates: changed };
  }

  resumeSource(sourceId, now = Date.now()) {
    const row = this.getSource(sourceId);
    if (!row) throw new InitiativeError('找不到这个来源', 'source_not_found');
    this._tx(() => {
      this.db.prepare('UPDATE sources SET enabled = 1, muted_at = NULL, next_fetch_at = ?, consecutive_errors = 0, last_error_code = NULL, last_error_message = NULL WHERE source_id = ?').run(now, row.source_id);
      this.addAudit('source.resume', { sourceId: row.source_id, action: 'resume', verdict: 'enabled' });
    });
    return { source: this._sourcePublicById(row.source_id) };
  }

  recordSourceSuccess(sourceId, { now = Date.now(), nextFetchAt = now, counts = null } = {}) {
    this.db.prepare('UPDATE sources SET last_attempt_at=?, last_success_at=?, last_error_at=NULL, last_error_code=NULL, last_error_message=NULL, consecutive_errors=0, next_fetch_at=?, last_filter_counts=? WHERE source_id=?')
      .run(now, now, nextFetchAt, counts ? JSON.stringify(counts) : null, sourceId);
    return this._sourcePublicById(sourceId);
  }

  recordSourceFailure(sourceId, { now = Date.now(), nextFetchAt = now, errorCode = 'source_fetch_failed' } = {}) {
    const existing = this.getSource(sourceId);
    if (!existing) return null;
    const errors = Number(existing.consecutive_errors || 0) + 1;
    const code = cleanInitiativeText(errorCode, 80).replace(/[^a-z0-9_.-]/gi, '') || 'source_fetch_failed';
    this.db.prepare('UPDATE sources SET last_attempt_at=?, last_error_at=?, last_error_code=?, last_error_message=?, consecutive_errors=?, next_fetch_at=? WHERE source_id=?')
      .run(now, now, code, '来源抓取失败（' + code + '）', errors, nextFetchAt, sourceId);
    return { source: this._sourcePublicById(sourceId), consecutiveErrors: errors };
  }

  countsByStatus() {
    const counts = { new: 0, screened: 0, kept: 0, dismissed: 0, muted: 0 };
    for (const row of this.db.prepare('SELECT status, COUNT(*) AS n FROM candidates GROUP BY status').all()) counts[row.status] = Number(row.n);
    return counts;
  }

  insertCandidate(input, now = input?.fetchedAt || Date.now()) {
    if (!input || !input.sourceId || !input.title || !input.canonicalUrl || !input.fingerprint) throw new InitiativeError('候选数据不完整', 'candidate_invalid');
    const existing = this.db.prepare('SELECT candidate_id FROM candidates WHERE canonical_url = ? OR fingerprint = ? LIMIT 1').get(input.canonicalUrl, input.fingerprint);
    if (existing) return { status: 'duplicate', candidateId: existing.candidate_id, inserted: false };
    const candidateId = 'cand_' + crypto.createHash('sha256').update(input.canonicalUrl).digest('hex').slice(0, 16);
    try {
      this.db.prepare('INSERT INTO candidates(candidate_id,source_id,title,url,canonical_url,author,published_at,fetched_at,excerpt,excerpt_hash,fingerprint,status,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)')
        .run(candidateId, input.sourceId, input.title, input.url, input.canonicalUrl, input.author || '', input.publishedAt ?? null, input.fetchedAt || now, input.excerpt || '', input.excerptHash || '', input.fingerprint, 'new', input.createdAt || now);
      return { status: 'inserted', candidateId, inserted: true };
    } catch (err) {
      if (/UNIQUE|constraint/i.test(String(err?.message || ''))) return { status: 'duplicate', candidateId: '', inserted: false };
      throw err;
    }
  }

  _candidateRows(status = '', limit = 100) {
    const n = Math.min(300, Math.max(1, Number.isInteger(limit) ? limit : 100));
    const base = 'SELECT c.*, s.name AS source_name, s.enabled AS source_enabled FROM candidates c LEFT JOIN sources s ON s.source_id = c.source_id';
    if (status) return this.db.prepare(base + ' WHERE c.status = ? ORDER BY c.created_at DESC, c.candidate_id DESC LIMIT ?').all(String(status), n);
    return this.db.prepare(base + ' ORDER BY c.created_at DESC, c.candidate_id DESC LIMIT ?').all(n);
  }

  listCandidates({ status = '', limit = 100 } = {}) { return this._candidateRows(status, limit).map(publicCandidate); }

  getCandidate(candidateId) {
    const row = this.db.prepare('SELECT c.*, s.name AS source_name, s.enabled AS source_enabled FROM candidates c LEFT JOIN sources s ON s.source_id=c.source_id WHERE c.candidate_id = ?').get(String(candidateId || ''));
    return publicCandidate(row);
  }

  listNewCandidates(limit = 3) {
    const n = Math.min(20, Math.max(1, Number.isInteger(limit) ? limit : 3));
    return this.db.prepare("SELECT c.*, s.name AS source_name, s.enabled AS source_enabled FROM candidates c JOIN sources s ON s.source_id=c.source_id WHERE c.status='new' AND s.enabled=1 ORDER BY c.created_at ASC, c.candidate_id ASC LIMIT ?").all(n).map(publicCandidate);
  }

  recentDismissedTitles(limit = 5) {
    const n = Math.min(10, Math.max(0, Number.isInteger(limit) ? limit : 5));
    return n ? this.db.prepare("SELECT title, source_id, owner_decided_at FROM candidates WHERE status='dismissed' ORDER BY owner_decided_at DESC LIMIT ?").all(n) : [];
  }

  markLocalSkip(candidateId, reason, now = Date.now()) {
    const safeReason = safeInitiativeReason(reason || 'local_filtered', 120);
    const res = this.db.prepare("UPDATE candidates SET status='screened', screen_verdict='skip', screen_reason=?, angle='', score=0, screened_at=? WHERE candidate_id=? AND status='new'").run(safeReason, now, candidateId);
    const changed = Number(res.changes || 0);
    if (changed) this.addAudit('candidate.filtered', { candidateId, verdict: 'skip', reason: safeReason, count: 1 });
    return changed > 0;
  }

  beginScreenAttempt({ attemptId, candidateIds = [], trigger = 'timer', startedAt = Date.now(), model = '' } = {}) {
    if (!attemptId) throw new InitiativeError('筛选尝试缺少编号', 'attempt_id_required');
    this.db.prepare('INSERT INTO screen_attempts(attempt_id,started_at,trigger_kind,status,candidate_ids,model) VALUES(?,?,?,?,?,?)')
      .run(String(attemptId), startedAt, cleanInitiativeText(trigger, 40) || 'timer', 'started', JSON.stringify(candidateIds), cleanInitiativeText(model, 80));
    return this.db.prepare('SELECT * FROM screen_attempts WHERE attempt_id = ?').get(String(attemptId));
  }

  completeScreening(attemptId, { finishedAt = Date.now(), model = '', costCny = 0, results = [] } = {}) {
    return this._tx(() => {
      const attempt = this.db.prepare('SELECT * FROM screen_attempts WHERE attempt_id = ?').get(String(attemptId));
      if (!attempt || attempt.status !== 'started') throw new InitiativeError('筛选尝试不处于进行中状态', 'attempt_invalid_state');
      const cost = Number.isFinite(Number(costCny)) ? Math.max(0, Number(costCny)) : 0;
      const safeModel = cleanInitiativeText(model, 80);
      this.db.prepare("UPDATE screen_attempts SET status='completed', finished_at=?, model=?, cost_cny=?, error_code=NULL WHERE attempt_id=?").run(finishedAt, safeModel, cost, String(attemptId));
      const share = results.length ? cost / results.length : 0;
      let updated = 0;
      for (const r of results) {
        const verdict = r.verdict === 'recommend' ? 'recommend' : 'skip';
        const reason = safeInitiativeReason(r.reason || '', 120);
        const angle = verdict === 'recommend' ? safeInitiativeReason(r.angle || '', 200) : '';
        const score = Math.min(1, Math.max(0, Number(r.score) || 0));
        const res = this.db.prepare("UPDATE candidates SET status='screened', screen_verdict=?, screen_reason=?, angle=?, score=?, screened_at=?, model=?, cost_cny=? WHERE candidate_id=? AND status='new'")
          .run(verdict, reason, angle, score, finishedAt, safeModel, share, r.candidateId);
        if (Number(res.changes || 0) > 0) {
          updated += 1;
          this.addAudit('candidate.screened', { candidateId: r.candidateId, attemptId: String(attemptId), verdict, reason, count: 1 });
        }
      }
      this.addAudit('screen.complete', { attemptId: String(attemptId), action: 'screen', verdict: 'completed', reason: '', count: results.length, costCny: cost });
      return { updated, costCny: cost, model: safeModel };
    });
  }

  failScreening(attemptId, { finishedAt = Date.now(), model = '', costCny = 0, errorCode = 'screen_failed' } = {}) {
    const cost = Number.isFinite(Number(costCny)) ? Math.max(0, Number(costCny)) : 0;
    const safeCode = cleanInitiativeText(errorCode, 80).replace(/[^a-z0-9_.-]/gi, '') || 'screen_failed';
    const attempt = this.db.prepare('SELECT status FROM screen_attempts WHERE attempt_id = ?').get(String(attemptId));
    if (!attempt || attempt.status !== 'started') return false;
    this._tx(() => {
      this.db.prepare("UPDATE screen_attempts SET status='failed', finished_at=?, model=?, cost_cny=?, error_code=? WHERE attempt_id=?").run(finishedAt, cleanInitiativeText(model, 80), cost, safeCode, String(attemptId));
      this.addAudit('screen.failed', { attemptId: String(attemptId), action: 'screen', verdict: 'failed', reason: safeCode, costCny: cost });
    });
    return true;
  }

  recentAttempts(limit = 10) {
    const n = Math.min(50, Math.max(1, Number.isInteger(limit) ? limit : 10));
    return this.db.prepare('SELECT * FROM screen_attempts ORDER BY started_at DESC, attempt_id DESC LIMIT ?').all(n).map((r) => ({
      attemptId: r.attempt_id, startedAt: r.started_at, finishedAt: r.finished_at ?? null, trigger: r.trigger_kind || '', status: r.status,
      candidateCount: (() => { try { const a = JSON.parse(r.candidate_ids || '[]'); return Array.isArray(a) ? a.length : 0; } catch { return 0; } })(),
      model: r.model || '', costCny: Number(r.cost_cny || 0), errorCode: r.error_code || '',
    }));
  }

  countScreenAttempts(startMs, endMs) {
    return Number(this.db.prepare('SELECT COUNT(*) AS n FROM screen_attempts WHERE started_at >= ? AND started_at < ?').get(startMs, endMs)?.n || 0);
  }

  todayScreenStats(startMs, endMs) {
    const rows = this.db.prepare('SELECT status, cost_cny FROM screen_attempts WHERE started_at >= ? AND started_at < ?').all(startMs, endMs);
    let cost = 0; let completed = 0; let failed = 0;
    for (const r of rows) {
      cost += Number(r.cost_cny || 0);
      if (r.status === 'completed') completed += 1;
      else if (r.status !== 'started') failed += 1;
    }
    return { attempts: rows.length, completed, failed, costCny: Math.round(cost * 1e6) / 1e6 };
  }

  ownerDecide(candidateId, action, now = Date.now()) {
    const target = action === 'keep' ? 'kept' : (action === 'dismiss' ? 'dismissed' : '');
    if (!target) throw new InitiativeError('候选人只能保留或忽略', 'candidate_invalid_action');
    return this._tx(() => {
      const row = this.db.prepare('SELECT c.*, s.name AS source_name, s.enabled AS source_enabled FROM candidates c LEFT JOIN sources s ON s.source_id=c.source_id WHERE c.candidate_id=?').get(String(candidateId || ''));
      if (!row) throw new InitiativeError('找不到这个候选', 'candidate_not_found');
      if (row.status === target) return { changed: false, candidate: publicCandidate(row) };
      if (!['new', 'screened'].includes(row.status)) throw new InitiativeError('这个候选当前状态不能再这样处理', 'candidate_invalid_state');
      this.db.prepare('UPDATE candidates SET status=?, owner_decided_at=? WHERE candidate_id=?').run(target, now, row.candidate_id);
      this.addAudit(target === 'kept' ? 'candidate.owner_keep' : 'candidate.owner_dismiss', { candidateId: row.candidate_id, action: target === 'kept' ? 'keep' : 'dismiss', verdict: target, count: 1 });
      return { changed: true, candidate: this.getCandidate(row.candidate_id) };
    });
  }

  addAudit(kind, fields = {}, at = Date.now()) {
    const reason = fields.reason ? safeInitiativeReason(fields.reason, 160) : '';
    const verdict = cleanInitiativeText(fields.verdict || '', 40);
    const action = cleanInitiativeText(fields.action || '', 40);
    const sourceId = fields.sourceId ? cleanInitiativeText(fields.sourceId, 80) : null;
    const candidateId = fields.candidateId ? cleanInitiativeText(fields.candidateId, 80) : null;
    const attemptId = fields.attemptId ? cleanInitiativeText(fields.attemptId, 80) : null;
    const count = Number.isFinite(Number(fields.count)) ? Math.trunc(Number(fields.count)) : null;
    const cost = Number.isFinite(Number(fields.costCny)) ? Number(fields.costCny) : null;
    const info = this.db.prepare('INSERT INTO audit(at,kind,action,source_id,candidate_id,attempt_id,verdict,reason,count,cost_cny) VALUES(?,?,?,?,?,?,?,?,?,?)')
      .run(Number.isFinite(Number(fields.at)) ? Number(fields.at) : at, cleanInitiativeText(kind, 60), action || null, sourceId, candidateId, attemptId, verdict || null, reason || null, count, cost);
    return Number(info.lastInsertRowid || 0);
  }

  recentAudit(limit = 80) {
    const n = Math.min(300, Math.max(1, Number.isInteger(limit) ? limit : 80));
    return this.db.prepare('SELECT * FROM audit ORDER BY audit_id DESC LIMIT ?').all(n).map(auditRow);
  }

  // ---- M5：朋友面受控投递。只保存投递状态与回执，不保存消息正文。 ----
  _meta(key) {
    const row = this.db.prepare('SELECT value FROM initiative_meta WHERE key = ?').get(String(key || ''));
    return row ? row.value : null;
  }

  _setMeta(key, value) {
    this.db.prepare('INSERT INTO initiative_meta(key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(String(key), String(value));
  }

  isFriendPaused() { return this._meta('friend_paused') === '1'; }

  pauseFriend(now = Date.now(), reason = 'owner_pause') {
    return this._tx(() => {
      this._setMeta('friend_paused', '1');
      // reserved 还没碰到真实发送函数，停用时可立即释放；sending/confirmed/pending 不伪造回滚或撤回。
      const cancelled = this.db.prepare("UPDATE friend_deliveries SET status='cancelled', finished_at=COALESCE(finished_at, ?), error_code=COALESCE(error_code, 'friend_paused'), updated_at=? WHERE status='reserved'").run(now, now);
      const count = Number(cancelled.changes || 0);
      this.addAudit('friend.pause', { action: 'pause', verdict: 'paused', reason: safeInitiativeReason(reason || 'owner_pause', 120), count }, now);
      return { paused: true, cancelledReserved: count };
    });
  }

  resumeFriend(now = Date.now()) {
    return this._tx(() => {
      this._setMeta('friend_paused', '0');
      this.addAudit('friend.resume', { action: 'resume', verdict: 'enabled' }, now);
      return { paused: false };
    });
  }

  _deliveryById(deliveryId) {
    return this.db.prepare('SELECT d.*, c.title AS candidate_title FROM friend_deliveries d LEFT JOIN candidates c ON c.candidate_id=d.candidate_id WHERE d.delivery_id = ?').get(String(deliveryId || ''));
  }

  getFriendDelivery(deliveryId) { return deliveryRow(this._deliveryById(deliveryId)); }

  listFriendDeliveries(limit = 50) {
    const n = Math.min(200, Math.max(1, Number.isInteger(limit) ? limit : 50));
    return this.db.prepare('SELECT d.*, c.title AS candidate_title FROM friend_deliveries d LEFT JOIN candidates c ON c.candidate_id=d.candidate_id ORDER BY d.created_at DESC, d.delivery_id DESC LIMIT ?').all(n).map(deliveryRow);
  }

  listFriendReadyCandidates(limit = 5) {
    const n = Math.min(20, Math.max(1, Number.isInteger(limit) ? limit : 5));
    return this.db.prepare("SELECT c.*, s.name AS source_name, s.enabled AS source_enabled FROM candidates c JOIN sources s ON s.source_id=c.source_id LEFT JOIN friend_deliveries d ON d.candidate_id=c.candidate_id WHERE c.status='kept' AND s.enabled=1 AND d.delivery_id IS NULL ORDER BY c.owner_decided_at ASC, c.created_at ASC, c.candidate_id ASC LIMIT ?").all(n).map(publicCandidate);
  }

  _friendAttemptRows(startMs, endMs) {
    return this.db.prepare("SELECT * FROM friend_deliveries WHERE created_at >= ? AND created_at < ? AND status NOT IN ('skipped','cancelled')").all(startMs, endMs);
  }

  todayFriendStats(startMs, endMs) {
    const rows = this._friendAttemptRows(startMs, endMs);
    const stats = { used: rows.length, confirmed: 0, pending: 0, failed: 0, reserved: 0, sending: 0, cancelled: 0, skipped: 0 };
    for (const r of rows) { if (Object.prototype.hasOwnProperty.call(stats, r.status)) stats[r.status] += 1; }
    return stats;
  }

  reserveFriendDelivery({ candidateId, now = Date.now(), dayStart, dayEnd, maxSharesPerDay = 1, maxTotalProactiveMessagesPerDay = 2 } = {}) {
    return this._tx(() => {
      const row = this.db.prepare('SELECT c.*, s.name AS source_name, s.enabled AS source_enabled FROM candidates c JOIN sources s ON s.source_id=c.source_id WHERE c.candidate_id=?').get(String(candidateId || ''));
      if (!row || row.status !== 'kept') return { ok: false, reason: 'candidate_not_kept' };
      if (!row.source_enabled) return { ok: false, reason: 'source_muted' };
      const existing = this.db.prepare('SELECT delivery_id, status FROM friend_deliveries WHERE candidate_id=?').get(row.candidate_id);
      if (existing) return { ok: false, reason: 'already_attempted', deliveryId: existing.delivery_id, existingStatus: existing.status };
      const start = Number.isFinite(Number(dayStart)) ? Number(dayStart) : now;
      const end = Number.isFinite(Number(dayEnd)) ? Number(dayEnd) : now + 1;
      const used = this.todayFriendStats(start, end).used;
      if (used >= Math.max(0, Number(maxSharesPerDay) || 0)) return { ok: false, reason: 'friend_daily_limit', used, limit: Math.max(0, Number(maxSharesPerDay) || 0) };
      if (used >= Math.max(0, Number(maxTotalProactiveMessagesPerDay) || 0)) return { ok: false, reason: 'friend_total_limit', used, limit: Math.max(0, Number(maxTotalProactiveMessagesPerDay) || 0) };
      const deliveryId = 'frd_' + crypto.randomBytes(8).toString('hex');
      this.db.prepare('INSERT INTO friend_deliveries(delivery_id,candidate_id,source_id,status,day_key,created_at,updated_at) VALUES(?,?,?,?,?,?,?)').run(deliveryId, row.candidate_id, row.source_id, 'reserved', localDayKey(now), now, now);
      this.addAudit('friend.reserved', { attemptId: deliveryId, candidateId: row.candidate_id, sourceId: row.source_id, action: 'reserve', verdict: 'reserved', count: 1 }, now);
      return { ok: true, delivery: this.getFriendDelivery(deliveryId) };
    });
  }

  beginFriendDelivery(deliveryId, now = Date.now()) {
    const row = this._deliveryById(deliveryId);
    if (!row || row.status !== 'reserved') return false;
    const res = this.db.prepare("UPDATE friend_deliveries SET status='sending', started_at=COALESCE(started_at, ?), updated_at=? WHERE delivery_id=? AND status='reserved'").run(now, now, String(deliveryId));
    return Number(res.changes || 0) > 0;
  }

  confirmFriendDelivery(deliveryId, { finishedAt = Date.now(), messageId = '' } = {}) {
    const mid = cleanInitiativeText(messageId, 120);
    if (!mid) return false;
    return this._tx(() => {
      const row = this._deliveryById(deliveryId);
      if (!row) throw new InitiativeError('找不到朋友分享投递记录', 'friend_delivery_not_found');
      if (row.status === 'confirmed') return true;
      if (row.status !== 'sending') throw new InitiativeError('朋友分享投递状态不允许确认回执', 'friend_delivery_invalid_state');
      this.db.prepare("UPDATE friend_deliveries SET status='confirmed', finished_at=?, message_id=?, error_code=NULL, error_summary=NULL, updated_at=? WHERE delivery_id=?").run(finishedAt, mid, finishedAt, row.delivery_id);
      this.addAudit('friend.delivered', { attemptId: row.delivery_id, candidateId: row.candidate_id, sourceId: row.source_id, action: 'send', verdict: 'confirmed', count: 1 }, finishedAt);
      return true;
    });
  }

  markFriendDeliveryPending(deliveryId, { finishedAt = Date.now(), errorCode = 'delivery_unknown' } = {}) {
    const code = cleanInitiativeText(errorCode, 80).replace(/[^a-z0-9_.-]/gi, '') || 'delivery_unknown';
    return this._tx(() => {
      const row = this._deliveryById(deliveryId);
      if (!row) return false;
      if (row.status === 'pending') return true;
      if (row.status !== 'sending') return false;
      this.db.prepare("UPDATE friend_deliveries SET status='pending', finished_at=?, error_code=?, error_summary=?, updated_at=? WHERE delivery_id=? AND status='sending'").run(finishedAt, code, '发送结果未确认；不自动重发，请主人核对。', finishedAt, row.delivery_id);
      this.addAudit('friend.delivery_unknown', { attemptId: row.delivery_id, candidateId: row.candidate_id, sourceId: row.source_id, action: 'send', verdict: 'pending', reason: code, count: 1 }, finishedAt);
      return true;
    });
  }

  failFriendDelivery(deliveryId, { finishedAt = Date.now(), errorCode = 'friend_send_failed' } = {}) {
    const code = cleanInitiativeText(errorCode, 80).replace(/[^a-z0-9_.-]/gi, '') || 'friend_send_failed';
    return this._tx(() => {
      const row = this._deliveryById(deliveryId);
      if (!row) return false;
      if (row.status === 'failed') return true;
      if (!['sending', 'reserved'].includes(row.status)) return false;
      this.db.prepare("UPDATE friend_deliveries SET status='failed', finished_at=?, error_code=?, error_summary=?, updated_at=? WHERE delivery_id=? AND status IN ('sending','reserved')").run(finishedAt, code, '未能发送；本次占用当日分享次数。', finishedAt, row.delivery_id);
      this.addAudit('friend.failed', { attemptId: row.delivery_id, candidateId: row.candidate_id, sourceId: row.source_id, action: 'send', verdict: 'failed', reason: code, count: 1 }, finishedAt);
      return true;
    });
  }

  cancelFriendDelivery(deliveryId, { now = Date.now(), reason = 'cancelled_before_send' } = {}) {
    const safeReason = safeInitiativeReason(reason || 'cancelled_before_send', 100);
    return this._tx(() => {
      const row = this._deliveryById(deliveryId);
      if (!row) return false;
      if (row.status === 'cancelled') return true;
      // 只允许取消尚未调用发信函数的 reserved 记录；已进入 sending 的结果只能转 pending。
      if (row.status !== 'reserved') return false;
      this.db.prepare("UPDATE friend_deliveries SET status='cancelled', finished_at=?, error_code=?, updated_at=? WHERE delivery_id=? AND status='reserved'").run(now, errorSafeCode(safeReason), now, row.delivery_id);
      this.addAudit('friend.cancelled', { attemptId: row.delivery_id, candidateId: row.candidate_id, sourceId: row.source_id, action: 'cancel', verdict: 'cancelled', reason: safeReason, count: 1 }, now);
      return true;
    });
  }

  skipFriendCandidate(candidateId, reason, now = Date.now()) {
    const cand = this.getCandidate(candidateId);
    if (!cand) return false;
    const safeReason = safeInitiativeReason(reason || 'not_eligible', 120);
    const id = 'frd_skip_' + crypto.createHash('sha256').update(String(candidateId)).digest('hex').slice(0, 20);
    const res = this.db.prepare("INSERT OR IGNORE INTO friend_deliveries(delivery_id,candidate_id,source_id,status,day_key,created_at,finished_at,error_code,updated_at) VALUES(?,?,?,'skipped','',?,?,?,?)").run(id, cand.candidateId, cand.sourceId, now, now, safeReason, now);
    if (Number(res.changes || 0) > 0) this.addAudit('friend.skipped', { candidateId: cand.candidateId, sourceId: cand.sourceId, verdict: 'skip', reason: safeReason, count: 1 }, now);
    return Number(res.changes || 0) > 0;
  }
}

function errorSafeCode(reason) {
  return String(reason || 'cancelled').replace(/[^a-z0-9_.-]/gi, '_').slice(0, 60) || 'cancelled';
}
