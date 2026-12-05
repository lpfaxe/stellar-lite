import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteJson } from '../core/config.js';
import { localDayKey } from '../core/brain/usage-ledger.js';

function parseHm(str) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(str || '').trim());
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h < 0 || h > 23 || min < 0 || min > 59) return null;
  return h * 60 + min;
}

function fmtHm(mins) {
  const h = Math.floor(mins / 60) % 24;
  const m = mins % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

export class LiteScheduler {
  constructor({ paths, getConfig, eventBus, outbox, onebot, memoryService, biliTool, rssStore, askDream, logger }) {
    this.paths = paths;
    this.getConfig = getConfig;
    this.eventBus = eventBus;
    this.outbox = outbox;
    this.onebot = onebot;
    this.memoryService = memoryService;
    this.biliTool = biliTool;
    this.rssStore = rssStore || null;
    this.askDream = askDream || null;
    this.logger = logger;
    this.planFile = path.join(paths.stateDir, 'daily-plan.json');
    this.todosFile = path.join(paths.stateDir, 'todos.json');
    this.commentCursorFile = path.join(paths.biliDir, 'comment-watch-cursor.json');
    this.timer = null;
    this.lastTripleDay = '';
    this.lastMaintAt = 0;
    this.lastDreamDay = '';
    this.lastProfileDay = '';
    this.pendingDream = false;
    this.pendingProfile = false;
    this.lastCommentWatchAt = 0;
    this.lastRssPollAt = 0;
    this.ticking = false;
    this.lastErrors = {};
  }

  status() {
    return {
      ticking: this.ticking,
      pendingDream: this.pendingDream,
      pendingProfile: this.pendingProfile,
      lastDreamDay: this.lastDreamDay,
      lastProfileDay: this.lastProfileDay,
      lastErrors: { ...this.lastErrors },
    };
  }

  _proactiveAllowed(cfg) {
    return cfg?.proactive?.enabled === true;
  }

  generateDailyPlan({ force = false } = {}) {
    const today = localDayKey();
    const cfg = this.getConfig();
    if (!this._proactiveAllowed(cfg) || cfg.bili?.enabled === false || cfg.bili?.night?.enabled !== true) {
      const disabledPlan = { day: today, slots: [], disabled: true, updatedAt: Date.now() };
      atomicWriteJson(this.planFile, disabledPlan);
      return disabledPlan;
    }
    if (!force && fs.existsSync(this.planFile)) {
      try {
        const cur = JSON.parse(fs.readFileSync(this.planFile, 'utf8'));
        if (cur.day === today && !cur.disabled && Array.isArray(cur.slots)) return cur;
      } catch {}
    }
    const windows = Array.isArray(cfg.bili?.night?.windows) ? cfg.bili.night.windows : [];
    const slots = [];
    let idx = 1;
    for (const w of windows) {
      const s = parseHm(w.start);
      const e = parseHm(w.end);
      const count = Math.max(1, Math.min(6, Number(w.slots) || 1));
      if (s === null || e === null || e <= s) continue;
      const span = e - s;
      for (let i = 0; i < count; i += 1) {
        const atMin = Math.round(s + ((i + 0.5) * span) / count);
        slots.push({
          id: `slot-${idx++}`,
          time: fmtHm(atMin),
          minutes: atMin,
          status: 'pending',
          triggeredAt: 0,
        });
      }
    }
    const plan = { day: today, slots, updatedAt: Date.now() };
    atomicWriteJson(this.planFile, plan);
    return plan;
  }

  start() {
    this.generateDailyPlan();
    this.timer = setInterval(() => {
      this.tick().catch((err) => this.logger?.warn('triggers', 'scheduler.tick.error', { error: err?.message ?? String(err) }));
    }, 30_000);
    if (typeof this.timer.unref === 'function') this.timer.unref();
  }

  stop() {
    clearInterval(this.timer);
    this.timer = null;
  }

  async pollCommentWatch({ fetchDigest } = {}) {
    if (!this.biliTool && !fetchDigest) return { checked: false, newCount: 0 };
    let cursor = { lastId: '' };
    if (fs.existsSync(this.commentCursorFile)) {
      try { cursor = JSON.parse(fs.readFileSync(this.commentCursorFile, 'utf8')) || { lastId: '' }; } catch {}
    }
    const data = fetchDigest
      ? await fetchDigest()
      : await this.biliTool({ action: 'comment_digest' }, { isOwner: true, trusted: true });
    const items = Array.isArray(data?.items) ? data.items : [];
    if (!items.length) return { checked: true, newCount: 0 };

    const latestId = String(items[0]?.id || items[0]?.cursor?.id || '');
    if (!cursor.lastId) {
      atomicWriteJson(this.commentCursorFile, { lastId: latestId, at: Date.now() });
      return { checked: true, initialized: true, newCount: 0 };
    }
    const fresh = [];
    for (const item of items) {
      const id = String(item?.id || '');
      if (id && id === cursor.lastId) break;
      fresh.push(item);
    }
    if (latestId && latestId !== cursor.lastId) {
      atomicWriteJson(this.commentCursorFile, { lastId: latestId, at: Date.now() });
    }
    if (fresh.length) {
      this.eventBus.enqueue({
        sessionKey: 'bili:main',
        conversationKey: 'bili:main',
        category: 'bili',
        audience: 'owner',
        isOwner: true,
        trusted: true,
        eventType: 'bili:comment_reply',
        eventSummary: `B站收到 ${fresh.length} 条新评论回复，首条来自「${fresh[0]?.user?.nickname || '网友'}」：${String(fresh[0]?.item?.source_content || '').slice(0, 100)}。请调用 bili(action="comment_digest") 决定是否回复。`,
        queryText: 'B站评论回复',
      });
    }
    return { checked: true, newCount: fresh.length, latestId };
  }

  async tick(now = Date.now()) {
    if (this.ticking) {
      return { skipped: true, reason: 'tick_in_progress' };
    }
    this.ticking = true;
    try {
      const cfg = this.getConfig();
      await this.outbox.flush({ onebot: this.onebot, getConfig: this.getConfig });

      if (this.eventBus.isStopped()) return { ok: true, stopped: true };

      const d = new Date(now);
      const curMin = d.getHours() * 60 + d.getMinutes();
      const today = localDayKey(now);

      const proactive = this._proactiveAllowed(cfg);

      // B站生物钟槽位（仅显式开启主动任务时运行）
      if (proactive && cfg.bili?.enabled !== false && cfg.bili?.night?.enabled === true && cfg.runMode !== 'minimal') {
        const plan = this.generateDailyPlan();
        let changed = false;
        for (const slot of plan.slots || []) {
          if (slot.status === 'pending' && curMin >= slot.minutes && curMin - slot.minutes <= 15) {
            slot.status = 'triggered';
            slot.triggeredAt = now;
            changed = true;
            this.eventBus.enqueue({
              sessionKey: 'bili:main',
              conversationKey: 'bili:main',
              category: 'bili',
              audience: 'owner',
              isOwner: true,
              trusted: true,
              eventType: 'bili:clock',
              eventSummary: `B站生物钟到点（${slot.time}）：按需调用 bili(action="status") 查看今日进度与 focus/feed，浏览感兴趣的内容并按状态决定是否评论、发动态或写日记。`,
              queryText: 'B站生物钟',
            });
          }
        }
        if (changed) atomicWriteJson(this.planFile, plan);
      }

      // 评论区守望（仅显式开启主动任务时运行）
      const cwInterval = Math.max(60_000, Number(cfg.bili?.commentWatch?.intervalMs) || 300_000);
      if (proactive && cfg.bili?.enabled !== false && (cfg.bili?.commentWatch?.enabled === true || cfg.capabilities?.listenComment === true) && now - this.lastCommentWatchAt >= cwInterval) {
        this.lastCommentWatchAt = now;
        try {
          await this.pollCommentWatch();
          delete this.lastErrors.commentWatch;
        } catch (err) {
          const msg = err?.message ?? String(err);
          this.lastErrors.commentWatch = { at: now, error: msg };
          this.logger?.warn('triggers', 'scheduler.comment_watch.error', { error: msg });
        }
      }

      // RSS 订阅 0 token 定时拉取（仅显式开启主动任务且启用 autoPoll 时运行）
      const rssInterval = Math.max(120_000, Number(cfg.rss?.pollIntervalMs) || 1_800_000);
      if (proactive && this.rssStore && cfg.rss?.enabled !== false && cfg.rss?.autoPoll === true && now - this.lastRssPollAt >= rssInterval) {
        this.lastRssPollAt = now;
        try {
          const res = await this.rssStore.pollAll({ limitPerFeed: 5 });
          delete this.lastErrors.rss;
          if (res.newCount > 0 && cfg.rss?.autoNotify && cfg.ownerQQ) {
            const preview = res.newItems.slice(0, 3).map((x) => `· ${x.title} (${x.link})`).join('\n');
            this.eventBus.enqueue({
              sessionKey: 'owner:private',
              conversationKey: `private:${cfg.ownerQQ}`,
              category: 'other',
              audience: 'owner',
              isOwner: true,
              trusted: true,
              eventType: 'rss:new_items',
              eventSummary: `RSS 订阅有 ${res.newCount} 条新更新，可整理要点通过 qq 分享给主人：\n${preview}`,
              queryText: 'RSS 订阅更新',
            });
          }
        } catch (err) {
          const msg = err?.message ?? String(err);
          this.lastErrors.rss = { at: now, error: msg };
          this.logger?.warn('triggers', 'scheduler.rss.error', { error: msg });
        }
      }

      // 每日三连（仅显式开启主动任务时运行）
      const tripleMin = parseHm(cfg.bili?.triple?.time || '22:30');
      if (proactive && cfg.bili?.enabled !== false && cfg.bili?.triple?.enabled === true && this.lastTripleDay !== today && tripleMin !== null && curMin >= tripleMin && curMin - tripleMin <= 10) {
        try {
          const scoresFile = path.join(this.paths.biliDir, 'scores.json');
          if (fs.existsSync(scoresFile)) {
            const sdata = JSON.parse(fs.readFileSync(scoresFile, 'utf8'));
            const todayScores = (sdata.days?.[today] || []).slice().sort((a, b) => (b.score || 0) - (a.score || 0));
            if (todayScores[0]?.bvid && this.biliTool) {
              await this.biliTool({ action: 'triple', bvid: todayScores[0].bvid, go: true }, { isOwner: true, trusted: true });
            }
          }
          this.lastTripleDay = today;
          delete this.lastErrors.triple;
        } catch (err) {
          const msg = err?.message ?? String(err);
          this.lastErrors.triple = { at: now, error: msg };
          this.logger?.warn('triggers', 'scheduler.triple.error', { error: msg });
        }
      }

      // 待办到点检查
      if (cfg.capabilities?.todo !== false && fs.existsSync(this.todosFile)) {
        try {
          const tdata = JSON.parse(fs.readFileSync(this.todosFile, 'utf8'));
          const items = Array.isArray(tdata?.items) ? tdata.items : [];
          let touched = false;
          for (const item of items) {
            if (item.status === 'pending' && item.dueAt) {
              const dueMs = Date.parse(item.dueAt);
              if (Number.isFinite(dueMs) && dueMs <= now) {
                item.status = 'reminded';
                item.remindedAt = now;
                touched = true;
                this.eventBus.enqueue({
                  sessionKey: 'owner:private',
                  conversationKey: cfg.ownerQQ ? `private:${cfg.ownerQQ}` : '',
                  category: 'qq',
                  audience: 'owner',
                  isOwner: true,
                  trusted: true,
                  eventType: 'todo:due',
                  eventSummary: `待办到点提醒：${item.text}（请通过 qq 或控制台确认并调用 todo(actionMode="done", id="${item.id}")）`,
                  queryText: item.text,
                });
              }
            }
          }
          if (touched) atomicWriteJson(this.todosFile, { items });
          delete this.lastErrors.todos;
        } catch (err) {
          const msg = err?.message ?? String(err);
          this.lastErrors.todos = { at: now, error: msg };
          this.logger?.warn('triggers', 'scheduler.todos.error', { error: msg });
        }
      }

      // 记忆库定期切分与情景维护（每 15 分钟）+ 每日谷期做梦/复核/侧写（内部整理，不主动外发）
      if (cfg.memory?.worker !== false && (now - this.lastMaintAt > 15 * 60_000 || this.pendingDream || this.pendingProfile)) {
        const winCfg = cfg.memory?.window || {};
        const profCfg = cfg.memory?.profile || {};
        const winHour = Number.isFinite(Number(winCfg.hour)) ? Number(winCfg.hour) : 6;
        const winMin = Number.isFinite(Number(winCfg.minute)) ? Number(winCfg.minute) : 35;
        const profHour = Number.isFinite(Number(profCfg.hour)) ? Number(profCfg.hour) : 7;
        const profMin = Number.isFinite(Number(profCfg.minute)) ? Number(profCfg.minute) : 0;
        const modelAllowed = Boolean(this.askDream && cfg.memory?.model !== false);
        const shouldDreamNow = modelAllowed && ((this.lastDreamDay !== today && curMin >= winHour * 60 + winMin) || this.pendingDream);
        const shouldProfileNow = modelAllowed && ((this.lastProfileDay !== today && curMin >= profHour * 60 + profMin) || this.pendingProfile);
        try {
          const maintRes = await this.memoryService.runMaintenance({
            runDreamJob: shouldDreamNow,
            runReviewJob: shouldDreamNow,
            runProfileJob: shouldProfileNow,
            ask: modelAllowed ? this.askDream : null,
            contactsFile: path.join(this.paths.stateDir, 'contacts.json'),
            window: { hour: winHour, minute: winMin, days: Number(winCfg.days) || 3 },
            now,
          });
          this.lastMaintAt = now;
          if (shouldDreamNow) {
            if (maintRes?.dream?.ok === false) {
              this.pendingDream = true;
            } else {
              this.lastDreamDay = today;
              this.pendingDream = false;
            }
          }
          if (shouldProfileNow) {
            if (maintRes?.profile?.ok === false) {
              this.pendingProfile = true;
            } else {
              this.lastProfileDay = today;
              this.pendingProfile = false;
            }
          }
          delete this.lastErrors.memoryMaint;
        } catch (err) {
          const msg = err?.message ?? String(err);
          if (shouldDreamNow) this.pendingDream = true;
          if (shouldProfileNow) this.pendingProfile = true;
          this.lastErrors.memoryMaint = { at: now, error: msg };
          this.logger?.warn('triggers', 'scheduler.memory_maint.error', { error: msg });
        }
      }
      return { ok: true };
    } finally {
      this.ticking = false;
    }
  }
}
