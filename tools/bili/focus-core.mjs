// 每日前沿 AI / DSH 插件选题的纯逻辑。
//
// 为什么单独拆出来：选题要能在测试里复现（不联网、不读真账号），
// scheduler 每天跑的是同一套规则。这个文件不碰 fs、不碰网络。
import crypto from 'node:crypto'

export const FOCUS_TOPICS = [
  {
    id: 'ai',
    label: '前沿 AI',
    queries: ['前沿 AI', 'AI 最新进展', '大模型 前沿', 'DeepSeek 新模型'],
    order: 'pubdate',
    maxAgeDays: 60,
    terms: ['ai', '人工智能', '大模型', 'llm', 'deepseek', 'openai', 'claude', 'gemini', 'agent', '多模态', '推理模型', '智能体'],
  },
  {
    id: 'dsh',
    label: 'DSH 插件',
    queries: ['DSH 插件', 'DeepSeek Harness', 'DSH 教程'],
    order: 'totalrank',
    maxAgeDays: 120,
    terms: ['dsh', 'deepseek harness', '插件', 'plugin', 'mcp', 'harness', '工作流'],
  },
]

const DAY_MS = 86400000

function clampInt(v, min, max, fallback) {
  const n = Number(v)
  if (!Number.isFinite(n)) return fallback
  return Math.max(min, Math.min(max, Math.round(n)))
}

export function normalizeFocusConfig(raw = {}) {
  const src = raw && typeof raw === 'object' ? raw : {}
  return {
    enabled: src.enabled !== false,
    perDay: clampInt(src.perDay, 1, 5, 3),
    needPerTopic: clampInt(src.needPerTopic, 0, 2, 1),
    aiMaxAgeDays: clampInt(src.aiMaxAgeDays, 1, 365, 60),
    dshMaxAgeDays: clampInt(src.dshMaxAgeDays, 1, 365, 120),
  }
}

export function localDay(input = new Date()) {
  const d = input instanceof Date ? input : new Date(input)
  if (Number.isNaN(d.getTime())) return ''
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0')
}

function decodeEntities(s) {
  return String(s || '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
}

export function stripTags(s) {
  return decodeEntities(String(s || '').replace(/<[^>]*>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim()
}

export function parseDuration(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.max(0, Math.round(value))
  const text = String(value || '').trim()
  if (!text) return 0
  if (/^\d+$/.test(text)) return Number(text)
  const parts = text.split(':').map((x) => Number(x))
  if (parts.some((x) => !Number.isFinite(x))) return 0
  if (parts.length === 2) return parts[0] * 60 + parts[1]
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2]
  return 0
}

/** B站搜索返回的一条 → 统一形状；invalid 返回 null。 */
export function parseSearchItem(raw, topic, now = new Date()) {
  if (!raw || typeof raw !== 'object') return null
  const bvid = String(raw.bvid || '').trim()
  const title = stripTags(raw.title)
  if (!/^BV[0-9A-Za-z]+$/.test(bvid) || !title) return null
  const duration = parseDuration(raw.duration)
  if (!duration || duration < 60) return null
  const pubdate = Number(raw.pubdate || raw.pub_time || 0)
  const publishedAt = pubdate > 0 ? new Date(pubdate * 1000) : null
  const ageDays = publishedAt ? Math.max(0, (now.getTime() - publishedAt.getTime()) / DAY_MS) : null
  return {
    bv: bvid,
    title,
    up: stripTags(raw.author || raw.up || raw.owner?.name || ''),
    duration,
    pubdate: pubdate || null,
    publishedAt: publishedAt ? publishedAt.toISOString() : null,
    ageDays,
    play: Number(raw.play || raw.stat?.view || 0) || 0,
    danmaku: Number(raw.danmaku || raw.stat?.danmaku || 0) || 0,
    description: stripTags(raw.description || '').slice(0, 240),
    topic: topic.id,
    topicLabel: topic.label,
    url: 'https://www.bilibili.com/video/' + bvid,
  }
}

function termHit(text, term) {
  const t = String(term || '').toLowerCase()
  if (!t) return false
  if (/^[a-z0-9]+$/.test(t) && t.length <= 3) {
    return new RegExp('(^|[^a-z0-9])' + t + '($|[^a-z0-9])', 'i').test(text)
  }
  return text.includes(t)
}

export function relevanceHits(item) {
  const topic = FOCUS_TOPICS.find((t) => t.id === item.topic)
  if (!topic) return 0
  const text = (String(item.title || '') + ' ' + String(item.description || '') + ' ' + String(item.up || '')).toLowerCase()
  return topic.terms.reduce((n, term) => n + (termHit(text, term) ? 1 : 0), 0)
}

/** 0 = 不要；>0 = 越相关越高。 */
export function scoreCandidate(item, { now = new Date(), maxAgeDays } = {}) {
  if (!item || !item.bv) return 0
  const topic = FOCUS_TOPICS.find((t) => t.id === item.topic)
  if (!topic) return 0
  const limit = Number(maxAgeDays || topic.maxAgeDays || 90)
  const age = item.ageDays == null ? 0 : item.ageDays
  if (item.ageDays != null && age > limit) return 0
  const hits = relevanceHits(item)
  if (!hits) return 0

  let score = hits * 7
  score += Math.max(0, 1 - age / limit) * 18
  if (item.duration >= 120 && item.duration <= 1500) score += 8
  else if (item.duration > 2400) score -= 5
  score += Math.min(12, Math.log10(Number(item.play || 0) + 1) * 2.4)
  score += Math.min(4, Math.log10(Number(item.danmaku || 0) + 1) * 1.2)
  if (String(item.title || '').toLowerCase().includes(topic.label.toLowerCase())) score += 4
  return Math.round(score * 10) / 10
}

export function durationText(seconds) {
  const s = Math.max(0, Number(seconds) || 0)
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const r = s % 60
  return h ? h + ':' + String(m).padStart(2, '0') + ':' + String(r).padStart(2, '0')
    : m + ':' + String(r).padStart(2, '0')
}

export function ageText(item, now = new Date()) {
  if (item.ageDays == null) return '日期未知'
  const d = Math.max(0, Math.floor(item.ageDays))
  if (d === 0) return '今天'
  if (d === 1) return '昨天'
  if (d < 30) return d + ' 天前'
  return Math.floor(d / 30) + ' 个月前'
}

function reasonOf(item, now) {
  return item.topicLabel + ' · ' + ageText(item, now) + ' · ' + durationText(item.duration)
}

/**
 * 先每个主题至少 perTopic 条，再按分数补到 n。
 * 同 UP 主先只取 1 条；候选不够时在第二轮放宽。
 */
export function selectFocusPicks(pool, { n = 3, perTopic = 1, now = new Date() } = {}) {
  const limit = clampInt(n, 1, 5, 3)
  const floor = clampInt(perTopic, 0, 2, 1)
  const seen = new Set()
  const candidates = []
  for (const item of Array.isArray(pool) ? pool : []) {
    if (!item || !item.bv || seen.has(item.bv)) continue
    seen.add(item.bv)
    const score = scoreCandidate(item, { now })
    if (score <= 0) continue
    candidates.push({ ...item, score })
  }
  candidates.sort((a, b) => b.score - a.score || String(a.bv).localeCompare(String(b.bv)))

  const picks = []
  const used = new Set()
  const usedUp = new Set()
  const take = (item) => {
    if (used.has(item.bv) || picks.length >= limit) return false
    used.add(item.bv)
    if (item.up) usedUp.add(item.up)
    picks.push({ ...item, reason: reasonOf(item, now) })
    return true
  }

  for (const topic of FOCUS_TOPICS) {
    let got = 0
    for (const item of candidates) {
      if (got >= floor) break
      if (item.topic !== topic.id) continue
      if (item.up && usedUp.has(item.up)) continue
      if (take(item)) got++
    }
  }
  for (const item of candidates) {
    if (picks.length >= limit) break
    if (item.up && usedUp.has(item.up)) continue
    take(item)
  }
  if (picks.length < limit) {
    for (const item of candidates) {
      if (picks.length >= limit) break
      take(item)
    }
  }
  return picks.sort((a, b) => FOCUS_TOPICS.findIndex((t) => t.id === a.topic) - FOCUS_TOPICS.findIndex((t) => t.id === b.topic) || b.score - a.score)
}

/**
 * 今日完成度。history: watch-history 条目；shares: bili-share 条目。
 * shared 只认主人（ownerUin 为空时不强求 uin）。
 */
export function focusStatus({ picks = [], history = [], shares = [], need = 3, ownerUin = '', now = new Date() } = {}) {
  const day = localDay(now)
  const pickBvs = new Set(picks.map((p) => p.bv))
  const watched = []
  for (const h of history) {
    if (!h || localDay(h.at) !== day || !pickBvs.has(h.bvid)) continue
    watched.push(h)
  }
  const shared = (Array.isArray(shares) ? shares : []).filter((s) => {
    if (!s || !pickBvs.has(s.bvid)) return false
    if (localDay(s.at) !== day) return false
    if (ownerUin && String(s.uin || '') !== String(ownerUin)) return false
    return true
  })
  const needNow = Math.min(Math.max(1, Number(need) || 1), picks.length || 1)
  const watchedBvs = new Set(watched.map((h) => h.bvid))
  const sharedBvs = new Set(shared.map((s) => s.bvid))
  const state = picks.length && watchedBvs.size >= needNow && sharedBvs.size > 0
    ? 'done'
    : (watchedBvs.size || sharedBvs.size ? 'partial' : 'pending')
  return {
    day,
    state,
    need: needNow,
    watched: watchedBvs.size,
    shared: sharedBvs.size,
    sharedToOwner: ownerUin ? sharedBvs.size > 0 : null,
    watchedBvs: [...watchedBvs],
    sharedBvs: [...sharedBvs],
    missing: Math.max(0, needNow - watchedBvs.size),
  }
}

export function recentKey(bv) {
  return crypto.createHash('sha1').update(String(bv || '')).digest('hex').slice(0, 12)
}
