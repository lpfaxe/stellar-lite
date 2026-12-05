import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteJson } from '../config.js';

export class StickerLibrary {
  constructor(stateDir) {
    this.file = path.join(stateDir, 'stickers.json');
  }

  list() {
    if (!fs.existsSync(this.file)) return [];
    try {
      const data = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      return Array.isArray(data) ? data : (Array.isArray(data?.entries) ? data.entries : []);
    } catch {
      return [];
    }
  }

  search({ q = '', emotion = '', limit = 20 } = {}) {
    const entries = this.list();
    const qs = String(q || '').trim().toLowerCase();
    const emo = String(emotion || '').trim().toLowerCase();
    return entries.filter((e) => {
      if (emo && !String(e.emotion || '').toLowerCase().includes(emo)) return false;
      if (qs) {
        const hay = `${e.id || ''} ${e.remark || ''} ${e.emotion || ''} ${e.content || ''} ${(e.keywords || []).join(' ')}`.toLowerCase();
        if (!hay.includes(qs)) return false;
      }
      return true;
    }).slice(0, Math.max(1, Math.min(50, limit)));
  }

  add({ filePath, remark = '', emotion = '', content = '', keywords = [] }) {
    const entries = this.list();
    const nextNum = entries.length + 1;
    const id = `#${String(nextNum).padStart(2, '0')}`;
    const item = {
      id,
      file: filePath,
      remark: String(remark || '').slice(0, 60),
      emotion: String(emotion || '').slice(0, 30),
      content: String(content || '').slice(0, 120),
      keywords: Array.isArray(keywords) ? keywords.slice(0, 10) : [],
      addedAt: Date.now(),
    };
    entries.push(item);
    atomicWriteJson(this.file, { version: 1, entries });
    return item;
  }
}

export class SlangRegistry {
  constructor(stateDir) {
    this.file = path.join(stateDir, 'slang.json');
  }

  _load() {
    if (!fs.existsSync(this.file)) return { approved: [], pending: [] };
    try {
      const d = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      return {
        approved: Array.isArray(d?.approved) ? d.approved : [],
        pending: Array.isArray(d?.pending) ? d.pending : [],
      };
    } catch {
      return { approved: [], pending: [] };
    }
  }

  query(term = '') {
    const data = this._load();
    const q = String(term || '').trim().toLowerCase();
    if (!q) return data.approved.slice(0, 20);
    return data.approved.filter((x) => `${x.term} ${x.meaning || ''}`.toLowerCase().includes(q));
  }

  submit({ term, context = '', by = '' }) {
    const t = String(term || '').trim().slice(0, 40);
    if (!t) throw new Error('黑话词条不能为空');
    const data = this._load();
    if (data.approved.some((x) => x.term === t) || data.pending.some((x) => x.term === t)) {
      return { ok: true, status: 'exists', term: t };
    }
    data.pending.push({ term: t, context: String(context || '').slice(0, 160), by, at: Date.now() });
    atomicWriteJson(this.file, data);
    return { ok: true, status: 'pending', term: t };
  }

  approve(term, meaning = '') {
    const data = this._load();
    const idx = data.pending.findIndex((x) => x.term === term);
    if (idx >= 0) data.pending.splice(idx, 1);
    if (!data.approved.some((x) => x.term === term)) {
      data.approved.push({ term, meaning: String(meaning || '').slice(0, 160), approvedAt: Date.now() });
    }
    atomicWriteJson(this.file, data);
    return { ok: true };
  }
}
