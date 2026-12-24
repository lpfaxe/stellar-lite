// 主人的文件柜（写入侧）：纯逻辑 + 落盘，无网络、无外部依赖。
//
// 2026-11-20 主人要求：「让她能根据我的要求把文件存进文件柜」。
// 在那之前她只有 stellar_file_list / stellar_file_read —— 主人发来文档说「先存下」，
// 她只能空口答应「收好了」，柜子其实是空的。这里补上写入侧。
//
// 落盘约定**必须**和面板（stellar-manager/lib/files.js）一致，否则两边看到的柜子不一样：
//   · 目录：<dshHome>/stellar/files/
//   · 同名不覆盖：自动加「 (2)」「 (3)」；
//   · 追加 index.jsonl：{at: <epoch ms>, kind: 'add', name, bytes, by}；
//   · 单文件上限 512 MB（2026-11-20 主人要求从 40 MB 提到 512 MB）；
//   · 文件名允许中文，去掉路径分隔符与 Windows 保留字符，防目录穿越。
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { FILE_READ_DENY_RE } from '../../core/security/guards.js'

export const CABINET_MAX_BYTES = 512 * 1024 * 1024
export const CABINET_MAX_NAME = 120
export const CABINET_INDEX = 'index.jsonl'

const CONTROL_CHAR_RE = /[\u0000-\u001f\u007f]/
const BIDI_CHAR_RE = /[\u200e\u200f\u202a-\u202e\u2066-\u2069]/
const WIN_FORBIDDEN_CHAR_RE = /[<>:"|?*]/
const WIN_RESERVED_NAME_RE = /^(?:CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|COM[1-9]|LPT[1-9])$/i
const TRASH_DIR_NAME = '.trash'
const TRASH_ID_RE = /^tr_[a-f0-9]{16}$/
const BINARY_EXT_RE = /\.(?:png|jpe?g|gif|webp|bmp|ico|avif|heic|heif|tiff?|pdf|zip|7z|rar|tar|gz|bz2|xz|zst|doc|docx|wps|xls|xlsx|et|ppt|pptx|dps|odt|ods|odp|mp3|wav|m4a|aac|flac|ogg|opus|wma|amr|mp4|mkv|avi|mov|webm|flv|exe|dll|so|dylib|bin|wasm|sqlite|db|ttf|otf|woff2?)$/i
const HASH_CHUNK_BYTES = 1024 * 1024

function cabinetError(message, code, extra = {}) {
  const err = new Error(message)
  err.code = code
  Object.assign(err, extra)
  return err
}

function samePath(a, b) {
  const ra = path.resolve(String(a || ''))
  const rb = path.resolve(String(b || ''))
  return process.platform === 'win32' ? ra.toLowerCase() === rb.toLowerCase() : ra === rb
}

function isWindowsReservedName(name) {
  const stem = String(name || '').split('.')[0]
  return WIN_RESERVED_NAME_RE.test(stem)
}

function isBlockedCabinetName(name) {
  const s = String(name || '')
  return !s || s.startsWith('.') || s.toLowerCase() === CABINET_INDEX.toLowerCase() || FILE_READ_DENY_RE.test(s)
}

/** 严格校验文件柜一级直属文件名：不做任何静默清洗，失败抛出带 .code 的 Error。 */
export function validateCabinetFileName(rawName) {
  if (typeof rawName !== 'string' || !rawName) {
    throw cabinetError('文件名不能为空', 'cabinet_bad_name')
  }
  if (rawName.trim() !== rawName) {
    throw cabinetError('文件名不能包含首尾空白', 'cabinet_bad_name')
  }
  if (CONTROL_CHAR_RE.test(rawName) || BIDI_CHAR_RE.test(rawName)) {
    throw cabinetError('文件名包含非法控制字符', 'cabinet_bad_name')
  }
  if (rawName === '.' || rawName === '..' || rawName.includes('/') || rawName.includes('\\') || /^[A-Za-z]:/.test(rawName) || rawName.includes('..')) {
    throw cabinetError('文件名不能包含路径、盘符或上跳片段', 'cabinet_path_denied')
  }
  if (path.basename(rawName) !== rawName) {
    throw cabinetError('文件名不能包含目录路径', 'cabinet_path_denied')
  }
  if (WIN_FORBIDDEN_CHAR_RE.test(rawName) || /[. ]$/.test(rawName)) {
    throw cabinetError('文件名包含 Windows 保留字符或非法结尾', 'cabinet_bad_name')
  }
  if (rawName.length > CABINET_MAX_NAME) {
    throw cabinetError('文件名长度超过上限（' + CABINET_MAX_NAME + '）', 'cabinet_bad_name')
  }
  if (rawName.startsWith('.')) {
    throw cabinetError('禁止访问隐藏文件或目录', 'cabinet_hidden_denied')
  }
  if (rawName.toLowerCase() === CABINET_INDEX.toLowerCase()) {
    throw cabinetError('禁止访问文件柜索引文件', 'cabinet_index_denied')
  }
  if (FILE_READ_DENY_RE.test(rawName)) {
    throw cabinetError('禁止访问敏感配置、凭据或数据库文件', 'cabinet_sensitive_denied')
  }
  if (isWindowsReservedName(rawName)) {
    throw cabinetError('文件名命中 Windows 保留设备名', 'cabinet_bad_name')
  }
  return rawName
}

function assertSafeCabinetDir(dir) {
  if (typeof dir !== 'string' || !dir.trim()) {
    throw cabinetError('文件柜目录无效', 'cabinet_path_denied')
  }
  let lst
  try {
    lst = fs.lstatSync(dir)
  } catch (err) {
    if (err?.code === 'ENOENT') throw cabinetError('文件柜目录不存在', 'cabinet_not_found')
    throw err
  }
  if (lst.isSymbolicLink()) {
    throw cabinetError('文件柜目录不允许是符号链接或目录联接', 'cabinet_symlink_denied')
  }
  if (!lst.isDirectory()) {
    throw cabinetError('文件柜路径不是目录', 'cabinet_path_denied')
  }
  return fs.realpathSync(dir)
}

function computeFileSha256Sync(filePath) {
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0)
  let fd
  try {
    fd = fs.openSync(filePath, flags)
  } catch (err) {
    if (err?.code === 'ELOOP') throw cabinetError('禁止访问符号链接或目录联接', 'cabinet_symlink_denied')
    if (err?.code === 'ENOENT') throw cabinetError('文件不存在', 'cabinet_not_found')
    throw err
  }
  try {
    const st = fs.fstatSync(fd)
    if (!st.isFile()) throw cabinetError('目标不是普通文件', 'cabinet_not_regular_file')
    const hash = crypto.createHash('sha256')
    const buf = Buffer.allocUnsafe(Math.min(HASH_CHUNK_BYTES, Math.max(1, st.size)))
    let total = 0
    while (true) {
      const read = fs.readSync(fd, buf, 0, buf.length, null)
      if (read <= 0) break
      hash.update(read === buf.length ? buf : buf.subarray(0, read))
      total += read
    }
    return { sha256: hash.digest('hex'), bytes: total, mtimeMs: st.mtimeMs }
  } finally {
    fs.closeSync(fd)
  }
}

function listDirNamesLower(dir) {
  const set = new Set()
  try {
    for (const n of fs.readdirSync(dir)) set.add(n.toLowerCase())
  } catch {}
  return set
}

function pickNonConflictingName(dir, desiredName, maxAttempts = 500) {
  const existing = listDirNamesLower(dir)
  if (!existing.has(desiredName.toLowerCase())) return { name: desiredName, renamed: false }
  const ext = path.extname(desiredName)
  const stem = desiredName.slice(0, desiredName.length - ext.length)
  for (let n = 2; n <= maxAttempts; n += 1) {
    const suffix = ' (' + n + ')'
    const keepStemLen = Math.max(1, CABINET_MAX_NAME - ext.length - suffix.length)
    const trimmedStem = stem.slice(0, keepStemLen).replace(/[. ]+$/, '') || 'file'
    const cand = trimmedStem + suffix + ext
    if (cand.length <= CABINET_MAX_NAME && !existing.has(cand.toLowerCase()) && !isWindowsReservedName(cand) && !isBlockedCabinetName(cand)) {
      return { name: cand, renamed: true }
    }
  }
  return null
}

function ensureSafeTrashRoot(realDir) {
  const trashRoot = path.join(realDir, TRASH_DIR_NAME)
  try {
    const lst = fs.lstatSync(trashRoot)
    if (lst.isSymbolicLink()) throw cabinetError('回收站目录不允许是符号链接或目录联接', 'cabinet_symlink_denied')
    if (!lst.isDirectory()) throw cabinetError('回收站路径不是目录', 'cabinet_path_denied')
  } catch (err) {
    if (err?.code === 'ENOENT') {
      fs.mkdirSync(trashRoot, { mode: 0o700 })
    } else {
      throw err
    }
  }
  const realTrash = fs.realpathSync(trashRoot)
  if (!samePath(path.dirname(realTrash), realDir)) {
    throw cabinetError('回收站目录越界', 'cabinet_path_denied')
  }
  return realTrash
}

function atomicWriteJsonSync(filePath, value) {
  const dir = path.dirname(filePath)
  const tmp = path.join(dir, path.basename(filePath) + '.tmp-' + process.pid + '-' + crypto.randomBytes(4).toString('hex'))
  try {
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { encoding: 'utf8', flag: 'wx', mode: 0o600 })
    fs.renameSync(tmp, filePath)
  } catch (err) {
    try { fs.unlinkSync(tmp) } catch {}
    throw err
  }
}

const KIND_BY_EXT = {
  '.doc': 'word', '.docx': 'word', '.wps': 'word', '.rtf': 'word', '.odt': 'word',
  '.xls': 'excel', '.xlsx': 'excel', '.et': 'excel', '.csv': 'excel', '.ods': 'excel',
  '.ppt': 'ppt', '.pptx': 'ppt', '.dps': 'ppt', '.odp': 'ppt',
  '.pdf': 'pdf',
  '.txt': 'text', '.md': 'text', '.json': 'text', '.log': 'text',
  '.png': 'image', '.jpg': 'image', '.jpeg': 'image', '.webp': 'image', '.gif': 'image', '.bmp': 'image',
  '.zip': 'archive', '.7z': 'archive', '.rar': 'archive',
}

export function kindOf(name) {
  return KIND_BY_EXT[path.extname(String(name || '')).toLowerCase()] || 'other'
}

/** 文件名清洗：允许中文，去掉路径分隔符与 Windows 保留字符，避免 ../ 之类穿越。 */
export function safeName(raw) {
  let s = String(raw || '').replace(/[\\/]+/g, '_')
  s = s.replace(/[\u0000-\u001f<>:"|?*]/g, '').trim()
  s = s.replace(/^\.+/, '').replace(/[. ]+$/, '')
  if (!s) return ''
  if (s.length <= CABINET_MAX_NAME) return s
  const ext = path.extname(s)
  const stem = s.slice(0, s.length - ext.length).slice(0, Math.max(1, CABINET_MAX_NAME - ext.length))
  return stem + ext
}

export function cabinetDir(dshHome) {
  return path.join(String(dshHome || ''), 'stellar', 'files')
}

export function ensureCabinetDir(dir) {
  try { fs.mkdirSync(dir, { recursive: true }) } catch {}
  return dir
}

/** 柜子里的文件名（隐藏文件、索引、敏感文件与符号链接/非普通文件除外），按改动时间从新到旧。 */
export function listCabinetNames(dir) {
  let realDir
  try {
    realDir = assertSafeCabinetDir(dir)
  } catch { return [] }
  let names = []
  try {
    names = fs.readdirSync(realDir).filter((n) => !isBlockedCabinetName(n))
  } catch { return [] }
  const rows = []
  for (const n of names) {
    try {
      const entry = resolveCabinetEntry(realDir, n)
      rows.push({ name: entry.name, bytes: entry.bytes, at: entry.at, kind: entry.kind })
    } catch {}
  }
  rows.sort((a, b) => b.at - a.at)
  return rows
}

function appendIndex(dir, entry) {
  try {
    ensureCabinetDir(dir)
    fs.appendFileSync(path.join(dir, CABINET_INDEX), JSON.stringify({ at: Date.now(), ...entry }) + '\n', 'utf8')
  } catch {}
}

/**
 * 解析并严格校验文件柜一级直属普通文件。
 * 拒绝路径穿越、隐藏名、索引、敏感文件、Windows 保留名、符号链接/目录联接及越界目标。
 */
export function resolveCabinetEntry(dir, rawName) {
  const name = validateCabinetFileName(rawName)
  const realDir = assertSafeCabinetDir(dir)
  const candidate = path.join(realDir, name)
  let lst
  try {
    lst = fs.lstatSync(candidate)
  } catch (err) {
    if (err?.code === 'ENOENT') throw cabinetError('文件不存在：' + name, 'cabinet_not_found')
    throw err
  }
  if (lst.isSymbolicLink()) {
    throw cabinetError('禁止访问符号链接或目录联接：' + name, 'cabinet_symlink_denied')
  }
  if (!lst.isFile()) {
    throw cabinetError('目标不是普通文件：' + name, 'cabinet_not_regular_file')
  }
  let realTarget
  try {
    realTarget = fs.realpathSync(candidate)
  } catch (err) {
    if (err?.code === 'ENOENT') throw cabinetError('文件不存在：' + name, 'cabinet_not_found')
    throw err
  }
  if (!samePath(path.dirname(realTarget), realDir)) {
    throw cabinetError('目标文件超出文件柜一级目录', 'cabinet_path_denied')
  }
  const realName = validateCabinetFileName(path.basename(realTarget))
  return {
    ok: true,
    name: realName,
    path: realTarget,
    dir: realDir,
    bytes: lst.size,
    at: lst.mtimeMs,
    mtimeMs: lst.mtimeMs,
    kind: kindOf(realName),
  }
}

/**
 * 完整读取文件柜 UTF-8 文本预览（不受旧 64 KiB 截断限制）；
 * 超出 maxBytes 显式抛 cabinet_preview_too_large，二进制文件显式抛 cabinet_binary_file。
 */
export function readCabinetPreview(dir, rawName, { maxBytes = 4 * 1024 * 1024 } = {}) {
  const entry = resolveCabinetEntry(dir, rawName)
  const limit = Number.isFinite(Number(maxBytes)) && Number(maxBytes) > 0 ? Number(maxBytes) : 4 * 1024 * 1024
  if (entry.bytes > limit) {
    throw cabinetError(
      '文件太大（' + humanBytes(entry.bytes) + '），超出文本预览上限（' + humanBytes(limit) + '），请改为流式下载',
      'cabinet_preview_too_large',
      { bytes: entry.bytes, maxBytes: limit },
    )
  }
  if (BINARY_EXT_RE.test(entry.name)) {
    throw cabinetError('二进制文件不支持文本预览，请改为下载查看', 'cabinet_binary_file')
  }
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0)
  let fd
  try {
    fd = fs.openSync(entry.path, flags)
  } catch (err) {
    if (err?.code === 'ELOOP') throw cabinetError('禁止访问符号链接或目录联接', 'cabinet_symlink_denied')
    if (err?.code === 'ENOENT') throw cabinetError('文件不存在', 'cabinet_not_found')
    throw err
  }
  let buf
  let st
  try {
    st = fs.fstatSync(fd)
    if (!st.isFile()) throw cabinetError('目标不是普通文件', 'cabinet_not_regular_file')
    if (st.size > limit) {
      throw cabinetError(
        '文件太大（' + humanBytes(st.size) + '），超出文本预览上限（' + humanBytes(limit) + '），请改为流式下载',
        'cabinet_preview_too_large',
        { bytes: st.size, maxBytes: limit },
      )
    }
    buf = fs.readFileSync(fd)
  } finally {
    fs.closeSync(fd)
  }
  if (buf.includes(0)) {
    throw cabinetError('检测到二进制内容（NUL 字节），不支持文本预览', 'cabinet_binary_file')
  }
  let text
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(buf)
  } catch {
    throw cabinetError('文件不是有效的 UTF-8 文本，不支持文本预览', 'cabinet_binary_file')
  }
  const sha256 = crypto.createHash('sha256').update(buf).digest('hex')
  return {
    ok: true,
    name: entry.name,
    bytes: buf.length,
    at: st.mtimeMs,
    mtimeMs: st.mtimeMs,
    kind: entry.kind,
    encoding: 'utf-8',
    sha256,
    truncated: false,
    text,
  }
}

/** 同一文件柜卷内原子占用目标名，绝不覆盖并发创建的文件；失败保留原件。 */
function moveCabinetNoOverwrite(source, target) {
  try {
    fs.linkSync(source, target)
  } catch (err) {
    if (err?.code === 'EEXIST') throw cabinetError('目标文件名已存在，拒绝覆盖', 'cabinet_target_exists')
    throw err
  }
  // 如删除源失败，保留两份而非删目标，确保数据仍可恢复。
  fs.unlinkSync(source)
}
/** 改名防覆盖（大小写不敏感碰撞检查），失败抛错且保留双方原件。 */
export function renameCabinetFile(dir, rawName, rawNextName, { by = 'owner' } = {}) {
  const entry = resolveCabinetEntry(dir, rawName)
  const nextName = validateCabinetFileName(rawNextName)
  if (nextName === entry.name) {
    return { ok: true, from: entry.name, to: nextName, name: nextName, unchanged: true, bytes: entry.bytes, kind: entry.kind }
  }
  const isCaseOnlySelf = nextName.toLowerCase() === entry.name.toLowerCase()
  if (!isCaseOnlySelf) {
    const existing = listDirNamesLower(entry.dir)
    if (existing.has(nextName.toLowerCase())) {
      throw cabinetError('目标文件名已存在，拒绝覆盖：' + nextName, 'cabinet_target_exists')
    }
    try {
      fs.lstatSync(path.join(entry.dir, nextName))
      throw cabinetError('目标文件名已存在，拒绝覆盖：' + nextName, 'cabinet_target_exists')
    } catch (err) {
      if (err?.code === 'cabinet_target_exists') throw err
      if (err?.code && err.code !== 'ENOENT') throw err
    }
  }
  const target = path.join(entry.dir, nextName)
  if (!samePath(path.dirname(target), entry.dir)) {
    throw cabinetError('目标文件名超出文件柜目录', 'cabinet_path_denied')
  }
  if (isCaseOnlySelf && process.platform === 'win32' && fs.existsSync(target)) {
    // Windows 普通目录中大小写改名指向同一文件；仍核对真实身份。
    const a = fs.lstatSync(entry.path)
    const b = fs.lstatSync(target)
    if (b.isSymbolicLink() || !b.isFile() || a.dev !== b.dev || a.ino !== b.ino) {
      throw cabinetError('目标文件名已存在，拒绝覆盖', 'cabinet_target_exists')
    }
    fs.renameSync(entry.path, target)
  } else {
    moveCabinetNoOverwrite(entry.path, target)
  }
  appendIndex(entry.dir, { kind: 'rename', from: entry.name, to: nextName, bytes: entry.bytes, by: String(by || 'owner') })
  return { ok: true, from: entry.name, to: nextName, name: nextName, bytes: entry.bytes, kind: kindOf(nextName) }
}

/** 移入可恢复回收站（<dir>/.trash/<id>/），无永久删除能力。 */
export function trashCabinetFile(dir, rawName, { by = 'owner', now = Date.now() } = {}) {
  const entry = resolveCabinetEntry(dir, rawName)
  const { sha256, bytes } = computeFileSha256Sync(entry.path)
  const trashRoot = ensureSafeTrashRoot(entry.dir)
  let id = ''
  let itemDir = ''
  for (let i = 0; i < 8; i += 1) {
    const candId = 'tr_' + crypto.randomBytes(8).toString('hex')
    const candDir = path.join(trashRoot, candId)
    try {
      fs.mkdirSync(candDir, { mode: 0o700 })
      id = candId
      itemDir = candDir
      break
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err
    }
  }
  if (!id || !itemDir) throw cabinetError('无法生成唯一回收站编号', 'cabinet_trash_failed')
  const payloadPath = path.join(itemDir, 'payload')
  const metaPath = path.join(itemDir, 'meta.json')
  const trashedAt = Number(now) || Date.now()
  try {
    atomicWriteJsonSync(metaPath, {
      id,
      originalName: entry.name,
      bytes,
      sha256,
      kind: entry.kind,
      trashedAt,
      by: String(by || 'owner'),
    })
    moveCabinetNoOverwrite(entry.path, payloadPath)
  } catch (err) {
    // 先写元数据再移动；若独占创建失败，原件不动。已有 payload 保留可恢复元数据。
    if (!fs.existsSync(payloadPath)) {
      try { fs.unlinkSync(metaPath) } catch {}
      try { fs.rmdirSync(itemDir) } catch {}
    }
    throw err
  }
  appendIndex(entry.dir, { kind: 'trash', id, name: entry.name, bytes, by: String(by || 'owner') })
  return { ok: true, id, name: entry.name, originalName: entry.name, bytes, sha256, trashedAt }
}

/** 从回收站恢复文件：校验元数据与 SHA-256，默认同名冲突自动改名绝不覆盖现有文件。 */
export function restoreCabinetFile(dir, trashId, { by = 'owner', now = Date.now(), onConflict = 'rename' } = {}) {
  if (typeof trashId !== 'string' || !TRASH_ID_RE.test(trashId)) {
    throw cabinetError('无效的回收站编号', 'cabinet_bad_trash_id')
  }
  const realDir = assertSafeCabinetDir(dir)
  const trashRoot = path.join(realDir, TRASH_DIR_NAME)
  let rootLst
  try {
    rootLst = fs.lstatSync(trashRoot)
  } catch (err) {
    if (err?.code === 'ENOENT') throw cabinetError('回收站条目不存在', 'cabinet_trash_not_found')
    throw err
  }
  if (rootLst.isSymbolicLink()) throw cabinetError('回收站目录不允许是符号链接或目录联接', 'cabinet_symlink_denied')
  if (!rootLst.isDirectory()) throw cabinetError('回收站路径不是目录', 'cabinet_path_denied')
  const realTrashRoot = fs.realpathSync(trashRoot)
  if (!samePath(path.dirname(realTrashRoot), realDir)) {
    throw cabinetError('回收站目录越界', 'cabinet_path_denied')
  }

  const itemDir = path.join(realTrashRoot, trashId)
  let itemLst
  try {
    itemLst = fs.lstatSync(itemDir)
  } catch (err) {
    if (err?.code === 'ENOENT') throw cabinetError('回收站条目不存在', 'cabinet_trash_not_found')
    throw err
  }
  if (itemLst.isSymbolicLink()) throw cabinetError('回收站条目不允许是符号链接或目录联接', 'cabinet_symlink_denied')
  if (!itemLst.isDirectory()) throw cabinetError('回收站条目不是目录', 'cabinet_trash_corrupted')
  const realItemDir = fs.realpathSync(itemDir)
  if (!samePath(path.dirname(realItemDir), realTrashRoot)) {
    throw cabinetError('回收站条目越界', 'cabinet_path_denied')
  }

  const metaPath = path.join(realItemDir, 'meta.json')
  const payloadPath = path.join(realItemDir, 'payload')
  const metaLst = fs.lstatSync(metaPath)
  const payloadLst = fs.lstatSync(payloadPath)
  if (metaLst.isSymbolicLink() || payloadLst.isSymbolicLink()) {
    throw cabinetError('回收站内部文件不允许是符号链接', 'cabinet_symlink_denied')
  }
  if (!metaLst.isFile() || !payloadLst.isFile()) {
    throw cabinetError('回收站条目结构损坏', 'cabinet_trash_corrupted')
  }

  let meta
  try {
    meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'))
  } catch {
    throw cabinetError('回收站元数据损坏', 'cabinet_trash_corrupted')
  }
  if (!meta || meta.id !== trashId) {
    throw cabinetError('回收站元数据编号不匹配', 'cabinet_trash_corrupted')
  }
  const origName = validateCabinetFileName(meta.originalName)
  const { sha256: actualSha256, bytes: actualBytes } = computeFileSha256Sync(payloadPath)
  if (actualBytes !== meta.bytes || actualSha256 !== meta.sha256) {
    throw cabinetError('回收站文件完整性校验失败', 'cabinet_trash_corrupted')
  }

  const existing = listDirNamesLower(realDir)
  let restoredName = origName
  let renamed = false
  if (existing.has(origName.toLowerCase())) {
    if (onConflict === 'error') {
      throw cabinetError('目标文件名已存在，拒绝覆盖：' + origName, 'cabinet_target_exists')
    }
    const picked = pickNonConflictingName(realDir, origName)
    if (!picked) {
      throw cabinetError('同名文件过多，无法安全恢复', 'cabinet_target_exists')
    }
    restoredName = picked.name
    renamed = picked.renamed
  }
  validateCabinetFileName(restoredName)
  const target = path.join(realDir, restoredName)
  if (!samePath(path.dirname(target), realDir)) {
    throw cabinetError('恢复目标超出文件柜目录', 'cabinet_path_denied')
  }
  try {
    fs.lstatSync(target)
    throw cabinetError('目标文件名已存在，拒绝覆盖：' + restoredName, 'cabinet_target_exists')
  } catch (err) {
    if (err?.code === 'cabinet_target_exists') throw err
    if (err?.code && err.code !== 'ENOENT') throw err
  }

  moveCabinetNoOverwrite(payloadPath, target)
  const checkLst = fs.lstatSync(target)
  if (checkLst.isSymbolicLink() || !checkLst.isFile() || checkLst.size !== actualBytes) {
    throw cabinetError('恢复后文件核验失败', 'cabinet_trash_corrupted')
  }
  try { fs.unlinkSync(metaPath) } catch {}
  try { fs.rmdirSync(realItemDir) } catch {}
  const restoredAt = Number(now) || Date.now()
  appendIndex(realDir, { kind: 'restore', id: trashId, originalName: origName, name: restoredName, renamed, bytes: actualBytes, by: String(by || 'owner') })
  return {
    ok: true,
    id: trashId,
    originalName: origName,
    name: restoredName,
    path: target,
    renamed,
    bytes: actualBytes,
    sha256: actualSha256,
    restoredAt,
  }
}

/**
 * 存一个文件进柜子：同名不覆盖（自动加「 (n)」），返回真正落盘的名字。
 * @param {string} dir 柜子目录（cabinetDir(dshHome)）
 * @param {string} rawName 期望的文件名
 * @param {Buffer|Uint8Array} content 内容
 * @param {{by?: string, note?: string}} options by=谁存的（owner / stellar），note=备注
 */
export function saveToCabinet(dir, rawName, content, { by = 'owner', note = '' } = {}) {
  const safe = safeName(rawName)
  if (!safe) return { ok: false, message: '文件名不合法（空名字或只有保留字符）' }
  if (isBlockedCabinetName(safe) || isWindowsReservedName(safe)) {
    return { ok: false, message: '禁止写入隐藏、索引、敏感或保留设备文件名：' + safe }
  }
  const buf = Buffer.isBuffer(content) ? content : Buffer.from(content ?? '')
  if (!buf.length) return { ok: false, message: '文件是空的（0 字节）' }
  if (buf.length > CABINET_MAX_BYTES) {
    return { ok: false, message: '文件太大（' + humanBytes(buf.length) + '），文件柜上限 ' + humanBytes(CABINET_MAX_BYTES) }
  }
  ensureCabinetDir(dir)
  let realDir
  try {
    realDir = assertSafeCabinetDir(dir)
  } catch (error) {
    return { ok: false, message: '文件柜目录不安全：' + String((error && error.message) || error) }
  }
  const picked = pickNonConflictingName(realDir, safe)
  if (!picked) return { ok: false, message: '同名文件太多了（已经 500 个），先清一清再用' }
  const final = picked.name
  const target = path.join(realDir, final)
  if (!samePath(path.dirname(target), realDir)) {
    return { ok: false, message: '文件名不合法（跑出柜子目录了）' }
  }
  try {
    fs.writeFileSync(target, buf, { flag: 'wx' })
  } catch (error) {
    return { ok: false, message: '写入失败：' + String((error && error.message) || error) }
  }
  const entry = { kind: 'add', name: final, bytes: buf.length, by: String(by || 'owner') }
  if (note) entry.note = String(note).slice(0, 200)
  appendIndex(realDir, entry)
  return { ok: true, name: final, bytes: buf.length, path: target, kind: kindOf(final) }
}

/** 人类可读的大小。 */
export function humanBytes(bytes) {
  const b = Number(bytes) || 0
  if (b >= 1048576) return (b / 1048576).toFixed(1) + ' MB'
  if (b >= 1024) return Math.round(b / 1024) + ' KB'
  return b + ' B'
}
