import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteJson } from '../core/config.js';
import { appendRotatedJsonl } from '../core/tail-jsonl.js';

export class EventBus {
  constructor({ stateDir, agentLoop, logger, maxPendingPerKey = 20 }) {
    this.stopFile = path.join(stateDir, 'emergency-stop.json');
    this.failuresFile = path.join(stateDir, 'failures.jsonl');
    this.agentLoop = agentLoop;
    this.logger = logger;
    this.maxPendingPerKey = Math.max(1, Number(maxPendingPerKey) || 20);
    this.queues = new Map();
    this.activeKeys = new Set();
    this.lastActivity = null;
    this.failureCount = 0;
    this.droppedCount = 0;
    this.lastFailure = null;
    this._stopCache = null;
    this._draining = false;
  }

  getStopState() {
    try {
      if (!fs.existsSync(this.stopFile)) {
        this._stopCache = { mtimeMs: -1, state: { stopped: false, reason: '', at: 0 } };
        return this._stopCache.state;
      }
      const st = fs.statSync(this.stopFile);
      if (this._stopCache && this._stopCache.mtimeMs === st.mtimeMs) {
        return this._stopCache.state;
      }
      const d = JSON.parse(fs.readFileSync(this.stopFile, 'utf8'));
      const state = { stopped: Boolean(d?.stopped), reason: String(d?.reason || ''), at: Number(d?.at) || 0 };
      this._stopCache = { mtimeMs: st.mtimeMs, state };
      return state;
    } catch {
      return { stopped: false, reason: '', at: 0 };
    }
  }

  isStopped() {
    return this.getStopState().stopped;
  }

  stop(reason = '管理员手动紧急停止') {
    const next = { stopped: true, reason: String(reason), at: Date.now() };
    atomicWriteJson(this.stopFile, next);
    this._stopCache = null;
    this.logger?.audit('emergency.stop', next);
    return next;
  }

  resume() {
    const next = { stopped: false, reason: '', at: Date.now() };
    atomicWriteJson(this.stopFile, next);
    this._stopCache = null;
    this.logger?.audit('emergency.resume', next);
    return next;
  }

  async drain(timeoutMs = 12000) {
    this._draining = true;
    const deadline = Date.now() + Math.max(200, Number(timeoutMs) || 12000);
    while (this.activeKeys.size > 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
    return { drained: this.activeKeys.size === 0, remaining: this.activeKeys.size };
  }

  // 供自主调度检查同一会话是否已排队/运行，避免在慢回合期间重复制造同 key 的任务。
  hasSessionWork(key) {
    const k = String(key || 'default');
    if (this.activeKeys.has(k)) return true;
    const q = this.queues.get(k);
    return Array.isArray(q) && q.length > 0;
  }

  _recordFailure(entry) {
    this.failureCount += 1;
    this.lastFailure = entry;
    try {
      appendRotatedJsonl(this.failuresFile, JSON.stringify(entry), { maxBytes: 5 * 1024 * 1024 });
    } catch {}
  }

  enqueue(task) {
    const key = String(task.sessionKey || 'default');
    let q = this.queues.get(key);
    if (!q) {
      q = [];
      this.queues.set(key, q);
    }
    if (q.length >= this.maxPendingPerKey) {
      const dropped = q.shift();
      this.droppedCount += 1;
      this.logger?.warn('triggers', 'event.queue.dropped', {
        sessionKey: key,
        maxPendingPerKey: this.maxPendingPerKey,
        droppedEventType: dropped?.task?.eventType || 'event',
      });
      dropped?.resolve?.({ ok: false, dropped: true, reason: 'queue_overflow' });
    }
    return new Promise((resolve) => {
      q.push({ task, resolve });
      if (!this.activeKeys.has(key)) {
        this._drainKey(key);
      }
    });
  }

  async _drainKey(key) {
    if (this.activeKeys.has(key)) return;
    this.activeKeys.add(key);
    try {
      while (true) {
        const q = this.queues.get(key);
        if (!q || !q.length) break;
        const { task, resolve } = q.shift();
        let outcome;
        if (this.isStopped()) {
          outcome = { ok: false, blocked: true, reason: '系统已紧急停止' };
        } else {
          this.lastActivity = {
            at: Date.now(),
            sessionKey: key,
            eventType: task.eventType || 'event',
            summary: String(task.eventSummary || task.queryText || '').slice(0, 80),
          };
          try {
            outcome = await this.agentLoop.run(task);
            if (outcome && outcome.ok === false && !outcome.blocked && !outcome.dropped) {
              this._recordFailure({
                at: Date.now(),
                sessionKey: key,
                eventType: task.eventType || 'event',
                code: outcome.code || 'turn.failed',
                error: String(outcome.error || '执行失败'),
              });
            }
          } catch (err) {
            const msg = err?.message ?? String(err);
            this.logger?.error('triggers', 'event.exec.error', { sessionKey: key, error: msg });
            this._recordFailure({
              at: Date.now(),
              sessionKey: key,
              eventType: task.eventType || 'event',
              code: err?.code || 'event.exec_error',
              error: msg,
            });
            outcome = { ok: false, error: msg };
          }
        }
        resolve(outcome);
      }
    } finally {
      const q = this.queues.get(key);
      if (!q || !q.length) this.queues.delete(key);
      this.activeKeys.delete(key);
    }
  }

  status() {
    let pendingCount = 0;
    for (const q of this.queues.values()) pendingCount += q.length;
    return {
      stop: this.getStopState(),
      activeSessions: [...this.activeKeys],
      pendingCount,
      failureCount: this.failureCount,
      droppedCount: this.droppedCount,
      lastFailure: this.lastFailure,
      lastActivity: this.lastActivity,
    };
  }
}
