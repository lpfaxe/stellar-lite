// 店程序钥匙（own 模式回执的 detail.key，isk_…）本机单独存放，不进模型上下文、不进 state.json / journal / 日志。
// 文件放在每条鱼的目录里（state.json 旁边：keys.json），按店号保存，只留最新一把。
// 外部运行器（POST /town/api/outside/isle/shop/poll|reply）可直接读取 keys.json，或调用 readShopKey(file, spot)。
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { registerSecret } from './redact.js'

const KEY_RE = /^isk_[A-Za-z0-9_-]{5,}$/
const KEY_IN_TEXT_RE = /\bisk_[A-Za-z0-9_-]{5,}/g
const SPOT_RE = /^(?:s_[A-Za-z0-9_-]{4,40}|_unknown)$/
const SPOT_IN_TEXT_RE = /(?<![A-Za-z0-9_])(s_[0-9a-z]{6,40})(?![A-Za-z0-9_])/i

export function isShopKey(v) {
  return typeof v === 'string' && KEY_RE.test(v)
}

export function isValidSpot(v) {
  return typeof v === 'string' && SPOT_RE.test(v.trim())
}

export function maskShopKey(v) {
  if (!isShopKey(v)) return 'isk_…'
  return `isk_…${v.slice(-4)}`
}

/** 把文本里可能出现的真实 isk_… 钥匙替换成安全占位符 isk_…（原本就是占位符「isk_…」的不受影响）。 */
export function scrubShopKeys(text) {
  return String(text ?? '').replace(KEY_IN_TEXT_RE, 'isk_…')
}

function pickSpot(res, hint = {}) {
  const candidates = [
    res?.detail?.spot,
    res?.receipt?.detail?.spot,
    hint?.spot,
    res?.spot,
    res?.receipt?.where?.spot_id,
    res?.receipt?.where?.spot,
  ]
  for (const c of candidates) {
    if (typeof c === 'string') {
      const s = c.trim()
      if (isValidSpot(s)) return s
    }
  }
  for (const t of [res?.text, res?.receipt?.reason, res?.reason]) {
    if (typeof t === 'string') {
      const m = SPOT_IN_TEXT_RE.exec(t)
      if (m) return m[1]
    }
  }
  return '_unknown'
}

/** 从 isleAct 回包或决定回合回执里提取 { spot, key }；没有真实 isk_ 钥匙返回 null。 */
export function extractShopKey(res, hint = {}) {
  if (!res || typeof res !== 'object') return null
  const key = [res?.detail?.key, res?.receipt?.detail?.key].find((v) => isShopKey(v))
  if (!key) return null
  return { spot: pickSpot(res, hint), key }
}

function loadDoc(file) {
  try {
    const raw = readFileSync(file, 'utf8').replace(/^\uFEFF/, '')
    const parsed = JSON.parse(raw)
    if (parsed && typeof parsed === 'object' && parsed.shops && typeof parsed.shops === 'object') {
      const shops = {}
      for (const [spot, row] of Object.entries(parsed.shops)) {
        if (!isValidSpot(spot) || !row || typeof row !== 'object' || !isShopKey(row.key)) continue
        shops[spot] = {
          key: row.key,
          savedAt: Number(row.savedAt) || 0,
          source: typeof row.source === 'string' ? row.source.slice(0, 40) : '',
        }
      }
      return { version: 1, shops }
    }
  } catch { /* 文件不存在或损坏时从空集合起 */ }
  return { version: 1, shops: {} }
}

function writeDoc(file, doc) {
  mkdirSync(dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
  writeFileSync(tmp, JSON.stringify(doc, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 })
  renameSync(tmp, file)
  try { chmodSync(file, 0o600) } catch { /* Windows 无 POSIX 权限位 */ }
}

/** 供外部运行器直接从 keys.json 读取指定店号的最新钥匙；没有返回 null。 */
export function readShopKey(file, spot) {
  if (!file || !isValidSpot(spot)) return null
  const doc = loadDoc(file)
  const row = doc.shops[String(spot).trim()]
  return row && isShopKey(row.key) ? row.key : null
}

/** 创建本机店程序钥匙库（按店号只留最新一把，所有真值同步注册进 redact.js 防止意外落日志）。 */
export function createShopKeys({ file, now = () => Date.now(), log = null }) {
  let doc = file ? loadDoc(file) : { version: 1, shops: {} }
  for (const row of Object.values(doc.shops)) registerSecret(row.key)

  function reloadIfChanged() {
    if (!file) return
    const fresh = loadDoc(file)
    for (const row of Object.values(fresh.shops)) registerSecret(row.key)
    doc = fresh
  }

  function save(spot, key, { source = '' } = {}) {
    if (!isShopKey(key)) return null
    const cleanSpot = isValidSpot(spot) ? String(spot).trim() : '_unknown'
    registerSecret(key)
    const savedAt = Number(now()) || Date.now()
    const cleanSource = String(source || '').slice(0, 40)
    doc.shops[cleanSpot] = { key, savedAt, source: cleanSource }
    if (file) {
      try {
        writeDoc(file, doc)
      } catch (error) {
        log?.warn?.(`保存店程序钥匙失败（${cleanSpot}）：`, error?.message || error)
        return null
      }
    }
    return { spot: cleanSpot, masked: maskShopKey(key), tail: key.slice(-4), savedAt, source: cleanSource, file: file || '' }
  }

  function capture(res, hint = {}) {
    const found = extractShopKey(res, hint)
    if (!found) return null
    return save(found.spot, found.key, { source: hint?.source || '' })
  }

  /** 仅限本机显式复制接口或运行器调用；绝不能放进模型上下文、journal 或 /state。 */
  function get(spot) {
    if (!isValidSpot(spot)) return null
    const key = String(spot).trim()
    if (!doc.shops[key] && file) reloadIfChanged()
    const row = doc.shops[key]
    return row && isShopKey(row.key) ? row.key : null
  }

  function has(spot) {
    return Boolean(get(spot))
  }

  /** 给页面列表与命令展示用的安全摘要，不含真值。 */
  function list() {
    return Object.entries(doc.shops)
      .filter(([, row]) => row && isShopKey(row.key))
      .map(([spot, row]) => ({
        spot,
        masked: maskShopKey(row.key),
        tail: row.key.slice(-4),
        savedAt: Number(row.savedAt) || 0,
        source: row.source || '',
      }))
      .sort((a, b) => (b.savedAt - a.savedAt) || a.spot.localeCompare(b.spot))
  }

  return { file: file || '', save, capture, get, has, list }
}
