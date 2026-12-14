import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { atomicWriteJson } from '../core/config.js';

const MAX_RETRIES = 12;

export class OutboxQueue {
  constructor(stateDir, logger = null) {
    this.file = path.join(stateDir, 'outbox.json');
    this.deadFile = path.join(stateDir, 'outbox-dead.jsonl');
    this.logger = logger;
    this.failedFlushCount = 0;
    this.droppedCount = 0;
    this.deadCount = 0;
    this.lastFlushError = '';
  }

  load() {
    if (!fs.existsSync(this.file)) return { items: [] };
    try {
      const data = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      return { items: Array.isArray(data?.items) ? data.items : [] };
    } catch {
      return { items: [] };
    }
  }

  save(items) {
    const list = Array.isArray(items) ? items : [];
    let kept = list;
    if (list.length > 100) {
      const overflow = list.slice(0, list.length - 100);
      kept = list.slice(-100);
      this.droppedCount += overflow.length;
      for (const drop of overflow) {
        this.logger?.warn('triggers', 'outbox.dropped', {
          id: drop?.id || '',
          key: drop?.key || '',
          text: String(drop?.text || '').slice(0, 80),
        });
      }
    }
    atomicWriteJson(this.file, { items: kept });
  }

  _writeDeadLetter(item, now) {
    this.deadCount += 1;
    const rec = { ...item, deadAt: now };
    try {
      fs.mkdirSync(path.dirname(this.deadFile), { recursive: true });
      fs.appendFileSync(this.deadFile, JSON.stringify(rec) + '\n', 'utf8');
    } catch {}
    this.logger?.warn('triggers', 'outbox.dead_letter', {
      id: item?.id || '',
      key: item?.key || '',
      attempts: item?.attempts || 0,
      error: item?.lastError || '',
    });
  }

  status() {
    return {
      pending: this.list().length,
      failedFlushCount: this.failedFlushCount,
      droppedCount: this.droppedCount,
      deadCount: this.deadCount,
      lastFlushError: this.lastFlushError,
    };
  }

  push(entry = {}) {
    const data = this.load();
    const rec = {
      id: 'ob-' + crypto.randomBytes(4).toString('hex'),
      key: String(entry.key || ''),
      text: String(entry.text || ''),
      replyToMessageId: String(entry.replyToMessageId || ''),
      atUserId: String(entry.atUserId || ''),
      attempts: 0,
      nextRetryAt: Date.now() + 30_000,
      lastError: String(entry.error || ''),
      // 保留消息来源：自主消息即使进入重试队列，也必须继续受外发额度和急停治理。
      executionPrincipal: ['owner', 'autonomy', 'scheduled'].includes(entry.executionPrincipal) ? entry.executionPrincipal : 'autonomy',
      createdAt: Date.now(),
    };
    data.items.push(rec);
    this.save(data.items);
    this.logger?.warn('triggers', 'outbox.queued', { id: rec.id, key: rec.key });
    return rec;
  }

  list() {
    return this.load().items;
  }

  async flush({ onebot, getConfig, force = false, governor = null } = {}) {
    const cfg = getConfig();
    if (!cfg.snowluma?.enabled || !onebot) return { attempted: 0, sent: 0, remaining: this.list().length };
    const data = this.load();
    const now = Date.now();
    const remain = [];
    let attempted = 0;
    let sent = 0;

    for (const item of data.items) {
      if (!force && item.nextRetryAt > now) {
        remain.push(item);
        continue;
      }
      attempted += 1;
      try {
        const segs = [];
        if (item.replyToMessageId) segs.push({ type: 'reply', data: { id: item.replyToMessageId } });
        if (item.atUserId) segs.push({ type: 'at', data: { qq: item.atUserId } });
        segs.push({ type: 'text', data: { text: item.text } });
        const target = item.key.replace(/^(group|private):/, '');
        const sendNow = () => item.key.startsWith('group:') ? onebot.sendGroupMsg(target, segs) : onebot.sendPrivateMsg(target, segs);
        // 升级前落盘的老条目没有来源标记，保守按自主额度重放，不能借补发绕开新治理。
        const principal = item.executionPrincipal || 'autonomy';
        if (governor && typeof governor.runSend === 'function' && principal !== 'owner') {
          const retryCtx = principal === 'scheduled'
            ? { isOwner: true, trusted: true, executionSource: 'scheduled' }
            : { autonomySelf: true, executionSource: 'autonomy' };
          await governor.runSend(retryCtx, { kind: 'outbox', target: item.key }, sendNow);
        } else {
          await sendNow();
        }
        sent += 1;
      } catch (err) {
        if (err?.code === 'governance_stopped') {
          // 急停期间原样留在队列，不计失败次数，也不发送。
          remain.push(item);
          continue;
        }
        if (err?.code === 'governance_denied') {
          item.lastError = err?.message ?? String(err);
          this._writeDeadLetter(item, now);
          continue;
        }
        item.attempts = (item.attempts || 0) + 1;
        item.lastError = err?.message ?? String(err);
        this.failedFlushCount += 1;
        this.lastFlushError = item.lastError;
        if (item.attempts < MAX_RETRIES) {
          const backoffMs = Math.min(15 * 60_000, 30_000 * Math.pow(2, Math.min(5, item.attempts)));
          item.nextRetryAt = now + backoffMs;
          remain.push(item);
        } else {
          this._writeDeadLetter(item, now);
        }
      }
    }

    if (attempted > 0 && sent === attempted) {
      this.lastFlushError = '';
    }
    this.save(remain);
    return { attempted, sent, remaining: remain.length };
  }
}
