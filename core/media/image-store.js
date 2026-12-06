import fs from 'node:fs';
import path from 'node:path';
import { assertPathInside } from '../security/guards.js';
import { looksLikeImageBuffer } from '../security/safe-fetch.js';

// 她的图片夹：data/characters/<id>/images，默认上限 256MB，控制台可看用量、预览、删除。
// 只收图片扩展名；文件名去路径、去控制字符；写入前先查配额，超了明确拒绝（不静默丢）。

export const DEFAULT_MAX_BYTES = 256 * 1024 * 1024;
export const MAX_SINGLE_BYTES = 20 * 1024 * 1024;
export const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif']);

const MIME = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
};

export function mediaTypeOf(name) {
  return MIME[path.extname(String(name)).toLowerCase()] || 'application/octet-stream';
}

export function safeImageName(raw) {
  const input = String(raw ?? '').trim();
  // 带路径分隔/上跳的一律拒绝，不静默改名，否则调用方以为写进了别的目录。
  if (/[\\/]/.test(input) || input.startsWith('..')) {
    const e = new Error('文件名不能带路径：' + input);
    e.code = 'bad_name';
    throw e;
  }
  const base = input.replace(/[\u0000-\u001f<>:"|?*\\]/g, '_').trim();
  if (!base || base === '.' || base === '..') {
    const e = new Error('文件名不合法');
    e.code = 'bad_name';
    throw e;
  }
  if (!IMAGE_EXTS.has(path.extname(base).toLowerCase())) {
    const e = new Error('只收图片：png / jpg / jpeg / webp / gif');
    e.code = 'bad_type';
    throw e;
  }
  return base.slice(0, 120);
}

export function createImageStore({ paths, getConfig }) {
  const dirOf = () => {
    const id = String(getConfig()?.characterId || 'deepseek').replace(/[^a-zA-Z0-9_-]/g, '_') || 'deepseek';
    return path.join(paths.charactersDir, id, 'images');
  };

  function ensure() {
    fs.mkdirSync(dirOf(), { recursive: true });
    return dirOf();
  }

  function maxBytes() {
    const n = Number(getConfig()?.images?.maxBytes);
    return Number.isFinite(n) && n > 0 ? n : DEFAULT_MAX_BYTES;
  }

  function usage() {
    const dir = ensure();
    let bytes = 0;
    let count = 0;
    let newestAt = 0;
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!ent.isFile()) continue;
      try {
        const st = fs.statSync(path.join(dir, ent.name));
        bytes += st.size;
        count += 1;
        newestAt = Math.max(newestAt, st.mtimeMs);
      } catch { /* 跳过坏项 */ }
    }
    return { dir, bytes, count, maxBytes: maxBytes(), newestAt };
  }

  function list() {
    const dir = ensure();
    const out = [];
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!ent.isFile()) continue;
      try {
        const st = fs.statSync(path.join(dir, ent.name));
        out.push({ name: ent.name, bytes: st.size, mtime: st.mtime.toISOString(), type: mediaTypeOf(ent.name) });
      } catch { /* 跳过坏项 */ }
    }
    out.sort((a, b) => b.mtime.localeCompare(a.mtime));
    return out;
  }

  function absOf(name) {
    const safe = safeImageName(name);
    return assertPathInside(path.join(dirOf(), safe), [dirOf()]);
  }

  function saveBuffer(buf, { name, mediaType = '' } = {}) {
    const bytes = Buffer.isBuffer(buf) ? buf : Buffer.from(buf || []);
    if (!bytes.length) {
      const e = new Error('空图片'); e.code = 'empty_image'; throw e;
    }
    const type = String(mediaType || '').toLowerCase();
    let finalName = name;
    if (!finalName && type) {
      const ext = type === 'image/png' ? '.png' : type === 'image/webp' ? '.webp' : type === 'image/gif' ? '.gif' : '.jpg';
      finalName = 'img_' + Date.now().toString(36) + ext;
    }
    const safe = safeImageName(finalName);
    if (bytes.length > MAX_SINGLE_BYTES) {
      const e = new Error('单张图片超过 20MB'); e.code = 'image_too_large'; throw e;
    }
    const u = usage();
    if (u.bytes + bytes.length > u.maxBytes) {
      const e = new Error('图片夹已满：' + u.bytes + ' / ' + u.maxBytes + ' 字节');
      e.code = 'images_quota'; e.hint = '在控制台「图片夹」里删掉几张再存。';
      throw e;
    }
    if (!looksLikeImageBuffer(bytes)) {
      const e = new Error('文件内容不是有效图片（PNG/JPEG/GIF/WebP）');
      e.code = 'bad_image';
      throw e;
    }
    ensure();
    let target = absOf(safe);
    if (fs.existsSync(target)) {
      const ext = path.extname(safe);
      const stem = safe.slice(0, -ext.length);
      for (let i = 2; i < 1000; i += 1) {
        const cand = stem + '-' + i + ext;
        const t = absOf(cand);
        if (!fs.existsSync(t)) { target = t; break; }
      }
    }
    fs.writeFileSync(target, bytes);
    const st = fs.statSync(target);
    return { name: path.basename(target), bytes: st.size, type: mediaTypeOf(target), usage: usage() };
  }

  function saveFile(srcPath, { name } = {}) {
    const src = String(srcPath || '');
    const abs = assertPathInside(src, [paths.mediaDir, paths.filesDir]);
    const st = fs.statSync(abs);
    if (!st.isFile()) {
      const e = new Error('不是文件'); e.code = 'bad_source'; throw e;
    }
    if (st.size > MAX_SINGLE_BYTES) {
      const e = new Error('单张图片超过 20MB'); e.code = 'image_too_large'; throw e;
    }
    return saveBuffer(fs.readFileSync(abs), { name: name || path.basename(abs) });
  }

  function read(name) {
    const abs = absOf(name);
    if (!fs.existsSync(abs)) {
      const e = new Error('图片不存在'); e.code = 'not_found'; throw e;
    }
    const st = fs.statSync(abs);
    return { abs, name: path.basename(abs), bytes: st.size, type: mediaTypeOf(abs) };
  }

  function remove(name) {
    const abs = absOf(name);
    if (!fs.existsSync(abs)) return { ok: false, code: 'not_found', error: '图片不存在' };
    fs.unlinkSync(abs);
    return { ok: true, name: path.basename(abs), usage: usage() };
  }

  return { dirOf, ensure, usage, list, saveBuffer, saveFile, read, remove };
}
