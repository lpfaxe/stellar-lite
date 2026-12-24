// 网页全文与整站抓取拆分文档的短期存储：内存 LRU + 当前实例 stateDir/web-docs 落盘。
import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

export const DOC_ID_RE = /^wd_[a-f0-9]{16}$/;
export const DEFAULT_DOC_TTL_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_MAX_DOCS = 200;

export function isValidDocId(id) {
  return DOC_ID_RE.test(String(id || ''));
}

export class WebDocStore {
  constructor({ dir = '', ttlMs = DEFAULT_DOC_TTL_MS, maxDocs = DEFAULT_MAX_DOCS, now = Date.now } = {}) {
    this.dir = dir ? String(dir) : '';
    this.ttlMs = Number(ttlMs) > 0 ? Math.floor(Number(ttlMs)) : DEFAULT_DOC_TTL_MS;
    this.maxDocs = Number(maxDocs) > 0 ? Math.floor(Number(maxDocs)) : DEFAULT_MAX_DOCS;
    this.now = typeof now === 'function' ? now : Date.now;
    this.map = new Map();
  }

  get size() { return this.map.size; }

  _file(id) { return path.join(this.dir, id + '.json'); }

  _removeFile(id) {
    if (!this.dir) return;
    try { fs.rmSync(this._file(id), { force: true }); } catch { /* 清理失败不覆盖主流程错误 */ }
  }

  cleanup() {
    const t = Number(this.now());
    for (const [id, doc] of this.map) {
      if (!(Number(doc.expiresAt) > t)) { this.map.delete(id); this._removeFile(id); }
    }
    while (this.map.size > this.maxDocs) {
      const oldest = this.map.keys().next().value;
      this.map.delete(oldest);
      this._removeFile(oldest);
    }
  }

  save(document) {
    if (!document || typeof document !== 'object') throw new Error('WebDocStore.save 需要文档对象');
    const t = Number(this.now());
    let id;
    do { id = 'wd_' + randomBytes(8).toString('hex'); } while (this.map.has(id));
    const entry = { ...document, id, kind: document.kind || 'page', createdAt: t, expiresAt: t + this.ttlMs };
    if (this.dir) {
      fs.mkdirSync(this.dir, { recursive: true });
      fs.writeFileSync(this._file(id), JSON.stringify(entry), 'utf8');
    }
    this.map.set(id, entry);
    this.cleanup();
    return entry;
  }

  get(id) {
    if (!isValidDocId(id)) return null;
    const t = Number(this.now());
    let doc = this.map.get(id) || null;
    if (!doc && this.dir) {
      try {
        const parsed = JSON.parse(fs.readFileSync(this._file(id), 'utf8'));
        if (parsed && parsed.id === id) { doc = parsed; this.map.set(id, doc); }
      } catch (err) {
        if (err && err.code === 'ENOENT') return null;
        throw new Error('读取网页全文缓存失败：' + String(err && err.message || err));
      }
    }
    if (!doc) return null;
    if (!(Number(doc.expiresAt) > t)) {
      this.map.delete(id);
      this._removeFile(id);
      this.cleanup();
      return null;
    }
    // 访问刷新 LRU 顺序
    this.map.delete(id);
    this.map.set(id, doc);
    return doc;
  }

  remove(id) {
    if (!isValidDocId(id)) return false;
    const existed = this.map.delete(id);
    this._removeFile(id);
    return existed;
  }

  clear() {
    for (const id of [...this.map.keys()]) this._removeFile(id);
    this.map.clear();
  }
}
