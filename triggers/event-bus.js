import { mediaWindow } from './media-aside.js';
import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteJson } from '../core/config.js';
import { appendRotatedJsonl } from '../core/tail-jsonl.js';

export class EventBus {
  constructor({ stateDir, agentLoop, logger, createNotice = null, maxPendingPerKey = 20, maxActiveKeys = 6, maxPendingTotal = 120 }) {
    this.stopFile = path.join(stateDir, 'emergency-stop.json');
    this.failuresFile = path.join(stateDir, 'failures.jsonl');
    this.agentLoop = agentLoop;
    this.logger = logger;
    this.maxPendingPerKey = Math.max(1, Number(maxPendingPerKey) || 20);
    this.maxActiveKeys = Math.max(1, Number(maxActiveKeys) || 6);
    this.maxPendingTotal = Math.max(1, Number(maxPendingTotal) || 120);
    this.queues = new Map();
    this.activeKeys = new Set();
    this.activeTurns = new Map();
    this.createNotice = createNotice;
    this.lastActivity = null;
    this.failureCount = 0;
    this.droppedCount = 0;
    this.lastFailure = null;
    this._stopCache = null;
    this._draining = false;
  }

  getStopState() {
    try {
      const st = fs.statSync(this.stopFile);
      if (this._stopCache && this._stopCache.mtimeMs === st.mtimeMs && this._stopCache.size === st.size && this._stopCache.ctimeMs === st.ctimeMs) return this._stopCache.state;
      const d = JSON.parse(fs.readFileSync(this.stopFile, 'utf8'));
      if (typeof d?.stopped !== 'boolean') throw Error('invalid stop record');
      const state = { stopped: d.stopped, reason: String(d.reason || ''), at: Number(d.at) || 0 };
      this._stopCache = { mtimeMs: st.mtimeMs, size: st.size, ctimeMs: st.ctimeMs, state };
      return state;
    } catch (err) {
      // Missing on first boot is normal. A deleted or unreadable stop record
      // must not silently release an already-active emergency stop.
      if (err?.code === 'ENOENT' && !this._stopCache?.state?.stopped) return { stopped: false, reason: '', at: 0 };
      const state = { stopped: true, reason: '紧急停止状态文件不可读取；请核实后显式恢复', at: this._stopCache?.state?.at || 0 };
      this._stopCache = { state };
      return state;
    }
  }

  isStopped() {
    return this.getStopState().stopped;
  }

  stop(reason = '管理员手动紧急停止') {
    const next = { stopped: true, reason: String(reason), at: Date.now() };
    atomicWriteJson(this.stopFile, next);
    this._stopCache = null;
    for (const turn of this.activeTurns.values()) { turn.abort?.abort(); turn.aside?.abort(); }
    this.onEmergencyStop?.();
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
    while ((this.activeKeys.size || this.queues.size) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    if (this.activeKeys.size || this.queues.size) {
      for (const q of this.queues.values()) for (const entry of q.splice(0)) entry.resolve({ ok:false, blocked:true, code:'drain_timeout', reason:'服务正在关闭' });
      for (const turn of this.activeTurns.values()) { turn.abort?.abort(); turn.aside?.abort(); }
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
    if (this._draining || task.signal?.aborted || this.isStopped()) return Promise.resolve({ok:false,blocked:true,reason:this._draining?'服务正在关闭':task.signal?.aborted?'回合已取消':'系统已紧急停止'});
    let q = this.queues.get(key);
    const pending = [...this.queues.values()].reduce((n,items)=>n+items.length,0);
    if (pending >= this.maxPendingTotal && (!q || q.length < this.maxPendingPerKey)) {
      this.droppedCount++;
      return Promise.resolve({ok:false,dropped:true,reason:'queue_overflow'});
    }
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
      this.activeTurns.get(key)?.aside?.pump();
      this._pump();
    });
  }

  _pump() {
    if (this._pumping) return;
    this._pumping = true;
    try {
      while (this.activeKeys.size < this.maxActiveKeys) {
        const ready = [...this.queues].filter(([k,q])=>q.length && !this.activeKeys.has(k));
        if (!ready.length) break;
        const owner = ready.find(([,q])=>q[0].task.ownerChat && q[0].task.isOwner && q[0].task.trusted);
        this._drainKey((owner || ready[0])[0]);
      }
    } finally { this._pumping = false; }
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
        if (this.isStopped() || task.signal?.aborted) {
          outcome = { ok: false, blocked: true, reason: task.signal?.aborted?'回合已取消':'系统已紧急停止' };
        } else {
          this.lastActivity = {
            at: Date.now(),
            sessionKey: key,
            eventType: task.eventType || 'event',
            summary: String(task.eventSummary || task.queryText || '').slice(0, 80),
          };
          try {
            const turn = { started: Date.now(), tools: new Map(), abort:new AbortController() };
            const notice = this.createNotice?.(task);
            turn.aside = mediaWindow(this,task,turn);
            this.activeTurns.set(key, turn);
            const observeTool = (id, action) => {
              if (!action) { notice?.end(id); return turn.tools.delete(id); }
              // Only fixed labels leave this scope, never task inputs or tool arguments.
              const kind = action === 'video_clip' ? 'clip' : action.startsWith('pdf_') ? 'pdf'
                : /^(video_watch|douyin_watch|watch_video)$/.test(action) ? 'video' : 'other';
              turn.tools.set(id, { kind, started: Date.now() });
              notice?.start(id, kind);
              turn.aside?.pump();
            };
            try {
              const { beforeRun, afterRun, ...input } = task;
              const signal = task.signal ? AbortSignal.any([task.signal,turn.abort.signal]) : turn.abort.signal;
              const admission = beforeRun?.();
              if (admission?.ok === false || signal.aborted) outcome = admission?.ok===false ? admission : {ok:false,blocked:true,reason:'回合已取消'};
              else {
                outcome = await this.agentLoop.run({ ...input, signal, observeTool, joinAside: turn.aside?.join, mediaAside: null, onQqReply: notice?.replied });
                afterRun?.(outcome);
              }
            } finally {
              notice?.close();
              try { await turn.aside?.finish(); } finally { this.activeTurns.delete(key); }
            }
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
        break; // yield capacity after each full turn; the next owner may now run
      }
    } finally {
      const q = this.queues.get(key);
      this.queues.delete(key);
      if (q?.length) this.queues.set(key,q); // rotate peer fairness without reordering its FIFO
      this.activeKeys.delete(key);
      queueMicrotask(()=>this._pump());
    }
  }

  status() {
    let pendingCount = 0;
    for (const q of this.queues.values()) pendingCount += q.length;
    return {
      stop: this.getStopState(),
      activeSessions: [...this.activeKeys],
      activeTurns: [...this.activeTurns].map(([key, turn]) => ({
        elapsedMs: Math.max(0, Date.now() - turn.started),
        waiting: this.queues.get(key)?.length || 0,
        foregroundChat: Boolean(turn.chatting),
        tools: [...turn.tools.values()].map(({kind, started}) => ({kind, elapsedMs: Math.max(0, Date.now() - started)})),
      })),
      pendingCount,
      failureCount: this.failureCount,
      droppedCount: this.droppedCount,
      lastFailure: this.lastFailure,
      lastActivity: this.lastActivity,
    };
  }
}
