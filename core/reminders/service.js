import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { ReminderStore } from './store.js';
import { parseReminderDueAt, formatReminderDueLabel, normalizeReminderTimeZone, REPEATS, normalizeFirstDue } from './time.js';

export class ReminderError extends Error {
  constructor(code, message, options = {}) { super(String(message || code || '待办提醒操作失败')); this.name = 'ReminderError'; this.code = String(code || 'reminder_error'); if (Number.isFinite(Number(options.status))) this.status = Number(options.status); }
}

export const OWNER_CONSOLE_CONTEXT = Object.freeze({ isOwner: true, trusted: true, audience: 'owner', category: 'other', sessionKey: 'console:reminders' });

export function isOwnerReminderContext(ctx) {
  if (!ctx || ctx.isOwner !== true || ctx.trusted !== true) return false;
  if (ctx.autonomySelf || ctx.executionPrincipal === 'autonomy' || ctx.executionPrincipal === 'scheduled') return false;
  if (['autonomy', 'scheduled', 'proactive'].includes(String(ctx.executionSource || ''))) return false;
  if (ctx.workItemId || ctx.workRunId || ctx.inboxTriage) return false;
  // AgentLoop adds a trusted memory correction source to direct owner chat.
  if (ctx.claimSource && (ctx.claimSource.trusted !== true ||
      !['chat', 'qq:private-message'].includes(ctx.claimSource.eventType) ||
      ctx.claimSource.conversationKey !== ctx.conversationKey || ctx.claimSource.sessionKey !== ctx.sessionKey)) return false;
  if (ctx.audience === 'group') return false;
  const key = String(ctx.conversationKey || '');
  if (key.startsWith('group:')) return false;
  return true;
}

function cleanText(raw) { return String(raw ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim(); }
function extractMessageId(receipt) {
  if (!receipt || typeof receipt !== 'object' || receipt.sent === false) return '';
  const v = receipt.message_id ?? receipt.messageId ?? receipt.data?.message_id ?? receipt.data?.messageId;
  if (v === null || v === undefined) return '';
  return String(v).trim().slice(0, 120);
}
function errText(err) { return String(err?.message || err || '发送失败').replace(/\s+/g, ' ').trim().slice(0, 300); }
function isAmbiguous(err) { const n = String(err?.name || ''); const m = String(err?.message || ''); return n === 'TimeoutError' || n === 'AbortError' || /\btimeout\b|\btimed out\b|超时|aborted|abort|ECONNRESET|socket hang up|ETIMEDOUT/i.test(m); }
function hasReceiptId(receipt) { return Boolean(extractMessageId(receipt)); }

export class ReminderService {
  constructor({ paths, getConfig, logger = null, now = () => Date.now(), onebot = null, getEventBus = () => null, store = null, legacyTodosFile = null } = {}) {
    this.paths = paths || { stateDir: process.cwd(), dataDir: process.cwd() };
    this.getConfig = typeof getConfig === 'function' ? getConfig : () => ({});
    this.logger = logger; this.now = now; this.onebot = onebot; this.getEventBus = getEventBus;
    this._ticking = false; this._closed = false;
    this.filePath = path.join(this.paths.stateDir || this.paths.dataDir || process.cwd(), 'reminders.db');
    this.store = store || new ReminderStore({ filePath: this.filePath, now: () => this.now() });
    this.legacyTodosFile = legacyTodosFile || path.join(this.paths.stateDir || this.paths.dataDir || process.cwd(), 'todos.json');
    let recovered = 0; try { recovered = this.store.recoverStale(this.now()); } catch {}
    this.recoveredOnStart = recovered;
    if (recovered) this._log('warn', 'reminders.recovered_stale', { count: recovered });
  }
  _cfg() { try { return this.getConfig() || {}; } catch { return {}; } }
  _rcfg() { return this._cfg().reminders || {}; }
  _log(level, event, detail) { try { this.logger?.[level]?.('reminders', event, detail || {}); } catch {} }
  _now() { return Number(this.now()); }
  isEnabled() { return this._cfg().capabilities?.todo !== false; }
  _assertEnabled() { if (!this.isEnabled()) throw new ReminderError('reminders_disabled', '待办提醒能力已在控制台关闭（capabilities.todo=false）。', { status: 409 }); }
  _assertOwner(ctx) { if (!isOwnerReminderContext(ctx)) throw new ReminderError('reminder_owner_only', '权限不足：待办提醒只允许主人本人在主人私聊或控制台操作；群聊、非主人、自主/定时上下文不开放。', { status: 403 }); }
  _tz() { return normalizeReminderTimeZone(this._rcfg().timeZone || this._cfg().timeZone); }
  _decorate(row) { return row ? { ...row, dueLabel: row.dueLabel || formatReminderDueLabel(row.dueAt, row.timeZone || this._tz()) } : null; }
  _num(key, fallback, min = 1, max = 100000) { const n = Number(this._rcfg()[key]); return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.trunc(n))) : fallback; }
  _cleanText(raw) { const text = cleanText(raw); if (!text) throw new ReminderError('invalid_reminder_text', '提醒内容不能为空。'); if (text.length > 300) throw new ReminderError('invalid_reminder_text', '提醒内容不能超过 300 字。'); return text; }
  _parseDue(raw) { const p = parseReminderDueAt(raw, { nowMs: this._now(), timeZone: this._tz() }); if (!p.ok) throw new ReminderError('invalid_reminder_due', p.error || '提醒时间无效。'); return p; }
  _newId() { return 'rm-' + this._now().toString(36) + '-' + crypto.randomBytes(4).toString('hex'); }

  create({ text, dueAt, repeat = '' } = {}, ctx) {
    this._assertEnabled(); this._assertOwner(ctx);
    if (!REPEATS.includes(repeat)) throw new ReminderError('invalid_repeat', '不支持该提醒周期');
    const t = this._cleanText(text); const p = normalizeFirstDue(this._parseDue(dueAt), repeat); const now = this._now();
    if (p.dueAt - now > 366 * 86400000) throw new ReminderError('invalid_reminder_due', '首次提醒时间不能超过一年');
    const win = this._num('dedupeWindowMs', 300000, 0, 3600000);
    const dup = this.store.findDuplicate(t, p.dueAt, now, win, repeat);
    if (dup) return { ...this._decorate(dup), deduped: true };
    const maxPending = this._num('maxPending', 200, 1, 2000);
    if (this.store.countPending() >= maxPending) throw new ReminderError('reminder_limit', '待办提醒 pending 已达上限 ' + maxPending + ' 条，请先完成或取消旧提醒。', { status: 409 });
    const item = this.store.create({ id: this._newId(), text: t, repeat, dueAt: p.dueAt, dueText: p.dueText, timeZone: p.timeZone, status: 'pending', createdAt: now, updatedAt: now, sourceKey: String(ctx?.sourceKey || ctx?.sessionKey || '').slice(0, 200) });
    this.store.addEvent(item.id, 'created', '');
    this._log('info', 'reminders.created', { id: item.id });
    return this._decorate(item);
  }

  list({ includeDone = false, limit = 50 } = {}, ctx) {
    this._assertEnabled(); this._assertOwner(ctx);
    const n = Math.max(1, Math.min(50, Math.floor(Number(limit) || 50)));
    const items = this.store.list({ includeDone: Boolean(includeDone), limit: n }).map((r) => this._decorate(r));
    return { ok: true, items, count: items.length, counts: this.store.counts(), timeZone: this._tz(), now: this._now() };
  }

  reschedule(id, { dueAt, text } = {}, ctx) {
    this._assertEnabled(); this._assertOwner(ctx);
    const row = this.store.get(id); if (!row) throw new ReminderError('reminder_not_found', '未找到该提醒。', { status: 404 });
    if (row.status !== 'pending') throw new ReminderError('reminder_not_pending', '只有 pending 提醒可以改期/编辑。', { status: 409 });
    const p = normalizeFirstDue(this._parseDue(dueAt), row.advanced ? '' : row.repeat);
    if (p.dueAt - this._now() > 366 * 86400000) throw new ReminderError('invalid_reminder_due', '提醒时间不能超过一年');
    let t = row.text; if (text !== undefined) t = this._cleanText(text);
    const item = this.store.updatePending(id, { text: t, dueAt: p.dueAt, dueText: p.dueText, timeZone: p.timeZone, now: this._now() });
    this.store.addEvent(id, 'rescheduled', ''); this._log('info', 'reminders.rescheduled', { id });
    return this._decorate(item);
  }

  cancel(id, ctx) {
    this._assertEnabled(); this._assertOwner(ctx);
    const row = this.store.get(id); if (!row) throw new ReminderError('reminder_not_found', '未找到该提醒。', { status: 404 });
    const r = this.store.cancel(id, this._now()); if (!r.changed) throw new ReminderError('reminder_not_cancellable', '该提醒当前状态不可取消。', { status: 409 });
    this.store.addEvent(id, 'cancelled', ''); this._log('info', 'reminders.cancelled', { id });
    return this._decorate(r.item);
  }
  complete(id, ctx) {
    this._assertEnabled(); this._assertOwner(ctx);
    const row = this.store.get(id); if (!row) throw new ReminderError('reminder_not_found', '未找到该提醒。', { status: 404 });
    if (row.status === 'done') return { ...this._decorate(row), deduped: true };
    const r = this.store.complete(id, this._now()); if (!r.changed) throw new ReminderError('reminder_not_completable', '该提醒当前状态不可标记完成。', { status: 409 });
    this.store.addEvent(id, 'done', ''); this._log('info', 'reminders.done', { id });
    return this._decorate(r.item);
  }
  snooze(id, dueAt, ctx) {
    this._assertEnabled(); this._assertOwner(ctx);
    const row = this.store.get(id);
    if (!row || row.status !== 'sent') throw new ReminderError('reminder_not_sent', '只能对已发送的提醒设置稍后提醒。', { status: 409 });
    const parentKey = 'later:' + row.id;
    const existing = this.store.child(parentKey);
    if (existing) {
      if (existing.status !== 'pending') throw new ReminderError('snooze_closed', '这次延后已经结束，请引用最新提醒。', { status: 409 });
      return { ...this._decorate(existing), deduped: true };
    }
    if (this.store.countPending() >= this._num('maxPending', 200, 1, 2000)) throw new ReminderError('reminder_limit', '待办数量已达上限');
    const p = this._parseDue(dueAt);
    const next = this.store.child('next:' + row.id);
    if (next && p.dueAt >= next.dueAt) throw new ReminderError('snooze_overlaps', '请将延后时间设在下一次周期提醒之前。');
    const later = this.store.create({ id: this._newId(), text: row.text, parentKey, dueAt: p.dueAt, dueText: p.dueText,
      timeZone: p.timeZone, sourceKey: row.sourceKey });
    this.store.addEvent(row.id, 'snoozed', later.id);
    return this._decorate(later);
  }

  // Only the current, unquoted command can select the requested action.
  handleReply({ messageId, text }, ctx) {
    this._assertOwner(ctx);
    if (!messageId || !this.isEnabled() || this.getEventBus()?.isStopped()) return null;
    const command = cleanText(text).replace(/[。！!]+$/u, '');
    const done = /^(?:完成|已完成|做完了|办好了|已办好|搞定了|今天不用了)$/.test(command);
    const later = /^((?:半小时|\d{1,4}(?:分钟|小时|天))后|(?:明天|后天)(?:早上|上午|下午|晚上)?\s*\d{1,2}(?::\d{2}|点(?:半)?))(?:再(?:叫我|提醒我|说))?$/.exec(command);
    if (!done && !later) return null;
    const matches = this.store.byReceipt(messageId);
    if (!matches.length) return null;
    if (matches.length !== 1) return { ok: false, message: '匹配到多条提醒，请在待办页选择具体的一条。' };
    try {
      const id = matches[0].id;
      const item = done ? this.complete(id, ctx) : this.snooze(id, later[1].replace('半小时', '30分钟'), ctx);
      const message = done ? '已完成本次提醒。' : (item.deduped ? '已有稍后提醒，时间为 ' : '下次提醒时间为 ') + item.dueLabel;
      return { ok: true, message, deduped: !!item.deduped };
    } catch (err) {
      if (!(err instanceof ReminderError)) throw err;
      return { ok: false, code: err.code, message: err.message };
    }
  }

  manualRetry(id, ctx) {
    this._assertEnabled(); this._assertOwner(ctx);
    const row = this.store.get(id); if (!row) throw new ReminderError('reminder_not_found', '未找到该提醒。', { status: 404 });
    const r = this.store.manualRetry(id, this._now()); if (!r.changed) throw new ReminderError('reminder_not_retryable', '只有 failed 或 unknown 提醒可由主人手动重发。', { status: 409 });
    this.store.addEvent(id, 'manual_retry', ''); this._log('info', 'reminders.manual_retry', { id });
    return this._decorate(r.item);
  }

  async _deliverOne(row, now) {
    const cfg = this._cfg(); const ownerQQ = String(cfg.ownerQQ || '').trim(); const maxAttempts = this._num('maxAttempts', 3, 1, 10);
    if (!ownerQQ) { const r = this.store.markFailed(row.id, { error: '未配置 ownerQQ，无法投递主人私聊', now }); this.store.addEvent(row.id, 'failed', 'no_owner_qq'); return r.item ? r.item.status : 'failed'; }
    if (!this.onebot || typeof this.onebot.sendPrivateMsg !== 'function') { const r = this.store.markFailed(row.id, { error: 'OneBot 未配置', now }); return r.item ? r.item.status : 'failed'; }
    const label = formatReminderDueLabel(row.dueAt, row.timeZone || this._tz());
    const late = now - row.dueAt > this._num('lateGraceMs', 60000, 0, 86400000);
    const message = late ? '补发，原定 ' + label + '：' + row.text : '提醒：' + row.text;
    let receipt;
    try { receipt = await this.onebot.sendPrivateMsg(ownerQQ, message); }
    catch (err) {
      const msg = errText(err);
      if (isAmbiguous(err)) { this.store.markUnknown(row.id, { error: msg, now }); this.store.addEvent(row.id, 'unknown', 'ambiguous_send'); this._log('warn', 'reminders.send_unknown', { id: row.id }); return 'unknown'; }
      if (row.attempts >= maxAttempts) { this.store.markFailed(row.id, { error: msg, now }); this.store.addEvent(row.id, 'failed', 'attempts_exhausted'); this._log('warn', 'reminders.failed', { id: row.id }); return 'failed'; }
      const backoff = Array.isArray(this._rcfg().retryBackoffMs) ? this._rcfg().retryBackoffMs.map(Number).filter((n) => n >= 0) : [30000, 120000, 600000];
      const delay = backoff.length ? backoff[Math.min(row.attempts - 1, backoff.length - 1)] : 30000;
      this.store.markRetry(row.id, { nextAttemptAt: now + delay, error: msg, now }); this.store.addEvent(row.id, 'retry', 'attempt=' + row.attempts); this._log('warn', 'reminders.retry', { id: row.id, attempt: row.attempts }); return 'retried';
    }
    const mid = extractMessageId(receipt);
    if (!mid) { this.store.markUnknown(row.id, { error: '发送未返回 message_id 回执，结果未知，不自动重发', now }); this.store.addEvent(row.id, 'unknown', 'missing_receipt'); this._log('warn', 'reminders.receipt_missing', { id: row.id }); return 'unknown'; }
    this.store.markSent(row.id, { sentAt: now, messageId: mid }); this.store.addEvent(row.id, 'sent', 'message_id=' + mid); this._log('info', 'reminders.sent', { id: row.id }); return 'sent';
  }

  async tick(now = this._now()) {
    if (!this.isEnabled()) return { ok: true, skipped: 'disabled', claimed: 0, sent: 0, retried: 0, failed: 0, unknown: 0 };
    try { if (this.getEventBus()?.isStopped()) return { ok: true, skipped: 'emergency_stop', claimed: 0, sent: 0, retried: 0, failed: 0, unknown: 0 }; } catch {}
    if (this._ticking) return { ok: true, skipped: 'busy', claimed: 0, sent: 0, retried: 0, failed: 0, unknown: 0 };
    this._ticking = true; const counts = { sent: 0, retried: 0, failed: 0, unknown: 0 };
    try {
      const claimed = this.store.claimDue(now, this._num('batchSize', 3, 1, 20));
      for (const row of claimed) {
        let outcome = 'failed'; try { outcome = await this._deliverOne(row, now); } catch (err) { this.store.markUnknown(row.id, { error: errText(err), now }); this.store.addEvent(row.id, 'unknown', 'deliver_exception'); outcome = 'unknown'; }
        if (outcome === 'sent') counts.sent++; else if (outcome === 'retried') counts.retried++; else if (outcome === 'unknown') counts.unknown++; else counts.failed++;
      }
      try { this.store.prune(now, this._num('sentRetentionDays', 7, 1, 3650), this._num('errorRetentionDays', 30, 1, 3650)); } catch {}
      return { ok: true, claimed: claimed.length, ...counts, counts: this.store.counts() };
    } catch (err) { this._log('error', 'reminders.tick_error', { error: String(err?.message || err).slice(0, 120) }); return { ok: false, claimed: 0, sent: 0, retried: 0, failed: 0, unknown: 0, error: 'tick_error' }; }
    finally { this._ticking = false; }
  }

  consoleState(now = this._now()) {
    const items = this.store.list({ includeDone: true, limit: 300 }).map((r) => this._decorate(r));
    return { ok: true, enabled: this.isEnabled(), items, counts: this.store.counts(), timeZone: this._tz(), now, tickMs: this._num('tickMs', 15000, 1000, 3600000), batchSize: this._num('batchSize', 3, 1, 20), recoveredOnStart: this.recoveredOnStart, pendingCount: this.store.countPending() };
  }

  importLegacyTodos({ dryRun = false, sourceFile = null } = {}) {
    const file = sourceFile || this.legacyTodosFile; if (!file || !fs.existsSync(file)) return { ok: true, found: false, source: file || '', total: 0, imported: 0, skipped: 0, byStatus: {} };
    let raw; try { raw = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { throw new ReminderError('legacy_todos_invalid', '旧待办数据不是有效 JSON。', { status: 422 }); }
    const items = Array.isArray(raw) ? raw : (Array.isArray(raw?.items) ? raw.items : []);
    const ownerQQ = String(this._cfg().ownerQQ || '').trim(); const ownerKey = ownerQQ ? 'private:' + ownerQQ : '';
    const out = { ok: true, found: true, source: file, total: items.length, imported: 0, skipped: 0, existing: 0, needsReview: 0, byStatus: {}, skippedItems: [] };
    const now = this._now();
    for (let i = 0; i < items.length; i++) {
      const it = items[i] && typeof items[i] === 'object' ? items[i] : null; if (!it) { out.skipped++; continue; }
      const legacyId = String(it.id || ('legacy-index-' + i)).slice(0, 120);
      if (this.store.getByLegacyId(legacyId) || this.store.getMeta('legacy_seen:' + legacyId)) { out.existing++; continue; }
      let dueAt = NaN; if (typeof it.dueAt === 'number') dueAt = it.dueAt; else if (/^\d{10,13}$/.test(String(it.dueAt || ''))) dueAt = String(it.dueAt).length === 10 ? Number(it.dueAt) * 1000 : Number(it.dueAt); else dueAt = Date.parse(String(it.dueAt || '')); if (!Number.isFinite(dueAt)) { out.skipped++; out.skippedItems.push({ legacyId, reason: 'invalid_due_at' }); continue; }
      const text = cleanText(it.text).slice(0, 300); if (!text) { out.skipped++; out.skippedItems.push({ legacyId, reason: 'empty_text' }); continue; }
      const statusMap = { pending: 'pending', done: 'done', cancelled: 'cancelled', reminded: 'unknown', unknown: 'unknown', failed: 'failed' };
      let status = statusMap[String(it.status || 'pending')] || null; if (!status) { out.skipped++; out.skippedItems.push({ legacyId, reason: 'unsupported_status' }); continue; }
      const rawTarget = String(it.targetKey || it.key || '').trim();
      const targetOwner = rawTarget === '' || rawTarget === 'owner' || rawTarget === ownerKey || rawTarget === ownerQQ || rawTarget === 'private:' + ownerQQ;
      if (!targetOwner) { status = 'needs_review'; out.needsReview++; }
      const created = Number.isFinite(Number(it.createdAt)) && Number(it.createdAt) > 0 ? Number(it.createdAt) : now;
      const note = JSON.stringify({ remindedAt: it.remindedAt ?? null, reminderCount: it.reminderCount ?? null, doneAt: it.doneAt ?? null, legacyTargetOwner: targetOwner }).slice(0, 1000);
      if (!dryRun) {
        try {
          this.store.create({ id: this._newId(), text, dueAt: Math.trunc(dueAt), dueText: String(it.dueLabel || ''), timeZone: this._tz(), status, attempts: 0, createdAt: created, updatedAt: now, sourceKey: 'legacy-stellar', legacyId, legacyNote: note, doneAt: it.doneAt ? Number(it.doneAt) : null });
          out.imported++; out.byStatus[status] = (out.byStatus[status] || 0) + 1;
          if (!targetOwner) { const rec = this.store.getByLegacyId(legacyId); if (rec) { this.store.recordLegacyReview?.(rec.id); } }
        } catch (err) { out.skipped++; out.skippedItems.push({ legacyId, reason: 'insert_failed' }); }
      } else out.imported++;
    }
    if (!dryRun) { try { this.store.setMeta('legacy_import_source', file); this.store.setMeta('legacy_import_at', String(now)); } catch {} this._log('info', 'reminders.legacy_imported', { total: out.total, imported: out.imported, existing: out.existing, skipped: out.skipped, needsReview: out.needsReview }); }
    return out;
  }

  cleanup(now = this._now()) { return this.store.prune(now, this._num('sentRetentionDays', 7, 1, 3650), this._num('errorRetentionDays', 30, 1, 3650)); }
  close() { try { this.store.close(); } catch {} }
}
