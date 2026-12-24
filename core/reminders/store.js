import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { nextOccurrence, calendarDay } from './time.js';

export class ReminderStore {
  constructor({ filePath, now = () => Date.now() } = {}) {
    if (!filePath) throw new Error('ReminderStore 需要 filePath');
    this.filePath = filePath; this.now = now; this._closed = false;
    if (filePath !== ':memory:') { fs.mkdirSync(path.dirname(filePath), { recursive: true }); }
    this.db = new DatabaseSync(filePath);
    this.db.exec('PRAGMA busy_timeout = 5000;');
    if (filePath !== ':memory:') { try { this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;'); } catch {} }
    this._schema();
    if (filePath !== ':memory:') { try { fs.chmodSync(filePath, 0o600); } catch {} }
  }
  _schema() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS reminders (
        id TEXT PRIMARY KEY, text TEXT NOT NULL, due_at INTEGER NOT NULL, due_text TEXT NOT NULL DEFAULT '',
        timezone TEXT NOT NULL, status TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
        next_attempt_at INTEGER, claimed_at INTEGER, sent_at INTEGER, message_id TEXT,
        last_error TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
        source_key TEXT NOT NULL DEFAULT '', legacy_id TEXT UNIQUE, legacy_note TEXT NOT NULL DEFAULT '', done_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_reminders_due ON reminders(status, due_at, next_attempt_at);
      CREATE TABLE IF NOT EXISTS reminder_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS reminder_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT, reminder_id TEXT NOT NULL, at INTEGER NOT NULL,
        event TEXT NOT NULL, detail TEXT NOT NULL DEFAULT ''
      );
      CREATE INDEX IF NOT EXISTS idx_reminder_events_id ON reminder_events(reminder_id, at DESC);
    `);
    this._tx(() => {
      const fields = this.db.prepare('PRAGMA table_info(reminders)').all();
      for (const [name, type] of [['repeat_rule', "TEXT NOT NULL DEFAULT ''"], ['anchor_day','INTEGER'], ['parent_key','TEXT'], ['advanced','INTEGER NOT NULL DEFAULT 0']]) {
        if (!fields.some(c => c.name === name)) this.db.exec('ALTER TABLE reminders ADD COLUMN ' + name + ' ' + type);
      }
      this.db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_reminders_parent ON reminders(parent_key)');
      this.db.exec('CREATE INDEX IF NOT EXISTS idx_reminders_receipt ON reminders(message_id)');
    });
  }
  _row(r) {
    if (!r) return null;
    return {
      id: String(r.id), text: String(r.text || ''), dueAt: Number(r.due_at), dueText: String(r.due_text || ''),
      timeZone: String(r.timezone || ''), status: String(r.status || ''), attempts: Number(r.attempts || 0),
      nextAttemptAt: r.next_attempt_at == null ? null : Number(r.next_attempt_at),
      claimedAt: r.claimed_at == null ? null : Number(r.claimed_at), sentAt: r.sent_at == null ? null : Number(r.sent_at),
      messageId: String(r.message_id || ''), lastError: String(r.last_error || ''),
      createdAt: Number(r.created_at), updatedAt: Number(r.updated_at), sourceKey: String(r.source_key || ''),
      legacyId: r.legacy_id == null ? null : String(r.legacy_id), legacyNote: String(r.legacy_note || ''),
      doneAt: r.done_at == null ? null : Number(r.done_at),
      repeat: r.repeat_rule, anchorDay: r.anchor_day, parentKey: r.parent_key, advanced: !!r.advanced,
    };
  }
  _tx(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try { const out = fn(); this.db.exec('COMMIT'); return out; }
    catch (e) { try { this.db.exec('ROLLBACK'); } catch {} throw e; }
  }
  close() { if (this._closed) return; this._closed = true; try { this.db.close(); } catch {} }
  get(id) { return this._row(this.db.prepare('SELECT * FROM reminders WHERE id = ?').get(String(id || ''))); }
  byReceipt(mid) {
    const rows = this.db.prepare("SELECT * FROM reminders WHERE message_id=? AND message_id<>'' LIMIT 2").all(String(mid));
    return rows.map(r => this._row(r));
  }
  child(key) { return this._row(this.db.prepare('SELECT * FROM reminders WHERE parent_key=?').get(key)); }
  getByLegacyId(id) { return this._row(this.db.prepare('SELECT * FROM reminders WHERE legacy_id = ?').get(String(id || ''))); }
  list({ includeDone = false, limit = 50 } = {}) {
    const n = Math.max(1, Math.min(500, Math.floor(Number(limit) || 50)));
    const where = includeDone ? '' : "WHERE status NOT IN ('sent','cancelled','done')";
    return this.db.prepare('SELECT * FROM reminders ' + where + " ORDER BY CASE WHEN status IN ('sent','cancelled','done') THEN 1 ELSE 0 END, CASE WHEN status IN ('sent','cancelled','done') THEN -updated_at ELSE due_at END ASC, created_at DESC LIMIT ?").all(n).map((r) => this._row(r));
  }
  countPending() { return Number(this.db.prepare("SELECT COUNT(*) AS n FROM reminders WHERE status = 'pending'").get()?.n || 0); }
  counts() { const o = {}; for (const r of this.db.prepare('SELECT status, COUNT(*) AS n FROM reminders GROUP BY status').all()) o[String(r.status)] = Number(r.n); return o; }
  findDuplicate(text, dueAt, nowMs, windowMs = 300000, repeat = '') {
    return this._row(this.db.prepare("SELECT * FROM reminders WHERE text = ? AND due_at = ? AND repeat_rule=? AND status = 'pending' AND created_at >= ? ORDER BY created_at DESC LIMIT 1").get(String(text), Number(dueAt), repeat, Number(nowMs) - Number(windowMs)));
  }
  create(r = {}) {
    const now = this.now();
    this.db.prepare('INSERT INTO reminders (repeat_rule, anchor_day, parent_key,id,text,due_at,due_text,timezone,status,attempts,next_attempt_at,claimed_at,sent_at,message_id,last_error,created_at,updated_at,source_key,legacy_id,legacy_note,done_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(
      r.repeat || '', r.repeat ? r.anchorDay || calendarDay(r.dueAt, r.timeZone) : null, r.parentKey || null,
      String(r.id), String(r.text), Number(r.dueAt), String(r.dueText || ''), String(r.timeZone || ''), String(r.status || 'pending'), Number(r.attempts || 0), r.nextAttemptAt == null ? null : Number(r.nextAttemptAt), r.claimedAt == null ? null : Number(r.claimedAt), r.sentAt == null ? null : Number(r.sentAt), String(r.messageId || ''), String(r.lastError || ''), Number(r.createdAt ?? now), Number(r.updatedAt ?? now), String(r.sourceKey || ''), r.legacyId == null ? null : String(r.legacyId), String(r.legacyNote || ''), r.doneAt == null ? null : Number(r.doneAt));
    return this.get(r.id);
  }
  updatePending(id, { text, dueAt, dueText, timeZone, now = this.now() } = {}) {
    this.db.prepare("UPDATE reminders SET anchor_day=?, text = COALESCE(?, text), due_at = ?, due_text = ?, timezone = ?, attempts = 0, next_attempt_at = NULL, claimed_at = NULL, last_error = '', message_id = '', updated_at = ? WHERE id = ? AND status = 'pending'").run(calendarDay(dueAt,timeZone), text == null ? null : String(text), Number(dueAt), String(dueText || ''), String(timeZone || ''), Number(now), String(id));
    return this.get(id);
  }
  cancel(id, now = this.now()) {
    const r = this.db.prepare("UPDATE reminders SET status = 'cancelled', next_attempt_at = NULL, updated_at = ? WHERE id = ? AND status IN ('pending','failed','unknown')").run(Number(now), String(id));
    return { changed: Number(r.changes || 0) > 0, item: this.get(id) };
  }
  complete(id, now = this.now()) {
    return this._tx(() => {
      const r = this.db.prepare("UPDATE reminders SET status = 'done', next_attempt_at = NULL, done_at = ?, updated_at = ? WHERE id = ? AND status IN ('pending','failed','unknown','sent')").run(Number(now), Number(now), String(id));
      if (r.changes) {
        this._advance(this.get(id), now);
        this.db.prepare("UPDATE reminders SET status='cancelled', updated_at=? WHERE parent_key=? AND status='pending'").run(now, 'later:' + id);
      }
      return { changed: Number(r.changes || 0) > 0, item: this.get(id) };
    });
  }
  // The next occurrence is claimed exactly once in the same transaction as the
  // current one, even when the sender crashes, retries or receives no receipt.
  _advance(row, now) {
    if (!row.repeat || row.advanced) return;
    const dueAt = nextOccurrence(row, now);
    if (!dueAt) throw new Error('无效的重复周期');
    this.db.prepare('UPDATE reminders SET advanced=1 WHERE id=?').run(row.id);
    const next = this.create({
      id: 'rm-' + randomUUID().replaceAll('-', ''), text: row.text, dueAt, repeat: row.repeat,
      timeZone: row.timeZone, sourceKey: row.sourceKey, anchorDay: row.anchorDay,
      parentKey: 'next:' + row.id, createdAt: now, updatedAt: now,
    });
    this.addEvent(next.id, 'recurrence', row.id);
  }
  claimDue(now, limit = 3) {
    const n = Math.max(1, Math.min(20, Math.floor(Number(limit) || 3)));
    return this._tx(() => {
      const rows = this.db.prepare("SELECT id FROM reminders WHERE status = 'pending' AND due_at <= ? AND (next_attempt_at IS NULL OR next_attempt_at <= ?) ORDER BY due_at ASC, created_at ASC LIMIT ?").all(Number(now), Number(now), n);
      const out = [];
      for (const r of rows) {
        const u = this.db.prepare("UPDATE reminders SET status = 'sending', attempts = attempts + 1, claimed_at = ?, next_attempt_at = NULL, updated_at = ? WHERE id = ? AND status = 'pending' AND due_at <= ? AND (next_attempt_at IS NULL OR next_attempt_at <= ?)").run(Number(now), Number(now), String(r.id), Number(now), Number(now));
        if (Number(u.changes || 0) > 0) {
          const row = this.get(r.id);
          this._advance(row, now);
          out.push(row);
        }
      }
      return out;
    });
  }
  markSent(id, { sentAt = this.now(), messageId = '' } = {}) {
    const r = this.db.prepare("UPDATE reminders SET status = 'sent', sent_at = ?, message_id = ?, last_error = '', updated_at = ? WHERE id = ? AND status = 'sending'").run(Number(sentAt), String(messageId || ''), Number(sentAt), String(id));
    return Number(r.changes || 0) > 0;
  }
  markRetry(id, { nextAttemptAt, error = '', now = this.now() } = {}) {
    const r = this.db.prepare("UPDATE reminders SET status = 'pending', next_attempt_at = ?, last_error = ?, updated_at = ? WHERE id = ? AND status = 'sending'").run(nextAttemptAt == null ? null : Number(nextAttemptAt), String(error || '').slice(0, 300), Number(now), String(id));
    return { changed: Number(r.changes || 0) > 0, item: this.get(id) };
  }
  markFailed(id, { error = '', now = this.now() } = {}) {
    const r = this.db.prepare("UPDATE reminders SET status = 'failed', next_attempt_at = NULL, last_error = ?, updated_at = ? WHERE id = ? AND status = 'sending'").run(String(error || '').slice(0, 300), Number(now), String(id));
    return { changed: Number(r.changes || 0) > 0, item: this.get(id) };
  }
  markUnknown(id, { error = '', now = this.now() } = {}) {
    const r = this.db.prepare("UPDATE reminders SET status = 'unknown', next_attempt_at = NULL, last_error = ?, updated_at = ? WHERE id = ? AND status = 'sending'").run(String(error || '').slice(0, 300), Number(now), String(id));
    return { changed: Number(r.changes || 0) > 0, item: this.get(id) };
  }
  recoverStale(now = this.now(), error = '进程在发送状态中断，结果未知，未自动重发') {
    const r = this.db.prepare("UPDATE reminders SET status = 'unknown', next_attempt_at = NULL, last_error = ?, updated_at = ? WHERE status = 'sending'").run(String(error).slice(0, 300), Number(now));
    return Number(r.changes || 0);
  }
  manualRetry(id, now = this.now()) {
    const r = this.db.prepare("UPDATE reminders SET status = 'pending', attempts = 0, next_attempt_at = ?, claimed_at = NULL, message_id = '', last_error = '', updated_at = ? WHERE id = ? AND status IN ('failed','unknown')").run(Number(now), Number(now), String(id));
    return { changed: Number(r.changes || 0) > 0, item: this.get(id) };
  }
  addEvent(reminderId, event, detail = '', at = this.now()) { try { this.db.prepare('INSERT INTO reminder_events (reminder_id, at, event, detail) VALUES (?,?,?,?)').run(String(reminderId), Number(at), String(event).slice(0, 80), String(detail).slice(0, 300)); } catch {} }
  listEvents(reminderId, limit = 20) { return this.db.prepare('SELECT * FROM reminder_events WHERE reminder_id = ? ORDER BY at DESC, id DESC LIMIT ?').all(String(reminderId), Math.max(1, Math.min(200, Number(limit) || 20))).map((r) => ({ id: Number(r.id), reminderId: String(r.reminder_id), at: Number(r.at), event: String(r.event), detail: String(r.detail || '') })); }
  getMeta(key) { return this.db.prepare('SELECT value FROM reminder_meta WHERE key = ?').get(String(key))?.value ?? null; }
  setMeta(key, value) { this.db.prepare('INSERT INTO reminder_meta (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(String(key), String(value)); }
  prune(now = this.now(), sentDays = 7, errorDays = 30) {
    // Keep a tombstone so importing todos.json after pruning cannot resurrect old reminders.
    this.db.prepare(`INSERT OR IGNORE INTO reminder_meta(key,value)
      SELECT 'legacy_seen:' || legacy_id, '1' FROM reminders WHERE legacy_id IS NOT NULL AND
      ((status IN ('sent','cancelled','done') AND updated_at < ?) OR (status IN ('failed','unknown') AND updated_at < ?))`)
      .run(Number(now) - sentDays * 86400000, Number(now) - errorDays * 86400000);
    const a = this.db.prepare("DELETE FROM reminders WHERE status IN ('sent','cancelled','done') AND updated_at < ?").run(Number(now) - sentDays * 86400000);
    const b = this.db.prepare("DELETE FROM reminders WHERE status IN ('failed','unknown') AND updated_at < ?").run(Number(now) - errorDays * 86400000);
    return { terminal: Number(a.changes || 0), errors: Number(b.changes || 0) };
  }
}
