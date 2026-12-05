import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteJson } from '../core/config.js';

export class EventBus {
  constructor({ stateDir, agentLoop, logger }) {
    this.stopFile = path.join(stateDir, 'emergency-stop.json');
    this.agentLoop = agentLoop;
    this.logger = logger;
    this.queues = new Map();
    this.activeKeys = new Set();
    this.lastActivity = null;
  }

  getStopState() {
    if (!fs.existsSync(this.stopFile)) return { stopped: false, reason: '', at: 0 };
    try {
      const d = JSON.parse(fs.readFileSync(this.stopFile, 'utf8'));
      return { stopped: Boolean(d?.stopped), reason: String(d?.reason || ''), at: Number(d?.at) || 0 };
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
    this.logger?.audit('emergency.stop', next);
    return next;
  }

  resume() {
    const next = { stopped: false, reason: '', at: Date.now() };
    atomicWriteJson(this.stopFile, next);
    this.logger?.audit('emergency.resume', next);
    return next;
  }

  enqueue(task) {
    const key = String(task.sessionKey || 'default');
    const prev = this.queues.get(key) || Promise.resolve();
    const runTask = prev.then(async () => {
      if (this.isStopped()) {
        return { ok: false, blocked: true, reason: '系统已紧急停止' };
      }
      this.activeKeys.add(key);
      this.lastActivity = {
        at: Date.now(),
        sessionKey: key,
        eventType: task.eventType || 'event',
        summary: String(task.eventSummary || task.queryText || '').slice(0, 80),
      };
      try {
        return await this.agentLoop.run(task);
      } catch (err) {
        this.logger?.error('triggers', 'event.exec.error', { sessionKey: key, error: err?.message ?? String(err) });
        return { ok: false, error: err?.message ?? String(err) };
      } finally {
        this.activeKeys.delete(key);
      }
    });
    this.queues.set(key, runTask.catch(() => {}));
    return runTask;
  }

  status() {
    return {
      stop: this.getStopState(),
      activeSessions: [...this.activeKeys],
      lastActivity: this.lastActivity,
    };
  }
}
