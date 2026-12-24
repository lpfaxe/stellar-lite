// Short-lived, role+session+message-bound references for QQ video file attachments.
// Only opaque refs and sanitized names enter the prompt; URLs/file ids remain in this in-memory registry.
import crypto from 'node:crypto';
import path from 'node:path';
import { shareCardScope } from './share-card-registry.js';
import { isOwnerVoiceContext } from '../voice/service.js';

export const VIDEO_ATTACHMENT_TTL_MS = 30 * 60 * 1000;
export const videoAttachmentRefPattern = /^vfile:[0-9a-f]{16,80}$/i;
export function isVideoAttachmentRef(value) { return videoAttachmentRefPattern.test(String(value ?? '').trim()); }
const VIDEO_EXT = /\.(?:mp4|m4v|mov|mkv|webm|avi|flv|ts)(?:$|\?)/i;
export function isVideoAttachmentName(name) { return VIDEO_EXT.test(String(name || '').trim()); }
export function safeAttachmentName(raw) {
  const base = String(raw || 'video').replace(/[\u0000-\u001f\u007f]/g, ' ').split(/[\\/]/).pop().trim();
  return (base || 'video.mp4').slice(0, 120);
}

export class VideoAttachmentRegistry {
  constructor({ ttlMs = VIDEO_ATTACHMENT_TTL_MS, maxEntries = 300, now = () => Date.now() } = {}) {
    this.ttlMs = Math.max(1000, Number(ttlMs) || VIDEO_ATTACHMENT_TTL_MS);
    this.maxEntries = Math.max(1, Number(maxEntries) || 300);
    this._now = typeof now === 'function' ? now : () => Date.now();
    this._records = new Map();
    this._messages = new Map();
  }
  _purge() {
    const now = this._now();
    for (const [k, r] of this._records) if (!r || r.expiresAt <= now) this._records.delete(k);
    for (const [k, m] of this._messages) if (!m || m.expiresAt <= now) this._messages.delete(k);
  }
  _cap() { while (this._records.size > this.maxEntries) this._records.delete(this._records.keys().next().value); }
  register({ roleKey = '', sessionKey = '', messageId = '', files = [] } = {}) {
    this._purge();
    const rk = String(roleKey || 'role:default');
    const scope = shareCardScope(rk, { conversationKey: sessionKey, requestMessageId: messageId });
    if (!scope.ok) return [];
    const mk = scope.roleKey + '\u0000' + scope.sessionKey + '\u0000' + scope.messageId;
    const cached = this._messages.get(mk);
    if (cached) return cached.public.map((x) => ({ ...x }));
    const now = this._now(); const expiresAt = now + this.ttlMs;
    const out = []; const pub = []; const seenNames = new Set();
    for (const f of Array.isArray(files) ? files : []) {
      if (!f || !isVideoAttachmentName(f.name) || typeof f.resolveUrl !== 'function') continue;
      const rec = {
        roleKey: rk, sessionKey: scope.sessionKey, messageId: scope.messageId,
        file: { name: safeAttachmentName(f.name), size: Math.max(0, Number(f.size) || 0), fileId: String(f.fileId || ''), fileHash: String(f.fileHash || ''), busid: f.busid ?? '' },
        resolveUrl: f.resolveUrl,
        createdAt: now, expiresAt,
      };
      let ref;
      do { ref = 'vfile:' + crypto.randomBytes(18).toString('hex'); } while (this._records.has(ref));
      rec.ref = ref; this._records.set(ref, rec);
      const p = { ref, name: rec.file.name, size: rec.file.size };
      pub.push(p); out.push(p);
      seenNames.add(rec.file.name);
      if (out.length >= 6) break;
    }
    if (out.length) this._messages.set(mk, { public: pub, expiresAt });
    this._cap();
    return out;
  }
  resolve(ref, { roleKey = '', context = null } = {}) {
    this._purge();
    const r = String(ref || '').trim(); const rec = this._records.get(r);
    if (!rec || rec.expiresAt <= this._now()) return { ok: false, code: 'attachment_ref_invalid' };
    if (context && context.isOwner === true && context.trusted === true && context.audience === 'group') return { ok: false, code: 'attachment_owner_only' };
    if (!isOwnerVoiceContext(context)) return { ok: false, code: 'attachment_owner_only' };
    const scope = shareCardScope(String(roleKey || 'role:default'), context);
    if (!scope.ok || rec.roleKey !== scope.roleKey || rec.sessionKey !== scope.sessionKey || rec.messageId !== scope.messageId) return { ok: false, code: 'attachment_ref_invalid' };
    return { ok: true, ref: r, roleKey: rec.roleKey, sessionKey: rec.sessionKey, messageId: rec.messageId, file: { ...rec.file }, resolveUrl: rec.resolveUrl, expiresAt: rec.expiresAt };
  }
  isActive(ref) { this._purge(); const rec = this._records.get(String(ref || '').trim()); return Boolean(rec && rec.expiresAt > this._now()); }
  revoke(ref) { const r = String(ref || '').trim(); if (!this._records.has(r)) return false; this._records.delete(r); return true; }
  revokeRole(roleKey) { let n = 0; for (const [k, r] of this._records) if (r.roleKey === roleKey) { this._records.delete(k); n++; } return n; }
  reset() { this._records.clear(); this._messages.clear(); }
}
export const videoAttachmentRegistry = new VideoAttachmentRegistry();
