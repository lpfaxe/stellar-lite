import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export class TiebaError extends Error {
  constructor(code, message, options = {}) {
    super(String(message || code || '贴吧操作失败'));
    this.name = 'TiebaError';
    this.code = String(code || 'tieba_error');
    if (options && Number.isFinite(Number(options.status)) && Number(options.status) > 0) this.status = Number(options.status);
    if (options && options.cause) this.cause = options.cause;
  }
}

export function normalizeSearchQuery(raw) {
  return String(raw ?? '')
    .normalize('NFKC')
    .replace(/[\u200b-\u200d\u2060\ufeff]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

export function localDayKey(ms) {
  const d = new Date(Number(ms));
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function cleanLine(value, max = 300) {
  return String(value ?? '')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);
}

function mapWhitelist(row) {
  if (!row) return null;
  return {
    threadId: String(row.thread_id),
    url: String(row.url),
    title: String(row.title || ''),
    addedAt: Number(row.added_at),
    lastReadAt: row.last_read_at === null || row.last_read_at === undefined ? null : Number(row.last_read_at),
    status: String(row.status || 'ok'),
    statusMessage: String(row.status_message || ''),
  };
}

function mapForum(row) {
  if (!row) return null;
  return {
    fid: String(row.fid), kw: String(row.kw || ''), name: String(row.name || row.kw || ''),
    url: String(row.url || ''), addedAt: Number(row.added_at),
    lastEnterAt: row.last_enter_at === null || row.last_enter_at === undefined ? null : Number(row.last_enter_at),
    status: String(row.status || 'ok'), statusMessage: String(row.status_message || ''),
  };
}

function mapForumSign(row) {
  if (!row) return null;
  return {
    fid: String(row.fid), day: String(row.day), state: String(row.state || 'unknown'),
    attemptedAt: row.attempted_at === null || row.attempted_at === undefined ? null : Number(row.attempted_at),
    successAt: row.success_at === null || row.success_at === undefined ? null : Number(row.success_at),
    errorCode: String(row.error_code || ''), message: String(row.message || ''),
  };
}

function mapGrant(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    queryRaw: String(row.query_raw),
    queryNorm: String(row.query_norm),
    issuedAt: Number(row.issued_at),
    expiresAt: Number(row.expires_at),
    usedAt: row.used_at === null || row.used_at === undefined ? null : Number(row.used_at),
    revokedAt: row.revoked_at === null || row.revoked_at === undefined ? null : Number(row.revoked_at),
  };
}

function mapActivity(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    at: Number(row.at),
    day: String(row.day),
    kind: String(row.kind),
    target: String(row.target || ''),
    resultCount: Number(row.result_count || 0),
    summary: String(row.summary || ''),
    code: String(row.code || 'ok'),
  };
}

export class TiebaStore {
  constructor({ filePath, now = () => Date.now(), retentionDays = 30 } = {}) {
    if (!filePath) throw new TiebaError('tieba_store_error', '贴吧存储缺少数据库路径');
    this.filePath = filePath === ':memory:' ? filePath : path.resolve(filePath);
    this.now = typeof now === 'function' ? now : () => Date.now();
    this.retentionDays = Number.isFinite(Number(retentionDays)) && Number(retentionDays) > 0 ? Number(retentionDays) : 30;
    if (this.filePath !== ':memory:') fs.mkdirSync(path.dirname(this.filePath), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(this.filePath);
    this.db.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;');
    this._closed = false;
    this._schema();
    this.pruneActivity();
  }

  _schema() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS whitelist (
        thread_id TEXT PRIMARY KEY,
        url TEXT NOT NULL,
        title TEXT NOT NULL DEFAULT '',
        added_at INTEGER NOT NULL,
        last_read_at INTEGER,
        status TEXT NOT NULL DEFAULT 'ok',
        status_message TEXT NOT NULL DEFAULT ''
      );
      CREATE TABLE IF NOT EXISTS forum_whitelist (
        fid TEXT PRIMARY KEY,
        kw TEXT NOT NULL,
        name TEXT NOT NULL DEFAULT '',
        url TEXT NOT NULL,
        added_at INTEGER NOT NULL,
        last_enter_at INTEGER,
        status TEXT NOT NULL DEFAULT 'ok',
        status_message TEXT NOT NULL DEFAULT ''
      );
      CREATE TABLE IF NOT EXISTS forum_daily_sign (
        fid TEXT NOT NULL,
        day TEXT NOT NULL,
        state TEXT NOT NULL,
        attempted_at INTEGER,
        success_at INTEGER,
        error_code TEXT NOT NULL DEFAULT '',
        message TEXT NOT NULL DEFAULT '',
        PRIMARY KEY (fid, day)
      );
      CREATE INDEX IF NOT EXISTS idx_tieba_forum_sign_day ON forum_daily_sign(day, state);
      -- 旧 whitelist 表保持原样仅作历史，不会自动升级为吧级白名单。
      CREATE TABLE IF NOT EXISTS search_grants (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        query_raw TEXT NOT NULL,
        query_norm TEXT NOT NULL,
        issued_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        used_at INTEGER,
        revoked_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_tieba_grants_state ON search_grants(used_at, revoked_at, expires_at);
      CREATE TABLE IF NOT EXISTS activity (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        at INTEGER NOT NULL,
        day TEXT NOT NULL,
        kind TEXT NOT NULL,
        target TEXT NOT NULL DEFAULT '',
        result_count INTEGER NOT NULL DEFAULT 0,
        summary TEXT NOT NULL DEFAULT '',
        code TEXT NOT NULL DEFAULT 'ok'
      );
      CREATE INDEX IF NOT EXISTS idx_tieba_activity_day ON activity(day, at DESC, id DESC);
    `);
  }

  close() {
    if (this._closed) return;
    this._closed = true;
    try { this.db.close(); } catch {}
  }

  countWhitelist() {
    return Number(this.db.prepare('SELECT COUNT(*) AS n FROM whitelist').get()?.n || 0);
  }

  getWhitelist(threadId) {
    return mapWhitelist(this.db.prepare('SELECT * FROM whitelist WHERE thread_id = ?').get(String(threadId)));
  }

  listWhitelist() {
    return this.db.prepare('SELECT * FROM whitelist ORDER BY added_at DESC, thread_id DESC').all().map(mapWhitelist);
  }

  insertWhitelist({ threadId, url, title = '', status = 'ok', statusMessage = '', addedAt = this.now() } = {}) {
    const id = String(threadId || '');
    if (!/^\d{1,20}$/.test(id)) throw new TiebaError('invalid_thread_id', '主题帖 ID 必须是数字');
    if (this.getWhitelist(id)) throw new TiebaError('whitelist_exists', '该主题帖已在白名单中', { status: 409 });
    this.db.prepare('INSERT INTO whitelist (thread_id, url, title, added_at, status, status_message) VALUES (?, ?, ?, ?, ?, ?)')
      .run(id, String(url || `https://tieba.baidu.com/p/${id}`), cleanLine(title, 160), Number(addedAt), String(status || 'ok'), cleanLine(statusMessage, 240));
    return this.getWhitelist(id);
  }

  removeWhitelist(threadId) {
    const r = this.db.prepare('DELETE FROM whitelist WHERE thread_id = ?').run(String(threadId || ''));
    return Number(r.changes || 0) > 0;
  }

  markWhitelistRead(threadId, { at = this.now(), title = '' } = {}) {
    const cleanTitle = cleanLine(title, 160);
    if (cleanTitle) {
      this.db.prepare('UPDATE whitelist SET last_read_at = ?, status = ?, status_message = ?, title = ? WHERE thread_id = ?')
        .run(Number(at), 'ok', '', cleanTitle, String(threadId));
    } else {
      this.db.prepare('UPDATE whitelist SET last_read_at = ?, status = ?, status_message = ? WHERE thread_id = ?')
        .run(Number(at), 'ok', '', String(threadId));
    }
    return this.getWhitelist(threadId);
  }

  setWhitelistStatus(threadId, status, statusMessage = '') {
    this.db.prepare('UPDATE whitelist SET status = ?, status_message = ? WHERE thread_id = ?')
      .run(String(status || 'error'), cleanLine(statusMessage, 240), String(threadId));
    return this.getWhitelist(threadId);
  }

  countForums() {
    return Number(this.db.prepare('SELECT COUNT(*) AS n FROM forum_whitelist').get()?.n || 0);
  }

  getForum(fid) {
    const id = String(fid ?? '').trim();
    if (!/^\d{1,20}$/.test(id)) return null;
    return mapForum(this.db.prepare('SELECT * FROM forum_whitelist WHERE fid = ?').get(id));
  }

  listForums() {
    return this.db.prepare('SELECT * FROM forum_whitelist ORDER BY added_at DESC, fid DESC').all().map(mapForum);
  }

  insertForum({ fid, kw, name = '', url = '', status = 'ok', statusMessage = '', addedAt = this.now() } = {}) {
    const id = String(fid ?? '').trim();
    const cleanKw = cleanLine(kw, 80);
    const cleanName = cleanLine(name || kw, 160) || cleanKw;
    if (!/^\d{1,20}$/.test(id) || !cleanKw || !cleanName) throw new TiebaError('invalid_forum_input', '贴吧保存信息无效');
    if (this.getForum(id)) throw new TiebaError('forum_exists', '该贴吧已在白名单中。', { status: 409 });
    const cleanUrl = String(url || ('https://tieba.baidu.com/f?kw=' + encodeURIComponent(cleanKw))).slice(0, 500);
    this.db.prepare('INSERT INTO forum_whitelist (fid, kw, name, url, added_at, status, status_message) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(id, cleanKw, cleanName, cleanUrl, Number(addedAt), String(status || 'ok'), cleanLine(statusMessage, 240));
    return this.getForum(id);
  }

  removeForum(fid) {
    const id = String(fid ?? '').trim();
    if (!/^\d{1,20}$/.test(id)) return false;
    const r = this.db.prepare('DELETE FROM forum_whitelist WHERE fid = ?').run(id);
    return Number(r.changes || 0) > 0;
  }

  markForumEntered(fid, { at = this.now() } = {}) {
    this.db.prepare('UPDATE forum_whitelist SET last_enter_at = ?, status = ?, status_message = ? WHERE fid = ?')
      .run(Number(at), 'ok', '', String(fid));
    return this.getForum(fid);
  }

  setForumStatus(fid, status, statusMessage = '') {
    this.db.prepare('UPDATE forum_whitelist SET status = ?, status_message = ? WHERE fid = ?')
      .run(String(status || 'error'), cleanLine(statusMessage, 240), String(fid));
    return this.getForum(fid);
  }

  getForumSign(fid, day) {
    return mapForumSign(this.db.prepare('SELECT * FROM forum_daily_sign WHERE fid = ? AND day = ?').get(String(fid), String(day)));
  }

  setForumSignNotFollowed(fid, day, message = '') {
    this.db.prepare(
      `INSERT INTO forum_daily_sign (fid, day, state, attempted_at, success_at, error_code, message)
       VALUES (?, ?, 'not_followed', NULL, NULL, 'not_followed', ?)
       ON CONFLICT(fid, day) DO UPDATE SET state = 'not_followed', attempted_at = NULL, success_at = NULL,
         error_code = 'not_followed', message = excluded.message
       WHERE forum_daily_sign.state = 'not_followed'`
    ).run(String(fid), String(day), cleanLine(message, 300));
    return this.getForumSign(fid, day);
  }

  markForumSignSuccessFromCheck(fid, day, at = this.now(), message = '') {
    this.db.prepare(
      `INSERT INTO forum_daily_sign (fid, day, state, attempted_at, success_at, error_code, message)
       VALUES (?, ?, 'success', NULL, ?, '', ?)
       ON CONFLICT(fid, day) DO UPDATE SET state = 'success', attempted_at = NULL, success_at = excluded.success_at,
         error_code = '', message = excluded.message
       WHERE forum_daily_sign.state = 'not_followed'`
    ).run(String(fid), String(day), Number(at), cleanLine(message, 300));
    return this.getForumSign(fid, day);
  }

  /** 实际签到调用前先原子写入 unknown；成功后状态更新由 finishForumSignAttempt 负责。 */
  beginForumSignAttempt(fid, day, attemptedAt = this.now()) {
    const r = this.db.prepare(
      `INSERT INTO forum_daily_sign (fid, day, state, attempted_at, success_at, error_code, message)
       VALUES (?, ?, 'unknown', ?, NULL, '', '签到尝试已记录，结果待确认')
       ON CONFLICT(fid, day) DO UPDATE SET state = 'unknown', attempted_at = excluded.attempted_at,
         success_at = NULL, error_code = '', message = excluded.message
       WHERE forum_daily_sign.state = 'not_followed'`
    ).run(String(fid), String(day), Number(attemptedAt));
    return Number(r.changes || 0) > 0;
  }

  finishForumSignAttempt(fid, day, { state, successAt = null, errorCode = '', message = '' } = {}) {
    if (!['success', 'failed', 'unknown'].includes(state)) throw new TiebaError('tieba_store_error', '签到状态无效');
    this.db.prepare(
      `UPDATE forum_daily_sign SET state = ?, success_at = ?, error_code = ?, message = ?
       WHERE fid = ? AND day = ? AND state = 'unknown'`
    ).run(state, state === 'success' ? (successAt === null ? this.now() : Number(successAt)) : null, cleanLine(errorCode, 80), cleanLine(message, 300), String(fid), String(day));
    return this.getForumSign(fid, day);
  }

  getSearchGrant(id) {
    return mapGrant(this.db.prepare('SELECT * FROM search_grants WHERE id = ?').get(Number(id)));
  }

  getLatestSearchGrant() {
    return mapGrant(this.db.prepare('SELECT * FROM search_grants ORDER BY issued_at DESC, id DESC LIMIT 1').get());
  }

  issueSearchGrant({ queryRaw, queryNorm, issuedAt, expiresAt } = {}) {
    if (!queryNorm) throw new TiebaError('invalid_query', '查询词不能为空');
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare('UPDATE search_grants SET revoked_at = ? WHERE used_at IS NULL AND revoked_at IS NULL').run(Number(issuedAt));
      const r = this.db.prepare('INSERT INTO search_grants (query_raw, query_norm, issued_at, expires_at) VALUES (?, ?, ?, ?)')
        .run(String(queryRaw), String(queryNorm), Number(issuedAt), Number(expiresAt));
      this.db.exec('COMMIT');
      return this.getSearchGrant(Number(r.lastInsertRowid));
    } catch (err) {
      try { this.db.exec('ROLLBACK'); } catch {}
      throw err;
    }
  }

  revokeSearchGrants(now = this.now()) {
    const r = this.db.prepare('UPDATE search_grants SET revoked_at = ? WHERE used_at IS NULL AND revoked_at IS NULL').run(Number(now));
    return Number(r.changes || 0);
  }

  /** 一条条件 UPDATE 原子核销；查询词、未用、未撤销、未过期四个条件必须同时满足。 */
  consumeSearchGrant(queryNorm, now = this.now()) {
    const row = this.db.prepare(
      `UPDATE search_grants SET used_at = ?
       WHERE id = (
         SELECT id FROM search_grants
         WHERE query_norm = ? AND used_at IS NULL AND revoked_at IS NULL AND expires_at > ?
         ORDER BY issued_at DESC, id DESC LIMIT 1
       )
       RETURNING *`
    ).get(Number(now), String(queryNorm), Number(now));
    return mapGrant(row);
  }

  addActivity({ at = this.now(), day, kind, target = '', resultCount = 0, summary = '', code = 'ok' } = {}) {
    if (!['browse', 'search', 'forum', 'sign'].includes(kind)) throw new TiebaError('tieba_store_error', '活动类型必须是 browse、search、forum 或 sign');
    const ts = Number(at);
    const dayKey = /^\d{4}-\d{2}-\d{2}$/.test(String(day || '')) ? String(day) : localDayKey(ts);
    const r = this.db.prepare('INSERT INTO activity (at, day, kind, target, result_count, summary, code) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(ts, dayKey, kind, cleanLine(target, 200), Math.max(0, Math.floor(Number(resultCount) || 0)), cleanLine(summary, 500), cleanLine(code, 80) || 'ok');
    this.pruneActivity();
    return Number(r.lastInsertRowid);
  }

  listActivity(day, limit = 200) {
    const n = Math.max(1, Math.min(500, Math.floor(Number(limit) || 200)));
    return this.db.prepare('SELECT * FROM activity WHERE day = ? ORDER BY at DESC, id DESC LIMIT ?').all(String(day || ''), n).map(mapActivity);
  }

  statsForDay(day) {
    const row = this.db.prepare(`
      SELECT COUNT(*) AS total,
        COALESCE(SUM(CASE WHEN kind = 'browse' THEN 1 ELSE 0 END), 0) AS browse,
        COALESCE(SUM(CASE WHEN kind = 'search' THEN 1 ELSE 0 END), 0) AS search,
        COALESCE(SUM(CASE WHEN kind = 'forum' THEN 1 ELSE 0 END), 0) AS forum,
        COALESCE(SUM(CASE WHEN kind = 'sign' THEN 1 ELSE 0 END), 0) AS sign,
        COALESCE(SUM(CASE WHEN code = 'ok' THEN 1 ELSE 0 END), 0) AS okCount,
        COALESCE(SUM(CASE WHEN code <> 'ok' THEN 1 ELSE 0 END), 0) AS failed
      FROM activity WHERE day = ?
    `).get(String(day || ''));
    return { total: Number(row?.total || 0), browse: Number(row?.browse || 0), search: Number(row?.search || 0), forum: Number(row?.forum || 0), sign: Number(row?.sign || 0), okCount: Number(row?.okCount || 0), failed: Number(row?.failed || 0) };
  }

  pruneActivity(nowMs = this.now()) {
    const cutoff = Number(nowMs) - this.retentionDays * 86400000;
    const r = this.db.prepare('DELETE FROM activity WHERE at < ?').run(cutoff);
    return Number(r.changes || 0);
  }
}
