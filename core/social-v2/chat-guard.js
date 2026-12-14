// 聊天限制（qq.chatGuard）的纯逻辑 + 进程内计数器。
//
// 背景（2026-12-05）：主人临时把原版 Stellar 的 Vela（8888000104）放进白名单做测试，
// 两个 AI 开始互相秒回，30 条消息每条几秒内回一条，直到主人手动停用。
// 本项目的 wake-engine 对每条私聊都返回 wake=true，没有会话级上限；
// 这条会话级限速补上「AI 账号每小时最多几次、两次之间至少隔多久」，
// 主人会话豁免，普通会话有小时/日上限。被拦的消息留在未读，下一条被允许的消息会带着它们一起醒。
//
// 2026-12-05 决定：AI 账号默认每小时 3 次、最小间隔 120 秒——互呛在第二句就被掐断。

export const DEFAULT_CHAT_GUARD = Object.freeze({
  enabled: true,
  maxRepliesPerHour: 40,
  maxRepliesPerDay: 200,
  botPeers: [],
  botMaxRepliesPerHour: 3,
  botMinGapMs: 120000,
});

function clampInt(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

function boolOr(value, fallback) {
  return typeof value === 'boolean' ? value : fallback;
}

/** config.json 是手改的，字段可能缺失/写错类型；统一收敛成完整配置。 */
export function normalizeChatGuard(raw) {
  const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const peers = Array.isArray(source.botPeers) ? source.botPeers : [];
  return {
    enabled: boolOr(source.enabled, DEFAULT_CHAT_GUARD.enabled),
    maxRepliesPerHour: clampInt(source.maxRepliesPerHour, DEFAULT_CHAT_GUARD.maxRepliesPerHour, 1, 1000),
    maxRepliesPerDay: clampInt(source.maxRepliesPerDay, DEFAULT_CHAT_GUARD.maxRepliesPerDay, 1, 10000),
    // QQ 号按字符串比，避免 8888000104 与 "8888000104" 被当成两个账号。
    botPeers: peers.map((v) => String(v || '').trim()).filter(Boolean),
    botMaxRepliesPerHour: clampInt(source.botMaxRepliesPerHour, DEFAULT_CHAT_GUARD.botMaxRepliesPerHour, 1, 100),
    botMinGapMs: clampInt(source.botMinGapMs, DEFAULT_CHAT_GUARD.botMinGapMs, 0, 3600000),
  };
}

function localDayStart(now) {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/**
 * 判断一次唤醒是否被聊天限制拦住（纯函数）。
 * @param {object} opts
 * @param {string} [opts.key]     会话 key（private:<uin> / group:<gid>）
 * @param {string} [opts.uin]     对方 QQ 号；缺省从 private: key 取
 * @param {number[]} [opts.times] 最近唤醒时间线
 * @param {number} [opts.now]
 * @param {object} [opts.guard]   原始 chatGuard 配置
 * @param {boolean} [opts.exempt] 主人会话传 true
 */
export function evaluateChatGuard(opts = {}) {
  const now = Number(opts.now) || Date.now();
  const guard = normalizeChatGuard(opts.guard);
  const key = String(opts.key || '');
  const uin = String(opts.uin || (key.startsWith('private:') ? key.slice('private:'.length) : ''));
  const times = (Array.isArray(opts.times) ? opts.times : [])
    .map((t) => Number(t))
    .filter((t) => Number.isFinite(t) && t > 0);
  const dayStart = localDayStart(now);
  const dayTimes = times.filter((t) => t >= dayStart && t <= now);
  const hourTimes = times.filter((t) => t > now - 3600000 && t <= now);
  const base = { allowed: true, hourCount: hourTimes.length, dayCount: dayTimes.length };

  if (opts.exempt === true || guard.enabled === false) return base;

  if (guard.botPeers.includes(uin)) {
    if (hourTimes.length >= guard.botMaxRepliesPerHour) {
      const oldest = hourTimes[hourTimes.length - guard.botMaxRepliesPerHour];
      return Object.assign({}, base, {
        allowed: false,
        code: 'chat_guard.bot_hour_limit',
        error: '对方是 AI 账号 ' + uin + '：本小时已自动回应 ' + hourTimes.length + ' 次（上限 ' + guard.botMaxRepliesPerHour + ' 次）',
        hint: '消息已保留在未读；等额度恢复后随下一条消息一起处理。要立刻对话，请主人用自己的账号发。',
        retryAfterMs: Math.max(1000, oldest + 3600000 - now),
      });
    }
    if (guard.botMinGapMs > 0 && hourTimes.length > 0) {
      const last = Math.max.apply(null, hourTimes);
      if (now - last < guard.botMinGapMs) {
        return Object.assign({}, base, {
          allowed: false,
          code: 'chat_guard.bot_min_gap',
          error: '对方是 AI 账号 ' + uin + '：距上次回应不足 ' + Math.round(guard.botMinGapMs / 1000) + ' 秒，先不接',
          hint: '这条消息已保留在未读；两条 AI 秒回会无限互呛，至少隔开后再接。主人找她用主人自己的账号即可。',
          retryAfterMs: Math.max(1000, last + guard.botMinGapMs - now),
        });
      }
    }
  }

  if (hourTimes.length >= guard.maxRepliesPerHour) {
    const oldest = hourTimes[hourTimes.length - guard.maxRepliesPerHour];
    return Object.assign({}, base, {
      allowed: false,
      code: 'chat_guard.hour_limit',
      error: '本会话一小时已醒 ' + hourTimes.length + ' 次（上限 ' + guard.maxRepliesPerHour + ' 次）',
      hint: '消息留在未读，不会丢；等这一小时过去后再处理。确实急事请主人直接找她。',
      retryAfterMs: Math.max(1000, oldest + 3600000 - now),
    });
  }
  if (dayTimes.length >= guard.maxRepliesPerDay) {
    return Object.assign({}, base, {
      allowed: false,
      code: 'chat_guard.day_limit',
      error: '本会话今天已醒 ' + dayTimes.length + ' 次（上限 ' + guard.maxRepliesPerDay + ' 次）',
      hint: '今天这个会话先停；消息留在未读。明天额度恢复后再接。',
      retryAfterMs: Math.max(1000, dayStart + 86400000 - now),
    });
  }
  return base;
}

/** 进程内计数：key -> 最近 24h 的唤醒时间。重启清零（上限只用于止损，不需要持久化）。 */
export class ChatGuard {
  constructor(getConfig) {
    this.getConfig = typeof getConfig === 'function' ? getConfig : () => ({});
    this.history = new Map();
  }

  config() {
    const cfg = this.getConfig() || {};
    return normalizeChatGuard(cfg.qq?.chatGuard);
  }

  times(key, refNow = Date.now()) {
    const list = this.history.get(key) || [];
    const base = Number(refNow) || Date.now();
    const cutoff = base - 86400000;
    return list.filter((t) => t >= cutoff);
  }

  /** 该不该叫醒她。isOwner=true 时直接放行（主人不受限）。 */
  allow({ key, userId, isOwner = false, now = Date.now() } = {}) {
    const verdict = evaluateChatGuard({
      key,
      uin: userId,
      times: this.times(key, now),
      now,
      guard: this.config(),
      exempt: isOwner,
    });
    return verdict;
  }

  /** 记一次真正入队的唤醒。 */
  note(key, now = Date.now()) {
    const ts = Number(now) || Date.now();
    const list = this.times(key, ts);
    list.push(ts);
    this.history.set(key, list.slice(-500));
  }

  status(key, now = Date.now()) {
    const times = this.times(key, now);
    return { key, hourCount: times.filter((t) => t > now - 3600000).length, dayCount: times.filter((t) => t >= localDayStart(now)).length };
  }
}
