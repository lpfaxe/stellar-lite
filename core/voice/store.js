import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export class VoiceError extends Error {
  constructor(code, message, options = {}) {
    super(String(message || code || '语音操作失败'));
    this.name = 'VoiceError';
    this.code = String(code || 'voice_error');
    if (Number.isFinite(Number(options.status))) this.status = Number(options.status);
  }
}

function mapJob(r) {
  if (!r) return null;
  return {
    id: r.id, text: r.text, status: r.status, attempts: Number(r.attempts) || 0,
    createdAt: Number(r.created_at) || 0, updatedAt: Number(r.updated_at) || 0,
    expiresAt: Number(r.expires_at) || 0, nextAttemptAt: r.next_attempt_at === null ? null : Number(r.next_attempt_at),
    claimedAt: r.claimed_at === null ? null : Number(r.claimed_at), sentAt: r.sent_at === null ? null : Number(r.sent_at),
    messageId: r.message_id || '', lastError: r.last_error || ''
  };
}

export class VoiceStore {
  constructor({ filePath, now = () => Date.now() } = {}) {
    if (!filePath) throw new Error('voice store missing filePath');
    this.filePath = filePath;
    this.now = typeof now === 'function' ? now : () => Date.now();
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    this.db = new DatabaseSync(filePath);
    try { this.db.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=3000; PRAGMA synchronous=FULL;'); } catch {}
    this.db.exec(
      'CREATE TABLE IF NOT EXISTS voice_jobs (' +
      'id TEXT PRIMARY KEY, text TEXT NOT NULL, status TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, ' +
      'created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, ' +
      'next_attempt_at INTEGER, claimed_at INTEGER, sent_at INTEGER, message_id TEXT, last_error TEXT); ' +
      'CREATE INDEX IF NOT EXISTS idx_voice_jobs_due ON voice_jobs(status, next_attempt_at, created_at);'
    );
  }

  createJob({ id, text, now, expiresAt }) {
    const t = Number(now) || this.now();
    this.db.prepare('INSERT INTO voice_jobs(id, text, status, attempts, created_at, updated_at, expires_at) VALUES (?, ?, ?, 0, ?, ?, ?)')
      .run(String(id), String(text), 'queued', t, t, Number(expiresAt) || t);
    return this.getJob(id);
  }

  getJob(id) { return mapJob(this.db.prepare('SELECT * FROM voice_jobs WHERE id = ?').get(String(id || ''))); }

  list({ limit = 20, includeDone = false } = {}) {
    const n = Math.max(1, Math.min(200, Number(limit) || 20));
    const rows = includeDone
      ? this.db.prepare('SELECT * FROM voice_jobs ORDER BY created_at DESC, id DESC LIMIT ?').all(n)
      : this.db.prepare("SELECT * FROM voice_jobs WHERE status IN ('queued','sending') ORDER BY created_at DESC, id DESC LIMIT ?").all(n);
    return rows.map(mapJob);
  }

  countActive() { return Number(this.db.prepare("SELECT COUNT(*) AS n FROM voice_jobs WHERE status IN ('queued','sending')").get()?.n || 0); }

  recoverInterrupted(now = this.now()) {
    const r = this.db.prepare("UPDATE voice_jobs SET status = 'unknown', last_error = CASE WHEN COALESCE(last_error, '') = '' THEN 'process_interrupted' ELSE last_error END, updated_at = ? WHERE status = 'sending'").run(Number(now));
    return Number(r.changes) || 0;
  }

  expireOverdue(now = this.now()) {
    const r = this.db.prepare("UPDATE voice_jobs SET status = 'expired', last_error = 'expired_before_delivery', updated_at = ? WHERE status = 'queued' AND expires_at <= ?").run(Number(now), Number(now));
    return Number(r.changes) || 0;
  }

  claimNext(now = this.now()) {
    const row = this.db.prepare("SELECT * FROM voice_jobs WHERE status = 'queued' AND expires_at > ? AND (next_attempt_at IS NULL OR next_attempt_at <= ?) ORDER BY created_at ASC, id ASC LIMIT 1").get(Number(now), Number(now));
    if (!row) return null;
    const r = this.db.prepare("UPDATE voice_jobs SET status = 'sending', attempts = attempts + 1, claimed_at = ?, updated_at = ? WHERE id = ? AND status = 'queued'").run(Number(now), Number(now), row.id);
    if (Number(r.changes) !== 1) return null;
    return this.getJob(row.id);
  }

  requeue(id, { nextAttemptAt, error = '', now = this.now() } = {}) {
    this.db.prepare("UPDATE voice_jobs SET status = 'queued', next_attempt_at = ?, last_error = ?, claimed_at = NULL, updated_at = ? WHERE id = ? AND status = 'sending'").run(nextAttemptAt === null ? null : Number(nextAttemptAt), String(error).slice(0, 300), Number(now), String(id));
    return this.getJob(id);
  }

  markSent(id, messageId, now = this.now()) {
    this.db.prepare("UPDATE voice_jobs SET status = 'sent', message_id = ?, sent_at = ?, last_error = '', updated_at = ? WHERE id = ? AND status = 'sending'").run(String(messageId || ''), Number(now), Number(now), String(id));
    return this.getJob(id);
  }

  markUnknown(id, error = '', now = this.now()) {
    this.db.prepare("UPDATE voice_jobs SET status = 'unknown', last_error = ?, updated_at = ? WHERE id = ? AND status = 'sending'").run(String(error).slice(0, 300), Number(now), String(id));
    return this.getJob(id);
  }

  markFailed(id, error = '', now = this.now()) {
    this.db.prepare("UPDATE voice_jobs SET status = 'failed', last_error = ?, updated_at = ? WHERE id = ? AND status = 'sending'").run(String(error).slice(0, 300), Number(now), String(id));
    return this.getJob(id);
  }

  close() { try { this.db.close(); } catch {} }
}
