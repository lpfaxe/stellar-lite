/**
 * 分享卡片临时引用注册表：仅内存、按角色+会话+消息隔离、自动过期，永不写盘/日志。
 * 只有 qqcard:<随机> 引用会进入 plain/记忆/会话；带签名或登录参数的 URL 留在这里，
 * 由 bili/web 的受限读取工具凭当前角色取用。
 */
import crypto from 'node:crypto';
import path from 'node:path';
import { getShareCardFetchUrl, toPublicCard } from './share-card.js';

export const SHARE_CARD_REGISTRY_DEFAULTS = Object.freeze({ ttlMs: 10 * 60 * 1000, maxEntries: 300, maxCardsPerMessage: 8 });

export function shareCardRoleKey(paths = null, cfg = null) {
  if (paths && paths.dataDir) return 'home:' + path.resolve(String(paths.dataDir));
  return 'role:' + String((cfg && (cfg.characterId || cfg.role || cfg.instance)) || 'default');
}

/** 入站 key / run ctx 的私有、群聊、owner 别名归一到同一会话键；未知格式不猜。 */
export function normalizeShareCardSessionKey(value, { peerId = null } = {}) {
  let s = String(value ?? '').trim();
  if (!s || /[\u0000-\u001f\u007f]/.test(s)) return '';
  if (/^qq:/i.test(s)) s = s.slice(3).trim();
  if (/^owner:private$/i.test(s)) {
    const peer = String(peerId ?? '').trim();
    if (!peer || /[\u0000-\u001f\u007f]/.test(peer)) return '';
    return 'private:' + peer;
  }
  const known = s.match(/^(private|group):(.+)$/i);
  if (known) {
    const id = known[2].trim();
    if (!id || /[\u0000-\u001f\u007f]/.test(id)) return '';
    return known[1].toLowerCase() + ':' + id;
  }
  // 保留低层调用方的安全不透明会话名（如 s）；只信调用方传入的上下文，不接受模型参数补全。
  return /\s/.test(s) ? '' : s;
}

function normalizeShareCardMessageId(value) {
  // 与 AgentLoop 构造 ctx.requestMessageId 的截断保持一致，避免超长 id 两边不等。
  return String(value ?? '').trim().slice(0, 160);
}

/** 唯一可信作用域来源：ToolRegistry 原样透传的 execute ctx（非模型 args）。 */
export function shareCardScope(roleKey, ctx) {
  const rk = String(roleKey || 'role:default').trim() || 'role:default';
  const c = ctx && typeof ctx === 'object' && !Array.isArray(ctx) ? ctx : null;
  if (!c) return { ok: false, roleKey: rk, sessionKey: '', messageId: '' };
  const conv = c.conversationKey == null ? '' : String(c.conversationKey).trim();
  const rawSession = conv || (c.sessionKey == null ? '' : String(c.sessionKey));
  const sessionKey = normalizeShareCardSessionKey(rawSession, { peerId: c.peerId });
  const messageId = normalizeShareCardMessageId(c.requestMessageId);
  if (!sessionKey || !messageId) return { ok: false, roleKey: rk, sessionKey, messageId };
  return { ok: true, roleKey: rk, sessionKey, messageId };
}

function cardIdentity(card, fetchUrl) {
  return [
    'u', card.linkKind || '', card.bvid || '', String(card.page || 0), String(card.cid || ''),
    String(card.startSec || 0), card.url || '', fetchUrl || '',
  ].join('|');
}

export class ShareCardRegistry {
  constructor({ ttlMs = SHARE_CARD_REGISTRY_DEFAULTS.ttlMs, maxEntries = SHARE_CARD_REGISTRY_DEFAULTS.maxEntries, maxCardsPerMessage = SHARE_CARD_REGISTRY_DEFAULTS.maxCardsPerMessage, now = () => Date.now() } = {}) {
    this.ttlMs = Math.max(1000, Number(ttlMs) || SHARE_CARD_REGISTRY_DEFAULTS.ttlMs);
    this.maxEntries = Math.max(1, Number(maxEntries) || SHARE_CARD_REGISTRY_DEFAULTS.maxEntries);
    this.maxCardsPerMessage = Math.max(1, Number(maxCardsPerMessage) || SHARE_CARD_REGISTRY_DEFAULTS.maxCardsPerMessage);
    this._now = typeof now === 'function' ? now : () => Date.now();
    this._records = new Map();
    this._messages = new Map();
  }

  _purge() {
    const now = this._now();
    for (const [ref, rec] of this._records) if (!rec || rec.expiresAt <= now) this._records.delete(ref);
    for (const [mk, msg] of this._messages) if (!msg || msg.expiresAt <= now) this._messages.delete(mk);
  }

  _enforceCap() {
    let evicted = false;
    while (this._records.size > this.maxEntries) {
      const first = this._records.keys().next().value;
      this._records.delete(first);
      evicted = true;
    }
    if (evicted) this._messages.clear();
  }

  /**
   * 将解析出的卡片变为带临时引用的公共卡片。msgKey=(roleKey,sessionKey,messageId) 去重，
   * 重复投递复用同一引用；同一视频不同 P/cid/起始时间/地址保留为不同卡片。
   */
  register({ roleKey = '', sessionKey = '', messageId = '', cards = [] } = {}) {
    this._purge();
    const rk = String(roleKey || 'role:default');
    const sk = normalizeShareCardSessionKey(sessionKey);
    const mid = normalizeShareCardMessageId(messageId);
    const mk = mid ? rk + '\u0000' + sk + '\u0000' + mid : '';
    if (mk) {
      const cached = this._messages.get(mk);
      if (cached) return cached.cards.map((c) => toPublicCard(c));
    }
    const now = this._now();
    const out = [];
    const refs = [];
    const seen = new Set();
    for (const raw of Array.isArray(cards) ? cards : []) {
      if (out.length >= this.maxCardsPerMessage) break;
      if (!raw || typeof raw !== 'object') continue;
      const f = getShareCardFetchUrl(raw);
      if (!f) {
        const pub = toPublicCard(raw);
        const id = 'x|' + pub.kind + '|' + pub.title + '|' + pub.failureReason + '|' + pub.url;
        if (seen.has(id)) continue;
        seen.add(id);
        out.push(pub);
        continue;
      }
      const id = cardIdentity(raw, f);
      if (seen.has(id)) continue;
      seen.add(id);
      let ref = 'qqcard:' + crypto.randomBytes(9).toString('hex');
      while (this._records.has(ref)) ref = 'qqcard:' + crypto.randomBytes(9).toString('hex');
      const pub = { ...toPublicCard(raw), ref };
      this._records.set(ref, { roleKey: rk, sessionKey: sk, messageId: mid, messageIds: new Set(mid ? [mid] : []), fetchUrl: f, card: pub, expiresAt: now + this.ttlMs });
      refs.push(ref);
      out.push(pub);
    }
    if (mk && refs.length) this._messages.set(mk, { refs, cards: out.map((c) => ({ ...c })), expiresAt: now + this.ttlMs });
    this._enforceCap();
    return out.map((c) => ({ ...c }));
  }

  /** 只允许登记时的同一角色、同一会话、当前（或已验证同会话引用）消息解析；拒绝原因合并。 */
  resolve(ref, { roleKey = '', context = null } = {}) {
    this._purge();
    const rec = this._records.get(String(ref || ''));
    if (!rec) return { ok: false, reason: 'unavailable' };
    const scope = shareCardScope(roleKey, context);
    if (!scope.ok || rec.roleKey !== scope.roleKey || rec.sessionKey !== scope.sessionKey) return { ok: false, reason: 'unavailable' };
    if (!(rec.messageIds instanceof Set) || !rec.messageIds.has(scope.messageId)) return { ok: false, reason: 'unavailable' };
    return { ok: true, fetchUrl: rec.fetchUrl, card: { ...rec.card }, sessionKey: rec.sessionKey, messageId: rec.messageId, matchedMessageId: scope.messageId };
  }

  /**
   * 仅在可信入站层使用：给同角色、同会话的现存引用追加当前消息的读取授权。
   * 只接受明确列出的 refs；绝不延长 expiresAt，也绝不把别会话/别角色的 ref 绑进来。
   */
  bindMessage({ roleKey = '', sessionKey = '', messageId = '', refs = [] } = {}) {
    this._purge();
    const rk = String(roleKey || 'role:default');
    const sk = normalizeShareCardSessionKey(sessionKey);
    const mid = normalizeShareCardMessageId(messageId);
    if (!sk || !mid || !Array.isArray(refs)) return [];
    const bound = [];
    const seen = new Set();
    for (const rawRef of refs) {
      const ref = String(rawRef || '');
      if (seen.has(ref)) continue;
      seen.add(ref);
      const rec = this._records.get(ref);
      if (!rec || rec.roleKey !== rk || rec.sessionKey !== sk || !(rec.messageIds instanceof Set)) continue;
      rec.messageIds.add(mid);
      bound.push(ref);
    }
    return bound;
  }

  stats() {
    this._purge();
    return { records: this._records.size, messages: this._messages.size, ttlMs: this.ttlMs, maxEntries: this.maxEntries };
  }

  reset() {
    this._records.clear();
    this._messages.clear();
  }
}

export const shareCardRegistry = new ShareCardRegistry();
export const isShareCardRef = (value) => /^qqcard:[0-9a-f]{12,64}$/i.test(String(value ?? '').trim());

/** 工具入口：不是 qqcard: 引用就原样返回；是引用则仅凭可信 options.context 解析，错误不携带 URL/正文。 */
export function resolveShareCardInput(value, options = {}) {
  const s = String(value ?? '').trim();
  if (!isShareCardRef(s)) return { isRef: false, url: s, card: null, ref: '' };
  const opts = options && typeof options === 'object' && !Array.isArray(options) ? options : {};
  const got = shareCardRegistry.resolve(s, { roleKey: opts.roleKey, context: opts.context });
  if (!got.ok) throw new Error('分享卡片临时引用无效、已过期或不属于当前会话，请重新发送原卡片');
  return { isRef: true, url: got.fetchUrl, card: got.card, ref: s };
}
