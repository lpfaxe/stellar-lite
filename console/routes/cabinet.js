import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { sendJson, readJsonBody } from '../http-util.js';
import {
  CABINET_INDEX,
  CABINET_MAX_BYTES,
  CABINET_MAX_NAME,
  kindOf,
  listCabinetNames,
  readCabinetPreview,
  renameCabinetFile,
  resolveCabinetEntry,
  restoreCabinetFile,
  trashCabinetFile,
  validateCabinetFileName,
} from '../../tools/media/file-cabinet.js';
import { CABINET_DIRECT_SEND_LIMIT } from '../../core/media/cabinet-deliveries.js';

const TRASH_DIR_NAME = '.trash';
const UPLOAD_TMP_DIR_NAME = '.cabinet-tmp';
const TRASH_ID_RE = /^tr_[a-f0-9]{16}$/;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/i;
const STALE_PART_RE = /^up-\d+-[a-f0-9]{24}\.part$/;
const WIN_RESERVED_NAME_RE = /^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|COM[1-9]|LPT[1-9])$/i;
const PREVIEW_MAX_BYTES = 4 * 1024 * 1024;
const SAVE_JSON_MAX_BYTES = 8 * 1024 * 1024;
const DOWNLOAD_HASH_MAX_BYTES = 64 * 1024 * 1024;
const STALE_PART_MAX_AGE_MS = 2 * 60 * 60 * 1000;
const HASH_CHUNK_BYTES = 1024 * 1024;
const TRASH_META_MAX_BYTES = 64 * 1024;
const MAX_COLLISION_ATTEMPTS = 500;
const FORBIDDEN_SCOPE_PARAMS = [
  'dir', 'filesDir', 'dataDir', 'stateDir', 'baseDir',
  'role', 'roleId', 'root', 'path', 'filePath', 'file_path',
];

const NOFOLLOW = fs.constants.O_NOFOLLOW || 0;
const READ_FLAGS = fs.constants.O_RDONLY | NOFOLLOW;
const WRITE_EXCL_FLAGS = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | NOFOLLOW;

function cabinetError(message, code, extra = {}) {
  const err = new Error(message);
  err.code = code;
  Object.assign(err, extra);
  return err;
}

function samePath(a, b) {
  const ra = path.resolve(String(a || ''));
  const rb = path.resolve(String(b || ''));
  return process.platform === 'win32' ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
}

function isWindowsReservedName(name) {
  const stem = String(name || '').split('.')[0];
  return WIN_RESERVED_NAME_RE.test(stem);
}

export function cabinetErrorStatus(err) {
  if (Number(err?.statusCode) >= 400 && Number(err?.statusCode) < 600) {
    return Number(err.statusCode);
  }
  const code = String(err?.code || '');
  if (
    code === 'cabinet_symlink_denied'
    || code === 'cabinet_path_denied'
    || code === 'cabinet_hidden_denied'
    || code === 'cabinet_index_denied'
    || code === 'cabinet_sensitive_denied'
  ) return 403;
  if (
    code === 'cabinet_not_found'
    || code === 'cabinet_trash_not_found'
    || code === 'cabinet_delivery_not_found'
  ) return 404;
  if (code === 'cabinet_permanent_delete_forbidden') return 405;
  if (
    code === 'cabinet_target_exists'
    || code === 'cabinet_conflict'
    || code === 'cabinet_sha256_required'
    || code === 'cabinet_truncated_edit_denied'
    || code === 'cabinet_delivery_not_pending'
    || code === 'cabinet_trash_corrupted'
  ) return 409;
  if (code === 'cabinet_file_too_large' || code === 'cabinet_preview_too_large') return 413;
  if (code === 'cabinet_binary_file') return 415;
  if (code === 'cabinet_delivery_unavailable') return 503;
  if (
    code === 'cabinet_bad_name'
    || code === 'cabinet_bad_trash_id'
    || code === 'cabinet_file_empty'
    || code === 'cabinet_not_regular_file'
    || code === 'cabinet_confirm_required'
    || code === 'cabinet_bad_resolution'
    || code === 'cabinet_bad_request'
  ) return 400;
  return 400;
}

export function sanitizeCabinetMessage(err, paths = null) {
  let msg = String(err?.message || err || '操作失败');
  const secrets = [paths?.filesDir, paths?.dataDir, paths?.stateDir].filter(Boolean);
  for (const raw of secrets) {
    const variants = new Set([String(raw), path.resolve(String(raw))]);
    for (const v of variants) {
      if (!v) continue;
      msg = msg.split(v).join('[files]');
      msg = msg.split(v.replace(/\\/g, '/')).join('[files]');
    }
  }
  msg = msg.replace(/[A-Za-z]:\\[^\s"'<>|*?]+/g, '[path]');
  return msg.slice(0, 300);
}

export function sendCabinetError(res, err, paths = null, fallbackCode = 'cabinet_error') {
  const status = cabinetErrorStatus(err);
  const code = String(err?.code || fallbackCode);
  const message = sanitizeCabinetMessage(err, paths);
  const payload = { ok: false, code, error: message, message };
  if (typeof err?.currentSha256 === 'string' && SHA256_HEX_RE.test(err.currentSha256)) {
    payload.currentSha256 = err.currentSha256;
  }
  return sendJson(res, status, payload);
}

function hasForbiddenScopeQuery(url) {
  return FORBIDDEN_SCOPE_PARAMS.some((k) => url.searchParams.has(k));
}

function hasForbiddenScopeBody(body) {
  if (!body || typeof body !== 'object') return false;
  return FORBIDDEN_SCOPE_PARAMS.some((k) => Object.prototype.hasOwnProperty.call(body, k));
}

function ensureSafeCabinetRoot(filesDir, { create = false } = {}) {
  if (typeof filesDir !== 'string' || !filesDir.trim()) {
    throw cabinetError('文件柜目录未配置', 'cabinet_path_denied');
  }
  let lst;
  try {
    lst = fs.lstatSync(filesDir);
  } catch (err) {
    if (err?.code === 'ENOENT') {
      if (!create) throw cabinetError('文件柜目录不存在', 'cabinet_not_found');
      fs.mkdirSync(filesDir, { recursive: true });
      lst = fs.lstatSync(filesDir);
    } else {
      throw err;
    }
  }
  if (lst.isSymbolicLink()) {
    throw cabinetError('文件柜目录不允许是符号链接或目录联接', 'cabinet_symlink_denied');
  }
  if (!lst.isDirectory()) {
    throw cabinetError('文件柜路径不是目录', 'cabinet_path_denied');
  }
  return fs.realpathSync(filesDir);
}

function ensureSafeHiddenSubdir(realFilesDir, subName, { create = false } = {}) {
  const dir = path.join(realFilesDir, subName);
  let lst;
  try {
    lst = fs.lstatSync(dir);
  } catch (err) {
    if (err?.code === 'ENOENT') {
      if (!create) return null;
      fs.mkdirSync(dir, { mode: 0o700 });
      lst = fs.lstatSync(dir);
    } else {
      throw err;
    }
  }
  if (lst.isSymbolicLink()) {
    throw cabinetError('内部目录不允许是符号链接或目录联接', 'cabinet_symlink_denied');
  }
  if (!lst.isDirectory()) {
    throw cabinetError('内部路径不是目录', 'cabinet_path_denied');
  }
  const realSub = fs.realpathSync(dir);
  if (!samePath(path.dirname(realSub), realFilesDir)) {
    throw cabinetError('内部目录越界', 'cabinet_path_denied');
  }
  return realSub;
}

function cleanupStaleUploadParts(realTmpDir, nowMs = Date.now()) {
  let names = [];
  try { names = fs.readdirSync(realTmpDir); } catch { return; }
  for (const name of names) {
    if (!STALE_PART_RE.test(name)) continue;
    const file = path.join(realTmpDir, name);
    try {
      const lst = fs.lstatSync(file);
      if (lst.isSymbolicLink() || !lst.isFile()) continue;
      if (nowMs - lst.mtimeMs >= STALE_PART_MAX_AGE_MS) {
        fs.unlinkSync(file);
      }
    } catch {}
  }
}

function listDirNamesLower(dir) {
  const set = new Set();
  try {
    for (const n of fs.readdirSync(dir)) set.add(n.toLowerCase());
  } catch {}
  return set;
}

function findExistingEntryName(realDir, targetName) {
  const want = String(targetName || '').toLowerCase();
  try {
    for (const n of fs.readdirSync(realDir)) {
      if (n.toLowerCase() === want) return n;
    }
  } catch {}
  return '';
}

function* candidateNamesForNoOverwrite(desiredName, existingLower) {
  if (!existingLower.has(desiredName.toLowerCase())) {
    yield desiredName;
  }
  const ext = path.extname(desiredName);
  const stem = desiredName.slice(0, desiredName.length - ext.length);
  for (let n = 2; n <= MAX_COLLISION_ATTEMPTS; n += 1) {
    const suffix = ` (${n})`;
    const keepStemLen = Math.max(1, CABINET_MAX_NAME - ext.length - suffix.length);
    const trimmedStem = stem.slice(0, keepStemLen).replace(/[. ]+$/, '') || 'file';
    const cand = trimmedStem + suffix + ext;
    if (cand.length > CABINET_MAX_NAME || isWindowsReservedName(cand)) continue;
    if (existingLower.has(cand.toLowerCase())) continue;
    yield cand;
  }
}

function appendCabinetIndexSafe(realFilesDir, entry) {
  try {
    const indexPath = path.join(realFilesDir, CABINET_INDEX);
    try {
      const lst = fs.lstatSync(indexPath);
      if (lst.isSymbolicLink() || !lst.isFile()) return;
    } catch (err) {
      if (err?.code !== 'ENOENT') return;
    }
    fs.appendFileSync(indexPath, JSON.stringify({ at: Date.now(), ...entry }) + '\n', 'utf8');
  } catch {}
}

function makeTempPartPath(realTmpDir) {
  return path.join(realTmpDir, `up-${process.pid}-${crypto.randomBytes(12).toString('hex')}.part`);
}

function unlinkSafe(filePath) {
  if (!filePath) return;
  try { fs.unlinkSync(filePath); } catch {}
}

/** 将 UTF-8 文本经同目录隐藏临时目录写入，并严格原子落盘（新建不覆盖 / 校验后覆盖既有文本）。 */
export async function commitCabinetTextFile(filesDir, rawName, text, {
  allowOverwrite = false,
  expectedSha256 = '',
  requireExpectedOnOverwrite = true,
  by = 'owner',
} = {}) {
  const cleanName = validateCabinetFileName(rawName);
  if (typeof text !== 'string') {
    throw cabinetError('text 必须是字符串', 'cabinet_bad_request');
  }
  const buf = Buffer.from(text, 'utf8');
  if (buf.length === 0) {
    throw cabinetError('文件正文不能为空（0 字节）', 'cabinet_file_empty');
  }
  if (buf.length > PREVIEW_MAX_BYTES) {
    throw cabinetError(
      `文本内容超过在线编辑上限（${PREVIEW_MAX_BYTES} 字节），请改为文件上传/下载`,
      'cabinet_preview_too_large',
    );
  }
  if (buf.includes(0)) {
    throw cabinetError('文本内容包含 NUL 二进制字节，禁止写入', 'cabinet_binary_file');
  }
  if (expectedSha256 !== '' && !SHA256_HEX_RE.test(expectedSha256)) {
    throw cabinetError('expectedSha256 格式无效', 'cabinet_bad_request');
  }

  const realDir = ensureSafeCabinetRoot(filesDir, { create: true });
  const existingName = findExistingEntryName(realDir, cleanName);

  if (existingName) {
    if (!allowOverwrite) {
      throw cabinetError('目标文件已存在，拒绝覆盖', 'cabinet_target_exists');
    }
    const preview = readCabinetPreview(realDir, existingName, { maxBytes: PREVIEW_MAX_BYTES });
    if (preview.truncated !== false) {
      throw cabinetError('禁止覆盖被截断的文本文件', 'cabinet_truncated_edit_denied');
    }
    if (requireExpectedOnOverwrite && !expectedSha256) {
      throw cabinetError('覆盖已有文本文件必须提供 expectedSha256 以防并发冲突', 'cabinet_sha256_required', {
        currentSha256: preview.sha256,
      });
    }
    if (expectedSha256 && preview.sha256.toLowerCase() !== expectedSha256.toLowerCase()) {
      throw cabinetError('文件内容已变化，请重新预览后再保存', 'cabinet_conflict', {
        currentSha256: preview.sha256,
      });
    }

    const entry = resolveCabinetEntry(realDir, existingName);
    const realTmpDir = ensureSafeHiddenSubdir(realDir, UPLOAD_TMP_DIR_NAME, { create: true });
    const tmpFile = makeTempPartPath(realTmpDir);
    let fh = null;
    try {
      fh = await fs.promises.open(tmpFile, WRITE_EXCL_FLAGS, 0o600);
      await fh.writeFile(buf);
      await fh.close();
      fh = null;

      // 提交前再次核验目标未变且未替换成符号链接/二进制（TOCTOU 防护）
      const recheck = readCabinetPreview(realDir, existingName, { maxBytes: PREVIEW_MAX_BYTES });
      if (recheck.truncated !== false) {
        throw cabinetError('禁止覆盖被截断的文本文件', 'cabinet_truncated_edit_denied');
      }
      if (recheck.sha256.toLowerCase() !== preview.sha256.toLowerCase()) {
        throw cabinetError('文件内容在保存期间发生变化，请刷新后重试', 'cabinet_conflict', {
          currentSha256: recheck.sha256,
        });
      }
      const targetEntry = resolveCabinetEntry(realDir, existingName);
      if (!samePath(targetEntry.path, entry.path)) {
        throw cabinetError('目标文件在保存期间被替换', 'cabinet_path_denied');
      }
      fs.renameSync(tmpFile, targetEntry.path);
    } catch (err) {
      if (fh) await fh.close().catch(() => {});
      unlinkSafe(tmpFile);
      throw err;
    }

    const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
    appendCabinetIndexSafe(realDir, { kind: 'edit', name: existingName, bytes: buf.length, by: String(by || 'owner') });
    return {
      ok: true,
      name: existingName,
      bytes: buf.length,
      sha256,
      kind: kindOf(existingName),
      overwritten: true,
    };
  }

  if (expectedSha256) {
    throw cabinetError('文件不存在，无法按 expectedSha256 覆盖保存', 'cabinet_not_found');
  }

  const realTmpDir = ensureSafeHiddenSubdir(realDir, UPLOAD_TMP_DIR_NAME, { create: true });
  const tmpFile = makeTempPartPath(realTmpDir);
  const target = path.join(realDir, cleanName);
  if (!samePath(path.dirname(target), realDir)) {
    throw cabinetError('目标文件超出文件柜目录', 'cabinet_path_denied');
  }
  let fh = null;
  try {
    fh = await fs.promises.open(tmpFile, WRITE_EXCL_FLAGS, 0o600);
    await fh.writeFile(buf);
    await fh.close();
    fh = null;

    ensureSafeCabinetRoot(filesDir, { create: false });
    try {
      fs.linkSync(tmpFile, target);
    } catch (err) {
      if (err?.code === 'EEXIST') {
        throw cabinetError('目标文件已存在，拒绝覆盖', 'cabinet_target_exists');
      }
      throw err;
    }
  } finally {
    if (fh) await fh.close().catch(() => {});
    unlinkSafe(tmpFile);
  }

  const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
  appendCabinetIndexSafe(realDir, { kind: 'add', name: cleanName, bytes: buf.length, by: String(by || 'owner') });
  return {
    ok: true,
    name: cleanName,
    bytes: buf.length,
    sha256,
    kind: kindOf(cleanName),
    created: true,
    overwritten: false,
  };
}

function listCabinetTrash(filesDir) {
  let realDir;
  try {
    realDir = ensureSafeCabinetRoot(filesDir, { create: false });
  } catch (err) {
    if (err?.code === 'cabinet_not_found') return { items: [], skippedCount: 0 };
    throw err;
  }
  const realTrashRoot = ensureSafeHiddenSubdir(realDir, TRASH_DIR_NAME, { create: false });
  if (!realTrashRoot) return { items: [], skippedCount: 0 };

  let ids = [];
  try { ids = fs.readdirSync(realTrashRoot); } catch { return { items: [], skippedCount: 0 }; }

  const items = [];
  let skippedCount = 0;
  for (const id of ids) {
    if (!TRASH_ID_RE.test(id)) {
      skippedCount += 1;
      continue;
    }
    const itemDir = path.join(realTrashRoot, id);
    try {
      const itemLst = fs.lstatSync(itemDir);
      if (itemLst.isSymbolicLink() || !itemLst.isDirectory()) {
        skippedCount += 1;
        continue;
      }
      const realItemDir = fs.realpathSync(itemDir);
      if (!samePath(path.dirname(realItemDir), realTrashRoot)) {
        skippedCount += 1;
        continue;
      }
      const metaPath = path.join(realItemDir, 'meta.json');
      const payloadPath = path.join(realItemDir, 'payload');
      const metaLst = fs.lstatSync(metaPath);
      const payloadLst = fs.lstatSync(payloadPath);
      if (
        metaLst.isSymbolicLink() || !metaLst.isFile() || metaLst.size > TRASH_META_MAX_BYTES
        || payloadLst.isSymbolicLink() || !payloadLst.isFile()
      ) {
        skippedCount += 1;
        continue;
      }
      const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
      if (!meta || meta.id !== id) {
        skippedCount += 1;
        continue;
      }
      const origName = validateCabinetFileName(meta.originalName);
      if (Number(meta.bytes) !== payloadLst.size) {
        skippedCount += 1;
        continue;
      }
      items.push({
        id,
        name: origName,
        originalName: origName,
        bytes: payloadLst.size,
        kind: String(meta.kind || kindOf(origName)),
        sha256: typeof meta.sha256 === 'string' && SHA256_HEX_RE.test(meta.sha256) ? meta.sha256 : '',
        trashedAt: Number(meta.trashedAt) || 0,
        by: String(meta.by || 'owner'),
      });
    } catch {
      skippedCount += 1;
    }
  }
  items.sort((a, b) => b.trashedAt - a.trashedAt);
  return { items, skippedCount };
}

function buildAttachmentDisposition(name) {
  const safe = String(name || 'download');
  const ascii = safe
    .replace(/[^\x20-\x7e]/g, '_')
    .replace(/["\\;\r\n]/g, '_')
    .slice(0, 120) || 'download';
  const encoded = encodeURIComponent(safe)
    .replace(/['()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase());
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}

async function hashFileHandleFromStart(fh, expectedSize) {
  const hash = crypto.createHash('sha256');
  const buf = Buffer.allocUnsafe(Math.min(HASH_CHUNK_BYTES, Math.max(1, expectedSize)));
  let pos = 0;
  while (true) {
    const { bytesRead } = await fh.read(buf, 0, buf.length, pos);
    if (bytesRead <= 0) break;
    hash.update(bytesRead === buf.length ? buf : buf.subarray(0, bytesRead));
    pos += bytesRead;
  }
  return { sha256: hash.digest('hex'), bytes: pos };
}

async function handleStreamUpload({ req, res, url, app, auth }) {
  if (!auth.requireLocalOrAllowedWrite(req, res)) return true;
  if (hasForbiddenScopeQuery(url)) {
    return sendCabinetError(res, cabinetError('禁止指定角色或目录路径参数', 'cabinet_path_denied'), app.paths);
  }
  if (!url.searchParams.has('name')) {
    return sendCabinetError(res, cabinetError('缺少文件名参数 name', 'cabinet_bad_name'), app.paths);
  }
  const cleanName = validateCabinetFileName(url.searchParams.get('name'));

  const contentLengthRaw = req.headers?.['content-length'];
  if (contentLengthRaw !== undefined) {
    const declared = Number(contentLengthRaw);
    if (Number.isFinite(declared)) {
      if (declared === 0) {
        return sendCabinetError(res, cabinetError('文件是空的（0 字节）', 'cabinet_file_empty'), app.paths);
      }
      if (declared > CABINET_MAX_BYTES) {
        return sendCabinetError(
          res,
          cabinetError(`文件超过上限（${CABINET_MAX_BYTES} 字节）`, 'cabinet_file_too_large'),
          app.paths,
        );
      }
    }
  }

  const realDir = ensureSafeCabinetRoot(app.paths.filesDir, { create: true });
  const realTmpDir = ensureSafeHiddenSubdir(realDir, UPLOAD_TMP_DIR_NAME, { create: true });
  cleanupStaleUploadParts(realTmpDir);

  const tmpFile = makeTempPartPath(realTmpDir);
  let fh = null;
  let total = 0;
  const hash = crypto.createHash('sha256');
  try {
    fh = await fs.promises.open(tmpFile, WRITE_EXCL_FLAGS, 0o600);
    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (buf.length === 0) continue;
      total += buf.length;
      if (total > CABINET_MAX_BYTES) {
        throw cabinetError(`文件超过上限（${CABINET_MAX_BYTES} 字节）`, 'cabinet_file_too_large');
      }
      let offset = 0;
      while (offset < buf.length) {
        const { bytesWritten } = await fh.write(buf, offset, buf.length - offset);
        offset += bytesWritten;
      }
      hash.update(buf);
    }
    if (total === 0) {
      throw cabinetError('文件是空的（0 字节）', 'cabinet_file_empty');
    }
    await fh.close();
    fh = null;

    // 提交前再次确认柜子根目录仍安全，并使用同目录硬链接原子创建且绝不覆盖。
    const commitDir = ensureSafeCabinetRoot(app.paths.filesDir, { create: false });
    if (!samePath(commitDir, realDir)) {
      throw cabinetError('文件柜目录在上传期间发生变化', 'cabinet_path_denied');
    }

    const existingLower = listDirNamesLower(commitDir);
    let committedName = '';
    for (const cand of candidateNamesForNoOverwrite(cleanName, existingLower)) {
      const validCand = validateCabinetFileName(cand);
      const target = path.join(commitDir, validCand);
      if (!samePath(path.dirname(target), commitDir)) {
        throw cabinetError('目标文件名超出文件柜目录', 'cabinet_path_denied');
      }
      try {
        fs.linkSync(tmpFile, target);
        committedName = validCand;
        break;
      } catch (err) {
        if (err?.code === 'EEXIST') continue;
        throw err;
      }
    }
    if (!committedName) {
      throw cabinetError('同名文件过多，无法安全保存', 'cabinet_target_exists');
    }

    const sha256 = hash.digest('hex');
    appendCabinetIndexSafe(commitDir, { kind: 'add', name: committedName, bytes: total, by: 'owner' });
    app.logger?.audit?.('cabinet.upload', { name: committedName, bytes: total });
    return sendJson(res, 201, {
      ok: true,
      name: committedName,
      originalName: cleanName,
      renamed: committedName !== cleanName,
      bytes: total,
      sha256,
      kind: kindOf(committedName),
    });
  } finally {
    if (fh) await fh.close().catch(() => {});
    unlinkSafe(tmpFile);
  }
}

async function handleStreamDownload({ req, res, url, app }) {
  if (hasForbiddenScopeQuery(url)) {
    return sendCabinetError(res, cabinetError('禁止指定角色或目录路径参数', 'cabinet_path_denied'), app.paths);
  }
  if (!url.searchParams.has('name')) {
    return sendCabinetError(res, cabinetError('缺少文件名参数 name', 'cabinet_bad_name'), app.paths);
  }
  const entry = resolveCabinetEntry(app.paths.filesDir, url.searchParams.get('name'));
  let fh = null;
  let transferred = false;
  try {
    try {
      fh = await fs.promises.open(entry.path, READ_FLAGS);
    } catch (err) {
      if (err?.code === 'ELOOP') throw cabinetError('禁止访问符号链接或目录联接', 'cabinet_symlink_denied');
      if (err?.code === 'ENOENT') throw cabinetError('文件不存在', 'cabinet_not_found');
      throw err;
    }
    const st = await fh.stat();
    if (!st.isFile()) {
      throw cabinetError('目标不是普通文件', 'cabinet_not_regular_file');
    }

    const headers = {
      'Content-Type': 'application/octet-stream',
      'Content-Length': String(st.size),
      'Content-Disposition': buildAttachmentDisposition(entry.name),
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    };

    if (req.method === 'GET' && st.size <= DOWNLOAD_HASH_MAX_BYTES) {
      const digest = await hashFileHandleFromStart(fh, st.size);
      headers['X-Cabinet-Sha256'] = digest.sha256;
    }

    if (req.method === 'HEAD') {
      res.writeHead(200, headers);
      res.end();
      return true;
    }

    const stream = fh.createReadStream({ start: 0, autoClose: true });
    transferred = true;
    res.writeHead(200, headers);
    res.on('close', () => {
      if (!res.writableEnded) stream.destroy();
    });
    stream.on('error', (err) => {
      if (typeof res.destroy === 'function') res.destroy(err);
    });
    stream.pipe(res);
    return true;
  } finally {
    if (fh && !transferred) await fh.close().catch(() => {});
  }
}

export async function handleCabinetRoutes({ req, res, url, app, auth }) {
  const p = url.pathname;
  if (p !== '/api/cabinet' && !p.startsWith('/api/cabinet/')) return false;

  const filesDir = app?.paths?.filesDir;
  if (typeof filesDir !== 'string' || !filesDir.trim()) {
    return sendCabinetError(res, cabinetError('文件柜目录未配置', 'cabinet_path_denied'), app?.paths);
  }

  try {
    if (req.method === 'DELETE') {
      if (!auth.requireLocalOrAllowedWrite(req, res)) return true;
      return sendCabinetError(
        res,
        cabinetError('文件柜禁止永久删除，请确认后移入回收站', 'cabinet_permanent_delete_forbidden'),
        app.paths,
      );
    }

    if (p === '/api/cabinet/files' && req.method === 'GET') {
      if (hasForbiddenScopeQuery(url)) {
        throw cabinetError('禁止指定角色或目录路径参数', 'cabinet_path_denied');
      }
      const all = listCabinetNames(filesDir);
      const usedBytes = all.reduce((sum, f) => sum + (Number(f.bytes) || 0), 0);
      const q = String(url.searchParams.get('q') || '').trim().toLowerCase();
      const filtered = q ? all.filter((f) => String(f.name || '').toLowerCase().includes(q)) : all;
      const limitRaw = url.searchParams.get('limit');
      let files = filtered;
      if (limitRaw !== null && limitRaw !== '') {
        const n = Number(limitRaw);
        if (Number.isFinite(n) && n > 0) {
          files = filtered.slice(0, Math.floor(n));
        }
      }
      let trashCount = 0;
      let trashError = '';
      try {
        trashCount = listCabinetTrash(filesDir).items.length;
      } catch (err) {
        trashError = String(err?.code || 'cabinet_trash_error');
      }
      return sendJson(res, 200, {
        ok: true,
        files,
        total: all.length,
        matched: filtered.length,
        count: files.length,
        truncated: files.length < filtered.length,
        usedBytes,
        maxBytes: CABINET_MAX_BYTES,
        directSendLimit: CABINET_DIRECT_SEND_LIMIT,
        trashCount,
        ...(trashError ? { trashError } : {}),
      });
    }

    if (p === '/api/cabinet/upload') {
      if (req.method !== 'PUT') {
        return sendJson(res, 405, { ok: false, code: 'method_not_allowed', error: '上传仅支持 PUT 方法', message: '上传仅支持 PUT 方法' });
      }
      return await handleStreamUpload({ req, res, url, app, auth });
    }

    if (p === '/api/cabinet/download' && (req.method === 'GET' || req.method === 'HEAD')) {
      return await handleStreamDownload({ req, res, url, app });
    }

    if (p === '/api/cabinet/preview' && req.method === 'GET') {
      if (hasForbiddenScopeQuery(url)) {
        throw cabinetError('禁止指定角色或目录路径参数', 'cabinet_path_denied');
      }
      if (!url.searchParams.has('name')) {
        throw cabinetError('缺少文件名参数 name', 'cabinet_bad_name');
      }
      const preview = readCabinetPreview(filesDir, url.searchParams.get('name'), { maxBytes: PREVIEW_MAX_BYTES });
      return sendJson(res, 200, {
        ok: true,
        name: preview.name,
        bytes: preview.bytes,
        at: preview.at,
        mtimeMs: preview.mtimeMs,
        kind: preview.kind,
        encoding: preview.encoding,
        sha256: preview.sha256,
        truncated: false,
        text: preview.text,
      });
    }

    if (p === '/api/cabinet/save' && req.method === 'POST') {
      if (!auth.requireLocalOrAllowedWrite(req, res)) return true;
      const body = await readJsonBody(req, SAVE_JSON_MAX_BYTES);
      if (hasForbiddenScopeBody(body)) {
        throw cabinetError('禁止指定角色或目录路径参数', 'cabinet_path_denied');
      }
      const expectedSha256 = body.expectedSha256 === undefined || body.expectedSha256 === null
        ? ''
        : String(body.expectedSha256).trim();
      const saved = await commitCabinetTextFile(filesDir, body.name, body.text, {
        allowOverwrite: true,
        expectedSha256,
        requireExpectedOnOverwrite: true,
        by: 'owner',
      });
      app.logger?.audit?.('cabinet.save', { name: saved.name, bytes: saved.bytes, overwritten: Boolean(saved.overwritten) });
      return sendJson(res, saved.created ? 201 : 200, saved);
    }

    if (p === '/api/cabinet/rename' && req.method === 'POST') {
      if (!auth.requireLocalOrAllowedWrite(req, res)) return true;
      const body = await readJsonBody(req, 16 * 1024);
      if (hasForbiddenScopeBody(body)) {
        throw cabinetError('禁止指定角色或目录路径参数', 'cabinet_path_denied');
      }
      const renamed = renameCabinetFile(filesDir, body.name, body.newName, { by: 'owner' });
      app.logger?.audit?.('cabinet.rename', { from: renamed.from, to: renamed.to });
      return sendJson(res, 200, {
        ok: true,
        from: renamed.from,
        to: renamed.to,
        name: renamed.name,
        unchanged: Boolean(renamed.unchanged),
        bytes: renamed.bytes,
        kind: renamed.kind,
      });
    }

    if (p === '/api/cabinet/trash' && req.method === 'POST') {
      if (!auth.requireLocalOrAllowedWrite(req, res)) return true;
      const body = await readJsonBody(req, 16 * 1024);
      if (hasForbiddenScopeBody(body)) {
        throw cabinetError('禁止指定角色或目录路径参数', 'cabinet_path_denied');
      }
      if (body.confirmed !== true) {
        throw cabinetError('移入回收站必须显式确认（confirmed: true）', 'cabinet_confirm_required');
      }
      const trashed = trashCabinetFile(filesDir, body.name, { by: 'owner' });
      const item = {
        id: trashed.id,
        name: trashed.name,
        originalName: trashed.originalName,
        bytes: trashed.bytes,
        sha256: trashed.sha256,
        trashedAt: trashed.trashedAt,
      };
      app.logger?.audit?.('cabinet.trash', { id: trashed.id, name: trashed.name, bytes: trashed.bytes });
      return sendJson(res, 200, { ok: true, ...item, item });
    }

    if (p === '/api/cabinet/trash' && req.method === 'GET') {
      if (hasForbiddenScopeQuery(url)) {
        throw cabinetError('禁止指定角色或目录路径参数', 'cabinet_path_denied');
      }
      const { items, skippedCount } = listCabinetTrash(filesDir);
      return sendJson(res, 200, {
        ok: true,
        count: items.length,
        items,
        files: items,
        trash: items,
        ...(skippedCount ? { skippedCount } : {}),
      });
    }

    if (p === '/api/cabinet/restore' && req.method === 'POST') {
      if (!auth.requireLocalOrAllowedWrite(req, res)) return true;
      const body = await readJsonBody(req, 16 * 1024);
      if (hasForbiddenScopeBody(body)) {
        throw cabinetError('禁止指定角色或目录路径参数', 'cabinet_path_denied');
      }
      const hasId = body.id !== undefined && body.id !== null && body.id !== '';
      const hasTrashId = body.trashId !== undefined && body.trashId !== null && body.trashId !== '';
      if (hasId && hasTrashId && String(body.id) !== String(body.trashId)) {
        throw cabinetError('id 与 trashId 不一致', 'cabinet_bad_trash_id');
      }
      const trashId = hasId ? String(body.id) : (hasTrashId ? String(body.trashId) : '');
      const onConflict = body.onConflict === 'error' ? 'error' : 'rename';
      const restored = restoreCabinetFile(filesDir, trashId, { by: 'owner', onConflict });
      app.logger?.audit?.('cabinet.restore', { id: restored.id, name: restored.name, renamed: Boolean(restored.renamed) });
      return sendJson(res, 200, {
        ok: true,
        id: restored.id,
        originalName: restored.originalName,
        name: restored.name,
        renamed: Boolean(restored.renamed),
        bytes: restored.bytes,
        sha256: restored.sha256,
        restoredAt: restored.restoredAt,
      });
    }

    if (p === '/api/cabinet/deliveries' && req.method === 'GET') {
      const svc = app?.cabinetDeliveryService;
      if (!svc || typeof svc.listDeliveries !== 'function') {
        return sendJson(res, 200, {
          ok: true,
          available: false,
          count: 0,
          deliveries: [],
          message: '文件柜 QQ 投递台账服务尚未接入当前实例',
        });
      }
      const deliveries = svc.listDeliveries();
      return sendJson(res, 200, {
        ok: true,
        available: true,
        count: deliveries.length,
        deliveries,
      });
    }

    const resolveM = /^\/api\/cabinet\/deliveries\/([^/]+)\/resolve$/.exec(p);
    if (resolveM && req.method === 'POST') {
      if (!auth.requireLocalOrAllowedWrite(req, res)) return true;
      const svc = app?.cabinetDeliveryService;
      if (!svc || typeof svc.resolveDelivery !== 'function') {
        throw cabinetError('文件柜 QQ 投递台账服务尚未接入当前实例', 'cabinet_delivery_unavailable');
      }
      const body = await readJsonBody(req, 16 * 1024);
      const deliveryId = decodeURIComponent(resolveM[1]);
      const decision = String(body.decision || '').trim().toLowerCase();
      if (decision !== 'confirmed' && decision !== 'failed') {
        throw cabinetError('decision 仅允许 confirmed 或 failed', 'cabinet_bad_resolution');
      }
      const delivery = svc.resolveDelivery(deliveryId, decision);
      app.logger?.audit?.('cabinet.delivery.resolved', { deliveryId, decision, actor: 'owner_console' });
      return sendJson(res, 200, { ok: true, delivery });
    }

    return sendJson(res, 405, {
      ok: false,
      code: 'method_not_allowed',
      error: '文件柜接口不支持该请求方法或路径',
      message: '文件柜接口不支持该请求方法或路径',
    });
  } catch (err) {
    return sendCabinetError(res, err, app.paths);
  }
}
