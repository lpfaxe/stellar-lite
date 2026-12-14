import fs from 'node:fs';
import path from 'node:path';
import { AutonomyStore, normalizeAutonomyConfig, inQuietHours } from './store.js';
import { buildAutonomyPrompt, parseAutonomyDecision } from './prompt.js';
import { nowLine, stamp } from '../time-format.js';

function listOf(value) {
  if (Array.isArray(value)) return value.map((v) => String(v || '').trim()).filter(Boolean);
  if (typeof value === 'string') return value.split(/[,，\s]+/).map((v) => v.trim()).filter(Boolean);
  return [];
}

function readContactNames(stateDir) {
  try {
    const file = path.join(stateDir, 'contacts.json');
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    const map = new Map();
    for (const c of Array.isArray(data?.contacts) ? data.contacts : []) {
      const uin = String(c?.uin || '').trim();
      if (uin) map.set(uin, String(c?.name || '').trim());
    }
    return map;
  } catch {
    return new Map();
  }
}

export function collectAutonomyTargets({ cfg = {}, socialStore = null, stateDir = '', now = Date.now(), autonomy = {} } = {}) {
  const ac = normalizeAutonomyConfig(autonomy);
  const ownerQQ = String(cfg.ownerQQ || '').trim();
  const selfUin = String(cfg.snowluma?.targetUin || '').trim();
  const deny = new Set(listOf(cfg.qq?.denyUsers));
  const allowPriv = listOf(cfg.qq?.allowPrivates);
  const allowGroups = listOf(cfg.qq?.allowGroups);
  const contactNames = readContactNames(stateDir);
  const seen = new Set();
  const out = [];

  const pushPrivate = (uin, isOwner = false) => {
    const id = String(uin || '').trim();
    if (!id || id === selfUin || deny.has(id)) return;
    const key = 'private:' + id;
    if (seen.has(key)) return;
    seen.add(key);
    const st = socialStore?.get ? socialStore.get(key) : null;
    const unread = Array.isArray(st?.unread) ? st.unread.length : 0;
    if (unread > 0) return;
    const msgs = Array.isArray(st?.recentMessages) ? st.recentMessages : [];
    const lastMsgAt = Number(msgs[msgs.length - 1]?.at) || 0;
    const lastAt = Math.max(Number(st?.lastIncomingAt) || 0, Number(st?.lastAiReplyAt) || 0, lastMsgAt);
    if (ac.idleMinutes > 0 && lastAt && now - lastAt < ac.idleMinutes * 60_000) return;
    out.push({
      key,
      kind: 'private',
      id,
      isOwner: Boolean(isOwner),
      label: isOwner ? (cfg.ownerName || '主人') : (contactNames.get(id) || ('好友 ' + id)),
      lastAt,
    });
  };

  const pushGroup = (gid) => {
    const id = String(gid || '').trim();
    if (!id || deny.has(id)) return;
    const key = 'group:' + id;
    if (seen.has(key)) return;
    seen.add(key);
    const st = socialStore?.get ? socialStore.get(key) : null;
    const unread = Array.isArray(st?.unread) ? st.unread.length : 0;
    if (unread > 0) return;
    const msgs = Array.isArray(st?.recentMessages) ? st.recentMessages : [];
    const lastMsgAt = Number(msgs[msgs.length - 1]?.at) || 0;
    const lastAt = Math.max(Number(st?.lastIncomingAt) || 0, Number(st?.lastAiReplyAt) || 0, lastMsgAt);
    if (ac.idleMinutes > 0 && lastAt && now - lastAt < ac.idleMinutes * 60_000) return;
    out.push({ key, kind: 'group', id, isOwner: false, label: '群 ' + id, lastAt });
  };

  if (ownerQQ) pushPrivate(ownerQQ, true);
  for (const uin of allowPriv) pushPrivate(uin, uin === ownerQQ);
  for (const gid of allowGroups) pushGroup(gid);

  return out.slice(0, ac.maxTargets);
}

export function buildRecentConversationsSummary({ cfg = {}, socialStore = null, stateDir = '', now = Date.now(), maxItems = 5 } = {}) {
  if (!socialStore) return '';
  const ownerQQ = String(cfg.ownerQQ || '').trim();
  const selfUin = String(cfg.snowluma?.targetUin || '').trim();
  const deny = new Set(listOf(cfg.qq?.denyUsers));
  const allowPriv = listOf(cfg.qq?.allowPrivates);
  const allowGroups = listOf(cfg.qq?.allowGroups);
  const contactNames = readContactNames(stateDir);
  const existingMap = typeof socialStore.all === 'function'
    ? new Map(socialStore.all().map((c) => [c?.key, c]))
    : null;

  const candidates = [];
  const seen = new Set();
  const addCandidate = (key, label) => {
    if (!key || seen.has(key)) return;
    seen.add(key);
    candidates.push({ key, label });
  };

  if (ownerQQ && ownerQQ !== selfUin && !deny.has(ownerQQ)) {
    addCandidate('private:' + ownerQQ, cfg.ownerName || '主人');
  }
  for (const uin of allowPriv) {
    if (!uin || uin === selfUin || deny.has(uin)) continue;
    addCandidate('private:' + uin, uin === ownerQQ ? (cfg.ownerName || '主人') : (contactNames.get(uin) || ('好友 ' + uin)));
  }
  for (const gid of allowGroups) {
    if (!gid || deny.has(gid)) continue;
    addCandidate('group:' + gid, '群 ' + gid);
  }

  const rows = [];
  for (const c of candidates) {
    const st = existingMap ? existingMap.get(c.key) : (typeof socialStore.get === 'function' ? socialStore.get(c.key) : null);
    if (!st) continue;
    const msgs = Array.isArray(st.recentMessages) ? st.recentMessages : [];
    const lastMsg = msgs.length ? msgs[msgs.length - 1] : null;
    const lastAt = Math.max(Number(st.lastIncomingAt) || 0, Number(st.lastAiReplyAt) || 0, Number(lastMsg?.at) || 0);
    if (lastAt <= 0) continue;
    const snippet = String(lastMsg?.plain || lastMsg?.text || '').replace(/\s+/g, ' ').trim().slice(0, 50);
    const who = lastMsg ? (lastMsg.isSelf ? (cfg.selfName || '我') : (lastMsg.sender || c.label)) : '';
    rows.push({ ...c, lastAt, who, snippet });
  }
  rows.sort((a, b) => b.lastAt - a.lastAt);
  return rows.slice(0, Math.max(1, maxItems)).map((r) => (
    `- ${r.label}（${r.key}）：${stamp(r.lastAt, now)}${r.snippet ? `｜${r.who}：「${r.snippet}」` : ''}`
  )).join('\n');
}

export class AutonomyEngine {
  constructor({ paths, getConfig, logger = null, memoryService = null, notesStore = null, socialStore = null, eventBus, llmClient, usageLedger = null, mind = null, now = () => Date.now(), store = null } = {}) {
    this.paths = paths || {};
    this.getConfig = typeof getConfig === 'function' ? getConfig : () => ({});
    this.logger = logger;
    this.memoryService = memoryService;
    this.notesStore = notesStore;
    this.socialStore = socialStore;
    this.eventBus = eventBus;
    this.llmClient = llmClient;
    this.usageLedger = usageLedger;
    this.mind = mind;
    this.now = typeof now === 'function' ? now : () => Date.now();
    this.store = store || new AutonomyStore({ stateDir: this.paths.stateDir || path.join(process.cwd(), 'data', 'state') });
    this.timer = null;
    this.started = false;
    this.running = false;
    this.freeInFlight = false;
    this.lastResult = null;
    this.lastPlan = null;
  }

  start() {
    if (this.started) return;
    this.started = true;
    this.timer = null;
    this._scheduleNext();
  }

  stop() {
    this.started = false;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  _nextTickMinutes(ac) {
    const base = Math.max(1, Number(ac?.tickMinutes) || 15);
    const cap = Math.max(base, Number(ac?.maxIdleTickMinutes) || base);
    const streak = this.store?.idleStreak ? this.store.idleStreak() : 0;
    const factor = Math.pow(2, Math.min(6, Math.max(0, streak)));
    return { minutes: Math.min(cap, base * factor), base, cap, streak };
  }

  _scheduleNext() {
    if (!this.started || this.timer) return;
    const ac = normalizeAutonomyConfig(this.getConfig()?.autonomy);
    const plan = this._nextTickMinutes(ac);
    const jitter = Math.floor(Math.random() * 30_000);
    const ms = Math.max(10_000, plan.minutes * 60_000 + jitter);
    this.lastPlan = { base: plan.base, minutes: plan.minutes, streak: plan.streak, cap: plan.cap, at: this.now() };
    this.timer = setTimeout(async () => {
      this.timer = null;
      try {
        await this.tick();
      } catch (err) {
        this.logger?.warn?.('autonomy', 'tick.failed', { error: err?.message ?? String(err) });
      }
      this._scheduleNext();
    }, ms);
    if (typeof this.timer.unref === 'function') this.timer.unref();
  }

  // 真实动作或新消息：立刻回到基础节奏，并把空转计数清零。
  resetIdle({ reason = 'activity' } = {}) {
    try {
      this.store.noteFreeResult({ acted: true, now: this.now() });
    } catch {}
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.started) this._scheduleNext();
    this.logger?.info?.('autonomy', 'idle.reset', { reason, plan: this.lastPlan });
  }

  // 空白回合结束后的反馈：用了工具就算有产出（回到基础节奏），否则算空转一次（退避加倍）。
  // 无论哪种结果都立刻按新的 streak 重排下一次，保证退避/回落在本轮就生效，而不是下一轮才开始。
  noteFreeOutcome({ acted = false } = {}) {
    const res = this.store.noteFreeResult({ acted: Boolean(acted), now: this.now() });
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    const plan = this._nextTickMinutes(normalizeAutonomyConfig(this.getConfig()?.autonomy));
    if (this.started) this._scheduleNext();
    this.logger?.info?.('autonomy', 'free.outcome', { acted: Boolean(acted), idleStreak: res.idleStreak, nextMinutes: plan.minutes });
    return { ...res, nextMinutes: plan.minutes };
  }

  _buildTask(target, decision) {
    const sessionKey = target.kind === 'private'
      ? (target.isOwner ? 'owner:private' : 'qq:' + target.key)
      : 'qq:' + target.key;
    const summary = [
      '【自主时间】' + (decision.thought || ''),
      '你想主动找 ' + (target.label || target.id) + '（' + target.key + '）。',
      '心里想说的核心：' + (decision.seed || ''),
      '这不是回复；如果现在不想说，可以不用发，不要硬找话题。',
    ].join('\n');
    return {
      sessionKey,
      conversationKey: target.key,
      category: 'qq',
      audience: target.isOwner ? 'owner' : 'group',
      // 自主联系也是自主回合：即使目标是主人，也不能继承主人的执行权限或 force。
      autonomySelf: true,
      isOwner: false,
      trusted: false,
      executionSource: 'autonomy',
      peerId: target.id,
      // 只有主动发给主人的私聊属于主人聊天；自主分析/空白时间仍是受限的 other 花费。
      ownerChat: target.kind === 'private' && Boolean(target.isOwner),
      eventType: 'autonomy',
      eventSummary: summary,
      queryText: decision.seed || decision.thought || '',
      maxRounds: 5,
      toolsEnabled: true,
    };
  }

  async tick({ force = false, dryRun = null } = {}) {
    if (this.running) return { ok: false, reason: 'busy' };
    this.running = true;
    try {
      const cfg = this.getConfig() || {};
      const ac = normalizeAutonomyConfig(cfg.autonomy);
      if (!ac.enabled && !force) return { ok: false, reason: 'disabled' };
      if (this.eventBus?.isStopped?.()) return { ok: false, reason: 'stopped' };
      const now = this.now();
      if (!force && inQuietHours(now, ac.quietHours)) {
        this.lastResult = { ok: false, reason: 'quiet_hours', at: now };
        return this.lastResult;
      }
      if (ac.mode === 'free') {
        return await this._tickFree({ cfg, ac, now, dryRun: dryRun === null ? ac.dryRun : dryRun === true });
      }
      const status = this.store.status(now);
      if (status.total >= ac.maxTotalPerDay) {
        this.lastResult = { ok: false, reason: 'total_daily_cap', at: now, total: status.total };
        return this.lastResult;
      }
      if (ac.minGapMinutes > 0 && status.lastEnqueuedAt && now - status.lastEnqueuedAt < ac.minGapMinutes * 60_000) {
        this.lastResult = { ok: false, reason: 'cooldown', at: now, lastEnqueuedAt: status.lastEnqueuedAt };
        return this.lastResult;
      }
      const targets = collectAutonomyTargets({ cfg, socialStore: this.socialStore, stateDir: this.paths.stateDir || '', now, autonomy: ac });
      if (!targets.length) {
        this.lastResult = { ok: false, reason: 'no_targets', at: now };
        return this.lastResult;
      }
      const memories = this.memoryService?.buildLightIndex
        ? this.memoryService.buildLightIndex({
            conversationKey: '',
            queryText: '我最近在想什么，有什么值得跟人说的',
            audience: 'owner',
            maxChars: 1200,
            sessionKey: 'autonomy:tick',
            selfId: cfg.snowluma?.targetUin || '',
          })
        : '';
      if (this.usageLedger?.checkBudget) {
        const budget = this.usageLedger.checkBudget('other');
        if (!budget.allowed) {
          this.lastResult = { ok: false, reason: 'budget', error: budget.reason, at: now };
          return this.lastResult;
        }
      }
      const mindText = this.mind?.snapshotForPrompt ? this.mind.snapshotForPrompt({ maxChars: 600 }) : '';
      const { system, user } = buildAutonomyPrompt({
        nowText: nowLine(now),
        selfName: cfg.selfName || 'Cetus',
        ownerName: cfg.ownerName || '主人',
        memories,
        targets,
        recentActions: status.history || [],
        mind: mindText,
      });
      let resp;
      try {
        resp = await this.llmClient.chat({
          messages: [
            { role: 'system', content: system },
            { role: 'user', content: user },
          ],
          temperature: 0.8,
          maxTokens: 700,
        });
      } catch (err) {
        this.lastResult = { ok: false, reason: 'llm_error', error: err?.message ?? String(err), at: now };
        this.logger?.warn?.('autonomy', 'llm.failed', { error: this.lastResult.error });
        return this.lastResult;
      }
      if (this.usageLedger?.record && resp?.usage) {
        try {
          this.usageLedger.record({
            sessionKey: 'autonomy:tick',
            category: 'other',
            model: resp.model || cfg.model?.model || 'unknown',
            usage: resp.usage,
          });
        } catch {}
      }
      const decision = parseAutonomyDecision(resp?.message?.content || '');
      if (!decision) {
        this.lastResult = { ok: false, reason: 'invalid_decision', at: now };
        this.store.record({ status: 'invalid_decision', reason: '模型输出不是可解析的 JSON', now });
        return this.lastResult;
      }
      if (!decision.should_act) {
        this.lastResult = { ok: true, action: 'no_action', thought: decision.thought, at: now };
        this.store.record({ thought: decision.thought, status: 'no_action', reason: '模型判断此刻不行动', now });
        return this.lastResult;
      }
      const target = targets.find((t) => t.key === decision.target_key);
      if (!target) {
        this.lastResult = { ok: false, reason: 'target_not_allowed', targetKey: decision.target_key, at: now };
        this.store.record({ targetKey: decision.target_key, thought: decision.thought, status: 'target_not_allowed', reason: '目标不在允许列表', now });
        return this.lastResult;
      }
      if (decision.confidence < ac.minConfidence) {
        this.lastResult = { ok: false, reason: 'low_confidence', confidence: decision.confidence, at: now };
        this.store.record({ targetKey: target.key, thought: decision.thought, status: 'low_confidence', reason: '置信度低于阈值', now });
        return this.lastResult;
      }
      const can = this.store.canInitiate(target.key, {
        maxPerPersonPerDay: ac.maxPerPersonPerDay,
        maxTotalPerDay: ac.maxTotalPerDay,
        now,
      });
      if (!can.allowed) {
        this.lastResult = { ok: false, reason: can.reason, targetKey: target.key, at: now };
        this.store.record({ targetKey: target.key, thought: decision.thought, status: 'rate_limited', reason: can.reason, now });
        return this.lastResult;
      }
      const useDryRun = dryRun === null ? ac.dryRun : dryRun === true;
      if (useDryRun) {
        const entry = this.store.record({
          targetKey: target.key,
          thought: decision.thought,
          intent: decision.intent,
          seed: decision.seed,
          confidence: decision.confidence,
          urgency: decision.urgency,
          status: 'dry_run',
          reason: 'dry-run',
          now,
        });
        this.lastResult = { ok: true, action: 'dry_run', target, decision, entry, at: now };
        this.mind?.noteAction?.({ targetKey: target.key, thought: decision.thought, intent: decision.intent, seed: decision.seed });
        this.logger?.info?.('autonomy', 'dry_run', { target: target.key, thought: decision.thought });
        return this.lastResult;
      }
      const task = this._buildTask(target, decision);
      this.store.record({
        targetKey: target.key,
        thought: decision.thought,
        intent: decision.intent,
        seed: decision.seed,
        confidence: decision.confidence,
        urgency: decision.urgency,
        status: 'enqueued',
        reason: 'queued',
        count: true,
        now,
      });
      try {
        Promise.resolve(this.eventBus.enqueue(task)).catch((err) => {
          this.logger?.warn?.('autonomy', 'enqueue.failed', { target: target.key, error: err?.message ?? String(err) });
        });
      } catch (err) {
        this.logger?.warn?.('autonomy', 'enqueue.failed', { target: target.key, error: err?.message ?? String(err) });
      }
      this.lastResult = { ok: true, action: 'enqueued', target, decision, task, at: now };
      this.mind?.noteAction?.({ targetKey: target.key, thought: decision.thought, intent: decision.intent, seed: decision.seed });
      this.logger?.info?.('autonomy', 'enqueued', { target: target.key, thought: decision.thought });
      return this.lastResult;
    } finally {
      this.running = false;
    }
  }

  async _tickFree({ cfg, ac, now, dryRun = true } = {}) {
    if (this.usageLedger?.checkBudget) {
      const budget = this.usageLedger.checkBudget('other');
      if (!budget.allowed) {
        this.lastResult = { ok: false, reason: 'budget', error: budget.reason, at: now };
        return this.lastResult;
      }
    }
    if (dryRun) {
      const entry = this.store.record({ targetKey: 'autonomy:free', status: 'free_dry_run', reason: 'dry-run', now });
      this.lastResult = { ok: true, action: 'dry_run', mode: 'free', entry, at: now };
      return this.lastResult;
    }
    // 慢模型/慢工具期间不能每个 tick 再堆一整个空白回合；只有上一轮真正结束后才允许再排。
    if (this.freeInFlight || this.eventBus?.hasSessionWork?.('autonomy:free')) {
      this.lastResult = { ok: false, reason: 'free_in_flight', at: now };
      return this.lastResult;
    }
    const maxMindChars = Math.max(100, Number(cfg?.mind?.promptMaxChars) || 600);
    const mindText = this.mind?.snapshotForPrompt
      ? this.mind.snapshotForPrompt({ maxChars: maxMindChars, includePrivate: true })
      : '';
    let recentNotes = [];
    try {
      const listed = this.notesStore?.list ? this.notesStore.list({ limit: 5 }) : null;
      recentNotes = (Array.isArray(listed?.notes) ? listed.notes : []).map((n) => String(n?.title || '').trim()).filter(Boolean).slice(0, 5);
    } catch {}
    const recentChats = buildRecentConversationsSummary({
      cfg,
      socialStore: this.socialStore,
      stateDir: this.paths.stateDir || '',
      now,
    });
    const task = {
      sessionKey: 'autonomy:free',
      conversationKey: '',
      category: 'other',
      audience: 'owner',
      isOwner: false,
      trusted: false,
      autonomySelf: true,
      executionSource: 'autonomy',
      peerId: '',
      eventType: 'autonomy:free',
      eventSummary: [
        '【空白时间】现在没有新消息，也没有任务，这段时间完全是你自己的。',
        mindText ? ('【你此刻的状态】\n' + mindText) : '',
        recentChats ? ('【近期对话动态（注意最近互动时间，别误以为很久没聊）】\n' + recentChats) : '',
        recentNotes.length ? ('【你最近的笔记】' + recentNotes.join('｜')) : '',
        '你可以顺着自己最近在琢磨的事、未完的小念头或笔记接着往下看（记忆、笔记、搜索、B站、好友空间与「好友爱看」public_feeds 都在工具里，随你心意用）；没有想做的也可以什么都不做。',
        '如果平时刷 B站、逛空间或查资料时，真碰到让你觉得「要是我也能这样就好了」的新玩法或小功能，可以先随手记进笔记；真的很想试时，也可以像聊天一样顺口发给主人提一嘴（没戳中就别提，别硬凑）。',
        '空间/动态写操作传 go: true，别刷屏、别重复；这段时间不必找人说话——没人回你也算完成。',
      ].filter(Boolean).join('\n'),
      queryText: '空白时间',
      maxRounds: 8,
      toolsEnabled: true,
      inboxIds: [],
    };
    this.store.record({ targetKey: 'autonomy:free', status: 'free_turn', reason: 'queued', now });
    this.freeInFlight = true;
    try {
      Promise.resolve(this.eventBus.enqueue(task)).then(
        () => { this.freeInFlight = false; },
        (err) => {
          this.freeInFlight = false;
          this.logger?.warn?.('autonomy', 'free.enqueue.failed', { error: err?.message ?? String(err) });
          try { this.noteFreeOutcome({ acted: false }); } catch {}
        },
      );
    } catch (err) {
      this.freeInFlight = false;
      this.logger?.warn?.('autonomy', 'free.enqueue.failed', { error: err?.message ?? String(err) });
      try { this.noteFreeOutcome({ acted: false }); } catch {}
    }
    this.lastResult = { ok: true, action: 'free_turn', mode: 'free', task, at: now };
    this.logger?.info?.('autonomy', 'free_turn', { at: now });
    return this.lastResult;
  }

  async runNow({ dryRun = true } = {}) {
    return this.tick({ force: true, dryRun: dryRun !== false });
  }

  status() {
    return {
      config: normalizeAutonomyConfig(this.getConfig()?.autonomy),
      running: Boolean(this.timer),
      lastPlan: this.lastPlan || null,
      lastResult: this.lastResult,
      store: this.store.status(),
      mind: this.mind?.status?.() || null,
    };
  }
}
