import path from 'node:path';
import crypto from 'node:crypto';
import { readTailJsonl, appendRotatedJsonl } from '../tail-jsonl.js';

export class TurnTraceStore {
  constructor(logsDir) {
    this.file = path.join(logsDir, 'turn-traces.jsonl');
  }

  record(entry = {}) {
    const rec = {
      id: 'tr-' + crypto.randomBytes(4).toString('hex'),
      at: Date.now(),
      activity: String(entry.activity || entry.category || 'other'),
      failed: Boolean(entry.failed),
      ...(entry.qqTextDelivery ? { qqTextDelivery: entry.qqTextDelivery } : {}),
      durationMs: entry.durationMs ?? null,
      sessionKey: String(entry.sessionKey || ''),
      category: String(entry.category || 'other'),
      eventType: String(entry.eventType || 'chat'),
      model: String(entry.model || ''),
      rounds: Array.isArray(entry.rounds) ? entry.rounds : [],
      tools: Array.isArray(entry.tools) ? entry.tools : [],
      totalUsage: entry.totalUsage || { cacheMiss: 0, cacheHit: 0, cacheWrite: 0, output: 0 },
      totalCostCny: Number(entry.totalCostCny || 0),
      cacheHitRate: Number(entry.cacheHitRate || 0),
      heaviestTool: entry.heaviestTool || null,
    };
    try {
      appendRotatedJsonl(this.file, JSON.stringify(rec));
    } catch {}
    return rec;
  }

  list(limit = 30) {
    const max = Math.max(1, Math.min(200, Number(limit) || 30));
    return readTailJsonl(this.file, max);
  }
}
