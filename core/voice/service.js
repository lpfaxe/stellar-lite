import crypto from 'node:crypto';
import path from 'node:path';
import { VoiceError, VoiceStore } from './store.js';

export const OWNER_VOICE_CONSOLE_CONTEXT = Object.freeze({ isOwner: true, trusted: true, audience: 'owner', category: 'other', sessionKey: 'console:voice', conversationKey: 'owner:console' });

export function isOwnerVoiceContext(ctx) {
  if (!ctx || ctx.isOwner !== true || ctx.trusted !== true) return false;
  if (ctx.autonomySelf || ctx.executionPrincipal === 'autonomy' || ctx.executionPrincipal === 'scheduled') return false;
  if (['autonomy', 'scheduled', 'proactive'].includes(String(ctx.executionSource || ''))) return false;
  if (ctx.workItemId || ctx.workRunId || ctx.inboxTriage || ctx.claimSource) return false;
  if (ctx.audience === 'group') return false;
  if (String(ctx.conversationKey || '').startsWith('group:')) return false;
  return true;
}

function cleanText(raw) { return String(raw ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim(); }
function errText(err) { return String(err?.message || err || 'voice error').replace(/\s+/g, ' ').trim().slice(0, 300); }
function extractMessageId(receipt) {
  if (!receipt || typeof receipt !== 'object' || receipt.sent === false) return '';
  const v = receipt.message_id ?? receipt.messageId ?? receipt.data?.message_id ?? receipt.data?.messageId;
  if (v === null || v === undefined) return '';
  return String(v).trim().slice(0, 120);
}
function positiveInt(v, fallback, min, max) { const n = Number(v); return Number.isFinite(n) ? Math.max(min, Math.min(max, Math.trunc(n))) : fallback; }

export class VoiceService {
  constructor({ paths, getConfig, logger = null, onebot = null, getEventBus = null, now = () => Date.now(), fetchImpl = null, store = null, dbFile = '' } = {}) {
    if (!paths || !getConfig) throw new Error('VoiceService requires paths and getConfig');
    this.paths = paths; this.getConfig = getConfig; this.logger = logger; this.onebot = onebot; this.getEventBus = typeof getEventBus === 'function' ? getEventBus : () => null; this.now = now;
    this.fetchImpl = typeof fetchImpl === 'function' ? fetchImpl : ((...args) => globalThis.fetch(...args));
    this.store = store || new VoiceStore({ filePath: dbFile || path.join(paths.stateDir, 'voice-jobs.db'), now: this.now });
    try { this.store.recoverInterrupted(this.now()); } catch (err) { this.logger?.warn?.('voice', 'recover_failed', { error: errText(err) }); }
  }

  close() { try { this.store.close(); } catch {} }
  enabled() { return this.getConfig()?.voice?.enabled === true; }

  _cfg() {
    const v = this.getConfig()?.voice || {};
    return {
      enabled: v.enabled === true,
      workerUrl: String(v.workerUrl || 'http://127.0.0.1:8791').replace(/\/+$/, ''),
      maxTextChars: positiveInt(v.maxTextChars, 120, 1, 300),
      ttlMs: positiveInt(v.ttlMs, 120000, 1000, 3600000),
      requestTimeoutMs: positiveInt(v.requestTimeoutMs, 120000, 1000, 300000),
      maxAttempts: positiveInt(v.maxAttempts, 2, 1, 5),
      retryBackoffMs: positiveInt(v.retryBackoffMs, 5000, 1000, 3600000),
      maxPending: positiveInt(v.maxPending, 20, 1, 200),
      batchSize: positiveInt(v.batchSize, 1, 1, 10),
      maxAudioBytes: positiveInt(v.maxAudioBytes, 6000000, 10000, 30000000),
      ownerQQ: String(this.getConfig()?.ownerQQ || '').trim()
    };
  }

  _assertOwner(ctx) {
    if (!isOwnerVoiceContext(ctx)) throw new VoiceError('voice_owner_only', '权限不足：语音只允许主人本人在主人私聊或控制台操作；群聊、非主人、自主/定时上下文不开放。', { status: 403 });
  }

  enqueue({ text } = {}, ctx = {}) {
    this._assertOwner(ctx);
    const cfg = this._cfg();
    if (!cfg.enabled) throw new VoiceError('voice_disabled', '语音功能未启用（voice.enabled=false）。', { status: 403 });
    if (!cfg.ownerQQ) throw new VoiceError('voice_owner_missing', '未配置主人 QQ，不能发送语音。', { status: 500 });
    const t = cleanText(text);
    if (!t) throw new VoiceError('voice_text_empty', '语音文本不能为空。', { status: 400 });
    if (Array.from(t).length > cfg.maxTextChars) throw new VoiceError('voice_text_too_long', '语音文本超过 ' + cfg.maxTextChars + ' 字；请缩短后重试。', { status: 400 });
    const now = this.now();
    const recent = this.store.list({ limit: 20, includeDone: false }).find(function (j) { return j.text === t && now - j.createdAt <= 30000; });
    if (recent) return Object.assign({}, recent, { deduped: true });
    if (this.store.countActive() >= cfg.maxPending) throw new VoiceError('voice_queue_full', '语音发送队列已满（最多 ' + cfg.maxPending + ' 条），稍后再试。', { status: 429 });
    const id = 'vj-' + now.toString(36) + '-' + crypto.randomBytes(5).toString('hex');
    const job = this.store.createJob({ id, text: t, now, expiresAt: now + cfg.ttlMs });
    return Object.assign({}, job, { deduped: false });
  }

  list({ includeDone = false, limit = 20 } = {}, ctx = {}) {
    this._assertOwner(ctx);
    const items = this.store.list({ includeDone: Boolean(includeDone), limit: positiveInt(limit, 20, 1, 100) });
    return { ok: true, count: items.length, jobs: items, enabled: this.enabled() };
  }

  getJobForOwner(id, ctx = {}) {
    this._assertOwner(ctx);
    return this.store.getJob(String(id || '').trim());
  }

  async tick(now = this.now()) {
    const cfg = this._cfg();
    if (!cfg.enabled) return { ok: true, disabled: true, claimed: 0, sent: 0, retried: 0, failed: 0, unknown: 0, expired: 0 };
    let stopped = false;
    try { stopped = Boolean(this.getEventBus?.()?.isStopped?.()); } catch { stopped = true; }
    if (stopped) return { ok: true, stopped: true, claimed: 0, sent: 0, retried: 0, failed: 0, unknown: 0, expired: 0 };
    if (!cfg.ownerQQ) { this.logger?.warn?.('voice', 'owner_missing'); return { ok: false, code: 'voice_owner_missing', claimed: 0 }; }
    if (!this.onebot || typeof this.onebot.sendPrivateMsg !== 'function') { this.logger?.warn?.('voice', 'onebot_unavailable'); return { ok: false, code: 'voice_onebot_unavailable', claimed: 0 }; }
    const expired = this.store.expireOverdue(now);
    let claimed = 0, sent = 0, retried = 0, failed = 0, unknown = 0;
    for (let i = 0; i < cfg.batchSize; i++) {
      const job = this.store.claimNext(now);
      if (!job) break;
      claimed++;
      const result = await this._deliverClaim(job, now, cfg);
      if (result === 'sent') sent++;
      else if (result === 'retried') retried++;
      else if (result === 'failed') failed++;
      else if (result === 'unknown') unknown++;
    }
    if (claimed || expired) this.logger?.info?.('voice', 'tick', { claimed, sent, retried, failed, unknown, expired });
    return { ok: true, claimed, sent, retried, failed, unknown, expired };
  }

  async _deliverClaim(job, now, cfg) {
    let data = null;
    try {
      const resp = await this.fetchImpl(cfg.workerUrl + '/synthesize', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Voice-Job': job.id },
        body: JSON.stringify({ jobId: job.id, text: job.text }),
        signal: AbortSignal.timeout(cfg.requestTimeoutMs)
      });
      try { data = await resp.json(); } catch { data = null; }
      if (!resp.ok || !data || data.ok !== true) throw new Error('voice worker HTTP ' + resp.status + '：' + String(data?.error || data?.code || 'bad response'));
      if (typeof data.audioBase64 !== 'string' || !data.audioBase64) throw new Error('voice worker returned no audioBase64');
      if (data.audioBase64.length > Math.ceil(cfg.maxAudioBytes * 4 / 3) + 100) throw new Error('voice audio too large');
      const buf = Buffer.from(data.audioBase64, 'base64');
      if (!buf.length || buf.length > cfg.maxAudioBytes) throw new Error('voice audio is empty or too large');
    } catch (err) {
      const msg = errText(err);
      this.logger?.warn?.('voice', 'synthesis_failed', { id: job.id, attempts: job.attempts, error: msg });
      if (Number(job.attempts) < cfg.maxAttempts) {
        this.store.requeue(job.id, { nextAttemptAt: now + cfg.retryBackoffMs, error: msg, now });
        return 'retried';
      }
      this.store.markFailed(job.id, msg, now);
      return 'failed';
    }
    try {
      const segment = [{ type: 'record', data: { file: 'base64://' + data.audioBase64 } }];
      const receipt = await this.onebot.sendPrivateMsg(cfg.ownerQQ, segment);
      const mid = extractMessageId(receipt);
      if (!mid) { this.store.markUnknown(job.id, 'no_message_id', now); this.logger?.warn?.('voice', 'send_no_message_id', { id: job.id }); return 'unknown'; }
      this.store.markSent(job.id, mid, now);
      this.logger?.info?.('voice', 'sent', { id: job.id, messageId: mid });
      return 'sent';
    } catch (err) {
      const msg = errText(err);
      this.store.markUnknown(job.id, msg, now);
      this.logger?.warn?.('voice', 'send_unknown', { id: job.id, error: msg });
      return 'unknown';
    }
  }
}
