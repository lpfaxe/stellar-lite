import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { atomicWriteJson } from '../config.js';
import { normalizeClosureRecord } from './conversation-closure.js';
import { toPublicCard } from '../qq/share-card.js';

export function defaultWakeConfig() {
  return {
    mode: 'sleep',
    infinite: true,
    sleepUntil: null,
    triggers: {
      atMention: true,
      nameMention: true,
      keywords: [],
      question: true,
      poke: true,
      speakerIds: [],
      anyMessage: false,
      probability: 0.05,
    },
  };
}

export function normalizeWakeConfig(raw = {}) {
  const base = defaultWakeConfig();
  const tr = raw?.triggers && typeof raw.triggers === 'object' ? raw.triggers : {};
  const mode = raw?.mode === 'active' ? 'active' : 'sleep';
  const infinite = raw?.infinite !== false;
  const prob = Number(tr.probability);
  return {
    mode,
    infinite,
    sleepUntil: raw?.sleepUntil || null,
    triggers: {
      atMention: tr.atMention !== false,
      nameMention: tr.nameMention !== false,
      keywords: Array.isArray(tr.keywords) ? tr.keywords.map((x) => String(x || '').trim()).filter(Boolean).slice(0, 30) : base.triggers.keywords,
      question: tr.question !== false,
      poke: tr.poke !== false,
      speakerIds: Array.isArray(tr.speakerIds) ? tr.speakerIds.map((x) => String(x || '').trim()).filter((x) => /^\d{4,15}$/.test(x)).slice(0, 20) : [],
      anyMessage: tr.anyMessage === true,
      probability: Number.isFinite(prob) ? Math.max(0, Math.min(1, prob)) : base.triggers.probability,
    },
  };
}

export class SocialV2Store {
  constructor(stateDir) {
    this.file = path.join(stateDir, 'social-v2.json');
    this.data = this._load();
    this._saveTimer = null;
    this._dirty = false;
  }

  _load() {
    if (!fs.existsSync(this.file)) return { version: 1, conversations: {} };
    try {
      const parsed = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      return parsed && typeof parsed === 'object' ? { version: 1, conversations: parsed.conversations || {} } : { version: 1, conversations: {} };
    } catch {
      return { version: 1, conversations: {} };
    }
  }

  _save() {
    if (this._saveTimer) {
      clearTimeout(this._saveTimer);
      this._saveTimer = null;
    }
    this._dirty = false;
    atomicWriteJson(this.file, this.data);
  }

  _scheduleSave(delayMs = 80) {
    this._dirty = true;
    if (this._saveTimer) return;
    this._saveTimer = setTimeout(() => {
      this._saveTimer = null;
      if (!this._dirty) return;
      this._dirty = false;
      try { atomicWriteJson(this.file, this.data); } catch {}
    }, delayMs);
    if (typeof this._saveTimer.unref === 'function') this._saveTimer.unref();
  }

  flush() {
    if (this._saveTimer) {
      clearTimeout(this._saveTimer);
      this._saveTimer = null;
    }
    if (this._dirty) {
      this._dirty = false;
      atomicWriteJson(this.file, this.data);
    }
  }

  get(key) {
    const k = String(key || '').trim();
    if (!k) throw new Error('会话 key 不能为空');
    if (!this.data.conversations[k]) {
      this.data.conversations[k] = {
        key: k,
        agentToken: crypto.randomBytes(16).toString('hex'),
        nextSeq: 1,
        readThroughSeq: 0,
        lastIncomingAt: 0,
        lastAiReplyAt: 0,
        preSleepWaitSatisfied: false,
        preSleepWaitStartedAt: 0,
        unread: [],
        recentMessages: [],
        activeTopic: '',
        pendingThought: '',
        memberImpressions: {},
        wakeConfig: defaultWakeConfig(),
        closure: null,
        activeMembers: [],
      };
      this._save();
    }
    return this.data.conversations[k];
  }

  all() {
    return Object.values(this.data.conversations);
  }

  hasInbound(key,msg) {
    const id=String(msg?.messageId||'');
    const st=this.data.conversations[key];
    return Boolean(id&&!msg?.isPoke&&st?.recentMessages?.some(x=>x.messageId===id&&x.userId===String(msg.userId||'')&&!x.isSelf));
  }

  appendInbound(key, msg = {}) {
    const st = this.get(key);
    if(this.hasInbound(key,msg)){
      const item=st.recentMessages.find(x=>x.messageId===String(msg.messageId)&&x.userId===String(msg.userId||'')&&!x.isSelf);
      return {st,item,duplicate:true};
    }
    const seq = st.nextSeq++;
    const item = {
      seq,
      at: Number(msg.at) || Date.now(),
      messageId: String(msg.messageId || ''),
      userId: String(msg.userId || ''),
      sender: String(msg.sender || msg.userId || '群友'),
      text: String(msg.text || ''),
      plain: String(msg.plain || msg.text || ''),
      isSelf: Boolean(msg.isSelf),
      isAtSelf: Boolean(msg.isAtSelf),
      isPoke: Boolean(msg.isPoke),
      isOwner: Boolean(msg.isOwner),
      replyToMessageId: msg.replyToMessageId ? String(msg.replyToMessageId) : '',
      replyToText: msg.replyToText ? String(msg.replyToText).slice(0, 200) : '',
      replyToSender: msg.replyToSender ? String(msg.replyToSender).slice(0, 40) : '',
      hasMedia: Boolean(msg.hasMedia),
      images: Array.isArray(msg.images) ? msg.images.slice(0, 6) : [],
      files: Array.isArray(msg.files) ? msg.files.slice(0, 6) : [],
      videoAttachmentRefs: Array.isArray(msg.videoAttachmentRefs) ? msg.videoAttachmentRefs.slice(0, 6).map((v) => ({ ref: String(v?.ref || '').slice(0, 80), name: String(v?.name || '').slice(0, 120), size: Math.max(0, Number(v?.size) || 0) })).filter((v) => /^vfile:[0-9a-f]{16,80}$/i.test(v.ref)) : [],
      records: Array.isArray(msg.records) ? msg.records.slice(0, 4) : [],
      forwardIds: Array.isArray(msg.forwardIds) ? msg.forwardIds.slice(0, 10) : [],
      cards: Array.isArray(msg.cards) ? msg.cards.slice(0, 8).map((c) => toPublicCard(c)).filter(Boolean) : [],
    };
    st.recentMessages.push(item);
    if (st.recentMessages.length > 60) st.recentMessages = st.recentMessages.slice(-60);
    if (!item.isSelf) {
      st.lastIncomingAt = item.at;
      st.unread.push(item);
      if (st.unread.length > 80) st.unread = st.unread.slice(-80);
      if (item.userId) {
        const idx = st.activeMembers.findIndex((m) => m.userId === item.userId);
        const rec = { userId: item.userId, name: item.sender, lastAt: item.at };
        if (idx >= 0) st.activeMembers.splice(idx, 1);
        st.activeMembers.unshift(rec);
        st.activeMembers = st.activeMembers.slice(0, 25);
      }
      st.preSleepWaitSatisfied = false;
    } else {
      st.lastAiReplyAt = item.at;
    }
    this._scheduleSave(80);
    return { st, item };
  }

  markRead(key, throughSeq) {
    const st = this.get(key);
    const target = Number.isFinite(Number(throughSeq)) ? Number(throughSeq) : (st.unread[st.unread.length - 1]?.seq ?? st.readThroughSeq);
    const effective = Math.max(st.readThroughSeq, target);
    st.readThroughSeq = effective;
    st.unread = st.unread.filter((m) => Number(m.seq) > effective);
    this._save();
    return { readThroughSeq: st.readThroughSeq, remainingUnread: st.unread.length };
  }

  setWakeConfig(key, cfgPatch = {}, throughSeq = null) {
    const st = this.get(key);
    st.wakeConfig = normalizeWakeConfig({ ...st.wakeConfig, ...cfgPatch, triggers: { ...st.wakeConfig.triggers, ...(cfgPatch.triggers || {}) } });
    if (throughSeq !== null && throughSeq !== undefined) {
      this.markRead(key, throughSeq);
    } else {
      this._save();
    }
    return st.wakeConfig;
  }

  setClosure(key, closureRecord, throughSeq = null) {
    const st = this.get(key);
    st.closure = closureRecord ? normalizeClosureRecord(closureRecord) : null;
    if (throughSeq !== null && throughSeq !== undefined) {
      this.markRead(key, throughSeq);
    } else {
      this._save();
    }
    return st.closure;
  }

  updateMemoryScratch(key, patch = {}) {
    const st = this.get(key);
    if (typeof patch.activeTopic === 'string') st.activeTopic = patch.activeTopic.slice(0, 200);
    if (typeof patch.pendingThought === 'string') st.pendingThought = patch.pendingThought.slice(0, 300);
    if (patch.memberImpression && typeof patch.memberImpression === 'object') {
      const { userId, note } = patch.memberImpression;
      if (userId) {
        if (!note) delete st.memberImpressions[String(userId)];
        else st.memberImpressions[String(userId)] = String(note).slice(0, 160);
      }
    }
    this._save();
    return {
      activeTopic: st.activeTopic,
      pendingThought: st.pendingThought,
      memberImpressions: st.memberImpressions,
    };
  }
}
