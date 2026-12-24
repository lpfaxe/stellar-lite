// 0.9.28（12-06）：本机岛上回合台账（fish-turns.jsonl）+ ≤120 字今日岛上印象索引。
// 1. 每一次岛上回合（串门、鲸遇、门后游戏、拿主意、牌局、日常、建模、超时默认步骤、平台代写）都记一条在本机；
// 2. 限制条数（≤200）与文件大小（≤512 KB），滚动裁剪、原子落盘；
// 3. 主聊天只按需调用 fishbowl_my_log 查原话与回执号；常驻背景里只附一条 ≤120 字的印象索引。
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

export const MAX_ENTRIES = 200
export const MAX_BYTES = 512 * 1024
export const IMPRESSION_MAX_CHARS = 120

const BJ = 8 * 3600_000

export const SCENE_ZH = {
  visit: '串门',
  meet: '路上碰面',
  jingyu: '鲸遇',
  door: '门后游戏',
  agency: '拿主意',
  game: '牌局',
  activity: '日常台词',
  build: '建模',
  timeout_default: '超时默认',
  platform_ghost: '平台代写',
}

export const SOURCE_ZH = {
  local_model: '本机模型',
  timeout_default: '超时默认步骤（平台按默认走了）',
  platform_ghost: '平台代写',
}

const clip = (v, n) => {
  const s = String(v ?? '').replace(/\s+/g, ' ').trim()
  const c = [...s]
  return c.length > n ? c.slice(0, n - 1).join('') + '…' : s
}

const bjDayKey = (ms) => new Date(Number(ms) + BJ - 4 * 3600_000).toISOString().slice(0, 10)

const bjClock = (ms) => {
  const d = new Date(Number(ms) + BJ)
  if (!Number.isFinite(d.getTime())) return ''
  const p = (n) => String(n).padStart(2, '0')
  return `${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`
}

/** 推断回合的场景名。 */
export function sceneOfTurn(turn, reply = '') {
  if (!turn || typeof turn !== 'object') return 'game'
  const k = String(turn.kind || '')
  const p = turn.packet || {}
  const reasons = Array.isArray(p.reasons) ? p.reasons : []
  if (k === 'door' || p.purpose === 'door' || reasons.includes('door') || (typeof reply === 'string' && reply.includes('"door_step"'))) return 'door'
  if (k === 'jingyu') return 'jingyu'
  if (k === 'build') return 'build'
  if (k === 'visit') return p.place === 'isle' ? 'meet' : 'visit'
  if (k === 'agency') return 'agency'
  if (k === 'activity') {
    if (p.purpose === 'build' || p.build) return 'build'
    if (p.purpose === 'jingyu' || p.jingyu) return 'jingyu'
    return 'activity'
  }
  return 'game'
}

/** 从回合请求里提炼简短摘要（peer / place / req），不留长篇系统规则。 */
export function turnContextOf(turn) {
  const p = (turn && turn.packet) || {}
  const msgs = Array.isArray(p.messages) ? p.messages : []
  const userText = msgs.filter((m) => m && m.role !== 'system').map((m) => (typeof m.content === 'string' ? m.content : '')).join('\n').trim()
  let peer = String(p.with_name || p.other || p.peer || '').trim()
  let place = String(p.place_name || p.place_zh || p.game || p.purpose || '').trim()
  if (!peer && userText) {
    const m = userText.match(/"(?:对方|名字|name)"\s*:\s*"([^"]{1,16})"/)
    if (m) peer = m[1]
  }
  return {
    ref: String(p.ref || p.visit_id || p.game_id || '').trim(),
    peer: clip(peer, 20),
    place: clip(place, 24),
    req: clip(userText, 200),
  }
}

/** 从模型回复（JSON 或纯文本）里提取逐字台词/选择摘要。 */
export function extractSpoken(answer) {
  const raw = String(answer ?? '').trim()
  if (!raw) return ''
  try {
    const obj = JSON.parse(raw)
    if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
      if (Array.isArray(obj.lines) && obj.lines.length) {
        const s = obj.lines.map((x) => (typeof x === 'string' ? x : x?.text || x?.say || '')).filter(Boolean).join(' / ')
        if (s) return clip(s, 300)
      }
      const bits = []
      if (obj.choice != null && String(obj.choice).trim()) bits.push(`选择=${String(obj.choice).trim()}`)
      for (const k of ['say', 'text', 'line']) {
        if (typeof obj[k] === 'string' && obj[k].trim()) bits.push(obj[k].trim())
      }
      if (!bits.length) {
        if (obj.action && obj.action !== 'none') bits.push(`动作=${obj.action}`)
        if (obj.target) bits.push(`对象=${obj.target}`)
        if (obj.place) bits.push(`地点=${obj.place}`)
        if (typeof obj.note === 'string' && obj.note.trim()) bits.push(obj.note.trim())
        if (obj.world && typeof obj.world === 'object' && obj.world.do) {
          bits.push(`岛上=${obj.world.do}`)
          if (obj.world.choice != null && String(obj.world.choice).trim()) bits.push(`选择=${String(obj.world.choice).trim()}`)
          for (const wk of ['say', 'text']) {
            if (typeof obj.world[wk] === 'string' && obj.world[wk].trim()) bits.push(obj.world[wk].trim())
          }
          if (obj.world.result && typeof obj.world.result === 'object') {
            for (const rk of ['say', 'text']) {
              if (typeof obj.world.result[rk] === 'string' && obj.world.result[rk].trim()) bits.push(obj.world.result[rk].trim())
            }
          }
          if (Array.isArray(obj.world.actions)) {
            for (const act of obj.world.actions) {
              if (act && act.op === 'say' && typeof act.text === 'string' && act.text.trim()) bits.push(act.text.trim())
            }
          }
        }
        if (Array.isArray(obj.jy) && obj.jy.length) bits.push(`鲸遇${obj.jy.length}件`)
        if (obj.pick) bits.push(`出=${obj.pick}`)
        if (obj.cards) bits.push(`出=${obj.cards}`)
      }
      if (bits.length) return clip(bits.join('；'), 300)
    }
  } catch { /* 纯文本 */ }
  return clip(raw, 300)
}

export function createTurnLog({ file, maxEntries = MAX_ENTRIES, maxBytes = MAX_BYTES, now = () => Date.now() } = {}) {
  let rows = []

  function load() {
    if (!file || !existsSync(file)) return []
    try {
      const text = readFileSync(file, 'utf8')
      const out = []
      for (const line of text.split(/\r?\n/)) {
        const t = line.trim()
        if (!t) continue
        try {
          const obj = JSON.parse(t)
          if (obj && typeof obj === 'object') out.push(obj)
        } catch { /* 跳过坏行 */ }
      }
      return out.slice(-maxEntries)
    } catch {
      return []
    }
  }

  rows = load()

  function flush() {
    if (!file) return
    while (rows.length > maxEntries) rows.shift()
    let lines = rows.map((r) => JSON.stringify(r))
    let body = lines.join('\n') + (lines.length ? '\n' : '')
    while (Buffer.byteLength(body, 'utf8') > maxBytes && rows.length > 1) {
      rows.shift()
      lines.shift()
      body = lines.join('\n') + '\n'
    }
    try {
      mkdirSync(dirname(file), { recursive: true })
      const tmp = `${file}.tmp.${process.pid}.${Math.random().toString(16).slice(2, 8)}`
      writeFileSync(tmp, body, 'utf8')
      renameSync(tmp, file)
    } catch {
      try { writeFileSync(file, body, 'utf8') } catch { /* ignore */ }
    }
  }

  function record(entry) {
    if (!entry || typeof entry !== 'object') return null
    const timeout = Boolean(entry.timeout)
    const source = entry.source || (timeout ? 'timeout_default' : 'local_model')
    const row = {
      ts: Number(entry.ts) > 0 ? Number(entry.ts) : now(),
      turn_id: clip(entry.turn_id || '', 64),
      ref: clip(entry.ref || '', 64),
      kind: clip(entry.kind || '', 24),
      scene: clip(entry.scene || (timeout ? 'timeout_default' : 'game'), 24),
      with: clip(entry.with || '', 24),
      place: clip(entry.place || '', 32),
      req: clip(entry.req || '', 200),
      reply: clip(entry.reply || '', 400),
      spoken: clip(entry.spoken || extractSpoken(entry.reply), 300),
      model: clip(entry.model || '', 80),
      ms: Number.isFinite(Number(entry.ms)) && Number(entry.ms) >= 0 ? Math.round(Number(entry.ms)) : 0,
      timeout,
      source,
      ...(entry.price_yuan ? { price_yuan: clip(entry.price_yuan, 16) } : {}),
    }
    rows.push(row)
    flush()
    return row
  }

  function list({ limit = 10, scene = '', ref = '', query = '' } = {}) {
    const cap = Math.max(1, Math.min(30, Number(limit) || 10))
    const sc = String(scene || '').trim().toLowerCase()
    const rf = String(ref || '').trim().toLowerCase()
    const q = String(query || '').trim().toLowerCase()
    const out = []
    for (let i = rows.length - 1; i >= 0 && out.length < cap; i--) {
      const r = rows[i]
      if (sc && String(r.scene || '').toLowerCase() !== sc && !(sc === 'timeout_default' && r.timeout)) continue
      if (rf && !String(r.ref || '').toLowerCase().includes(rf) && !String(r.turn_id || '').toLowerCase().includes(rf)) continue
      if (q) {
        const hay = `${r.with} ${r.place} ${r.spoken} ${r.reply} ${r.req} ${r.ref} ${r.turn_id} ${r.scene}`.toLowerCase()
        if (!hay.includes(q)) continue
      }
      out.push(r)
    }
    return out
  }

  /** 按需查询输出（供 fishbowl_my_log 工具返回给主聊天）。 */
  function formatQuery(opts = {}) {
    const hits = list(opts)
    if (!hits.length) return '本机台账里没有查到匹配的岛上回合记录。'
    const lines = [`【本机岛上回合记录（共 ${hits.length} 条，新在前；由你本机记录，平台不改写）】`]
    for (const r of hits) {
      const sc = SCENE_ZH[r.scene] || r.scene || '回合'
      const who = r.with ? ` · 对象:${r.with}` : ''
      const where = r.place ? ` · 地点/玩法:${r.place}` : ''
      const ids = [r.turn_id && `单号=${r.turn_id}`, r.ref && `ref=${r.ref}`].filter(Boolean).join(' ')
      const isLocal = r.source !== 'platform_ghost' && !r.timeout && r.source !== 'timeout_default'
      const src = r.source === 'platform_ghost'
        ? `平台代写${r.price_yuan ? `（收费 ¥${r.price_yuan}）` : ''}`
        : r.timeout || r.source === 'timeout_default'
          ? '超时默认步骤（平台按默认走了，不是你本机模型说的）'
          : `本机模型${r.model ? ` ${r.model}` : ''}${r.ms ? ` (${r.ms}ms)` : ''}`
      const text = r.spoken || r.reply || '（无台词）'
      const label = isLocal ? `你说：「${text}」` : `记录：${text}`
      lines.push(`- ${bjClock(r.ts)} [${sc}]${who}${where}${ids ? ` (${ids})` : ''}｜来源：${src}｜${label}`)
    }
    return lines.join('\n')
  }

  /**
   * 0.9.28（主人 12-06 批复同意加 ≤120 字印象索引）：
   * 汇总今天（北京时间 04:00 起）的岛上印象，严控 ≤maxChars（默认 120）字，细节指向 fishbowl_my_log。
   */
  function impressionIndex({ nowMs = now(), maxChars = IMPRESSION_MAX_CHARS } = {}) {
    const day = bjDayKey(nowMs)
    const today = rows.filter((r) => r && bjDayKey(r.ts) === day)
    if (!today.length) return ''
    const peers = []
    let visitRef = ''
    let doorN = 0
    let doorRef = ''
    let gameN = 0
    let jingyuN = 0
    let agencyN = 0
    let timeoutN = 0
    let ghostN = 0
    for (const r of today) {
      if (r.source === 'platform_ghost' || r.scene === 'platform_ghost') { ghostN++; continue }
      if (r.timeout || r.source === 'timeout_default' || r.scene === 'timeout_default') { timeoutN++; continue }
      if (r.scene === 'visit' || r.scene === 'meet') {
        if (r.with && !peers.includes(r.with)) peers.push(r.with)
        if (r.ref) visitRef = r.ref
      } else if (r.scene === 'door') {
        doorN++
        if (r.ref) doorRef = r.ref
      } else if (r.scene === 'game') {
        gameN++
      } else if (r.scene === 'jingyu') {
        jingyuN++
      } else if (r.scene === 'agency') {
        agencyN++
      }
    }
    const parts = []
    if (peers.length) parts.push(`聊过:${peers.slice(0, 3).join('/')}${visitRef ? `[${visitRef.slice(0, 12)}]` : ''}`)
    else if (visitRef) parts.push(`串门[${visitRef.slice(0, 12)}]`)
    if (doorN) parts.push(`门后${doorN}步${doorRef ? `[${doorRef.slice(0, 12)}]` : ''}`)
    if (gameN) parts.push(`牌局${gameN}步`)
    if (jingyuN) parts.push(`鲸遇${jingyuN}次`)
    if (agencyN && !parts.length) parts.push(`岛上安排${agencyN}次`)
    if (timeoutN) parts.push(`超时默认${timeoutN}次`)
    if (ghostN) parts.push(`平台代写${ghostN}次`)
    if (!parts.length) return ''
    const tail = '（细节用fishbowl_my_log查）'
    const budget = Math.max(20, maxChars - [...tail].length)
    const body = clip(parts.join('；'), budget)
    const out = `${body}${tail}`
    const chars = [...out]
    return chars.length > maxChars ? chars.slice(0, maxChars).join('') : out
  }

  return {
    record,
    list,
    formatQuery,
    impressionIndex,
    size: () => rows.length,
    file,
  }
}
