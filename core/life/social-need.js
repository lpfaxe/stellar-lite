// P1：角色“想念分量”socialNeed（纯函数、无 IO、不改既有八维驱力规则与状态）。
// 方向与旧“社交”驱力相反：距离上次与主人双向互动越久，想念值越高；若刚主动发过未获回复且在退避期内，则温和压低至 <=30。
const HOUR_MS = 3600_000;

export const DEFAULT_SOCIAL_CONFIG = Object.freeze({
  needEnabled: false,
  needH0Hours: 2,
  needTauHours: 8,
  seedMode: 'off',
  seedRetired: true,
  minNeed: 40,
  maxSeedsPerDay: 3,
  shareCards: false,
});

function clampNum(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function clampInt(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

export function normalizeSocialConfig(raw = {}) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  return {
    needEnabled: src.needEnabled === true,
    needH0Hours: clampNum(src.needH0Hours, DEFAULT_SOCIAL_CONFIG.needH0Hours, 0, 24),
    needTauHours: clampNum(src.needTauHours, DEFAULT_SOCIAL_CONFIG.needTauHours, 1, 72),
    // Historical seed settings are inert; retain thresholds for compatibility only.
    seedMode: 'off',
    seedRetired: true,
    minNeed: clampNum(src.minNeed, DEFAULT_SOCIAL_CONFIG.minNeed, 0, 100),
    maxSeedsPerDay: clampInt(src.maxSeedsPerDay, DEFAULT_SOCIAL_CONFIG.maxSeedsPerDay, 0, 20),
    shareCards: src.shareCards === true,
  };
}

/**
 * 纯函数计算想念分量。
 * - 安静时段不影响 value（硬门禁另管）。
 * - 无互动记录按 h = 24 小时计算。
 * - 若最近一次主动消息未获回复且距今 < noReplyBackoff 当前档小时数：suppressed = true，value = min(value, 30)。
 */
export function computeSocialNeed({
  now = Date.now(),
  lastOwnerInteractionAt = 0,
  lastProactiveAt = 0,
  lastProactiveReplied = undefined,
  noReplyBackoffHours = undefined,
  cfg = {},
} = {}) {
  const nowMs = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const socialCfg = normalizeSocialConfig(cfg);
  const h0 = socialCfg.needH0Hours;
  const tau = socialCfg.needTauHours;

  const lastInteract = Number(lastOwnerInteractionAt) || 0;
  const hasRecord = Number.isFinite(lastInteract) && lastInteract > 0;
  const hoursSinceRaw = hasRecord ? Math.max(0, (nowMs - lastInteract) / HOUR_MS) : 24;
  const hoursSince = Number(hoursSinceRaw.toFixed(2));

  let value = hoursSinceRaw <= h0
    ? 0
    : Math.round(100 * (1 - Math.exp(-(hoursSinceRaw - h0) / tau)));
  value = Math.min(100, Math.max(0, value));

  const lastProactive = Number(lastProactiveAt) || 0;
  const rawBackoff = noReplyBackoffHours !== undefined
    ? Number(noReplyBackoffHours)
    : Number(cfg?.noReplyBackoffHours ?? cfg?.noReplyCooldownHours ?? 36);
  const backoffHours = Number.isFinite(rawBackoff) ? Math.max(0, rawBackoff) : 36;
  const replied = lastProactiveReplied !== undefined
    ? Boolean(lastProactiveReplied)
    : (lastProactive > 0 ? lastInteract > lastProactive : true);

  let suppressed = false;
  let reason = hasRecord ? (hoursSinceRaw <= h0 ? 'recent_interaction' : 'missing_owner') : 'no_record_default_24h';

  if (lastProactive > 0 && !replied && backoffHours > 0) {
    const elapsedMs = nowMs - lastProactive;
    if (elapsedMs >= 0 && elapsedMs < backoffHours * HOUR_MS) {
      suppressed = true;
      value = Math.min(value, 30);
      reason = 'no_reply_suppressed';
    }
  }

  return { value, hoursSince, suppressed, reason };
}
