import fs from 'node:fs';
import path from 'node:path';
import { AutonomyStore, normalizeAutonomyConfig, inQuietHours } from './store.js';
import { buildAutonomyPrompt, parseAutonomyDecision } from './prompt.js';
import { nowLine, stamp } from '../time-format.js';
import { randomUUID } from 'node:crypto';
import { ActivityTelemetry } from './activity-telemetry.js';
import { topicCooldownState } from './activity-quality.js';
import { computeSocialNeed } from '../life/social-need.js';
import { computeNoReplyState } from '../initiative/no-reply.js';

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
  constructor({ paths, getConfig, logger = null, memoryService = null, notesStore = null, socialStore = null, eventBus, llmClient, usageLedger = null, budget = null, mind = null, life = null, journal = null, initiativeStore = null, leaseTtlMs = 30 * 60_000, now = () => Date.now(), store = null } = {}) {
    this.paths = paths || {};
    this.getConfig = typeof getConfig === 'function' ? getConfig : () => ({});
    this.logger = logger;
    this.memoryService = memoryService;
    this.notesStore = notesStore;
    this.socialStore = socialStore;
    this.eventBus = eventBus;
    this.llmClient = llmClient;
    this.usageLedger = usageLedger;
    this.budget = budget;
    this.generation = 0;
    this._activeRunId = '';
    this._budgetSettlements = Promise.resolve();
    this.mind = mind;
    this.life = life;
    this.journal = journal;
    this.initiativeStore = initiativeStore;
    this.leaseTtlMs = Math.max(60_000, Number(leaseTtlMs) || 30 * 60_000);
    this.now = typeof now === 'function' ? now : () => Date.now();
    this.store = store || new AutonomyStore({ stateDir: this.paths.stateDir || path.join(process.cwd(), 'data', 'state') });
    this.activityTelemetry = new ActivityTelemetry({ stateDir: this.paths.stateDir || path.join(process.cwd(), 'data', 'state'), role: this._roleId(this.getConfig()), now: () => this.now(), life: this.life });
    this._instrumentLifeActivity();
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
    this.generation += 1;
    this.timer = null;
    this._scheduleNext();
  }

  stop() {
    this.started = false;
    this.generation += 1;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  _roleId(cfg = this.getConfig() || {}) { return String(cfg?.characterId || cfg?.role || 'default'); }
  _instrumentLifeActivity() {
    const life = this.life; if (!life || typeof life.noteTurn !== 'function' || life.__activityTelemetryHook) return;
    const original = life.noteTurn; const owner = this;
    try { Object.defineProperty(life, '__activityTelemetryHook', { value: true, enumerable: false, configurable: true }); } catch { return; }
    life.noteTurn = function (info = {}) { const result = original.call(this, info); try { if (owner._isAutonomyActivity(info)) owner.activityTelemetry.recordTurn(info, result, { at: owner.now() }); } catch (err) { owner.logger?.warn?.('autonomy', 'activity.observe_failed', { error: String(err?.message || err).slice(0, 160) }); } return result; };
  }
  _isAutonomyActivity(info) { return Boolean(info) && !info.workRunId && (info.autonomySelf === true || info.eventType === 'autonomy:free' || String(info.sessionKey || '') === 'autonomy:free'); }
  _recordActivitySkip(reason, { at = this.now() } = {}) { if (!['quiet_hours', 'budget', 'total_daily_cap'].includes(reason)) return null; try { return this.activityTelemetry?.recordSkip(reason, { at }); } catch (err) { this.logger?.warn?.('autonomy', 'activity.skip_count_failed', { error: String(err?.message || err).slice(0, 160) }); return null; } }
  _cooldownLimits(cfg = this.getConfig() || {}) { let limits = null; try { limits = this.life?.limits?.() || null; } catch {} const lc = cfg?.life || {}; return { backoffMs: Math.max(60000, Number(limits?.backoffMs) || Math.max(1, Number(lc.projectBackoffMinutes) || 30) * 60000), recoveryMs: Math.max(60000, Number(limits?.recoveryMs) || Math.max(1, Number(lc.projectRecoveryMinutes) || 1440) * 60000) }; }
  _latestVerifiedUpdateAt(interest, afterAt) { let latest = 0; for (const u of Array.isArray(interest?.updates) ? interest.updates : []) if (u && u.verified === true && Number(u.at) > Number(afterAt || 0)) latest = Math.max(latest, Number(u.at) || 0); return latest; }
  _topicHistory(d, projectId, until) { return (Array.isArray(d?.turnMarks) ? d.turnMarks : []).filter(m => m && m.projectId === projectId && Number(m.at) <= Number(until || Infinity)).map(m => ({ at: Number(m.at) || 0, outcome: m.outcome, progress: m.progress === true, decision: m.decision === true, topicKey: projectId })); }
  _applyTopicCooldownAfterOutcome({ turnId = '', now = this.now() } = {}) {
    const d = this.life?.data; if (!d || !Array.isArray(d.interests) || typeof this.life?.mutate !== 'function') return null;
    const mark = (Array.isArray(d.turnMarks) ? d.turnMarks : []).slice().reverse().find(m => m && m.turnId === turnId); if (!mark?.projectId) return null;
    const pid = String(mark.projectId); const interest = d.interests.find(i => i && i.id === pid); if (!interest) return null;
    const lastAt = Number(mark.at) || Number(now) || Date.now(); const history = this._topicHistory(d, pid, lastAt); const limits = this._cooldownLimits();
    const newMaterialAt = this._latestVerifiedUpdateAt(interest, Number(interest.lastAttemptAt) || lastAt);
    const policy = topicCooldownState(history, { now: lastAt, topicKey: pid, backoffMs: limits.backoffMs, recoveryMs: limits.recoveryMs, existingNextEligibleAt: Number(interest.nextEligibleAt) || 0, newMaterialAt });
    if (policy?.cooling && policy.nextEligibleAt > (Number(interest.nextEligibleAt) || 0)) { const until = Number(policy.nextEligibleAt) || 0; try { this.life.mutate(dd => { const r = dd.interests?.find(i => i && i.id === pid); if (r && (Number(r.nextEligibleAt) || 0) < until) r.nextEligibleAt = until; }); interest.nextEligibleAt = Math.max(Number(interest.nextEligibleAt) || 0, until); } catch (err) { this.logger?.warn?.('autonomy', 'activity.cooldown_persist_failed', { error: String(err?.message || err).slice(0, 160) }); } }
    return policy;
  }
  _reconcileTopicCooldowns(now = this.now()) {
    const d = this.life?.data; if (!d || !Array.isArray(d.interests) || typeof this.life?.mutate !== 'function') return 0; const limits = this._cooldownLimits(); const wake = [];
    for (const interest of d.interests) { if (!interest?.id) continue; const existing = Number(interest.nextEligibleAt) || 0; const marks = (Array.isArray(d.turnMarks) ? d.turnMarks : []).filter(m => m && m.projectId === interest.id && Number(m.at) <= now); const lastMarkAt = marks.reduce((n, m) => Math.max(n, Number(m.at) || 0), 0); if (!lastMarkAt) continue; const newMaterialAt = this._latestVerifiedUpdateAt(interest, Number(interest.lastAttemptAt) || lastMarkAt); if (!newMaterialAt) continue; const policy = topicCooldownState(this._topicHistory(d, interest.id, now), { now, topicKey: String(interest.id), backoffMs: limits.backoffMs, recoveryMs: limits.recoveryMs, existingNextEligibleAt: existing, newMaterialAt }); if (policy?.state === 'new_material_wake' && (existing > now || interest.status === 'paused' || Number(interest.noProgress) >= 2)) wake.push(String(interest.id)); }
    if (!wake.length) return 0; const ids = new Set(wake); try { this.life.mutate(dd => { for (const r of Array.isArray(dd.interests) ? dd.interests : []) { if (!r || !ids.has(String(r.id))) continue; const wasPaused = r.status === 'paused' && r.blockedReason === 'no_progress'; r.nextEligibleAt = 0; r.blockedReason = ''; r.noProgress = 0; if (wasPaused) r.status = 'active'; r.updatedAt = now; } }); return wake.length; } catch (err) { this.logger?.warn?.('autonomy', 'activity.cooldown_wake_failed', { error: String(err?.message || err).slice(0, 160) }); return 0; }
  }
  whenBudgetSettled() { return this._budgetSettlements.catch(() => {}); }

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
    const generation = this.generation;
    this.timer = setTimeout(async () => {
      this.timer = null;
      if (!this.started || generation !== this.generation) return;
      try {
        await this.tick();
      } catch (err) {
        this.logger?.warn?.('autonomy', 'tick.failed', { error: err?.message ?? String(err) });
      }
      if (this.started && generation === this.generation) this._scheduleNext();
    }, ms);
    if (typeof this.timer.unref === 'function') this.timer.unref();
  }

  // 真实动作或新消息：立刻回到基础节奏，并把空转计数清零。
  resetIdle({ reason = 'activity' } = {}) {
    try {
      this.store.noteFreeResult({ acted: true, now: this.now(), clearPending: false });
    } catch {}
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.started) this._scheduleNext();
    this.logger?.info?.('autonomy', 'idle.reset', { reason, plan: this.lastPlan });
  }

  _settleFreeBudget(turnId, { status = 'settled', requests = 0, costCny = 0, errorCode = '', upstreamOk = null } = {}) {
    if (!this.budget || !turnId) return;
    const roleId = this._roleId(this.getConfig() || {});
    this._budgetSettlements = this._budgetSettlements
      .then(() => this.budget.settle({ roleId, runId: turnId, status, requests: Math.max(0, Number(requests) || 0), costCny: Math.max(0, Number(costCny) || 0), now: this.now(), errorCode: String(errorCode || '').slice(0, 80), upstreamOk }))
      .catch((err) => { this.logger?.warn?.('autonomy', 'budget.settle_failed', { error: err?.message || String(err) }); });
  }

  // 空白回合结束后的反馈：用了工具就算有产出（回到基础节奏），否则算空转一次（退避加倍）。
  // 无论哪种结果都立刻按新的 streak 重排下一次，保证退避/回落在本轮就生效，而不是下一轮才开始。
  noteFreeOutcome({ acted = false, turnId = '', outcomeInfo = {}, lifeProgress = false, outcome = '' } = {}) {
    const now = this.now();    const infoGen = Number(outcomeInfo?.runtimeGeneration) || 0;
    const isStaleGen = Boolean(infoGen && infoGen !== this.generation);
    if (turnId && this.budget) {
      const noUsage = !(Number(outcomeInfo?.modelCalls) > 0) && !(Number(outcomeInfo?.costCny) > 0);
      let status = outcome === 'unknown' ? 'unknown' : (outcome === 'failed' ? 'failed' : 'settled');
      if (outcomeInfo?.reason === 'enqueue_failed' && noUsage) status = 'released';
      const upstreamOk = (isStaleGen || outcomeInfo?.reason === 'lease_expired') ? null : (status === 'failed' ? false : (status === 'settled' ? true : null));
      this._settleFreeBudget(turnId, { status, requests: Number(outcomeInfo?.modelCalls) || 0, costCny: Number(outcomeInfo?.costCny) || 0, errorCode: outcomeInfo?.reason || '', upstreamOk });
    }
    if (isStaleGen) return { duplicate: true, ignored: true, reason: 'stale_generation', idleStreak: this.store.idleStreak?.() || 0 };
    // 旧调用（无代次）仍按既有语义结算。

    // 无 turnId 的旧调用仍需保持原语义；带 turnId 时必须先核对当前租约和摘要，保证只结算一次。
    if (turnId) {
      const pending = typeof this.store.pendingFree === 'function' ? this.store.pendingFree() : null;
      const settled = this.journal?.get?.(turnId);
      if ((!pending || pending.turnId !== turnId) && (!settled || !settled.outcome)) {
        return { duplicate: true, ignored: true, reason: 'not_current_turn', idleStreak: this.store.idleStreak() };
      }
      if (settled?.outcome) return { duplicate: true, idleStreak: this.store.idleStreak(), nextFreeAt: this.store.nextFreeAt?.() || 0 };
    }
    const progress = Boolean(lifeProgress);
    const productiveDecision=Boolean(outcomeInfo?.decision) && !['failed','unknown'].includes(outcome);
    const didAct = Boolean(acted || progress || productiveDecision);
    const res = this.store.noteFreeResult({ acted: didAct, now, turnId });
    if (res.duplicate) return res;
    const plan0 = this._nextTickMinutes(normalizeAutonomyConfig(this.getConfig()?.autonomy));
    const nextFreeAt = now + Math.max(1, plan0.minutes) * 60_000;
    this.store.setNextFreeAt?.(nextFreeAt);
    if (turnId && this.journal) {
      try {
        const outcomeWord = (progress || productiveDecision) && outcome !== 'failed' && outcome !== 'unknown' ? (progress ? 'progress' : 'decision') : (['progress', 'acted', 'decision', 'no_action', 'failed', 'unknown'].includes(outcome) ? outcome : (didAct ? 'acted' : 'no_action'));
        this.journal.append({ role: this.getConfig()?.characterId || this.getConfig()?.role || '', turnId, mode: this.getConfig()?.autonomy?.mode || 'free', trigger: 'settle', decision: 'dispatched', outcome: outcomeWord, reason: String(outcomeInfo?.reason || ''), modelCalls: outcomeInfo?.modelCalls, costCny: outcomeInfo?.costCny, durationMs: outcomeInfo?.durationMs, evidenceRefs: outcomeInfo?.evidenceRefs || [] });
      } catch (err) { this.logger?.warn?.('autonomy', 'journal.settle_failed', { error: err?.message ?? String(err) }); }
    }
    try { if (turnId) this._applyTopicCooldownAfterOutcome({ turnId, now }); } catch (err) { this.logger?.warn?.('autonomy', 'activity.cooldown_decision_failed', { error: String(err?.message || err).slice(0, 160) }); }
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    const plan = this._nextTickMinutes(normalizeAutonomyConfig(this.getConfig()?.autonomy));
    if (this.started) this._scheduleNext();
    this.logger?.info?.('autonomy', 'free.outcome', { acted: didAct, idleStreak: res.idleStreak, nextMinutes: plan.minutes });
    return { ...res, nextMinutes: plan.minutes, nextFreeAt };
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

  async tick(opts = {}) {
    const generation = this.generation;
    this._rawGeneration = generation;
    const cfg = this.getConfig() || {};
    const ac = normalizeAutonomyConfig(cfg.autonomy);
    if (!ac.enabled || ac.mode === 'free' || !this.budget) return this._tickRaw(opts);
    const roleId = this._roleId(cfg);
    const now = this.now();
    const runId = 'legacy:' + now.toString(36) + '-' + randomUUID().slice(0, 8);
    const reserved = await this.budget.reserve({ roleId, kind: 'legacy', runId, now, meta: { trigger: 'legacy_main_loop', roleId } });
    if (!reserved?.ok) {
      this.lastResult = { ok: false, reason: reserved?.reason || 'budget_wait', error: reserved?.detail || '', until: reserved?.until || null, at: now };
      return this.lastResult;
    }
    if (generation !== this.generation) {
      await this.budget.settle({ roleId, runId, status: 'released', requests: 0, costCny: 0, now: this.now() });
      return { ok: false, reason: 'stale_generation', at: now };
    }
    this._activeRunId = runId;
    let out = null; let finalStatus = 'failed';
    try {
      out = await this._tickRaw(opts);
      finalStatus = out?.ok ? 'settled' : 'failed';
      return out;
    } catch (err) { finalStatus = 'unknown'; throw err; }
    finally {
      if (this._activeRunId === runId) this._activeRunId = '';
      try { await this.budget.settle({ roleId, runId, status: finalStatus, requests: Math.max(0, Number(out?.modelCalls) || 0), costCny: Math.max(0, Number(out?.costCny) || 0), now: this.now(), errorCode: String(out?.reason || (finalStatus === 'unknown' ? 'worker_exception' : '')) }); } catch {}
    }
  }

  async _tickRaw({ force = false, dryRun = null } = {}) {
    if (this.running) return { ok: false, reason: 'busy' };
    this.running = true;
    try {
      const cfg = this.getConfig() || {};
      const ac = normalizeAutonomyConfig(cfg.autonomy);
      if (!ac.enabled) { this.lastResult = { ok: false, reason: 'disabled', at: this.now() }; return this.lastResult; }
      if (this.eventBus?.isStopped?.()) return { ok: false, reason: 'stopped' };
      const now = this.now();
      if (ac.mode === 'free' && cfg.coordinator?.enabled) { this.lastResult = { ok: false, reason: 'legacy_autonomy_enabled', at: now }; return this.lastResult; }
      if (!force && inQuietHours(now, ac.quietHours)) {
        if (ac.mode === 'free') this._recordActivitySkip('quiet_hours', { at: now });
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
      let usageRec = null;
      if (this.usageLedger?.record && resp?.usage) {
        try {
          usageRec = this.usageLedger.record({
            sessionKey: 'autonomy:tick',
            category: 'other',
            model: resp.model || cfg.model?.model || 'unknown',
            usage: resp.usage,
          });
        } catch {}
      }
      if (this._activeRunId && this.budget) {
        try { await this.budget.recordRequest({ roleId: this._roleId(cfg), runId: this._activeRunId, requests: Math.max(1, Number(resp?.attempts) || 1), costCny: Math.max(0, Number(usageRec?.costCny) || 0), model: resp?.model || cfg.model?.model || 'unknown', at: now }); } catch {}
      }
      if (this._rawGeneration !== this.generation) return { ok: false, reason: 'stale_generation', at: now };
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

  // A 批次：协调器空闲信号与旧自主定时器共用的门禁/派发。shadow 只做本地判断，不调模型、不入队、不记日限。
  _freeGate({ cfg = {}, ac, now = this.now(), trigger = 'timer', force = false, shared = false } = {}) {
    const fail = (reason, extra = {}) => { if (['quiet_hours', 'budget', 'total_daily_cap'].includes(reason)) this._recordActivitySkip(reason, { at: now }); return { ok: false, reason, at: now, ...extra }; };
    let exploreMode = 'off';
    if (shared) {
      const co = cfg.coordinator || {};
      if (!co.enabled) return fail('coordinator_disabled');
      if (ac.enabled) return fail('legacy_autonomy_enabled');
      exploreMode = ['off', 'shadow', 'on'].includes(co.exploreWhenIdle) ? co.exploreWhenIdle : 'off';
      if (exploreMode === 'off') return fail('explore_disabled');
      if (this.eventBus?.isStopped?.()) return fail('stopped');
      if (inQuietHours(now, ac.quietHours)) return fail('quiet_hours');
    }
    if (this.journal) {
      const pending = this.store.pendingFree?.();
      if (pending?.turnId) {
        const startedAt = Number(pending.at) || 0;
        if (now - startedAt > this.leaseTtlMs) {
          const settled=this.noteFreeOutcome({ acted: false, turnId: pending.turnId, outcome: 'unknown', outcomeInfo: { reason: 'lease_expired' }, lifeProgress: false });
          if (!settled?.duplicate && pending.projectId && typeof this.life?.noteMiss==='function') { try { this.life.noteMiss({ projectId: pending.projectId, turnId: pending.turnId, outcome: 'unknown' }); } catch (err) { this.logger?.warn?.('autonomy', 'project.unknown.failed', { error: err?.message || String(err) }); } }
          if (this._freeTurnId === pending.turnId) this.freeInFlight = false;
          this.logger?.warn?.('autonomy', 'free.lease_expired', { turnId: pending.turnId });
          return fail('lease_expired', { turnId: pending.turnId, nextEligibleAt: this.store.nextFreeAt?.() || 0 });
        }
        return fail('free_in_flight', { nextEligibleAt: Number(this.store.nextFreeAt?.()) || 0 });
      }
      if (this.freeInFlight || this.eventBus?.hasSessionWork?.('autonomy:free')) return fail('free_in_flight');
      const busState = this.eventBus?.status?.();
      if (busState && ((Array.isArray(busState.activeSessions) && busState.activeSessions.length > 0) || Number(busState.pendingCount) > 0)) return fail('busy');
    }
    if (this.usageLedger?.checkBudget) {
      const budget = this.usageLedger.checkBudget('other');
      if (!budget.allowed) return fail('budget', { error: budget.reason });
    }
    const status = this.store.status(now);
    if (status.total >= ac.maxTotalPerDay) return fail('total_daily_cap', { total: status.total });
    const nextAt = Number(this.store.nextFreeAt?.()) || 0;
    if (!force && nextAt > now) return fail('cooldown', { nextEligibleAt: nextAt });
    if (shared) {
      this._reconcileTopicCooldowns(now);
      const candidate = this.life?.freeCandidate ? this.life.freeCandidate({ now }) : null;
      if (!candidate || candidate.available === false) return fail(candidate?.reason || 'no_candidate', { nextEligibleAt: Number(candidate?.nextEligibleAt) || 0, candidate: candidate || null });
      return { ok: true, exploreMode, candidate, at: now, trigger };
    }
    return { ok: true, exploreMode, candidate: null, at: now, trigger };
  }

  _buildFreeTask({ cfg = {}, now, turnId = '', candidate = null } = {}) {
    const maxMindChars = Math.max(100, Number(cfg?.mind?.promptMaxChars) || 600);
    const mindText = this.mind?.snapshotForPrompt
      ? this.mind.snapshotForPrompt({ maxChars: maxMindChars, includePrivate: true })
      : '';
    let recentNotes = [];
    try {
      const listed = this.notesStore?.list ? this.notesStore.list({ limit: 5 }) : null;
      recentNotes = (Array.isArray(listed?.notes) ? listed.notes : []).map((n) => String(n?.title || '').trim()).filter(Boolean).slice(0, 5);
    } catch {}
    const recentChats = buildRecentConversationsSummary({ cfg, socialStore: this.socialStore, stateDir: this.paths.stateDir || '', now });
    const project=candidate?.projectId?this.life?.data?.interests?.find(p=>p.id===candidate.projectId):null;
    const focus = candidate?.seedId&&!candidate?.projectId
      ? ('【可探索的问题】'+candidate.title+'。'+candidate.question+' 第一步：'+candidate.nextStep+
        ' 若决定尝试，先用 life(action="interest",title="'+candidate.title+'",question=问题,nextStep=下一步) 建项，题目保持原样。')
      : candidate?.projectId
      ? ('【自己的项目】' + (candidate.title || candidate.projectId) + (candidate.next ? ('：' + candidate.next) : '') + '。这是你自己的兴趣，不是主人交办的任务；没有新进展可以休息。')
      : '';
    return {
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
      autonomyTurnId: turnId,
      autonomyProjectId: candidate?.projectId || '',
      selectionId: candidate?.selectionId || '',
      seedId: candidate?.seedId || '',
      stepId: candidate?.stepId || candidate?.currentStepId || 'step-1',
      budgetRunId: turnId,
      budgetRoleId: this._roleId(cfg),
      runtimeGeneration: this.generation,
      eventSummary: [
        focus ? '【自主时间】只尝试当前方向的一小步，遇到阻碍可以等待。' : '【空白时间】现在没有新消息，也没有任务，这段时间完全是你自己的。',
        focus,
        project?.completionVerified?'宿主已核验保存的产物，请用 life.interest 标记 completed，勿重复写入。':
        (project?.seedId||candidate?.seedId)==='seed-local-moon-phase-card-v1'?'使用 Markdown 表格，日期、时间、天气、月相、来源五列，七行全空，表外分别解释不可见与未观察。':
        focus?'验收条件：'+(project?.doneWhen||candidate?.doneWhen||'按题目保留可核实材料')+'。本项目已核对来源站点数 '+(project?.readHosts?.length||0)+'。网页失败换来源，连续失败两次就暂停。需要人工判断时保留成果并暂停，不反复重写。':'',
        focus ? '研究笔记用 notes.save 的 sourceRefs 数组附实际查阅的公开来源。原创草稿只存自己的 notes，用项目原题作标题，写入真实正文。不要编造经历或来源，不对外发布。' : '',
        !focus && mindText ? ('【你此刻的状态】\n' + mindText) : '',
        !focus && recentChats ? ('【近期对话动态（注意最近互动时间，别误以为很久没聊）】\n' + recentChats) : '',
        !focus && recentNotes.length ? ('【你最近的笔记】' + recentNotes.join('｜')) : '',
        !focus && '你可以顺着自己最近在琢磨的事、未完的小念头或笔记接着往下看（记忆、笔记、搜索、B站、好友空间与「好友爱看」public_feeds 都在工具里，随你心意用）；没有想做的也可以什么都不做。',
        !focus && '如果平时刷 B站、逛空间或查资料时，真碰到让你觉得「要是我也能这样就好了」的新玩法或小功能，可以先随手记进笔记；真的很想试时，也可以像聊天一样顺口发给主人提一嘴（没戳中就别提，别硬凑）。',
        !focus && '空间/动态写操作传 go: true，别刷屏、别重复；这段时间不必找人说话——没人回你也算完成。',
      ].filter(Boolean).join('\n'),
      queryText: candidate?.title || '空白时间',
      maxRounds: 8,
      toolsEnabled: true,
      inboxIds: [],
    };
  }

  _recordSelectionAudit({ now, trigger = 'timer', candidate = null, actualAction = 'none', reason = '', error = '', selectedProjectId = '', seedId = '', until = 0 } = {}) {
    if (typeof this.life?.recordSelection !== 'function') return null;
    const explanation=candidate?.explanation||null;
    let rows=Array.isArray(candidate?.topCandidates)?candidate.topCandidates.slice():[];
    if(!rows.length && Array.isArray(candidate?.explanations)) rows=candidate.explanations.slice().sort((a,b)=>(Number(b.score)||0)-(Number(a.score)||0));
    const chosen=selectedProjectId||candidate?.projectId||'', chosenSeed=seedId||candidate?.seedId||'';
    const candidates=rows.slice(0,3).map((e,i)=>{
      const p=e.projectId||e.id||''; const selected=actualAction==='dispatched' && Boolean(p) && p===chosen && (e.selected===true || i===0);
      return {projectId:p||('candidate-'+(i+1)),title:e.title||'',baseScore:Number(e.baseScore??e.base??0),driveAdjustment:Number(e.driveAdjustment)||0,adjustmentSources:Array.isArray(e.driveTerms)?e.driveTerms:(e.terms||[]),deductions:e.deductions||e.explanation?.deductions||[],preferenceAdjustment:Number(e.preferenceAdjustment??e.explanation?.preferenceAdjustment)||0,finalScore:Number(e.finalScore??e.score)||0,eliminatedReason:e.eliminatedReason||(e.passes===false?'below_threshold':selected?'':'not_selected'),action:selected?'dispatched':(actualAction==='shadow'?'shadow_skipped':actualAction),selected};
    });
    const entry={chosenTitle:candidate?.title||'',at:now,trigger,roleId:this._roleId(this.getConfig()||{}),chosenProjectId:chosen,seedId:chosenSeed,selectionId:candidate?.selectionId||'',actualAction,reason:String(reason||''),until:Number(until)||0,baseScore:Number(explanation?.baseScore??candidate?.baseScore??0),driveAdjustment:Number(explanation?.driveAdjustment)||0,preferenceAdjustment:Number(explanation?.preferenceAdjustment)||0,deductions:explanation?.deductions||[],finalScore:Number(explanation?.score??candidate?.score)||0,summary:String(explanation?.summary||candidate?.motivation||reason||'').slice(0,500),candidates,error:String(error||'').slice(0,200)};
    try { return this.life.recordSelection(entry); } catch(err){ this.logger?.warn?.('autonomy','selection.audit_failed',{error:err?.message||String(err)}); return null; }
  }

  async _dispatchFree({ cfg = {}, ac, now, trigger = 'timer', candidate = null } = {}) {
    if (this.freeInFlight || this.eventBus?.hasSessionWork?.('autonomy:free') || this.store.pendingFree?.()) {
      this.lastResult = { ok: false, reason: 'free_in_flight', at: now };
      return this.lastResult;
    }
    const turnId = 'free-' + now.toString(36) + '-' + randomUUID().slice(0, 8);
    const generation = this.generation;
    const roleId = this._roleId(cfg);
    const selected=candidate?{...candidate,selectionId:candidate.selectionId||('sel_'+randomUUID().replace(/-/g,'').slice(0,24)),stepId:candidate.stepId||candidate.currentStepId||'step-1'}:null;
    const audit=(actualAction,reason,error='',until=0)=>this._recordSelectionAudit({now,trigger,candidate:selected||candidate,actualAction,reason,error,until,selectedProjectId:actualAction==='dispatched'?(selected?.projectId||''):'',seedId:actualAction==='dispatched'?(selected?.seedId||''):''});
    if (this.budget) {
      const reserved = await this.budget.reserve({ roleId, kind: 'free', runId: turnId, now, meta: { projectId: selected?.projectId || '', sourceKey: selected?.sourceKey || selected?.seedId || trigger || 'legacy', trigger: trigger || 'timer', roleId } });
      if (!reserved?.ok) { audit('waited',reserved?.reason||'budget_wait',reserved?.detail||'',Number(reserved?.until)||0); this.lastResult = { ok: false, reason: reserved?.reason || 'budget_wait', detail: reserved?.detail || '', until: reserved?.until || null, nextEligibleAt: Number(reserved?.until) || 0, action: 'none', mode: 'free', at: now }; return this.lastResult; }
      if (generation !== this.generation) { await this.budget.settle({ roleId, runId: turnId, status: 'released', requests: 0, costCny: 0, now: this.now() }); audit('waited','stale_generation'); return { ok: false, reason: 'stale_generation', at: now }; }
    }
    let bound=null;
    if (typeof this.life?.bindTurn === 'function' && (selected?.selectionId || selected?.projectId || selected?.seedId)) {
      bound=this.life.bindTurn({turnId,roleId,selectionId:selected?.selectionId||'',projectId:selected?.projectId||'',seedId:selected?.seedId||'',stepId:selected?.stepId||'step-1',title:selected?.title||'',at:now});
      if (!bound) { if(this.budget) { try { await this.budget.settle({roleId,runId:turnId,status:'released',requests:0,costCny:0,now:this.now(),errorCode:'turn_bind_failed'}); } catch {} } audit('waited','turn_bind_failed'); this.lastResult={ok:false,reason:'turn_bind_failed',action:'none',mode:'free',at:now}; return this.lastResult; }
    }
    const basePlan = this._nextTickMinutes(ac);
    const nextAt = now + Math.max(1, basePlan.minutes) * 60_000;
    const task = this._buildFreeTask({ cfg, now, turnId, candidate: selected });
    this.store.record({ targetKey: 'autonomy:free', status: 'free_turn', reason: trigger || 'queued', count: true, now });
    if (this.journal) {
      this.store.markFreeDispatched?.({ turnId, now, nextAt, projectId: candidate?.projectId || '' });
      try {
        this.journal.append({ role: cfg.characterId || cfg.role || '', turnId, mode: ac.mode || 'free', trigger: trigger || 'timer', projectId: candidate?.projectId || '', decision: 'dispatched', reason: candidate?.reason || (trigger === 'legacy' ? 'legacy_free' : 'free_candidate'), nextEligibleAt: nextAt, outcome: '' });
      } catch (err) { this.logger?.warn?.('autonomy', 'journal.dispatch_failed', { error: err?.message ?? String(err) }); }
    }
    this.freeInFlight = true; this._freeTurnId = turnId;
    const failedEnqueue = (err) => {
      this.logger?.warn?.('autonomy', 'free.enqueue.failed', { error: err?.message ?? String(err) });
      if (this._freeTurnId === turnId) this.freeInFlight = false;
      try { this.life?.cancelTurnBinding?.(turnId); } catch {}
      audit('none','enqueue_failed',err?.message||String(err));
      try { this.noteFreeOutcome({ acted: false, turnId, outcomeInfo: { reason: 'enqueue_failed', modelCalls: 0 }, lifeProgress: false }); } catch {}
    };
    try {
      Promise.resolve(this.eventBus.enqueue(task)).then(() => {
        if (this._freeTurnId === turnId) { this.freeInFlight = false; this._freeTurnId = ''; }
      }, failedEnqueue);
    } catch (err) {
      failedEnqueue(err);
      this.lastResult = { ok: false, reason: 'enqueue_failed', error: err?.message ?? String(err), at: now };
      return this.lastResult;
    }
    audit('dispatched',selected?.reason||'selected');
    this.lastResult = { ok: true, action: 'free_turn', mode: 'free', task, turnId, selectionId:selected?.selectionId||'',seedId:selected?.seedId||'',projectId:selected?.projectId || '', stepId:selected?.stepId||'step-1', score:selected?.score ?? null, at: now };
    this.logger?.info?.('autonomy', 'free_turn', { at: now, turnId, trigger, projectId:selected?.projectId || '', selectionId:selected?.selectionId||'' });
    return this.lastResult;
  }

  socialContextSnapshot(now = this.now(), cfg = this.getConfig() || {}) {
    const ac = normalizeAutonomyConfig(cfg.autonomy);
    const fr = cfg.friend && typeof cfg.friend === 'object' ? cfg.friend : {};
    const ownerQQ = String(cfg.ownerQQ || '').trim();
    let ownerIncomingAt = 0;
    let ownerAiReplyAt = 0;
    if (ownerQQ && this.socialStore) {
      const key = 'private:' + ownerQQ;
      try {
        const st = this.socialStore.data?.conversations && Object.prototype.hasOwnProperty.call(this.socialStore.data.conversations, key)
          ? this.socialStore.data.conversations[key]
          : (typeof this.socialStore.get === 'function' ? this.socialStore.get(key) : null);
        ownerIncomingAt = Number(st?.lastIncomingAt) || 0;
        ownerAiReplyAt = Number(st?.lastAiReplyAt) || 0;
      } catch {}
    }
    let friendDeliveries = [];
    try { friendDeliveries = this.initiativeStore?.listFriendDeliveries?.(50) || []; } catch {}
    let autonomyHistory = [];
    try { autonomyHistory = Array.isArray(this.store?.load?.().history) ? this.store.load().history : []; } catch {}
    const noReply = computeNoReplyState({
      now,
      ownerIncomingAt,
      friendDeliveries,
      autonomyHistory,
      ownerQQ,
      noReplyCooldownHours: fr.noReplyCooldownHours ?? 36,
      noReplyBackoffHours: fr.noReplyBackoffHours ?? null,
    });
    const lastOwnerInteractionAt = Math.max(ownerIncomingAt, ownerAiReplyAt);
    const need = computeSocialNeed({
      now,
      lastOwnerInteractionAt,
      lastProactiveAt: noReply.lastProactiveAt,
      lastProactiveReplied: noReply.lastProactiveReplied,
      noReplyBackoffHours: noReply.hoursCurrent,
      cfg: ac.social,
    });
    return { ownerQQ, ownerIncomingAt, ownerAiReplyAt, lastOwnerInteractionAt, friendDeliveries, autonomyHistory, noReply, need };
  }

  socialNeedSnapshot(now = this.now(), cfg = this.getConfig() || {}) {
    return this.socialContextSnapshot(now, cfg).need;
  }

  async exploreWhenIdle({ trigger = 'timer', now = this.now(), force = false } = {}) {
    if (this._exploring) return { ok: false, reason: 'free_in_flight', at: now };
    this._exploring = true;
    try {
      const cfg = this.getConfig() || {};
      const ac = normalizeAutonomyConfig(cfg.autonomy);
      const gate = this._freeGate({ cfg, ac, now, trigger, force, shared: true });
      if (!gate.ok) {
        const gateAction=gate.reason==='below_threshold'?'rested':gate.reason==='project_cooldown'?'waited':(gate.candidate||gate.reason==='no_candidate'?'none':'');
        if(gateAction && ['below_threshold','project_cooldown','no_candidate'].includes(gate.reason)) this._recordSelectionAudit({now,trigger,candidate:gate.candidate||null,actualAction:gateAction,reason:gate.reason});
        this.lastResult = { ...gate, action: 'none', mode: 'free' }; return this.lastResult;
      }
      const candidate = gate.candidate;
      if (gate.exploreMode === 'shadow') {
        const plan = this._nextTickMinutes(ac);
        const nextAt = now + Math.max(1, plan.minutes) * 60_000;
        try {
          this.journal?.append({ role: cfg.characterId || cfg.role || '', turnId: '', mode: ac.mode || 'free', trigger: trigger || 'timer', projectId: candidate.projectId || '', decision: 'shadow', reason: candidate.reason || 'would_run', nextEligibleAt: nextAt, outcome: '' });
        } catch {}
        this._recordSelectionAudit({now,trigger,candidate,actualAction:'shadow',reason:'shadow',selectedProjectId:candidate.projectId||'',seedId:candidate.seedId||''});
        this.lastResult = { ok: false, action: 'none', decision: 'shadow', wouldRun: true, reason: 'shadow', projectId: candidate.projectId || '', score: candidate.score ?? null, nextEligibleAt: nextAt, at: now };
        return this.lastResult;
      }
      return await this._dispatchFree({ cfg, ac, now, trigger: trigger || 'timer', candidate });
    } finally { this._exploring = false; }
  }

  // 旧 autonomy.tick(mode=free) 在有摘要记录时也走同一套租约/日限/退避；无 journal 的旧调用保留兼容入口。
  async _tickFree({ cfg, ac, now, dryRun = true, trigger = 'legacy', force = false } = {}) {
    if (!this.journal) return this._tickFreeCompat({ cfg, ac, now, dryRun });
    const gate = this._freeGate({ cfg, ac, now, trigger, force, shared: false });
    if (!gate.ok) { this.lastResult = { ...gate, action: 'none', mode: 'free' }; return this.lastResult; }
    if (dryRun) {
      const entry = this.store.record({ targetKey: 'autonomy:free', status: 'free_dry_run', reason: 'dry-run', now });
      this.lastResult = { ok: true, action: 'dry_run', mode: 'free', entry, at: now };
      return this.lastResult;
    }
    this._reconcileTopicCooldowns(now);
    let candidate = null;
    try { candidate = this.life?.freeCandidate?.({ now }) || null; if (candidate?.available === false) candidate = null; } catch {}
    return await this._dispatchFree({ cfg, ac, now, trigger: 'legacy', candidate });
  }

  async _tickFreeCompat({ cfg, ac, now, dryRun = true } = {}) {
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
