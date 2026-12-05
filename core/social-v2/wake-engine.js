import { assessFishDensity, DEFAULT_QQ_FISH_GUARD } from './fish-guard.js';

export function shouldWakeConversation({ key, st, item, cfg = {}, selfName = '' }) {
  if (!item || item.isSelf) return { wake: false, reason: 'self' };

  const text = String(item.plain || item.text || '').trim();
  const isGroup = String(key).startsWith('group:');
  const wc = st.wakeConfig || {};
  const tr = wc.triggers || {};

  // 主动模式且未过期
  if (wc.mode === 'active') {
    const until = wc.sleepUntil ? Date.parse(wc.sleepUntil) : NaN;
    if (wc.infinite || (Number.isFinite(until) && until > Date.now())) {
      return { wake: true, reason: 'active-mode' };
    }
  }

  // 鱼群保护检查（直接 @ / 主人可按配置放行）
  if (isGroup && cfg.capabilities?.fishGuard !== false) {
    const guard = assessFishDensity(
      (st.recentMessages || []).slice(-20).map((m) => ({
        sender: m.sender,
        userId: m.userId,
        isSelf: m.isSelf,
        at: m.at,
      })),
      { guard: DEFAULT_QQ_FISH_GUARD, groupId: String(key).replace(/^group:/, '') },
    );
    const bypass = Boolean(DEFAULT_QQ_FISH_GUARD.bypassDirectAddress && (item.isAtSelf || item.isOwner));
    if (guard.triggered && !bypass) {
      return { wake: false, reason: 'fish-guard:' + (guard.reasons?.[0] || 'dense') };
    }
  }

  if (item.isOwner) return { wake: true, reason: 'owner' };
  if (tr.atMention !== false && item.isAtSelf) return { wake: true, reason: 'at-mention' };
  if (tr.poke !== false && item.isPoke) return { wake: true, reason: 'poke' };
  if (tr.anyMessage === true) return { wake: true, reason: 'any-message' };
  if (Array.isArray(tr.speakerIds) && tr.speakerIds.includes(String(item.userId || ''))) {
    return { wake: true, reason: 'speaker-id' };
  }
  if (tr.nameMention !== false && selfName && text.toLowerCase().includes(selfName.toLowerCase())) {
    return { wake: true, reason: 'name-mention' };
  }
  if (Array.isArray(tr.keywords) && tr.keywords.some((kw) => kw && text.includes(kw))) {
    return { wake: true, reason: 'keyword' };
  }
  // 私聊默认收到真人消息即唤醒
  if (!isGroup) return { wake: true, reason: 'private-message' };
  if (tr.question !== false && /[?？吗呢啊]$/.test(text) && text.length >= 4) {
    return { wake: true, reason: 'question' };
  }
  const prob = Number(tr.probability ?? cfg.qq?.wake?.probability ?? 0.05);
  if (prob > 0 && Math.random() < prob) {
    return { wake: true, reason: 'probability' };
  }
  return { wake: false, reason: 'dormant' };
}
