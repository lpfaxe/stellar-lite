#!/usr/bin/env node
// 只读诊断脚本：汇总指定本地角色近 N 天自主 tick 结局分布、模式开关、社交驱力与主人互动基线。
// 严格只读：不写入任何角色数据文件；不打印密钥、令牌、Cookie、ownerQQ 或完整配置。
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { resolveInstanceContext } from './local-runtime.mjs';
import { localDayKey } from '../core/autonomy/store.js';
import { createDefaultDriveState, readDrives } from '../core/life/drives.js';

const DAY_MS = 24 * 3600_000;
const HOUR_MS = 3600_000;
const CONFIG_BLOCKERS = new Set([
  'disabled',
  'coordinator_disabled',
  'explore_disabled',
  'legacy_autonomy_enabled',
  'dry_run',
  'free_dry_run',
]);

function parseArgs(argv = process.argv.slice(2)) {
  const out = { instanceId: '', days: 7, registryFile: '', json: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = String(argv[i] ?? '');
    if (a === '--json') { out.json = true; continue; }
    if (a === '--help' || a === '-h') { out.help = true; continue; }
    let flag = a;
    let value;
    const eq = a.indexOf('=');
    if (eq > 0) { flag = a.slice(0, eq); value = a.slice(eq + 1); }
    if (flag === '--instance') {
      if (value === undefined) { i += 1; value = argv[i]; }
      out.instanceId = String(value || '').trim();
    } else if (flag === '--days') {
      if (value === undefined) { i += 1; value = argv[i]; }
      out.days = Math.min(30, Math.max(1, Math.round(Number(value) || 7)));
    } else if (flag === '--registry') {
      if (value === undefined) { i += 1; value = argv[i]; }
      out.registryFile = String(value || '').trim();
    } else {
      throw new Error('未知参数：' + a);
    }
  }
  return out;
}

function readJsonSafe(file) {
  try {
    if (!fs.existsSync(file)) return null;
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function readJsonlSafe(file) {
  try {
    if (!fs.existsSync(file)) return [];
    const text = fs.readFileSync(file, 'utf8');
    const out = [];
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try { out.push(JSON.parse(trimmed)); } catch {}
    }
    return out;
  } catch {
    return [];
  }
}

function toEpochMs(raw) {
  if (raw === undefined || raw === null || raw === '') return 0;
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  const n = Number(raw);
  if (Number.isFinite(n) && n > 1e11) return n;
  const p = Date.parse(String(raw));
  return Number.isFinite(p) ? p : 0;
}

function sanitizeText(raw, maxLen = 80, ownerQQ = '') {
  let s = String(raw ?? '')
    .replace(/https?:\/\/\S+/gi, '[链接]')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (ownerQQ && ownerQQ.length >= 5) {
    s = s.split(ownerQQ).join('[OWNER]');
  }
  s = s.replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, '[KEY]');
  return s.slice(0, maxLen);
}

function inc(map, key, by = 1) {
  const k = String(key || 'unknown');
  map[k] = (map[k] || 0) + by;
}

function fmtTime(ms) {
  if (!ms || !Number.isFinite(Number(ms)) || Number(ms) <= 0) return '无';
  const d = new Date(Number(ms));
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function pct(part, total) {
  if (!total) return '0.0%';
  return ((part / total) * 100).toFixed(1) + '%';
}

function sortedEntries(obj) {
  return Object.entries(obj || {}).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
}

function readInitiativeReadOnly(dbPath, fromMs, now) {
  const out = { available: false, deliveries: [], audit: [], lastConfirmedOrPendingAt: 0, recentFailedOrPending: 0 };
  if (!fs.existsSync(dbPath)) return out;
  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    out.available = true;
    const allDeliveries = db.prepare(
      'SELECT delivery_id, status, day_key, created_at, started_at, finished_at, error_code FROM friend_deliveries ORDER BY created_at DESC LIMIT 200',
    ).all();
    for (const r of allDeliveries) {
      const at = Number(r.finished_at || r.created_at || 0);
      if (!out.lastConfirmedOrPendingAt && (r.status === 'confirmed' || r.status === 'pending')) {
        out.lastConfirmedOrPendingAt = at;
      }
      if (at >= fromMs && at <= now + 60_000) out.deliveries.push(r);
    }
    for (const r of allDeliveries) {
      if (['skipped', 'cancelled'].includes(r.status)) continue;
      if (r.status === 'pending' || r.status === 'failed') out.recentFailedOrPending += 1;
      else break;
    }
    out.audit = db.prepare(
      'SELECT at, kind, action, verdict, reason, count FROM audit WHERE at >= ? ORDER BY at DESC LIMIT 1000',
    ).all(fromMs);
  } catch (err) {
    out.error = String(err?.code || err?.message || err).slice(0, 120);
  } finally {
    try { db?.close(); } catch {}
  }
  return out;
}

function computeNoReplyBackoffHours(cfgFriend, allDeliveriesDesc, lastOwnerIncomingAt) {
  const list = Array.isArray(cfgFriend?.noReplyBackoffHours)
    ? cfgFriend.noReplyBackoffHours.map(Number).filter((n) => Number.isFinite(n) && n > 0)
    : [];
  const baseHours = Number.isFinite(Number(cfgFriend?.noReplyCooldownHours)) ? Math.max(0, Number(cfgFriend.noReplyCooldownHours)) : 36;
  const active = allDeliveriesDesc.filter((d) => d.status === 'confirmed' || d.status === 'pending');
  if (!active.length) return { hours: list.length ? list[0] : baseHours, streak: 0, cooldownUntil: 0, mode: list.length ? 'backoff' : 'fixed' };
  const lastAt = Number(active[0].finished_at || active[0].created_at || 0);
  if (lastOwnerIncomingAt > lastAt) {
    return { hours: list.length ? list[0] : baseHours, streak: 0, cooldownUntil: 0, mode: list.length ? 'backoff' : 'fixed' };
  }
  let streak = 0;
  for (const d of active) {
    const at = Number(d.finished_at || d.created_at || 0);
    if (at <= lastOwnerIncomingAt) break;
    streak += 1;
  }
  if (list.length) {
    const idx = Math.min(Math.max(1, streak), list.length) - 1;
    const h = list[idx];
    return { hours: h, streak, cooldownUntil: lastAt + Math.round(h * HOUR_MS), mode: 'backoff' };
  }
  return { hours: baseHours, streak, cooldownUntil: baseHours > 0 ? lastAt + Math.round(baseHours * HOUR_MS) : 0, mode: 'fixed' };
}

function extractOwnerChatStats(socialData, ownerQQ, now, fromMs) {
  const key = ownerQQ ? 'private:' + ownerQQ : '';
  const conv = (key && socialData?.conversations && Object.prototype.hasOwnProperty.call(socialData.conversations, key))
    ? socialData.conversations[key]
    : null;
  if (!conv) {
    return { available: false, lastOwnerIncomingAt: 0, lastAiReplyAt: 0, recentOwnerMessages: [], recentSelfMessages: [] };
  }
  const msgs = Array.isArray(conv.recentMessages) ? conv.recentMessages : [];
  const recentOwnerMessages = [];
  const recentSelfMessages = [];
  let lastOwnerIncomingAt = Number(conv.lastIncomingAt) || 0;
  let lastAiReplyAt = Number(conv.lastAiReplyAt) || 0;
  for (const m of msgs) {
    const at = toEpochMs(m?.at);
    if (!at) continue;
    if (m.isSelf) {
      if (at > lastAiReplyAt) lastAiReplyAt = at;
      if (at >= fromMs && at <= now + 60_000) recentSelfMessages.push(at);
    } else {
      if (at > lastOwnerIncomingAt) lastOwnerIncomingAt = at;
      if (at >= fromMs && at <= now + 60_000) recentOwnerMessages.push(at);
    }
  }
  return { available: true, lastOwnerIncomingAt, lastAiReplyAt, recentOwnerMessages, recentSelfMessages };
}

function computeReplyBaseline(proactiveTimes, ownerMsgTimes) {
  const valid = [...new Set(proactiveTimes.filter((t) => Number.isFinite(t) && t > 0))].sort((a, b) => a - b);
  const ownerSorted = ownerMsgTimes.filter((t) => Number.isFinite(t) && t > 0).sort((a, b) => a - b);
  let replied6h = 0;
  for (const t of valid) {
    if (ownerSorted.some((o) => o > t && o - t <= 6 * HOUR_MS)) replied6h += 1;
  }
  return {
    proactiveCount: valid.length,
    ownerReplied6h: replied6h,
    replyRate6h: valid.length ? Number((replied6h / valid.length).toFixed(4)) : null,
  };
}

export async function runDiag({ instanceId = '', days = 7, registryFile = '', now = Date.now() } = {}) {
  const ctx = resolveInstanceContext({ instanceId, registryFile });
  const { paths, instance } = ctx;
  const fromMs = now - days * DAY_MS;
  const fromDay = localDayKey(fromMs);
  const toDay = localDayKey(now);

  const rawCfg = readJsonSafe(paths.configFile) || {};
  const ownerQQ = String(rawCfg.ownerQQ || '').trim();
  const autCfg = rawCfg.autonomy || {};
  const coCfg = rawCfg.coordinator || {};
  const frCfg = rawCfg.friend || {};
  const lifeCfg = rawCfg.life || {};
  const socialCfg = autCfg.social && typeof autCfg.social === 'object' ? autCfg.social : {};

  const modes = {
    autonomy: {
      enabled: autCfg.enabled === true,
      mode: autCfg.mode === 'contact' ? 'contact' : 'free',
      dryRun: autCfg.dryRun !== false,
      maxTotalPerDay: Number.isFinite(Number(autCfg.maxTotalPerDay)) ? Number(autCfg.maxTotalPerDay) : 5,
      minConfidence: Number.isFinite(Number(autCfg.minConfidence)) ? Number(autCfg.minConfidence) : 0.6,
      minGapMinutes: Number.isFinite(Number(autCfg.minGapMinutes)) ? Number(autCfg.minGapMinutes) : 120,
      idleMinutes: Number.isFinite(Number(autCfg.idleMinutes)) ? Number(autCfg.idleMinutes) : 90,
      quietHours: Array.isArray(autCfg.quietHours) ? autCfg.quietHours : ['23:30', '08:30'],
      social: {
        needEnabled: socialCfg.needEnabled === true,
        needH0Hours: Number.isFinite(Number(socialCfg.needH0Hours)) ? Number(socialCfg.needH0Hours) : 2,
        needTauHours: Number.isFinite(Number(socialCfg.needTauHours)) ? Number(socialCfg.needTauHours) : 8,
        seedMode: 'off',
        seedRetired: true,
        configuredSeedMode: ['off', 'shadow', 'on'].includes(socialCfg.seedMode) ? socialCfg.seedMode : 'off',
        minNeed: Number.isFinite(Number(socialCfg.minNeed)) ? Number(socialCfg.minNeed) : 40,
        maxSeedsPerDay: Number.isFinite(Number(socialCfg.maxSeedsPerDay)) ? Number(socialCfg.maxSeedsPerDay) : 3,
        shareCards: socialCfg.shareCards === true,
      },
    },
    coordinator: {
      enabled: coCfg.enabled === true,
      exploreWhenIdle: ['off', 'shadow', 'on'].includes(coCfg.exploreWhenIdle) ? coCfg.exploreWhenIdle : 'off',
      dryRun: coCfg.dryRun !== false,
      maxModelRunsPerDay: Number.isFinite(Number(coCfg.maxModelRunsPerDay)) ? Number(coCfg.maxModelRunsPerDay) : 6,
    },
    friend: {
      enabled: frCfg.enabled === true,
      maxSharesPerDay: Number.isFinite(Number(frCfg.maxSharesPerDay)) ? Number(frCfg.maxSharesPerDay) : 1,
      maxTotalProactiveMessagesPerDay: Number.isFinite(Number(frCfg.maxTotalProactiveMessagesPerDay)) ? Number(frCfg.maxTotalProactiveMessagesPerDay) : 2,
      noReplyCooldownHours: Number.isFinite(Number(frCfg.noReplyCooldownHours)) ? Number(frCfg.noReplyCooldownHours) : 36,
      noReplyBackoffHours: Array.isArray(frCfg.noReplyBackoffHours) ? frCfg.noReplyBackoffHours.map(Number).filter((n) => Number.isFinite(n) && n > 0) : null,
    },
    life: {
      drivesEnabled: lifeCfg.drivesEnabled !== false,
    },
  };

  // 1. state/autonomy.json
  const autonomyState = readJsonSafe(path.join(paths.stateDir, 'autonomy.json')) || {};
  const autonomyHistory = Array.isArray(autonomyState.history) ? autonomyState.history : [];
  const storeReasons = {};
  const dailyTicks = {};
  const noActionThoughts = [];
  let lastAutonomyEnqueuedAt = 0;
  let lastAutonomyOwnerEnqueuedAt = 0;
  const proactiveTimes = [];
  // Historical shadow rows were written once to store and journal with the same time.
  // Keep real source counts and dedupe mirrored timestamp rows in the combined metric.
  const shadowStoreByAt = new Map(), shadowJournalByAt = new Map();

  for (const h of autonomyHistory) {
    const at = toEpochMs(h?.at);
    const status = String(h?.status || 'unknown');
    const targetKey = String(h?.targetKey || '');
    if (status === 'enqueued') {
      if (at > lastAutonomyEnqueuedAt) lastAutonomyEnqueuedAt = at;
      if (ownerQQ && targetKey === 'private:' + ownerQQ) {
        if (at > lastAutonomyOwnerEnqueuedAt) lastAutonomyOwnerEnqueuedAt = at;
        if (at >= fromMs && at <= now + 60_000) proactiveTimes.push(at);
      }
    }
    if (at < fromMs || at > now + 60_000) continue;
    const dk = localDayKey(at);
    inc(dailyTicks, dk, 1);
    const key = status === 'no_action' || status === 'low_confidence' || status === 'dry_run' || status === 'enqueued' || status === 'free_turn' || status === 'free_dry_run' || status === 'social_seed_shadow'
      ? status
      : (h?.reason || status);
    inc(storeReasons, key, 1);
    if (status === 'social_seed_shadow') shadowStoreByAt.set(at, (shadowStoreByAt.get(at) || 0) + 1);
    if (status === 'no_action') {
      noActionThoughts.push({ at, targetKey: ownerQQ && targetKey === 'private:' + ownerQQ ? 'private:[OWNER]' : targetKey, thought: sanitizeText(h?.thought || h?.reason || '', 80, ownerQQ) });
    }
  }

  // 2. state/autonomy-decisions.json (AutonomyJournal)
  const journalRaw = readJsonSafe(path.join(paths.stateDir, 'autonomy-decisions.json')) || {};
  const journalEntries = Array.isArray(journalRaw.entries) ? journalRaw.entries : [];
  const journalReasons = {};
  const journalDecisions = {};
  const journalDailyTicks = {};
  const journalOutcomes = {};
  let journalTotal = 0;
  for (const e of journalEntries) {
    const at = toEpochMs(e?.at);
    if (at < fromMs || at > now + 60_000) continue;
    const cnt = Math.max(1, Math.round(Number(e?.count) || 1));
    const dk = localDayKey(at);
    journalTotal += cnt;
    inc(journalDailyTicks, dk, cnt);
    inc(journalDecisions, String(e?.decision || 'unknown'), cnt);
    inc(journalReasons, String(e?.reason || e?.decision || 'unknown'), cnt);
    if (e?.outcome) inc(journalOutcomes, String(e.outcome), 1);
    if (e?.decision === 'social_seed_shadow') shadowJournalByAt.set(at, (shadowJournalByAt.get(at) || 0) + cnt);
  }

  // 3. state/activity-telemetry.json
  const telemetryRaw = readJsonSafe(path.join(paths.stateDir, 'activity-telemetry.json')) || {};
  const telemetrySkips = { quiet_hours: 0, budget: 0 };
  if (telemetryRaw?.days && typeof telemetryRaw.days === 'object') {
    for (const [dk, v] of Object.entries(telemetryRaw.days)) {
      if (dk < fromDay || dk > toDay) continue;
      telemetrySkips.quiet_hours += Math.max(0, Number(v?.quietSkips) || 0);
      telemetrySkips.budget += Math.max(0, Number(v?.budgetSkips) || 0);
    }
  }

  // 4. initiative/initiative.db (read-only)
  const initDbPath = path.join(paths.dataDir, 'initiative', 'initiative.db');
  const initData = readInitiativeReadOnly(initDbPath, fromMs, now);
  const friendReasons = {};
  const friendDeliveriesByStatus = {};
  let lastFriendProactiveAt = initData.lastConfirmedOrPendingAt;
  for (const d of initData.deliveries) {
    const st = String(d.status || 'unknown');
    inc(friendDeliveriesByStatus, st, 1);
    if (st === 'confirmed') {
      const at = Number(d.finished_at || d.created_at || 0);
      if (at >= fromMs && at <= now + 60_000) proactiveTimes.push(at);
    }
  }
  for (const a of initData.audit) {
    if (String(a.kind || '').startsWith('friend.')) {
      inc(friendReasons, a.reason || a.verdict || a.kind, Math.max(1, Number(a.count) || 1));
    }
  }

  // 5. logs/autonomy.jsonl
  const autonomyLogLines = readJsonlSafe(path.join(paths.logsDir, 'autonomy.jsonl'));
  const logEvents = {};
  for (const row of autonomyLogLines) {
    const at = toEpochMs(row?.ts || row?.at || row?.time);
    if (at && (at < fromMs || at > now + 60_000)) continue;
    const ev = String(row?.event || row?.msg || 'unknown');
    inc(logEvents, ev, 1);
  }

  // 6. state/life.json (drives)
  const lifeRaw = readJsonSafe(path.join(paths.stateDir, 'life.json')) || {};
  const driveState = lifeRaw?.drives || createDefaultDriveState(now);
  const driveSnap = readDrives(driveState, now);
  const socialDriveValue = Number((driveSnap.values?.['社交'] ?? 20).toFixed(2));
  const driveEventLog = Array.isArray(lifeRaw?.driveEventLog) ? lifeRaw.driveEventLog : [];
  const socialEvents7d = driveEventLog.filter((e) => e && e.dimension === '社交' && toEpochMs(e.at) >= fromMs && toEpochMs(e.at) <= now + 60_000);

  // 7. state/social-v2.json (owner conversation)
  const socialData = readJsonSafe(path.join(paths.stateDir, 'social-v2.json'));
  const ownerChat = extractOwnerChatStats(socialData, ownerQQ, now, fromMs);
  const allDeliveriesDesc = initData.deliveries.slice().sort((a, b) => Number(b.finished_at || b.created_at || 0) - Number(a.finished_at || a.created_at || 0));
  const noReply = computeNoReplyBackoffHours(modes.friend, allDeliveriesDesc, ownerChat.lastOwnerIncomingAt);
  const lastProactiveAt = Math.max(lastFriendProactiveAt || 0, lastAutonomyOwnerEnqueuedAt || 0, lastAutonomyEnqueuedAt || 0);
  const replyBaseline = computeReplyBaseline(proactiveTimes, ownerChat.recentOwnerMessages);

  // Optional P1 socialNeed preview (dynamic import so P0 works standalone)
  let socialNeed = null;
  try {
    const mod = await import('../core/life/social-need.js');
    if (typeof mod.computeSocialNeed === 'function') {
      const lastProactiveReplied = lastProactiveAt > 0 ? ownerChat.lastOwnerIncomingAt > lastProactiveAt : true;
      socialNeed = mod.computeSocialNeed({
        now,
        lastOwnerInteractionAt: Math.max(ownerChat.lastOwnerIncomingAt || 0, ownerChat.lastAiReplyAt || 0),
        lastProactiveAt,
        lastProactiveReplied,
        noReplyBackoffHours: noReply.hours,
        cfg: {
          needH0Hours: modes.autonomy.social.needH0Hours,
          needTauHours: modes.autonomy.social.needTauHours,
        },
      });
    }
  } catch {}

  // Merge reason counts for summary table
  const combinedReasons = {};
  for (const [k, v] of Object.entries(storeReasons)) inc(combinedReasons, k, v);
  for (const [k, v] of Object.entries(journalReasons)) inc(combinedReasons, k, v);
  for (const [k, v] of Object.entries(telemetrySkips)) if (v > 0) inc(combinedReasons, k, v);
  if (noReply.cooldownUntil > now) inc(combinedReasons, 'no_reply_cooldown_active', 1);

  const redFlags = [];
  if (!modes.autonomy.enabled && !modes.coordinator.enabled) {
    redFlags.push('autonomy.enabled=false 且 coordinator.enabled=false：两套自主调度均未启用');
  } else if (modes.autonomy.enabled && modes.coordinator.enabled) {
    redFlags.push('调度冲突：autonomy.enabled=true 且 coordinator.enabled=true，两套会相互阻断');
  } else if (modes.coordinator.enabled) {
    if (modes.coordinator.exploreWhenIdle === 'off') {
      redFlags.push('coordinator 已启用但 exploreWhenIdle="off"：空闲探索关闭');
    }
    if (modes.coordinator.dryRun) {
      redFlags.push('coordinator.dryRun=true：协调器处于试运行模式，不会真实执行');
    }
  } else if (modes.autonomy.enabled && modes.autonomy.dryRun) {
    redFlags.push('autonomy.dryRun=true：旧自主模式处于试运行，不会真实发起');
  }
  const topJournalReason = sortedEntries(journalReasons)[0];
  if (topJournalReason && CONFIG_BLOCKERS.has(topJournalReason[0])) {
    redFlags.push(`日志主要拦截原因为配置类原因：${topJournalReason[0]}（${topJournalReason[1]} 次）`);
  }
  const topStoreReason = sortedEntries(storeReasons)[0];
  if (topStoreReason && CONFIG_BLOCKERS.has(topStoreReason[0])) {
    redFlags.push(`autonomy.json 主要状态为配置类原因：${topStoreReason[0]}（${topStoreReason[1]} 次）`);
  }

  return {
    ok: true,
    instance: instance.id,
    roleName: instance.name,
    windowDays: days,
    generatedAt: now,
    fromDay,
    toDay,
    modes,
    redFlags,
    autonomyStore: {
      totalInWindow: Object.values(storeReasons).reduce((s, n) => s + n, 0),
      dayToday: autonomyState.day || '',
      totalToday: Number(autonomyState.total) || 0,
      idleStreak: Number(autonomyState.idleStreak) || 0,
      nextFreeAt: Number(autonomyState.nextFreeAt) || 0,
      dailyTicks,
      reasons: storeReasons,
      seedsShadowCount: [...new Set([...shadowStoreByAt.keys(), ...shadowJournalByAt.keys()])].reduce((sum, at) => sum + Math.max(shadowStoreByAt.get(at) || 0, shadowJournalByAt.get(at) || 0), 0),
      seedsShadowHistorical: {store: [...shadowStoreByAt.values()].reduce((a,b)=>a+b,0), journal: [...shadowJournalByAt.values()].reduce((a,b)=>a+b,0)},
    },
    autonomyJournal: {
      totalInWindow: journalTotal,
      dailyTicks: journalDailyTicks,
      decisions: journalDecisions,
      reasons: journalReasons,
      outcomes: journalOutcomes,
    },
    telemetrySkips,
    initiative: {
      available: initData.available,
      error: initData.error || '',
      deliveriesByStatus: friendDeliveriesByStatus,
      friendReasons,
      recentFailedOrPending: initData.recentFailedOrPending,
    },
    logs: {
      autonomyEvents: logEvents,
    },
    socialDrive: {
      value: socialDriveValue,
      baseline: 20,
      eventsInWindow: socialEvents7d.length,
      events: socialEvents7d.slice(-5).map((e) => ({ at: toEpochMs(e.at), type: String(e.type || ''), delta: Number(e.delta) || 0 })),
    },
    ownerTiming: {
      socialStoreAvailable: ownerChat.available,
      lastOwnerIncomingAt: ownerChat.lastOwnerIncomingAt,
      lastAiReplyAt: ownerChat.lastAiReplyAt,
      lastFriendProactiveAt: lastFriendProactiveAt || 0,
      lastAutonomyEnqueuedAt: lastAutonomyEnqueuedAt || 0,
      lastProactiveAt,
      noReplyCooldownUntil: noReply.cooldownUntil,
      noReplyCooldownActive: noReply.cooldownUntil > now,
      noReplyBackoffMode: noReply.mode,
      noReplyStreak: noReply.streak,
      noReplyHoursCurrent: noReply.hours,
      replyBaseline,
    },
    socialNeed,
    recentNoActionThoughts: noActionThoughts.slice(-10).reverse(),
    combinedReasons,
  };
}

export function formatDiagReport(report) {
  const lines = [];
  lines.push(`=== 自主与社交意愿只读诊断：${report.roleName} (${report.instance}) | 近 ${report.windowDays} 天 (${report.fromDay} ~ ${report.toDay}) ===`);
  if (report.redFlags.length) {
    lines.push('');
    lines.push('【! 标红告警：配置/模式层面拦截】');
    for (const f of report.redFlags) lines.push(`  [RED FLAG] ${f}`);
  }
  lines.push('');
  lines.push('【1. 当前生效模式】');
  const a = report.modes.autonomy;
  const c = report.modes.coordinator;
  const f = report.modes.friend;
  lines.push(`  autonomy: enabled=${a.enabled}, mode=${a.mode}, dryRun=${a.dryRun}, maxTotalPerDay=${a.maxTotalPerDay}, minConfidence=${a.minConfidence}, minGapMinutes=${a.minGapMinutes}, idleMinutes=${a.idleMinutes}, quietHours=${JSON.stringify(a.quietHours)}`);
  lines.push(`  autonomy.social: needEnabled=${a.social.needEnabled}, seedMode=${a.social.seedMode} (retired; configured=${a.social.configuredSeedMode}), shareCards=${a.social.shareCards}, historical minNeed=${a.social.minNeed}, historical maxSeedsPerDay=${a.social.maxSeedsPerDay}`);
  lines.push(`  coordinator: enabled=${c.enabled}, exploreWhenIdle=${c.exploreWhenIdle}, dryRun=${c.dryRun}, maxModelRunsPerDay=${c.maxModelRunsPerDay}`);
  lines.push(`  friend: enabled=${f.enabled}, maxSharesPerDay=${f.maxSharesPerDay}, maxTotalProactiveMessagesPerDay=${f.maxTotalProactiveMessagesPerDay}, noReplyCooldownHours=${f.noReplyCooldownHours}, noReplyBackoffHours=${JSON.stringify(f.noReplyBackoffHours)}`);
  lines.push(`  life.drivesEnabled=${report.modes.life.drivesEnabled}`);

  lines.push('');
  lines.push(`【2. autonomy.json 历史分布（窗口内共 ${report.autonomyStore.totalInWindow} 条，今日已记 ${report.autonomyStore.totalToday}，idleStreak=${report.autonomyStore.idleStreak}）】`);
  const storeDaily = Object.entries(report.autonomyStore.dailyTicks).sort((x, y) => x[0].localeCompare(y[0]));
  lines.push(`  每日计数: ${storeDaily.length ? storeDaily.map(([d, n]) => `${d}=${n}`).join(', ') : '无记录'}`);
  for (const [k, n] of sortedEntries(report.autonomyStore.reasons)) {
    const flag = CONFIG_BLOCKERS.has(k) ? ' [RED FLAG]' : '';
    lines.push(`  - ${k}: ${n} (${pct(n, report.autonomyStore.totalInWindow)})${flag}`);
  }
  if (!storeDaily.length && !Object.keys(report.autonomyStore.reasons).length) lines.push('  （窗口内无记录）');

  lines.push('');
  lines.push(`【3. AutonomyJournal 决策分布（窗口内共 ${report.autonomyJournal.totalInWindow} 次，含折叠计数）】`);
  const jDaily = Object.entries(report.autonomyJournal.dailyTicks).sort((x, y) => x[0].localeCompare(y[0]));
  lines.push(`  每日计数: ${jDaily.length ? jDaily.map(([d, n]) => `${d}=${n}`).join(', ') : '无记录'}`);
  lines.push(`  按 decision: ${sortedEntries(report.autonomyJournal.decisions).map(([k, n]) => `${k}=${n}(${pct(n, report.autonomyJournal.totalInWindow)})`).join(', ') || '无'}`);
  lines.push(`  按 outcome: ${sortedEntries(report.autonomyJournal.outcomes).map(([k, n]) => `${k}=${n}`).join(', ') || '无'}`);
  for (const [k, n] of sortedEntries(report.autonomyJournal.reasons)) {
    const flag = CONFIG_BLOCKERS.has(k) ? ' [RED FLAG]' : '';
    lines.push(`  - ${k}: ${n} (${pct(n, report.autonomyJournal.totalInWindow)})${flag}`);
  }

  lines.push('');
  lines.push(`【4. activity-telemetry 跳过计数】 quiet_hours=${report.telemetrySkips.quiet_hours}, budget=${report.telemetrySkips.budget}`);

  lines.push('');
  lines.push(`【5. initiative.db 朋友投递与审计（available=${report.initiative.available}${report.initiative.error ? ', error=' + report.initiative.error : ''}）】`);
  lines.push(`  friend_deliveries: ${sortedEntries(report.initiative.deliveriesByStatus).map(([k, n]) => `${k}=${n}`).join(', ') || '无'}`);
  lines.push(`  friend audit: ${sortedEntries(report.initiative.friendReasons).map(([k, n]) => `${k}=${n}`).join(', ') || '无'}`);

  lines.push('');
  lines.push(`【6. logs/autonomy.jsonl 事件统计】 ${sortedEntries(report.logs.autonomyEvents).map(([k, n]) => `${k}=${n}`).join(', ') || '无'}`);

  lines.push('');
  lines.push('【7. 社交驱力 & 主人互动基线】');
  lines.push(`  社交驱力当前值: ${report.socialDrive.value} / 基线 ${report.socialDrive.baseline} | 近 ${report.windowDays} 天事件数: ${report.socialDrive.eventsInWindow}`);
  lines.push(`  主人最近来信: ${fmtTime(report.ownerTiming.lastOwnerIncomingAt)}`);
  lines.push(`  最近 AI 回复(私聊): ${fmtTime(report.ownerTiming.lastAiReplyAt)}`);
  lines.push(`  最近主动消息(friend_deliveries): ${fmtTime(report.ownerTiming.lastFriendProactiveAt)}`);
  lines.push(`  最近主动入队(autonomy.json): ${fmtTime(report.ownerTiming.lastAutonomyEnqueuedAt)}`);
  lines.push(`  noReplyCooldownUntil: ${report.ownerTiming.noReplyCooldownUntil ? fmtTime(report.ownerTiming.noReplyCooldownUntil) + (report.ownerTiming.noReplyCooldownActive ? '（冷却中）' : '（已过期）') : '无'} | mode=${report.ownerTiming.noReplyBackoffMode}, streak=${report.ownerTiming.noReplyStreak}, hours=${report.ownerTiming.noReplyHoursCurrent}`);
  const rb = report.ownerTiming.replyBaseline;
  lines.push(`  主动消息 6h 回复基线: ${rb.proactiveCount ? `${rb.ownerReplied6h}/${rb.proactiveCount} (${(rb.replyRate6h * 100).toFixed(1)}%)` : '暂无样本'}`);
  if (report.socialNeed) {
    lines.push(`  socialNeed 预览: value=${report.socialNeed.value}, hoursSince=${report.socialNeed.hoursSince}, suppressed=${report.socialNeed.suppressed}, reason=${report.socialNeed.reason}`);
  }

  lines.push('');
  lines.push(`【8. 最近 10 条 no_action thought 摘要（≤80字）】`);
  if (!report.recentNoActionThoughts.length) {
    lines.push('  （窗口内无 no_action 记录）');
  } else {
    for (const item of report.recentNoActionThoughts) {
      lines.push(`  - ${fmtTime(item.at)} | ${item.targetKey} | ${item.thought || '（空）'}`);
    }
  }
  return lines.join('\n');
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  try {
    const args = parseArgs();
    if (args.help) {
      console.log('用法: node scripts/diag-autonomy-social.mjs --instance <role> [--days 7] [--registry <file>] [--json]');
      process.exit(0);
    }
    const report = await runDiag(args);
    if (args.json) console.log(JSON.stringify(report, null, 2));
    else console.log(formatDiagReport(report));
  } catch (err) {
    console.error('[diag-autonomy-social] 失败:', err?.message || err);
    process.exit(1);
  }
}
