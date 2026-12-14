import fs from 'node:fs';
import path from 'node:path';
import { readOneBotTokens, snowLumaHomeCandidates } from '../tools/qq/snowluma-conn.js';
import { shouldWakeConversation } from '../core/social-v2/index.js';
import { ChatGuard } from '../core/social-v2/chat-guard.js';
import { isAudioFileName } from '../tools/media/audio-transcribe.js';
import { extractCqJsonSummary } from '../core/memory/text-cleaner.js';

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
      return `[文件: ${name}]`;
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
    cleaned = cleaned.replace(/\[CQ:json,data=([^\]]+)\]/gi, (_, data) => extractCqJsonSummary(data));
    return { plain: cleaned, images: [], files, records, forwardIds: [], replyToMessageId: '', atTargets: [] };
  }
  const segs = Array.isArray(rawMsg) ? rawMsg : [];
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
      textParts.push(qq === 'all' ? '@全体成员 ' : `@${qq} `);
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
      textParts.push(`[文件: ${name}]`);
      files.push({
        name,
        size: Number(d.file_size || d.size || 0) || 0,
        fileId: String(d.file_id || d.id || ''),
        url: String(d.url || d.file_url || ''),
        busid: d.busid ?? '',
        fileHash: String(d.file_hash || ''),
      });
    } else if (t === 'mface' || t === 'face') {
      textParts.push('[表情]');
    } else if (t === 'forward' && d.id) {
      forwardIds.push(String(d.id));
      textParts.push(`[转发消息 id=${d.id}]`);
    } else if (t === 'json') {
      const card = extractCqJsonSummary(d.data || d);
      if (card) textParts.push(card);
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
  constructor({ getConfig, socialStore, waitQueue, memoryService, inboxStore = null, eventBus, logger, onOwnerCommand = null, mind = null, onebot = null }) {
    this.getConfig = getConfig;
    this.socialStore = socialStore;
    this.waitQueue = waitQueue;
    this.memoryService = memoryService;
    this.inboxStore = inboxStore;
    this.eventBus = eventBus;
    this.logger = logger;
    this.onOwnerCommand = onOwnerCommand;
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
    return this.eventBus.enqueue(task);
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
    if (this._quoteCache.has(id)) return this._quoteCache.get(id);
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
      }
    } catch {}
    if (!out && this.onebot?.call) {
      try {
        const data = await this.onebot.call('get_msg', { message_id: Number.isFinite(Number(id)) ? Number(id) : id });
        const segs = Array.isArray(data?.message) ? data.message : [];
        const text = segs
          .filter((seg) => seg && seg.type === 'text')
          .map((seg) => String(seg.data?.text || ''))
          .join('')
          .trim() || String(data?.raw_message || '').trim();
        const sender = String(data?.sender?.card || data?.sender?.nickname || data?.sender?.user_id || '对方');
        if (text) out = { sender, text: text.slice(0, 120) };
      } catch (err) {
        this.logger?.warn?.('triggers', 'qq.quote.lookup.failed', { error: err?.message ?? String(err) });
      }
    }
    if (!out) {
      try { this.logger?.warn?.('triggers', 'qq.quote.unresolved', { replyToMessageId: id }); } catch {}
    }
    this._quoteCache.set(id, out);
    if (this._quoteCache.size > 200) this._quoteCache.delete(this._quoteCache.keys().next().value);
    return out;
  }

  async _handleFrame(raw) {
    let ev;
    try { ev = JSON.parse(String(raw || '')); } catch { return; }
    if (ev.self_id) this.selfId = String(ev.self_id);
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
    const cfg = this.getConfig();
    const isOwner = Boolean(cfg.ownerQQ && String(msg.userId) === String(cfg.ownerQQ));
    const { st, item } = this.socialStore.appendInbound(msg.key, {
      ...msg,
      isOwner,
      hasMedia: Boolean(msg.images?.length || msg.files?.length || msg.records?.length),
    });
    this.waitQueue.notifyInbound(msg.key, item);
    this.mind?.observeIncoming?.({
      text: msg.plain,
      source: (cfg.ownerQQ && msg.key === 'private:' + cfg.ownerQQ) ? 'owner' : (msg.key.startsWith('group:') ? 'group' : 'private'),
      targetKey: msg.key,
    });
    this.memoryService?.appendMessage({
      conversationKey: msg.key,
      speakerId: msg.userId,
      speakerName: msg.sender,
      role: 'user',
      text: msg.plain,
      at: item.at,
    });

    const isPrivateOwner = msg.key === `private:${cfg.ownerQQ}`;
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
    const effectiveDebounceMs = baseDebounceMs > 0 && isMediaOnly ? Math.max(baseDebounceMs, 5500) : baseDebounceMs;

    // 若该会话正处于防抖合并窗口内，即使下一条碎句未单独 @ 机器人，也自动归并进同一轮唤醒
    if (this.pendingDebounces.has(msg.key) && baseDebounceMs > 0) {
      const bucket = this.pendingDebounces.get(msg.key);
      if (inbId) {
        try { this.inboxStore?.update(inbId, { status: 'pending' }); } catch {}
        bucket.inboxIds.push(inbId);
      }
      clearTimeout(bucket.timer);
      bucket.lines.push(line);
      bucket.lastQuery = msg.plain;
      bucket.timer = setTimeout(async () => {
        const current = this.pendingDebounces.get(msg.key);
        if (!current) return;
        this.pendingDebounces.delete(msg.key);
        const res = await this._enqueueGuarded(msg.key, {
          ...current.taskBase,
          eventSummary: current.lines.join('\n'),
          queryText: current.lastQuery,
          inboxIds: [...(current.inboxIds || [])],
        });
        for (const resolve of current.resolvers) resolve({ woken: true, debounced: current.lines.length, result: res });
      }, baseDebounceMs);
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
      conversationKey: msg.key,
      category: 'qq',
      audience: isPrivateOwner ? 'owner' : 'group',
      isOwner: isPrivateOwner,
      trusted: isPrivateOwner,
      peerId: msg.userId,
      ownerChat: isPrivateOwner,
      eventType: `qq:${decision.reason}`,
    };

    if (inbId) {
      try { this.inboxStore?.update(inbId, { status: 'pending' }); } catch {}
    }

    if (effectiveDebounceMs <= 0) {
      return await this._enqueueGuarded(msg.key, {
        ...taskBase,
        eventSummary: line,
        queryText: msg.plain,
        inboxIds: inbId ? [inbId] : [],
      });
    }

    const bucket = {
      lines: [line],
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
      targetUin: String(cfg.snowluma?.targetUin || ''),
      wsUrl: String(cfg.snowluma?.wsUrl || ''),
    };
  }
}
