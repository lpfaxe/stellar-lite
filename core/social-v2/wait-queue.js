export class WaitQueue {
  constructor() {
    this.waiters = new Map();
    this.turnWaitCounts = new Map();
  }

  resetTurn(key) {
    this.turnWaitCounts.delete(String(key));
  }

  notifyInbound(key, item) {
    const k = String(key);
    const list = this.waiters.get(k);
    if (!list || !list.length) return;
    for (const entry of [...list]) {
      entry.newMessages.push(item);
      entry.lastInboundAt = Date.now();
      if (entry.purpose === 'messages' && !entry.quietMs) {
        entry.finish(false);
      } else {
        entry.rescheduleQuiet();
      }
    }
  }

  async wait(key, st, { purpose = 'messages', timeoutMs = 30000, quietMs = 0, preSleepWaitMs = 300000 } = {}) {
    const k = String(key);
    const isPreSleep = purpose === 'messages' && Number(timeoutMs) >= Math.max(60000, preSleepWaitMs);
    if (!isPreSleep && purpose === 'messages') {
      const count = (this.turnWaitCounts.get(k) || 0) + 1;
      this.turnWaitCounts.set(k, count);
      if (count > 2) {
        return {
          ok: true,
          timeout: true,
          quiet: false,
          newMessages: [],
          readThroughSeq: st.readThroughSeq,
          warning: '本轮普通等待已超限，请直接回复或结束本轮，避免重复耗费上下文。',
        };
      }
    }

    const reqTimeout = Math.max(500, Math.min(600000, Number(timeoutMs) || 30000));
    const reqQuiet = Math.max(0, Math.min(60000, Number(quietMs) || 0));
    const lastMsg = [...(st.recentMessages || [])].reverse().find((m) => m && !m.isSelf);
    const baseAt = lastMsg ? Number(lastMsg.at) || 0 : 0;

    if (purpose === 'reply' && reqQuiet > 0 && baseAt && Date.now() - baseAt >= reqQuiet) {
      return {
        ok: true,
        timeout: false,
        quiet: true,
        newMessages: st.unread || [],
        readThroughSeq: (st.unread?.[st.unread.length - 1]?.seq) ?? st.readThroughSeq,
      };
    }

    const startedAt = Date.now();
    return new Promise((resolve) => {
      const list = this.waiters.get(k) || [];
      this.waiters.set(k, list);

      const entry = {
        purpose,
        quietMs: reqQuiet,
        newMessages: [],
        lastInboundAt: baseAt || startedAt,
        timer: null,
        quietTimer: null,
        finish: (timedOut) => {
          clearTimeout(entry.timer);
          clearTimeout(entry.quietTimer);
          const idx = list.indexOf(entry);
          if (idx >= 0) list.splice(idx, 1);
          const elapsed = Date.now() - startedAt;
          const preSleepOk = isPreSleep && (elapsed >= preSleepWaitMs * 0.95 || entry.newMessages.length === 0 && timedOut);
          if (preSleepOk) st.preSleepWaitSatisfied = true;
          const lastSeq = entry.newMessages.length
            ? entry.newMessages[entry.newMessages.length - 1].seq
            : st.readThroughSeq;
          resolve({
            ok: true,
            timeout: Boolean(timedOut),
            quiet: reqQuiet > 0 && Date.now() - entry.lastInboundAt >= reqQuiet,
            newMessages: entry.newMessages,
            readThroughSeq: Math.max(st.readThroughSeq || 0, Number(lastSeq) || 0),
            preSleepWaitSatisfied: Boolean(st.preSleepWaitSatisfied),
            preSleepWaitRemainingMs: isPreSleep && !preSleepOk ? Math.max(0, preSleepWaitMs - elapsed) : 0,
          });
        },
        rescheduleQuiet: () => {
          if (!reqQuiet) return;
          clearTimeout(entry.quietTimer);
          const remain = Math.max(100, reqQuiet - (Date.now() - entry.lastInboundAt));
          entry.quietTimer = setTimeout(() => entry.finish(false), remain);
        },
      };

      entry.timer = setTimeout(() => entry.finish(true), reqTimeout);
      if (reqQuiet > 0) entry.rescheduleQuiet();
      list.push(entry);
    });
  }
}
