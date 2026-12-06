import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteText } from '../config.js';
import { assertPathInside } from '../security/guards.js';

const DEFAULT_MAX_BYTES = 8 * 1024 * 1024;
const DEFAULT_MAX_FILES = 50;
const DEFAULT_MAX_AGE_MS = 24 * 3600_000;
const SAFE_SPILL_ID_RE = /^sp_[a-z0-9_]{6,48}$/i;

/**
 * 超长工具结果临时落盘区：保存超过上下文阈值的长正文，支持安全分页读取与自动清理。
 */
export class SpillStore {
  constructor({ stateDir, maxBytes = DEFAULT_MAX_BYTES, maxFiles = DEFAULT_MAX_FILES, maxAgeMs = DEFAULT_MAX_AGE_MS } = {}) {
    this.dir = path.resolve(String(stateDir || '.'), 'spill');
    this.maxBytes = Math.max(256 * 1024, Number(maxBytes) || DEFAULT_MAX_BYTES);
    this.maxFiles = Math.max(5, Number(maxFiles) || DEFAULT_MAX_FILES);
    this.maxAgeMs = Math.max(60_000, Number(maxAgeMs) || DEFAULT_MAX_AGE_MS);
    fs.mkdirSync(this.dir, { recursive: true });
  }

  _prune(now = Date.now()) {
    let entries = [];
    try {
      entries = fs.readdirSync(this.dir)
        .filter((name) => SAFE_SPILL_ID_RE.test(name.replace(/\.txt$/i, '')) && name.endsWith('.txt'))
        .map((name) => {
          const full = path.join(this.dir, name);
          const st = fs.statSync(full);
          return { name, full, size: st.size, mtimeMs: st.mtimeMs };
        })
        .sort((a, b) => b.mtimeMs - a.mtimeMs);
    } catch {
      return;
    }

    let totalBytes = 0;
    const keep = [];
    for (let i = 0; i < entries.length; i += 1) {
      const item = entries[i];
      const expired = now - item.mtimeMs > this.maxAgeMs;
      const overCount = i >= this.maxFiles;
      const overBytes = totalBytes + item.size > this.maxBytes;
      if (expired || overCount || overBytes) {
        try { fs.unlinkSync(item.full); } catch {}
      } else {
        totalBytes += item.size;
        keep.push(item);
      }
    }
    return keep.length;
  }

  write(text, meta = {}) {
    fs.mkdirSync(this.dir, { recursive: true });
    const content = String(text ?? '');
    const id = `sp_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
    const file = path.join(this.dir, `${id}.txt`);
    const header = meta && Object.keys(meta).length
      ? `# spill=${id} tool=${String(meta.tool || '')} action=${String(meta.action || '')} chars=${content.length}\n\n`
      : '';
    const fullText = header + content;
    atomicWriteText(file, fullText);
    this._prune();
    return {
      id,
      file,
      totalChars: fullText.length,
      bodyChars: content.length,
    };
  }

  read({ id = '', filePath = '', offset = 0, maxChars = 8000 } = {}) {
    let target = '';
    const cleanId = String(id || '').trim().replace(/\.txt$/i, '');
    if (cleanId) {
      if (!SAFE_SPILL_ID_RE.test(cleanId)) {
        throw new Error(`非法的 spillId：${cleanId}`);
      }
      target = path.join(this.dir, `${cleanId}.txt`);
    } else if (filePath) {
      target = assertPathInside(String(filePath), [this.dir]);
    } else {
      throw new Error('spill_read 需要提供 id 或 spill 目录下的 path');
    }

    const verified = assertPathInside(target, [this.dir]);
    if (!fs.existsSync(verified)) {
      return {
        ok: false,
        code: 'spill_not_found',
        id: cleanId || path.basename(verified, '.txt'),
        error: '找不到对应的超长结果缓存文件（可能已过期清理）',
      };
    }

    const fullText = fs.readFileSync(verified, 'utf8');
    const totalChars = fullText.length;
    const start = Math.max(0, Math.min(totalChars, Math.floor(Number(offset) || 0)));
    const cap = Math.max(200, Math.min(12000, Math.floor(Number(maxChars) || 8000)));
    const endOffset = Math.min(totalChars, start + cap);
    const hasMore = endOffset < totalChars;
    const resolvedId = cleanId || path.basename(verified, '.txt');
    return {
      ok: true,
      id: resolvedId,
      file: verified,
      offset: start,
      endOffset,
      totalChars,
      hasMore,
      nextOffset: hasMore ? endOffset : null,
      text: fullText.slice(start, endOffset),
    };
  }
}
