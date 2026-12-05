import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { atomicWriteJson } from '../core/config.js';

const MAX_RETRIES = 12;

export class OutboxQueue {
  constructor(stateDir, logger = null) {
    this.file = path.join(stateDir, 'outbox.json');
    this.logger = logger;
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
    atomicWriteJson(this.file, { items: items.slice(0, 100) });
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

  async flush({ onebot, getConfig, force = false } = {}) {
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
        if (item.key.startsWith('group:')) await onebot.sendGroupMsg(target, segs);
        else await onebot.sendPrivateMsg(target, segs);
        sent += 1;
      } catch (err) {
        item.attempts = (item.attempts || 0) + 1;
        item.lastError = err?.message ?? String(err);
        if (item.attempts < MAX_RETRIES) {
          const backoffMs = Math.min(15 * 60_000, 30_000 * Math.pow(2, Math.min(5, item.attempts)));
          item.nextRetryAt = now + backoffMs;
          remain.push(item);
        }
      }
    }

    this.save(remain);
    return { attempted, sent, remaining: remain.length };
  }
}
