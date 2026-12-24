// P3：研究产出 → 分享卡（纯本地截断，不调模型；默认关闭时不写文件）。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { atomicWriteJson } from '../config.js';

export const SHARE_CARD_FILE = 'social-share-cards.json';
export const SHARE_CARD_MAX = 20;
export const SHARE_CARD_TTL_MS = 72 * 3600_000;
export const SHARE_CARD_HOOK_MAX = 60;
export const SHARE_CARD_EVENTS = new Set([
  'explainable_difference_found',
  'clear_draft_formed',
  'completion_verified',
]);

function cleanLine(raw) {
  return String(raw ?? '')
    .replace(/https?:\/\/\S+/gi, '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** 从笔记标题与首段提取 <=60 字的分享钩子，不调用模型。 */
export function buildShareCardHook({ title = '', body = '', maxChars = SHARE_CARD_HOOK_MAX } = {}) {
  const limit = Math.max(10, Math.min(120, Number(maxChars) || SHARE_CARD_HOOK_MAX));
  const cleanTitle = cleanLine(title).replace(/^#+\s*/, '');
  const paragraphs = String(body ?? '')
    .replace(/\r\n/g, '\n')
    .split(/\n\s*\n/)
    .map((p) => cleanLine(p.replace(/^#+\s*/gm, '').replace(/^[-*]\s+/, '')))
    .filter(Boolean);
  const firstPara = paragraphs[0] || '';
  if (cleanTitle && firstPara && firstPara !== cleanTitle) {
    return `${cleanTitle}：${firstPara}`.slice(0, limit);
  }
  return (cleanTitle || firstPara).slice(0, limit);
}

function normalizeCard(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = String(raw.id || '').trim();
  if (!id) return null;
  return {
    id: id.slice(0, 80),
    at: Number(raw.at) || 0,
    projectId: String(raw.projectId || '').slice(0, 80),
    noteId: String(raw.noteId || '').slice(0, 100),
    title: cleanLine(raw.title).slice(0, 120),
    hook: cleanLine(raw.hook).slice(0, SHARE_CARD_HOOK_MAX),
    used: raw.used === true,
    usedAt: Number(raw.usedAt) || 0,
  };
}

export class SocialShareCardStore {
  constructor({ stateDir = '', file = '', now = () => Date.now(), maxCards = SHARE_CARD_MAX, ttlMs = SHARE_CARD_TTL_MS } = {}) {
    this.file = file || (stateDir ? path.join(stateDir, SHARE_CARD_FILE) : '');
    this.now = typeof now === 'function' ? now : () => Date.now();
    this.maxCards = Math.max(1, Number(maxCards) || SHARE_CARD_MAX);
    this.ttlMs = Math.max(60_000, Number(ttlMs) || SHARE_CARD_TTL_MS);
  }

  _readRaw() {
    if (!this.file || !fs.existsSync(this.file)) return [];
    try {
      const parsed = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      return Array.isArray(parsed?.cards) ? parsed.cards.map(normalizeCard).filter(Boolean) : [];
    } catch {
      return [];
    }
  }

  _prune(cards, now = this.now()) {
    const valid = cards
      .filter((c) => c && c.at > 0 && now - c.at <= this.ttlMs)
      .sort((a, b) => a.at - b.at || a.id.localeCompare(b.id));
    return valid.slice(-this.maxCards);
  }

  _write(cards) {
    if (!this.file) return;
    atomicWriteJson(this.file, { version: 1, cards });
  }

  listAll({ now = this.now() } = {}) {
    return this._prune(this._readRaw(), now).reverse();
  }

  listUnused({ now = this.now(), limit = 3 } = {}) {
    const cap = Math.max(1, Math.min(20, Number(limit) || 3));
    return this._prune(this._readRaw(), now).reverse().filter((c) => !c.used).slice(0, cap);
  }

  get(id, { now = this.now() } = {}) {
    const key = String(id || '').trim();
    if (!key) return null;
    return this._prune(this._readRaw(), now).find((c) => c.id === key) || null;
  }

  /** 添加一张分享卡；重复未过期 noteId 不重复生成。调用方负责检查 shareCards 开关。 */
  add({ projectId = '', noteId = '', title = '', body = '', hook = '', at = this.now() } = {}) {
    const ts = Number.isFinite(Number(at)) ? Number(at) : this.now();
    const pid = String(projectId || '').trim().slice(0, 80);
    const nid = String(noteId || '').trim().slice(0, 100);
    const cleanTitle = cleanLine(title).slice(0, 120);
    const finalHook = cleanLine(hook || buildShareCardHook({ title: cleanTitle, body })).slice(0, SHARE_CARD_HOOK_MAX);
    if (!cleanTitle && !finalHook) return { ok: false, created: false, reason: 'empty_card' };

    const cards = this._prune(this._readRaw(), ts);
    if (nid) {
      const dup = cards.find((c) => c.noteId === nid);
      if (dup) return { ok: true, created: false, reason: 'duplicate_note', card: dup };
    } else {
      const dup = cards.find((c) => c.projectId === pid && c.title === cleanTitle);
      if (dup) return { ok: true, created: false, reason: 'duplicate_title', card: dup };
    }

    const digest = crypto.createHash('sha256').update(`${pid}|${nid}|${cleanTitle}|${ts}`).digest('hex').slice(0, 12);
    const card = {
      id: 'sc_' + digest,
      at: ts,
      projectId: pid,
      noteId: nid,
      title: cleanTitle || finalHook.slice(0, 40),
      hook: finalHook || cleanTitle.slice(0, SHARE_CARD_HOOK_MAX),
      used: false,
      usedAt: 0,
    };
    cards.push(card);
    const trimmed = this._prune(cards, ts);
    this._write(trimmed);
    return { ok: true, created: true, card };
  }

  markUsed(id, { now = this.now() } = {}) {
    const key = String(id || '').trim();
    if (!key) return { ok: false, reason: 'missing_id' };
    const ts = Number.isFinite(Number(now)) ? Number(now) : this.now();
    const cards = this._prune(this._readRaw(), ts);
    const hit = cards.find((c) => c.id === key);
    if (!hit) return { ok: false, reason: 'not_found' };
    if (hit.used) return { ok: true, changed: false, card: hit };
    hit.used = true;
    hit.usedAt = ts;
    this._write(cards);
    return { ok: true, changed: true, card: hit };
  }
}

export function readSocialShareCards({ stateDir = '', now = Date.now() } = {}) {
  if (!stateDir) return [];
  try {
    return new SocialShareCardStore({ stateDir, now: () => now }).listAll({ now });
  } catch {
    return [];
  }
}
