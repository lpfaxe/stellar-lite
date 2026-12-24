// P4：未回复阶梯退避（coordinator 朋友分享与 P2 社交种子 on 路径共享同一套来源与计算）。
const HOUR_MS = 3600_000;

function toEpochMs(raw) {
  if (raw === undefined || raw === null || raw === '') return 0;
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  const n = Number(raw);
  if (Number.isFinite(n) && n > 1e11) return n;
  const parsed = Date.parse(String(raw));
  return Number.isFinite(parsed) ? parsed : 0;
}

export function parseNoReplyBackoffHours(raw) {
  if (!Array.isArray(raw)) return null;
  const list = raw
    .map((v) => Number(v))
    .filter((n) => Number.isFinite(n) && n > 0)
    .map((n) => Math.min(720, Math.max(0.01, n)))
    .slice(0, 12);
  return list.length ? list : null;
}

/**
 * 收集所有发向主人私聊的主动消息时间戳（降序去重）：
 * 1. initiativeStore.friend_deliveries 中 status ∈ {confirmed, pending}
 * 2. autonomy.json history 中 status === 'enqueued' 且 targetKey === 'private:' + ownerQQ
 */
export function collectOwnerProactiveTimes({ friendDeliveries = [], autonomyHistory = [], ownerQQ = '' } = {}) {
  const owner = String(ownerQQ || '').trim();
  const times = [];
  for (const d of Array.isArray(friendDeliveries) ? friendDeliveries : []) {
    if (!d || (d.status !== 'confirmed' && d.status !== 'pending')) continue;
    const at = toEpochMs(d.finishedAt ?? d.finished_at ?? d.createdAt ?? d.created_at);
    if (at > 0) times.push(at);
  }
  if (owner) {
    const ownerKey = 'private:' + owner;
    for (const h of Array.isArray(autonomyHistory) ? autonomyHistory : []) {
      if (!h || h.status !== 'enqueued') continue;
      if (String(h.targetKey || '') !== ownerKey) continue;
      const at = toEpochMs(h.at);
      if (at > 0) times.push(at);
    }
  }
  return [...new Set(times)].sort((a, b) => b - a);
}

/**
 * 计算共享的未回复状态与冷却截止时间。
 * - 当 noReplyBackoffHours 未配置（null 或空数组）时，完全沿用固定 noReplyCooldownHours（默认 36h）。
 * - 当配置了阶梯数组（如 [6, 12, 24]）时，连续未回复 n 次取第 min(n, len)-1 档。
 * - 主人任一来信晚于最近一次主动消息（含晚回）即清零 streak 与冷却。
 */
export function computeNoReplyState({
  now = Date.now(),
  ownerIncomingAt = 0,
  friendDeliveries = [],
  autonomyHistory = [],
  ownerQQ = '',
  noReplyCooldownHours = 36,
  noReplyBackoffHours = null,
} = {}) {
  const nowMs = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const lastOwnerAt = toEpochMs(ownerIncomingAt);
  const backoffTiers = parseNoReplyBackoffHours(noReplyBackoffHours);
  const fixedHours = Number.isFinite(Number(noReplyCooldownHours))
    ? Math.min(720, Math.max(0, Number(noReplyCooldownHours)))
    : 36;
  const mode = backoffTiers ? 'backoff' : 'fixed';
  const proactiveTimes = collectOwnerProactiveTimes({ friendDeliveries, autonomyHistory, ownerQQ });

  if (!proactiveTimes.length) {
    return {
      mode,
      streak: 0,
      hoursCurrent: backoffTiers ? backoffTiers[0] : fixedHours,
      cooldownUntil: 0,
      active: false,
      lastProactiveAt: 0,
      lastProactiveReplied: true,
      backoffTiers,
    };
  }

  const latestAt = proactiveTimes[0];
  if (lastOwnerAt > latestAt) {
    return {
      mode,
      streak: 0,
      hoursCurrent: backoffTiers ? backoffTiers[0] : fixedHours,
      cooldownUntil: 0,
      active: false,
      lastProactiveAt: latestAt,
      lastProactiveReplied: true,
      backoffTiers,
    };
  }

  let streak = 0;
  for (const t of proactiveTimes) {
    if (lastOwnerAt > t) break;
    streak += 1;
  }

  let hoursCurrent;
  let cooldownUntil;
  if (backoffTiers) {
    const idx = Math.min(Math.max(1, streak), backoffTiers.length) - 1;
    hoursCurrent = backoffTiers[idx];
    cooldownUntil = latestAt + Math.round(hoursCurrent * HOUR_MS);
  } else {
    hoursCurrent = fixedHours;
    cooldownUntil = fixedHours > 0 ? latestAt + Math.round(fixedHours * HOUR_MS) : 0;
  }

  return {
    mode,
    streak,
    hoursCurrent,
    cooldownUntil,
    active: cooldownUntil > nowMs,
    lastProactiveAt: latestAt,
    lastProactiveReplied: false,
    backoffTiers,
  };
}
