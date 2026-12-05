import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export class TurnTraceStore {
  constructor(logsDir) {
    this.file = path.join(logsDir, 'turn-traces.jsonl');
  }

  record(entry = {}) {
    const rec = {
      id: 'tr-' + crypto.randomBytes(4).toString('hex'),
      at: Date.now(),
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
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.appendFileSync(this.file, JSON.stringify(rec) + '\n', 'utf8');
    } catch {}
    return rec;
  }

  list(limit = 30) {
    if (!fs.existsSync(this.file)) return [];
    const lines = fs.readFileSync(this.file, 'utf8').trim().split(/\r?\n/).filter(Boolean);
    const max = Math.max(1, Math.min(200, Number(limit) || 30));
    const out = [];
    for (const line of lines.slice(-max).reverse()) {
      try { out.push(JSON.parse(line)); } catch {}
    }
    return out;
  }
}
