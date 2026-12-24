import { bindOwnerEvidence, directRawText } from '../core/brain/owner-evidence.js';
import { isAsideText } from './media-aside.js';
import { ownerDelay } from './owner-latency.js';
import fs from 'node:fs';
import path from 'node:path';
import { readOneBotTokens, snowLumaHomeCandidates } from '../tools/qq/snowluma-conn.js';
import { shouldWakeConversation } from '../core/social-v2/index.js';
import { ChatGuard } from '../core/social-v2/chat-guard.js';
import { isAudioFileName } from '../tools/media/audio-transcribe.js';
import { parseShareCards, cardPlainLabel, SHARE_CARD_LIMITS, toPublicCard } from '../core/qq/share-card.js';
import { shareCardRegistry, shareCardRoleKey } from '../core/qq/share-card-registry.js';
import { videoAttachmentRegistry, isVideoAttachmentName } from '../core/qq/video-attachments.js';

function mergeShareCards(list) {
  const seen = new Set();
  const out = [];
  for (const c of Array.isArray(list) ? list : []) {
    if (!c) continue;
    const keyValue = c.ref ? 'r:' + c.ref : 't:' + c.kind + '|' + c.title + '|' + c.failureReason + '|' + c.url;
    if (seen.has(keyValue)) continue;
    seen.add(keyValue);
    out.push(c);
    if (out.length >= 16) break;
  }
  return out;
}

function decodeCqAttr(v) {
  return String(v || '')
    .replace(/&amp;/g, '&')
    .replace(/&#91;/g, '[')
    .replace(/&#93;/g, ']')
    .replace(/&#44;/g, ',');
}

function parseCqAttrs(attrs) {
  const rec = {};
  for (const part of String(attrs || '').split(',')) {
    const eq = part.indexOf('=');
    if (eq > 0) rec[part.slice(0, eq).trim()] = decodeCqAttr(part.slice(eq + 1).trim());
  }
  return rec;
}

export function parseOneBotMessage(rawMsg) {
  const cards = [];
  const pushCard = (c) => { if (c && cards.length < SHARE_CARD_LIMITS.maxCards) cards.push(c); };
  if (typeof rawMsg === 'string') {
    const files = [];
    const records = [];
    let cleaned = rawMsg.replace(/\[CQ:file,([^\]]+)\]/gi, (_, attrs) => {
      const rec = parseCqAttrs(attrs);
      const name = rec.name || rec.file || '未命名文件';
      files.push({
        name,
        size: Number(rec.size || rec.file_size || 0) || 0,
        fileId: String(rec.id || rec.file_id || ''),
        url: String(rec.url || rec.file_url || ''),
        busid: rec.busid ?? '',
        fileHash: String(rec.file_hash || ''),
      });
      return '[文件: ' + name + ']';
    });
    cleaned = cleaned.replace(/\[CQ:record,([^\]]+)\]/gi, (_, attrs) => {
      const rec = parseCqAttrs(attrs);
      records.push({
        file: String(rec.file || ''),
        fileId: String(rec.id || rec.file_id || ''),
        url: String(rec.url || rec.file_url || ''),
      });
      return '[语音]';
    });
    cleaned = cleaned.replace(/\[CQ:(?:json|xml|share),[^\]]+\]/gi, (whole) => {
      if (cards.length >= SHARE_CARD_LIMITS.maxCards) return '[分享卡片]';
      const got = parseShareCards(whole, { maxCards: 1 });
      if (!got.length) return '[分享卡片]';
      pushCard(got[0]);
      return cardPlainLabel(got[0]);
    });
    // 纯 JSON/XML 字符串（不经 CQ 包裹）也走同一解析器；普通文本保持原样。
    if (!cards.length && /^\s*[<{]/.test(cleaned)) {
      const got = parseShareCards(cleaned.trim(), { maxCards: SHARE_CARD_LIMITS.maxCards });
      if (got.length) {
        for (const c of got) pushCard(c);
        cleaned = got.map(cardPlainLabel).join('');
      }
    }
    return { plain: cleaned, images: [], files, records, forwardIds: [], replyToMessageId: '', atTargets: [], cards };
  }
  const segs = Array.isArray(rawMsg) ? rawMsg : (rawMsg && typeof rawMsg === 'object' && rawMsg.type ? [rawMsg] : []);
  const textParts = [];
  const images = [];
  const files = [];
  const records = [];
  const forwardIds = [];
  const atTargets = [];
  let replyToMessageId = '';

  for (const s of segs) {
    if (!s || typeof s !== 'object') continue;
    const t = String(s.type || '');
    const d = s.data || {};
    if (t === 'text') textParts.push(String(d.text || ''));
    else if (t === 'at') {
      const qq = String(d.qq || '');
      atTargets.push(qq);
      textParts.push(qq === 'all' ? '@全体成员 ' : '@' + qq + ' ');
    } else if (t === 'reply' && d.id) {
      replyToMessageId = String(d.id);
    } else if (t === 'image') {
      textParts.push('[图片]');
      if (d.url || d.file) images.push(String(d.url || d.file));
    } else if (t === 'record') {
      textParts.push('[语音]');
      records.push({
        file: String(d.file || ''),
        fileId: String(d.file_id || d.id || ''),
        url: String(d.url || d.file_url || ''),
      });
    } else if (t === 'file') {
      const name = String(d.name || d.file || '未命名文件');
      textParts.push('[文件: ' + name + ']');
      files.push({
        name,
        size: Number(d.file_size || d.size || 0) || 0,
        fileId: String(d.file_id || d.id || ''),
        url: String(d.url || d.file_url || ''),
        busid: d.busid ?? '',
        fileHash: String(d.file_hash || ''),
      });
    } else if (t === 'video') {
      textParts.push('[视频]');
      let vname = String(d.name || d.file_name || d.file || 'qq-video.mp4').replace(/[\u0000-\u001f\u007f]/g, ' ').trim() || 'qq-video.mp4';
      if (!/\.[A-Za-z0-9]{2,6}$/.test(vname)) vname += '.mp4';
      files.push({ name: vname, size: Number(d.file_size || d.size || 0) || 0, fileId: String(d.file_id || d.id || ''), url: String(d.url || d.file_url || ''), busid: d.busid ?? '', fileHash: String(d.file_hash || ''), fromVideo: true });
    } else if (t === 'mface' || t === 'face') {
      textParts.push('[表情]');
    } else if (t === 'forward' && d.id) {
      forwardIds.push(String(d.id));
      textParts.push('[转发消息 id=' + d.id + ']');
    } else if (t === 'json' || t === 'xml' || t === 'share') {
      if (cards.length >= SHARE_CARD_LIMITS.maxCards) { textParts.push('[分享卡片]'); continue; }
      const got = parseShareCards(Array.isArray(rawMsg) ? s : rawMsg, { maxCards: 1 });
      if (got.length) {
        pushCard(got[0]);
        textParts.push(cardPlainLabel(got[0]));
      } else {
        textParts.push('[分享卡片]');
      }
    }
  }
  return {
    plain: textParts.join('').trim(),
    images,
    files,
    records,
    forwardIds,
    replyToMessageId,
    atTargets,
    cards,
  };
}

/** 把「被引用的话」拼到入站正文前面，让她看得到在回哪一句。 */
export function formatQuotedPlain(quoted, plain) {
  const text = String(plain || '').trim();
  const qText = String(quoted?.text || '').trim();
  if (!qText) return text;
  const who = String(quoted?.sender || '对方').trim() || '对方';
  const head = '[引用 ' + who + '：' + qText.slice(0, 120) + ']';
  return text ? head + '\n' + text : head;
}

export class QqWsTrigger {
  constructor({ getConfig, socialStore, waitQueue, memoryService, inboxStore = null, eventBus, logger, onOwnerCommand = null, textHelper = null, subbrains = null, mind = null, onebot = null, reminderService = null, delegationService = null, paths = null }) {
    this.reminderService = reminderService;
    this.delegationService = delegationService;
    this.paths = paths;
    this.getConfig = getConfig;
    this.socialStore = socialStore;
    this.waitQueue = waitQueue;
    this.memoryService = memoryService;
    this.inboxStore = inboxStore;
    this.eventBus = eventBus;
    this.logger = logger;
    this.onOwnerCommand = onOwnerCommand;
    this.textHelper = textHelper;
    this.subbrains = subbrains;
    this.mind = mind;
    this.onebot = onebot;
    this._quoteCache = new Map();
    this.ws = null;
    this.running = false;
    this.connected = false;
    this.lastHeartbeatAt = 0;
    this.lastOpenAt = 0;
    this.lastError = '';
    this.lastCloseCode = 0;
    this.lastCloseReason = '';
    this.lastStaleAt = 0;
    this.reconnects = 0;
    this.reconnectTimer = null;
    this.heartbeatTimer = null;
    this.connectStartedAt = 0;
    this.backoffMs = 2000;
    this.selfId = '';
    // Identity learned only from a real inbound OneBot frame; never config-prefilled.
    this.observedSelfId = '';
    this.pendingDebounces = new Map();
    // 会话级聊天限制：私聊每条都唤醒，没有上限时两个 AI 会互呛到天亮（2026-12-05）。
    this.chatGuard = new ChatGuard(getConfig);
    this.lastChatGuardBlock = null;
  }

  _startHeartbeatWatchdog() {
    clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = setInterval(() => {
      this.checkHeartbeat();
      this._ensureConnected();
    }, 10_000);
    if (typeof this.heartbeatTimer.unref === 'function') this.heartbeatTimer.unref();
  }

  isStale(now = Date.now(), staleMs = 90_000) {
    if (!this.connected) return false;
    const refAt = Math.max(this.lastHeartbeatAt || 0, this.lastOpenAt || 0);
    return refAt > 0 && now - refAt > staleMs;
  }

  checkHeartbeat(now = Date.now(), { staleMs = 90_000 } = {}) {
    if (!this.running || !this.connected) return false;
    if (!this.isStale(now, staleMs)) return false;
    this.lastStaleAt = now;
    this.lastCloseReason = 'heartbeat_stale';
    this.logger?.warn('triggers', 'qq.ws.stale', {
      lastHeartbeatAt: this.lastHeartbeatAt,
      lastOpenAt: this.lastOpenAt,
      staleMs,
    });
    const staleWs = this.ws;
    this.connected = false;
    if (staleWs) {
      try { staleWs.close(); } catch {}
    }
    this._scheduleReconnect();
    return true;
  }

  /**
   * 兜底自愈：断线后如果只收到 error 而没有 close（或 close 回调丢了），
   * 原来的实现会停在 connected=false 再也不重连，云上就静默失联。
   * 心跳看门狗每 30 秒调一次这里：没有在连、也没有排队重连，就补一次。
   */
  _ensureConnected() {
    if (!this.running || this.connected) return false;
    if (this.reconnectTimer) return false;
    const attempting = this.ws && this.connectStartedAt > 0 && Date.now() - this.connectStartedAt < 45_000;
    if (attempting) return false;
    if (this.ws) {
      const dead = this.ws;
      this.ws = null;
      this.connected = false;
      try { dead.close(); } catch {}
    }
    this.logger?.warn('triggers', 'qq.ws.revive', {
      reconnects: this.reconnects,
      lastError: this.lastError,
      lastCloseReason: this.lastCloseReason,
    });
    this.backoffMs = 2000;
    this._scheduleReconnect();
    return true;
  }

  _resolveWsEndpoint() {
    const cfg = this.getConfig();
    const sl = cfg.snowluma || {};
    const targetUin = String(sl.targetUin || '').trim();
    if (targetUin && !this.selfId) this.selfId = targetUin;
    let wsUrl = String(sl.wsUrl || 'ws://127.0.0.1:3001').trim();
    let token = String(sl.wsToken || '').trim();
    if (!token) {
      for (const dir of snowLumaHomeCandidates({ cfg })) {
        const accounts = readOneBotTokens(dir);
        const hit = targetUin
          ? accounts.find((a) => String(a.uin) === targetUin && a.ws?.token)
          : accounts.find((a) => a.ws?.token);
        if (hit) {
          token = hit.ws.token;
          wsUrl = `ws://${hit.ws.host}:${hit.ws.port}`;
          this.selfId = hit.uin;
          break;
        }
      }
    }
    return { wsUrl, token };
  }

  start() {
    this.running = true;
    const cfg = this.getConfig();
    if (!cfg.snowluma?.enabled || cfg.qq?.enabled === false) return;
    this._startHeartbeatWatchdog();
    this._connect();
  }

  restart() {
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = null;
    if (this.ws) {
      const oldWs = this.ws;
      this.ws = null;
      try { oldWs.close(); } catch {}
    }
    this.connected = false;
    this.backoffMs = 2000;
    const cfg = this.getConfig();
    this.selfId = String(cfg.snowluma?.targetUin || '');
    if (!cfg.snowluma?.enabled || cfg.qq?.enabled === false) {
      this.running = false;
      return;
    }
    this.running = true;
    this._startHeartbeatWatchdog();
    this._connect();
  }

  stop() {
    this.running = false;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = null;
    for (const entry of this.pendingDebounces.values()) {
      clearTimeout(entry.timer);
    }
    this.pendingDebounces.clear();
    if (this.ws) {
      try { this.ws.close(); } catch {}
      this.ws = null;
    }
    this.connected = false;
  }

  /** 真正入队才计一次唤醒：防抖合并的碎句只算一轮，别把条数当轮数。 */
  _enqueueGuarded(key, task) {
    this.chatGuard.note(key);
    return this.eventBus.enqueue({ ...task, enqueuedAt: Date.now() });
  }

  async flushPending(key = '') {
    const keys = key ? [key] : [...this.pendingDebounces.keys()];
    const results = [];
    for (const k of keys) {
      const entry = this.pendingDebounces.get(k);
      if (!entry) continue;
      clearTimeout(entry.timer);
      this.pendingDebounces.delete(k);
      const summary = entry.lines.join('\n');
      const r = await this._enqueueGuarded(k, {
        ...entry.taskBase,
        eventSummary: summary,
        queryText: entry.lastQuery,
        cards: entry.cards || [],
        inboxIds: [...(entry.inboxIds || [])],
      });
      const packed = { woken: true, debounced: entry.lines.length, result: r };
      for (const resolve of entry.resolvers) resolve(packed);
      results.push(packed);
    }
    return results;
  }

  _scheduleReconnect() {
    if (!this.running) return;
    clearTimeout(this.reconnectTimer);
    this.reconnects += 1;
    const jitter = Math.round(this.backoffMs * (0.8 + Math.random() * 0.4));
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this._connect();
    }, jitter);
    this.backoffMs = Math.min(10000, this.backoffMs * 2);
  }

  _connect() {
    if (!this.running) return;
    this.reconnectTimer = null;
    const { wsUrl, token } = this._resolveWsEndpoint();
    try {
      const urlObj = new URL(wsUrl);
      if (token && !urlObj.searchParams.has('access_token')) {
        urlObj.searchParams.set('access_token', token);
      }
      const ws = new WebSocket(urlObj.toString());
      this.ws = ws;
      this.connectStartedAt = Date.now();
      ws.addEventListener('open', () => {
        this.connected = true;
        this.lastOpenAt = Date.now();
        // A new transport has no heartbeat or observed account yet. The open
        // timestamp gives the normal grace period via isStale(), not health.
        this.lastHeartbeatAt = 0;
        this.observedSelfId = '';
        this.lastError = '';
        this.backoffMs = 2000;
        this.logger?.info('triggers', 'qq.ws.open', { url: wsUrl });
      });
      ws.addEventListener('message', (ev) => {
        this._handleFrame(ev.data).catch((err) => {
          this.logger?.warn('triggers', 'qq.ws.frame_error', { error: err?.message ?? String(err) });
        });
      });
      ws.addEventListener('close', (ev) => {
        if (this.ws === ws) {
          this.ws = null;
          this.connected = false;
          const code = Number(ev?.code) || 0;
          const reason = String(ev?.reason || '');
          const onlineMs = this.lastOpenAt ? Math.max(0, Date.now() - this.lastOpenAt) : 0;
          this.lastCloseCode = code;
          if (reason || code) this.lastCloseReason = reason || `code=${code}`;
          else if (!this.lastCloseReason) this.lastCloseReason = 'closed';
          this.logger?.warn('triggers', 'qq.ws.close', { code, reason, onlineMs, url: wsUrl });
          this._scheduleReconnect();
        }
      });
      ws.addEventListener('error', (err) => {
        if (this.ws === ws) {
          this.lastError = err?.message || 'WS connection error';
          this.connected = false;
          this.logger?.warn('triggers', 'qq.ws.error', { error: this.lastError, url: wsUrl });
        }
      });
    } catch (err) {
      this.lastError = err?.message ?? String(err);
      this.logger?.warn('triggers', 'qq.ws.error', { error: this.lastError, url: wsUrl });
      this._scheduleReconnect();
    }
  }

  /**
   * 把「这条消息引用的是哪一句」查出来：
   *   1) 先查本地社交库（自己发过的、别人发过的都存了 messageId）；
   *   2) 查不到再问 SnowLuma get_msg（负 message_id 也合法）。
   * 查不到就返回 null，不影响正常收消息。
   */
  async _resolveQuoted(key, replyToMessageId) {
    const id = String(replyToMessageId || '').trim();
    if (!id) return null;
    const cacheKey = JSON.stringify([String(key || ''), id]);
    if (this._quoteCache.has(cacheKey)) return this._quoteCache.get(cacheKey);
    let out = null;
    try {
      const st = this.socialStore?.get?.(key);
      const pool = [...(st?.recentMessages || []), ...(st?.unread || [])];
      const hit = pool.find((m) => String(m.messageId || '') === id);
      if (hit) {
        out = {
          sender: hit.isSelf ? String(this.getConfig()?.selfName || '我') : String(hit.sender || '对方'),
          text: String(hit.plain || hit.text || '').trim().slice(0, 120),
        };
        if (Array.isArray(hit.cards) && hit.cards.length) out.cards = hit.cards;
      }
    } catch {}
    if (!out && this.onebot?.call) {
      try {
        const data = await this.onebot.call('get_msg', { message_id: Number.isFinite(Number(id)) ? Number(id) : id });
        // 用与正常入站相同的卡片清洗，避免 get_msg 的 CQ JSON/XML 原文进入引用。
        const parsedQuoted = parseOneBotMessage(data?.message ?? data?.raw_message ?? '');
        const text = String(parsedQuoted.plain || '').trim();
        const sender = String(data?.sender?.card || data?.sender?.nickname || data?.sender?.user_id || '对方');
        if (text || parsedQuoted.cards?.length) { out = { sender, text: (text || '[分享卡片]').slice(0, 120) }; if (parsedQuoted.cards?.length) out.cards = parsedQuoted.cards; }
      } catch (err) {
        this.logger?.warn?.('triggers', 'qq.quote.lookup.failed', { error: err?.message ?? String(err) });
      }
    }
    if (!out) {
      try { this.logger?.warn?.('triggers', 'qq.quote.unresolved', { replyToMessageId: id }); } catch {}
    }
    this._quoteCache.set(cacheKey, out);
    if (this._quoteCache.size > 200) this._quoteCache.delete(this._quoteCache.keys().next().value);
    return out;
  }

  async _handleFrame(raw) {
    let ev;
    try { ev = JSON.parse(String(raw || '')); } catch { return; }
    if (ev.self_id) {
      this.selfId = String(ev.self_id);
      this.observedSelfId = String(ev.self_id);
    }
    if (ev.post_type === 'meta_event' && ev.meta_event_type === 'heartbeat') {
      this.lastHeartbeatAt = Date.now();
      return;
    }
    if (ev.post_type === 'notice' && ev.notice_type === 'notify' && ev.sub_type === 'poke') {
      if (String(ev.target_id) !== String(this.selfId)) return;
      const cfgNow = this.getConfig();
      const uid = String(ev.user_id || '');
      const key = ev.group_id ? `group:${ev.group_id}` : `private:${uid}`;
      let pokeSender = uid;
      if (cfgNow.ownerQQ && uid === String(cfgNow.ownerQQ)) {
        pokeSender = cfgNow.ownerName || '主人';
      } else {
        try {
          const stNow = this.socialStore.get(key);
          const mem = (stNow.activeMembers || []).find((m) => String(m.userId) === uid);
          if (mem?.name) pokeSender = mem.name;
        } catch {}
        if (pokeSender === uid && this.socialStore?.file) {
          try {
            const cFile = path.join(path.dirname(this.socialStore.file), 'contacts.json');
            if (fs.existsSync(cFile)) {
              const rawC = JSON.parse(fs.readFileSync(cFile, 'utf8'));
              const list = Array.isArray(rawC) ? rawC : (Array.isArray(rawC?.contacts) ? rawC.contacts : []);
              const hit = list.find((c) => String(c?.uin) === uid);
              if (hit?.name) pokeSender = String(hit.name);
            }
          } catch {}
        }
      }
      await this.ingestEvent({
        key,
        userId: uid,
        sender: pokeSender,
        plain: '[拍一拍]',
        isPoke: true,
        isAtSelf: true,
      });
      return;
    }
    if (ev.post_type !== 'message') return;

    const cfg = this.getConfig();
    const userId = String(ev.user_id || '');
    if (userId && userId === String(this.selfId)) return;
    if ((cfg.qq?.denyUsers || []).map(String).includes(userId)) return;

    const isGroup = ev.message_type === 'group' && ev.group_id;
    const key = isGroup ? `group:${ev.group_id}` : `private:${userId}`;
    const allowGroups = (cfg.qq?.allowGroups || []).map(String).filter(Boolean);
    const allowPrivs = (cfg.qq?.allowPrivates || []).map(String).filter(Boolean);
    const allowAllWhenEmpty = cfg.qq?.allowAllWhenEmpty === true;
    const isOwnerSender = Boolean(cfg.ownerQQ && userId === String(cfg.ownerQQ));
    if (isGroup) {
      if (allowGroups.length ? !allowGroups.includes(String(ev.group_id)) : !allowAllWhenEmpty) return;
    } else {
      if (allowPrivs.length ? (!allowPrivs.includes(userId) && !isOwnerSender) : (!allowAllWhenEmpty && !isOwnerSender)) return;
    }

    const parsed = parseOneBotMessage(ev.message);
    const isOwnerUser = Boolean(cfg.ownerQQ && userId === String(cfg.ownerQQ));
    const sender = ev.sender?.card || ev.sender?.nickname || (isOwnerUser ? (cfg.ownerName || '主人') : userId);
    const isAtSelf = Boolean(this.selfId && parsed.atTargets.includes(String(this.selfId)));
    // 引用：QQ 的 reply 段只给 id，正文得自己查（本地库优先，get_msg 兜底），否则她只能看到「[引用]」不知道在回哪句
    const quoted = parsed.replyToMessageId ? await this._resolveQuoted(key, parsed.replyToMessageId) : null;
    await this.ingestEvent({
      key,
      userId,
      sender,
      messageId: String(ev.message_id || ''),
      plain: formatQuotedPlain(quoted, parsed.plain || String(ev.raw_message || '')),
      cards: parsed.cards || [],
      quotedCards: quoted?.cards || [],
      replyCommand: parsed.plain || '',
      // Feedback must contain only native current text/reply segments. Do not use formatted quoted text.
      feedbackText: Array.isArray(ev.message)&&ev.message.every(seg=>seg?.type==='text'||seg?.type==='reply')
        ? String(parsed.plain||'') : (typeof ev.message==='string'?String(directRawText(ev.message)||''):''),
      ownerRawText: directRawText(ev.message),
      ledgerText: Array.isArray(ev.message) ? ev.message.filter(s=>s.type==='text').map(s=>String(s.data?.text||'')).join(' ') : undefined,
      replyToText: quoted?.text || '',
      replyToSender: quoted?.sender || '',
      images: parsed.images,
      files: parsed.files,
      records: parsed.records,
      forwardIds: parsed.forwardIds,
      replyToMessageId: parsed.replyToMessageId,
      isAtSelf,
      isPoke: false,
    });
  }

  async ingestEvent(msg) {
    const receivedAt = Date.now();
    const cfg = this.getConfig();
    const id=String(msg.messageId||'');
    if(id&&!msg.isPoke){
      const key=JSON.stringify([cfg.characterId,msg.key,msg.userId,id]);
      this._recentIngress ||= new Map();
      if(this._recentIngress.has(key)||this.socialStore.hasInbound?.(msg.key,msg))return {woken:false,reason:'duplicate_message'};
      this._recentIngress.set(key,receivedAt);
      while(this._recentIngress.size>4096)this._recentIngress.delete(this._recentIngress.keys().next().value);
    }
    const isOwner = Boolean(cfg.ownerQQ && String(msg.userId) === String(cfg.ownerQQ));
    const ownerEvidence = bindOwnerEvidence(cfg,msg,receivedAt);
    if (isOwner && this.subbrains?.isEnabled?.()) {
      const sbResult = await this.subbrains.handleCommand(msg);
      if (sbResult) return { woken: false, handledCommand: 'subbrain', result: sbResult };
    }
    if (isOwner && this.textHelper) {
      const result = await this.textHelper.handle(msg);
      if (result) return {woken:false,handledCommand:'text_helper',result};
    }
    // Route confirmed financial requests before appending chat, memory or model context.
    const bookMode=cfg.work?.delegation?.enabled===true && cfg.work.delegation.bookMode===true;
    if(bookMode && isOwner && msg.key==='private:'+cfg.ownerQQ && this.delegationService && msg.messageId &&
       !msg.forwardIds?.length && !msg.replyToText && !msg.replyToMessageId && !this.eventBus?.isStopped?.()){
      const svc=this.delegationService;
      const raw=String(msg.replyCommand??msg.plain??'');
      const text=msg.ledgerText ?? (msg.files?.length?'':raw);
      const input={userId:msg.userId,conversationKey:msg.key,messageId:msg.messageId,text};
      let finance=false;
      try{
        for(const file of msg.files||[]){
          if(!/\.(csv|xlsx|tsv|xls|pdf|zip)$/i.test(file.name||'')) continue;
          const staged=await svc.stageInboundAttachment({...input,file,captionText:input.text});
          if(staged.material?.purposeTag==='ledger_tabular'||staged.material?.delegationId)finance=true;
        }
        await svc.awaitInflightStaging(msg.key);
        if(svc.handleBookCommand(input) || svc.resolveTrustedInbound(input)?.handled)
          return {woken:false,handledCommand:'ledger_update'};
        if(/账单|流水|账本|对账|纠正重复/.test(input.text)){
          const res=svc.createFromTrustedInbound(input);
          if(res.created||res.duplicate)return {woken:false,handledCommand:'ledger_start'};
        }
        if(finance)return {woken:false,handledCommand:'ledger_stage'};
      }catch(err){
        this.logger?.warn?.('delegation','book_inbound_failed',{code:err?.code||'book_error'});
        return {woken:false,handledCommand:'ledger_error'};
      }
    }
    // QQ 分享卡片：先注册为仅内存的临时引用；原始/签名 URL 不进会话、记忆或日志。
    let turnCards = [];
    try {
      const cardRoleKey = shareCardRoleKey(this.paths, cfg);
      if (Array.isArray(msg.cards) && msg.cards.length) {
        turnCards = shareCardRegistry.register({
          roleKey: cardRoleKey,
          sessionKey: msg.key,
          messageId: msg.messageId || '',
          cards: msg.cards,
        });
      }
      const refsSeen = new Set(turnCards.map((c) => c.ref).filter(Boolean));
      const quotedCards = Array.isArray(msg.quotedCards) ? msg.quotedCards : [];
      const missingQuoted = quotedCards.filter((c) => c && !c.ref);
      let resolvedQuotedCards = [];
      if (missingQuoted.length) {
        // get_msg 兜底拿到的被引用卡片未经过正常入站：补登记为临时引用，仍按当前角色/会话隔离。
        resolvedQuotedCards = shareCardRegistry.register({
          roleKey: cardRoleKey,
          sessionKey: msg.key,
          messageId: msg.replyToMessageId ? 'quoted:' + String(msg.replyToMessageId) : 'quoted:inline',
          cards: missingQuoted,
        });
      }
      const quotedPublic = [
        ...quotedCards.filter((c) => c && c.ref).map((c) => toPublicCard(c)),
        ...resolvedQuotedCards,
      ];
      // 引用答复只能复用「已存在且经注册表验证属于当前角色+当前会话」的引用；
      // 授权只追加到当前请求消息，不续期。伪造/别会话/别角色的 ref 绑定失败即丢弃。
      const boundQuoted = new Set(shareCardRegistry.bindMessage({
        roleKey: cardRoleKey,
        sessionKey: msg.key,
        messageId: msg.messageId || '',
        refs: quotedPublic.map((c) => c && c.ref).filter(Boolean),
      }));
      for (const pub of quotedPublic) {
        if (!pub || !pub.ref || refsSeen.has(pub.ref)) continue;
        if (!boundQuoted.has(pub.ref)) continue;
        refsSeen.add(pub.ref);
        turnCards.push(pub);
      }
      if (turnCards.length) {
        this.logger?.info?.('triggers', 'qq.share_card.parsed', {
          count: turnCards.length,
          kinds: turnCards.map((c) => c.kind).slice(0, 8),
          failures: turnCards.filter((c) => c.failureReason).map((c) => c.failureReason).slice(0, 8),
        });
      }
    } catch { turnCards = []; }
    let videoAttachmentRefs = [];
    try {
      const isOwnerPrivate = isOwner && String(msg.key) === ('private:' + String(cfg.ownerQQ || ''));
      const vidFiles = (Array.isArray(msg.files) ? msg.files : []).filter((f) => f && isVideoAttachmentName(f.name));
      if (isOwnerPrivate && vidFiles.length && msg.messageId) {
        const files = vidFiles.map((f) => ({
          name: f.name, size: f.size, fileId: f.fileId, fileHash: f.fileHash, busid: f.busid,
          resolveUrl: async () => {
            let u = String(f.url || '').trim();
            if (!u && f.fileId && this.onebot && typeof this.onebot.getPrivateFileUrl === 'function') {
              const got = await this.onebot.getPrivateFileUrl(msg.userId, f.fileId, f.fileHash).catch(() => null);
              u = String(got?.url || '').trim();
            }
            return u;
          },
        }));
        videoAttachmentRefs = videoAttachmentRegistry.register({ roleKey: shareCardRoleKey(this.paths, cfg), sessionKey: msg.key, messageId: msg.messageId, files });
      }
    } catch { videoAttachmentRefs = []; }
    let materialRefs = [];
    try {
      const isOwnerPrivateMat = isOwner && String(msg.key) === ('private:' + String(cfg.ownerQQ || ''));
      const nonVideoFiles = (Array.isArray(msg.files) ? msg.files : []).filter((f) => f && f.name && !isVideoAttachmentName(f.name));
      if (isOwnerPrivateMat && this.subbrains?.isDocOrTableEnabled?.() && nonVideoFiles.length && msg.messageId) {
        materialRefs = this.subbrains.registerInboundFiles({
          roleKey: shareCardRoleKey(this.paths, cfg),
          sessionKey: msg.key,
          ownerId: String(msg.userId || ''),
          messageId: String(msg.messageId),
          files: nonVideoFiles,
          onebotClient: this.onebot,
        });
      }
    } catch { materialRefs = []; }
    const { st, item } = this.socialStore.appendInbound(msg.key, {
      ...msg,
      cards: turnCards,
      isOwner,
      hasMedia: Boolean(msg.images?.length || msg.files?.length || msg.records?.length),
      videoAttachmentRefs,
      ...(materialRefs.length ? { materialRefs } : {}),
    });
    this.waitQueue.notifyInbound(msg.key, item);
    this.mind?.observeIncoming?.({
      text: msg.plain,
      source: (cfg.ownerQQ && msg.key === 'private:' + cfg.ownerQQ) ? 'owner' : (msg.key.startsWith('group:') ? 'group' : 'private'),
      targetKey: msg.key,
    });
    const verifiedDirect=typeof msg.ownerRawText==='string'&&!msg.isPoke&&!msg.forwardIds?.length&&!msg.replyToMessageId&&!msg.replyToText&&!msg.cards?.length&&!msg.quotedCards?.length&&!msg.images?.length&&!msg.files?.length&&!msg.records?.length ? msg.ownerRawText : '';
    this.memoryService?.appendMessage({
      conversationKey: msg.key,
      speakerId: msg.userId,
      speakerName: msg.sender,
      role: 'user',
      text: msg.plain,
      // Never turn a rendered quote, rich/media segment or unverified fallback into a self-assertion.
      factText: verifiedDirect,
      messageId:String(msg.messageId||''), roleKey:String(cfg.characterId||''),
      attachmentIds:[...new Set([
        ...(videoAttachmentRefs||[]).map(v=>typeof v==='string'?v:v?.ref||v?.id).filter(Boolean),
        ...(materialRefs||[]).map(v=>typeof v==='string'?v:v?.ref||v?.id).filter(Boolean),
        // Actual original message ID and media ordinal identify an attachment without retaining
        // temporary URLs, local paths, or inventing a claim that its bytes are available.
        ...[['image',msg.images],['file',msg.files],['record',msg.records],['forward',msg.forwardIds],['card',msg.cards]]
          .flatMap(([kind,rows])=>(Array.isArray(rows)?rows:[]).map((_,i)=>msg.messageId&&msg.userId?'qq:'+String(msg.userId)+':'+String(msg.messageId)+':'+kind+':'+i:'').filter(Boolean)),
      ])].slice(0,32),
      at: receivedAt,
    });

    const isPrivateOwner = msg.key === `private:${cfg.ownerQQ}`;
    // An inquiry only accepts the actual target's eligible private inbound. The service
    // verifies the exact outgoing receipt or task marker, and treats the body as data.
    if(!isOwner && msg.key.startsWith('private:') && typeof this.onOwnerInquiryInbound==='function'){
      try{await this.onOwnerInquiryInbound({...msg,receivedAt});}catch{}
    }
    // Feedback belongs to the authenticated incoming owner message, not to generated text
    // or a later model turn. Never merge quoted/forwarded content into this classification.
    if (isOwner && isPrivateOwner && !msg.isPoke && msg.messageId && !msg.forwardIds?.length &&
        !msg.cards?.length && !msg.records?.length && !msg.images?.length && !msg.files?.length &&
        typeof this.onLifeActionFeedback==='function') {
      const raw=typeof msg.feedbackText==='string'?msg.feedbackText:
        (typeof msg.ownerRawText==='string'&&msg.ownerRawText.trim()?msg.ownerRawText:
          (msg.replyToMessageId?String(msg.replyCommand||''):String(msg.plain||'')));
      if (raw.trim()) try {
        this.onLifeActionFeedback({isOwner:true,trusted:true,ownerChat:true,sessionKey:'owner:private',
          conversationKey:msg.key,peerId:msg.userId,eventType:'qq:owner',receivedAt,
          requestMessageId:String(msg.messageId),replyToMessageId:String(msg.replyToMessageId||''),queryText:raw});
      } catch {}
    }

    let delegationClaimed = false;
    if (!bookMode && isOwner && isPrivateOwner && this.delegationService && cfg?.work?.delegation?.enabled === true) {
      const cmdText = msg.replyCommand ?? msg.plain;
      const hasQuoted = Boolean(msg.replyToMessageId || msg.replyToText);
      const hasForward = Boolean(Array.isArray(msg.forwardIds) && msg.forwardIds.length > 0);
      if (Array.isArray(msg.files) && msg.files.length) {
        for (const f of msg.files) {
          try {
            const staged = await this.delegationService.stageInboundAttachment({
              userId: msg.userId,
              conversationKey: msg.key,
              messageId: msg.messageId || '',
              file: f,
              replyToMessageId: msg.replyToMessageId || '',
              captionText: cmdText || '',
            });
            if (staged?.material?.purposeTag === 'ledger_tabular' || staged?.material?.delegationId) delegationClaimed = true;
          } catch (err) {
            this.logger?.warn?.('delegation', 'material.stage_failed', { code: String(err?.code || 'stage_error').slice(0, 40) });
          }
        }
      }
      try {
        await this.delegationService.awaitInflightStaging?.(msg.key);
      } catch {}
      let resolvedReply = false;
      try {
        const resReply = this.delegationService.resolveTrustedInbound?.({
          userId: msg.userId,
          conversationKey: msg.key,
          messageId: msg.messageId || '',
          text: cmdText,
          replyToMessageId: msg.replyToMessageId || '',
        });
        resolvedReply = Boolean(resReply?.handled);
        if (resolvedReply) delegationClaimed = true;
      } catch (err) {
        this.logger?.warn?.('delegation', 'inbound.resolve_failed', { code: String(err?.code || 'resolve_error').slice(0, 40) });
      }
      if (!resolvedReply) {
        try {
          const created = this.delegationService.createFromTrustedInbound({
            userId: msg.userId,
            conversationKey: msg.key,
            messageId: msg.messageId || '',
            text: cmdText,
            isQuoted: hasQuoted,
            isForwarded: hasForward,
            replyToMessageId: msg.replyToMessageId || '',
          });
          if (created?.created || created?.duplicate) delegationClaimed = true;
        } catch (err) {
          this.logger?.warn?.('delegation', 'inbound.persist_failed', { code: String(err?.code || 'persist_error').slice(0, 40) });
        }
      }
    }
    if (isOwner && isPrivateOwner && msg.replyToMessageId && this.reminderService && !this.eventBus?.isStopped?.()) {
      const result = this.reminderService.handleReply({
        messageId: msg.replyToMessageId, text: msg.replyCommand ?? msg.plain,
      }, { isOwner: true, trusted: true, audience: 'owner', conversationKey: msg.key, sessionKey: msg.key });
      if (result) {
        if (!result.deduped && this.onebot && !this.eventBus?.isStopped?.()) {
          try { await this.onebot.sendPrivateMsg(cfg.ownerQQ, result.message); }
          catch (err) { this.logger?.warn?.('qq', 'reminder.confirm_failed', { code: err.code || 'send_error' }); }
        }
        return { woken: false, handledCommand: 'reminder_reply', result };
      }
    }
    if (isPrivateOwner && typeof this.onOwnerCommand === 'function') {
      const cmdRes = await this.onOwnerCommand(String(msg.plain || '').trim(), msg);
      if (cmdRes?.handled) {
        return { woken: false, handledCommand: cmdRes.type || 'owner_command', result: cmdRes };
      }
    }
    const inbKind = msg.isPoke
      ? 'poke'
      : (msg.records?.length ? 'voice' : (msg.images?.length ? 'image' : (msg.files?.length ? 'file' : 'msg')));
    const inbAudience = isPrivateOwner ? 'owner' : (msg.key.startsWith('group:') ? 'group' : 'private');
    const inbRes = this.inboxStore?.ingest({
      source: 'qq',
      channelKey: msg.key,
      kind: inbKind,
      dedupKey: msg.messageId ? `qq:${msg.messageId}` : '',
      senderId: msg.userId,
      senderName: msg.sender,
      summary: msg.plain || (msg.records?.length ? '[语音]' : (msg.images?.length ? '[图片]' : '[消息]')),
      detail: msg.plain || '',
      ref: {
        messageId: msg.messageId || '',
        imageCount: msg.images?.length || 0,
        fileCount: msg.files?.length || 0,
        recordCount: msg.records?.length || 0,
      },
      audience: inbAudience,
      priority: isPrivateOwner ? 'urgent' : 'normal',
      status: 'logged',
      ts: item.at,
    });
    const inbId = inbRes?.item?.id || '';

    const hasAudioFile = Array.isArray(msg.files) && msg.files.some((f) => isAudioFileName(f?.name));
    const isMediaOnly = Boolean(
      (msg.images?.length && (!msg.plain || msg.plain === '[图片]' || msg.plain === '[表情]'))
      || (msg.records?.length && (!msg.plain || msg.plain === '[语音]'))
      || (msg.files?.length && String(msg.plain || '').startsWith('[文件:')),
    );
    const isGroupMsg = String(msg.key || '').startsWith('group:');
    const senderLabel = (isOwner && isGroupMsg)
      ? `[主人] ${msg.sender || cfg.ownerName || '主人'}`
      : ((isOwner || msg.sender === msg.userId)
        ? String(msg.sender || msg.userId || '对方')
        : `${msg.sender}（${msg.userId}）`);
    const audioHint = (msg.records?.length || hasAudioFile) && msg.messageId
      ? `（含语音/音频，可调 qq(action="transcribe_audio", messageId="${msg.messageId}") 转写）`
      : '';
    const line = `${senderLabel}发来消息：${msg.plain}${audioHint}`;
    const baseDebounceMs = Math.max(0, Math.min(10000, Number(cfg.qq?.debounceMs ?? 2500) || 0));
    const effectiveDebounceMs = baseDebounceMs > 0 && isMediaOnly ? Math.max(baseDebounceMs, 5500) : ownerDelay(cfg, msg, baseDebounceMs);

    // 若该会话正处于防抖合并窗口内，即使下一条碎句未单独 @ 机器人，也自动归并进同一轮唤醒
    if (this.pendingDebounces.has(msg.key) && baseDebounceMs > 0) {
      const bucket = this.pendingDebounces.get(msg.key);
      if (inbId) {
        try { this.inboxStore?.update(inbId, { status: 'pending' }); } catch {}
        bucket.inboxIds.push(inbId);
      }
      clearTimeout(bucket.timer);
      bucket.taskBase.textOffer = this.textHelper?.offer?.(msg, bucket.taskBase.textOffer ?? null);
      bucket.taskBase.subbrainOffer = delegationClaimed ? null : this.subbrains?.offer?.(msg, bucket.taskBase.subbrainOffer ?? null, { videoAttachmentRefs });
      bucket.taskBase.asideText = bucket.taskBase.asideText && isAsideText(msg);
      bucket.taskBase.inboundSeq = item.seq;
      bucket.lines.push(line);
      bucket.cards = mergeShareCards([...(bucket.cards || []), ...turnCards]);
      bucket.lastQuery = msg.plain;
      const currentMessageId = String(msg.messageId || '');
      bucket.taskBase.requestMessageId = currentMessageId;
      // Never inherit evidence from a previous fragment after rebinding the message ID.
      bucket.taskBase.ownerEvidence = ownerEvidence;
      bucket.taskBase.archiveRequestText = verifiedDirect;
      bucket.taskBase.messageAt = receivedAt;
      bucket.taskBase.peerId = msg.userId;
      // 合并窗口里的旧卡/引用补登记到最新消息；当前消息无 id 时 bindMessage 拒绝，工具层随之 fail closed。
      shareCardRegistry.bindMessage({
        roleKey: shareCardRoleKey(this.paths, cfg),
        sessionKey: msg.key,
        messageId: currentMessageId,
        refs: (bucket.cards || []).map((c) => c && c.ref).filter(Boolean),
      });
      bucket.timer = setTimeout(async () => {
        const current = this.pendingDebounces.get(msg.key);
        if (!current) return;
        this.pendingDebounces.delete(msg.key);
        const res = await this._enqueueGuarded(msg.key, {
          ...current.taskBase,
          eventSummary: current.lines.join('\n'),
          queryText: current.lastQuery,
          cards: current.cards || [],
          inboxIds: [...(current.inboxIds || [])],
        });
        for (const resolve of current.resolvers) resolve({ woken: true, debounced: current.lines.length, result: res });
      }, effectiveDebounceMs < baseDebounceMs ? Math.min(1200, baseDebounceMs) : baseDebounceMs);
      return bucket.promise;
    }

    const decision = shouldWakeConversation({
      key: msg.key,
      st,
      item,
      cfg,
      selfName: cfg.selfName || '',
    });
    if (!decision.wake) return { woken: false, reason: decision.reason };

    // 会话级聊天限制（在入队/防抖之前）：被拦时消息已经 appendInbound，留在未读不会丢。
    // 主人豁免；AI 账号每小时最多 3 次、最小间隔 120 秒，用来掐断两个 bot 的秒回循环。
    const guardVerdict = this.chatGuard.allow({ key: msg.key, userId: msg.userId, isOwner });
    if (!guardVerdict.allowed) {
      this.lastChatGuardBlock = {
        at: Date.now(),
        key: msg.key,
        code: guardVerdict.code,
        error: guardVerdict.error,
        hint: guardVerdict.hint,
      };
      this.logger?.warn('triggers', 'qq.chat_guard.blocked', {
        key: msg.key,
        user: msg.userId,
        code: guardVerdict.code,
        hourCount: guardVerdict.hourCount,
        dayCount: guardVerdict.dayCount,
        error: guardVerdict.error,
      });
      return { woken: false, reason: guardVerdict.code, error: guardVerdict.error, hint: guardVerdict.hint };
    }

    const sessionKey = isPrivateOwner ? 'owner:private' : `qq:${msg.key}`;
    this.waitQueue.resetTurn(msg.key);

    const taskBase = {
      sessionKey,
      receivedAt,
      textOffer: isPrivateOwner && isOwner ? this.textHelper?.offer?.(msg) : null,
      subbrainOffer: (isPrivateOwner && isOwner && !delegationClaimed) ? this.subbrains?.offer?.(msg, null, { videoAttachmentRefs }) : null,
      asideText: isPrivateOwner && isOwner && isAsideText(msg),
      inboundSeq: item.seq,
      conversationKey: msg.key,
      category: 'qq',
      audience: isPrivateOwner ? 'owner' : 'group',
      isOwner: isPrivateOwner,
      trusted: isPrivateOwner,
      peerId: msg.userId,
      ownerChat: isPrivateOwner,
      eventType: `qq:${decision.reason}`,
      requestMessageId: msg.messageId || '',
      archiveRequestText:verifiedDirect, messageAt:receivedAt,
      ownerEvidence,
    };

    if (inbId) {
      try { this.inboxStore?.update(inbId, { status: 'pending' }); } catch {}
    }

    if (effectiveDebounceMs <= 0) {
      return await this._enqueueGuarded(msg.key, {
        ...taskBase,
        eventSummary: line,
        queryText: msg.plain,
        cards: [...turnCards],
        inboxIds: inbId ? [inbId] : [],
      });
    }

    const bucket = {
      lines: [line],
      cards: [...turnCards],
      lastQuery: msg.plain,
      inboxIds: inbId ? [inbId] : [],
      taskBase,
      timer: null,
      promise: null,
      resolvers: [],
    };
    bucket.promise = new Promise((resolve) => bucket.resolvers.push(resolve));
    this.pendingDebounces.set(msg.key, bucket);
    bucket.timer = setTimeout(async () => {
      const current = this.pendingDebounces.get(msg.key);
      if (!current) return;
      this.pendingDebounces.delete(msg.key);
      const res = await this._enqueueGuarded(msg.key, {
        ...current.taskBase,
        eventSummary: current.lines.join('\n'),
        queryText: current.lastQuery,
        cards: [...(current.cards || [])],
        inboxIds: [...(current.inboxIds || [])],
      });
      for (const resolve of current.resolvers) resolve({ woken: true, debounced: current.lines.length, result: res });
    }, effectiveDebounceMs);

    return bucket.promise;
  }

  status() {
    const cfg = this.getConfig();
    return {
      enabled: Boolean(cfg.snowluma?.enabled && cfg.qq?.enabled !== false),
      connected: this.connected,
      stale: this.isStale(),
      reconnects: this.reconnects,
      lastCloseCode: this.lastCloseCode,
      lastCloseReason: this.lastCloseReason,
      lastHeartbeatAt: this.lastHeartbeatAt,
      lastError: this.lastError,
      lastChatGuardBlock: this.lastChatGuardBlock,
      selfId: this.selfId,
      observedSelfId: this.observedSelfId,
      lastOpenAt: this.lastOpenAt,
      targetUin: String(cfg.snowluma?.targetUin || ''),
      wsUrl: String(cfg.snowluma?.wsUrl || ''),
    };
  }
}
