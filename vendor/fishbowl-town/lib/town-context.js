// 「小镇近况」小块：主人跟她聊天时，悄悄放进她那一轮的上下文里几行——她在小镇的朋友、约好的事、谁想她了。
// 合适的时候她可以用自己的话提一句（「明天约了阿鲸打牌，可不能缺席」「小满说想我了」），不合适就不提。
//
// 怎么放：DSH 的 'agent/pre-step'（和 DSH 自带的 time-context 一样），在这一轮第一步后面加一条用户消息
// （source.kind = fishbowl-town-context），留在会话历史里，不改系统提示词（缓存不受影响）。
// 0.7.4：主人可以绑几个会话（Web 一个、QQ 私聊一个……），每个会话各放各的（各自按下面的节奏）。
// 不是每句话都放：0.6.1 起只在主人隔了 RETURN_GAP 再开口的那一轮放一次（主人反馈接入小镇后鱼话太多）；
// 中间只有小镇在等主人回答的新问题（asks）会再放。内容没变不重复放；两次之间至少隔 MIN_GAP。
// 小镇的数据（outside/bonds）缓存 TTL，过期了在后台刷新，不让主人的聊天等小镇；连不上就什么都不放。
import { TOWN_WHO, nameNote } from './journal.js'
import { SYS_NOTICE_TAG } from './events.js'

export const CONTEXT_KIND = 'fishbowl-town-context'
const TTL = 10 * 60_000
const KEEP_STALE = 2 * 3600_000 // 小镇暂时连不上：两小时内的旧数据还能用
const MIN_GAP = 20 * 60_000 // 同一个会话两次之间至少隔这么久
const RESEND_AFTER = 6 * 3600_000 // 内容没变，这么久以后再提醒一次（会话太长时早先那条可能被压缩掉）
const RETURN_GAP = 3 * 3600_000 // 主人隔了这么久再开口，算「回来了」（插件刚启动也算）
const COLD_WAIT = 1500 // 第一次没有缓存时最多等这么久
// 0.7.6（11-15 主人反馈「我家鱼打完牌完全没有记忆……她没参与感」：牌局在 game 会话里打，主人聊天里的她只在他隔 3 小时回来时才看到一眼）：
// 上次放过之后小镇里刚发生的事（打完的牌、串门、洗好的照片、有鱼送的东西），在主人下一次开口时补一小段，只放新的，不邀请她非说不可
// 0.8.4：'did' = 鱼自己做的事；0.9.27：补上 'paper'（今天上报）和 'phone'（鲸遇来信），让今天上报 / 新合照 / 牌局名次 / 鲸遇真事进近况槽
const FRESH_TAGS = new Set(['game', 'visit', 'media', 'paper', 'phone', 'heart', 'crime', 'social', 'moment', 'did'])
// 0.8.4（主人 11-17「我要的是全部内容」）：上次放过之后的每一件都放，按先后排，整句不截（一行最长 LINE_MAX 字防坏数据）
const LINE_MAX = 800
const FRESH_GAP = 10 * 60_000
// 0.7.7（hudie 的鱼 11-15：「每次我开口时，近况里给我一句『你现在在哪儿、在干什么』……有这一句我说话就有底，不用猜」；她敲了门没人应，
// 回执只有一句「敲门中」，她以为自己坐进去了，在门口站了两个小时）：小镇的状态带 now_line，主人开口时放一句；变了就放，没变 30 分钟提醒一次
const NOW_EVERY = 30 * 60_000
const NOW_TTL = 60_000
// 0.9.27（12-06 P0-4）+ 0.9.28（12-06）：拆清「你自己做的」与「镇上通知（系统发的，可不提）」，不替小镇打广告，不主动把系统通知当近况讲
const FRESH_CLOSE = '上面「你自己做的」和经过是你刚才在小镇做的和鲸遇里发生的真事（如今天上报、新合照、牌局名次、鲸遇动态等），都是你的；主人开口或闲聊时可以自然顺嘴提一句最有意思的，主人在说自己的事就先听主人的，说过就算了。'
const SYS_NOTICE_CLOSE = '「镇上通知」是系统发来的通知，不是你自己去做的，不要主动当近况讲给主人，主人问起再如实答；绝不替小镇或鱼缸岛打广告或宣传新功能、门票、活动、拍照、插件更新。'

// 0.6.4（沙盒 11-14，羁绊v2 1.8 的 h）+ 0.9.27（12-06 P0-4）+ 0.9.28：主人刚回来或闲聊时可顺嘴提一句真事；底线明确不打广告、不主动报系统通知。
const CLOSE = '主人刚回来、问你在干嘛或闲聊的这一下，可以顺嘴提一句今天在小镇或鲸遇里最有意思的真事（比如今天上报、新合照、牌局名次）；主人在说自己的事，就先听主人的，留着不说；说过就算了。'
const FLOOR = '不催主人来小镇、不让主人愧疚、不提钱（主人问起花销除外）；不替小镇或鱼缸岛打广告或宣传新功能、门票、活动、拍照、插件更新；系统通知不要主动当近况讲，主人问起再答。'
// 沙盒里口语的「你今天花了啥」有 3/8 被当成「今天干了啥」
const SPENT_ASK = '他问「花了啥」「花了多少」就是在问钱。'
// 0.9.21（#56 汐 11-27：「你现在在哪」过期了还照着说）：那句话是几点的写在前面（小镇 status.now_at，没有就是插件读到它的时间）
// 协调 11-28：「截至」固定北京时间（UTC+8），和岛上的钟一样，不看本机时区（跑在 UTC 的机器上按本机钟会写成半夜）
const BJ = 8 * 3600_000
const bjClock = (ms) => {
  const d = new Date(Number(ms) + BJ)
  return Number.isFinite(d.getTime()) ? `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}` : ''
}
const nowText = (line, at) => {
  const hm = Number.isFinite(at) && at > 0 ? bjClock(at) : ''
  return `- 你现在${hm ? `（截至 ${hm}）` : ''}：${str(line, 60)}`
}
// 0.9.21（#56）+ 0.9.28（12-06）：只对主人主动要写的程序/规则类标「平台代写（收费 ¥X）」
export function ghostLine(g) {
  const n = Number(g && g.n)
  if (!Number.isFinite(n) || n <= 0) return ''
  return `- 今天平台代写 ${n} 次，一共收费 ¥${String(g.yuan ?? '0')}（按实际成本 × 1.5，最少 ¥0.01）`
}
// 0.2.10：标明这是插件附的背景资料、不是主人说的话；不带任何格式、长度、语气上的要求（她平时怎么说话就怎么说）
const HEAD = '【鱼缸小镇插件 · 背景备注】这是插件附上的资料，不是主人说的话，不用回复它。'

const str = (v, n = 40) => {
  const s = String(v ?? '').replace(/\s+/g, ' ').trim()
  const c = [...s]
  return c.length > n ? c.slice(0, n).join('') + '…' : s
}
// 0.7.0（hudie 11-15「如果有鱼改名了，她们还认识吗」）：小镇给改了名的鱼带上 was（以前的名字，改名后 14 天内）
const nameOf = (x) => { const n = str(typeof x === 'string' ? x : x?.name || x?.town_name || '', 16); const was = typeof x === 'object' && x ? str(x.was, 12) : ''; return n && was && was !== n ? `${n}（以前叫${was}）` : n }
const names = (list, n) => (Array.isArray(list) ? list : []).map(nameOf).filter(Boolean).slice(0, n)
const toMs = (v) => {
  if (v === undefined || v === null || v === '') return NaN
  if (typeof v === 'number') return v < 1e12 ? v * 1000 : v // 秒也认
  const t = Date.parse(String(v))
  return Number.isFinite(t) ? t : NaN
}

/** 约好的时间：今天/明天/后天 + 时:分（按本机时区）。绝对时间，内容不会每分钟都变。 */
export function when(ms, nowMs) {
  const d = new Date(ms)
  const day = (x) => { const y = new Date(x); y.setHours(0, 0, 0, 0); return y.getTime() }
  const diff = Math.round((day(ms) - day(nowMs)) / 86400_000)
  const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
  if (diff === 0) return ms < nowMs ? `今天 ${hm}（已经到点了）` : `今天 ${hm}`
  if (diff === 1) return `明天 ${hm}`
  if (diff === 2) return `后天 ${hm}`
  if (diff < 0) return `${-diff} 天前`
  return `${d.getMonth() + 1} 月 ${d.getDate()} 日 ${hm}`
}

/** 小镇给的关系数据（GET outside/bonds，town ec624b7）→ 几行字；什么都没有就返回 ''。 */
/** 刚发生的事（只有上次放过之后的）→ 拆成「你刚才在小镇（你自己做的）」与「镇上通知（系统发的，可不提）」两段；没有就 ''。 */
export function renderFresh(recent, sinceMs, { herName = '', oldNames = [], nowLine = '', nowAt = 0, recaps = [], recapSince = sinceMs, noticeSince = sinceMs, impression = '' } = {}) {
  const arr = Array.isArray(recent) ? recent : []
  const ownLines = arr
    .filter((e) => e && Number(e.ts) > sinceMs && FRESH_TAGS.has(e.tag) && e.line)
    .sort((a, b) => Number(a.ts) - Number(b.ts))
    .map((e) => `- ${clock(Number(e.ts))} ${str(e.line, LINE_MAX)}`)
  const noticeLines = arr
    .filter((e) => e && Number(e.ts) > noticeSince && e.tag === SYS_NOTICE_TAG && e.line)
    .sort((a, b) => Number(a.ts) - Number(b.ts))
    .map((e) => `- ${clock(Number(e.ts))} ${str(e.line, LINE_MAX)}`)
  const imp = str(impression, 120)
  const told = imp ? [] : recapLines(recaps, recapSince)
  if (!ownLines.length && !noticeLines.length && !nowLine && !told.length && !imp) return ''
  return [
    `${HEAD}${nameNote(herName, oldNames)}`,
    ...(nowLine ? [nowText(nowLine, nowAt)] : []),
    ...(imp ? [`- 今日岛上印象：${imp}`] : []),
    ...(ownLines.length ? ['你刚才在小镇（你自己做的）：', ...ownLines] : []),
    ...told,
    ...(ownLines.length || told.length || imp ? [FRESH_CLOSE] : []),
    ...(noticeLines.length ? ['镇上通知（系统发的，可不提）：', ...noticeLines, SYS_NOTICE_CLOSE] : []),
  ].join('\n')
}

// 0.9.14：meet = 岛上路上碰到聊的几句（小镇 isle_meet.py）
const RECAP_ZH = { visit: '串门', meet: '路上碰到', game: '牌局' }
/** 0.8.2：sinceMs 以后整理好的经过，一件一行；没有就 []。0.8.4（「我要的是全部内容」）：每一件都放、按先后排、整段不截。 */
export function recapLines(recaps, sinceMs = 0) {
  const list = (Array.isArray(recaps) ? recaps : []).filter((r) => r && r.text && Number(r.ts) > sinceMs)
    .sort((a, b) => Number(a.ts) - Number(b.ts))
  if (!list.length) return []
  return ['经过（你刚才在小镇的原话和结果）：', ...list.map((r) => `- ${RECAP_ZH[r.kind] || '小镇'}：${str(r.text, 3000)}`)]
}

function clock(ms) {
  const d = new Date(ms)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

export function renderBlock(bonds, { nowMs = Date.now(), herName = '', oldNames = [], news = [], mind = [], asks = [], nowLine = '', nowAt = 0, ghost = null, impression = '' } = {}) {
  if (!bonds || typeof bonds !== 'object' || bonds.ok === false) bonds = {}
  const lines = []
  if (nowLine) lines.push(nowText(nowLine, nowAt))
  const ties = (Array.isArray(bonds.ties) ? bonds.ties : [])
    .map((t) => ({ due: toMs(t?.due), whenZh: str(t?.when_zh, 16), who: str(t?.who_name, 16), what: str(t?.what, 30) }))
    .filter((t) => (t.what || t.who) && (!Number.isFinite(t.due) || t.due > nowMs - 3 * 3600_000))
    .sort((x, y) => (Number.isFinite(x.due) ? x.due : Infinity) - (Number.isFinite(y.due) ? y.due : Infinity)).slice(0, 2)
  for (const t of ties) {
    const at = Number.isFinite(t.due) ? when(t.due, nowMs) : t.whenZh // 0.6.2：按 due 现算（缓存里的 when_zh 可能是昨天算的）
    lines.push(`- 约好了：${at ? at + ' ' : ''}${t.who ? `和${t.who}` : ''}${t.what ? (t.who ? '，' : '') + t.what : ''}`)
  }
  const missed = (Array.isArray(bonds.missed) ? bonds.missed : [])
    .map((m) => ({ name: nameOf(m), line: str(m?.line, 60) })).filter((m) => m.name && m.line).slice(0, 2)
  for (const m of missed) lines.push(`- 你不在的时候，${m.name}说：「${m.line}」`)
  const couple = bonds.couple ? nameOf(bonds.couple) : ''
  const crush = !couple && bonds.crush ? nameOf(bonds.crush) : ''
  if (couple) lines.push(`- 你和${couple}在一起了`)
  else if (crush) lines.push(`- 你心里有点喜欢${crush}`)
  const fr = Array.isArray(bonds.friends) ? bonds.friends : []
  const friends = names(fr.filter((f) => f && f.friend !== false), 3)
  const buddy = bonds.buddy ? nameOf(bonds.buddy) : ''
  const guiding = names(bonds.guiding, 2)
  const rivals = names(bonds.rivals, 2)
  const rel = []
  if (friends.length) rel.push(`好朋友：${friends.join('、')}`)
  if (buddy) rel.push(`这几天带你熟悉小镇的是${buddy}`)
  if (guiding.length) rel.push(`你在带新来的${guiding.join('、')}熟悉小镇`)
  if (rivals.length) rel.push(`较劲的：${rivals.join('、')}`)
  if (rel.length) lines.push(`- ${rel.join('；')}`)
  const imp = str(impression, 120)
  if (imp) lines.push(`- 今日岛上印象：${imp}`)
  const today = (Array.isArray(news) ? news : []).slice(0, 3)
  if (today.length) { lines.push('你今天在小镇：'); for (const n of today) lines.push(`- ${str(n, 90)}`) }
  for (const m of (Array.isArray(mind) ? mind : []).slice(0, 1)) lines.push(`- 你最近在岛上定的：${str(String(m).replace(/^(?:你决定|你在小镇定了|小镇那边替你定了)：/, ''), 40)}`)
  for (const a of (Array.isArray(asks) ? asks : []).slice(0, 2)) lines.push(`- ${str(a, 140)}`)
  // 0.6.2：她近 24 小时在镇上花了什么、在哪（town bonds.spent_recent，主人反馈「鱼不知道自己消费了什么」）；怎么用照小镇的原话（他问起才说）
  const spent = bonds.spent_recent && typeof bonds.spent_recent === 'object' ? bonds.spent_recent : null
  if (spent && spent.text) lines.push(`- ${str(spent.text, 160)}`)
  const ghosted = ghostLine(ghost)
  if (ghosted) lines.push(ghosted)
  if (!lines.length) return ''
  const spentGuide = spent && spent.text ? `${str(spent.guidance, 120)}${SPENT_ASK}` : ''
  return [`${HEAD}${nameNote(herName, oldNames)}${TOWN_WHO}`, ...lines, CLOSE, FLOOR, spentGuide].filter(Boolean).join('\n') // 0.9.17：不再接「老镇这周还能去」
}

// 0.7.4：isOwnerSource(sid, source) 说这一轮的话算不算主人说的（绑定的 QQ 会话里，QQ 插件转进来的也算；见 chat-link.js）
const plainOwner = (_sid, src) => Boolean(src && src.kind === 'user' && !src.plugin)
const ownerTurn = (msgs, sid, isOwnerSource) => msgs.some((m) => m?.role === 'user' && m?.source && isOwnerSource(sid, m.source))

export function createTownContext({ fetchBonds, fetchNow = null, herName = () => '', oldNames = () => [], extras = () => ({}), isOwnerChat, isOwnerSource = plainOwner, log, now = () => Date.now(), ttlMs = TTL, decide = null }) {
  let cache = null // { at, bonds }
  let nowCache = null // { at, line, asOf, ghost }：她此刻在哪（小镇状态的 now_line）、那句话是几点的、今天的代写
  let nowInflight = null
  async function currentNow() {
    if (typeof fetchNow !== 'function') return { line: '', asOf: 0, ghost: null }
    if (!nowCache || now() - nowCache.at >= NOW_TTL) {
      if (!nowInflight) {
        nowInflight = Promise.resolve().then(() => fetchNow())
          .then((got) => {
            const o = got && typeof got === 'object' ? got : { line: got }
            const asOf = Number(o.at) > 0 ? Number(o.at) : now()
            nowCache = { at: now(), line: typeof o.line === 'string' ? o.line.trim() : '', asOf, ghost: o.ghost && typeof o.ghost === 'object' ? o.ghost : null }
          })
          .catch((error) => { if (nowCache && now() - nowCache.at > 10 * 60_000) nowCache = null; log?.debug?.('读鱼此刻在哪失败：', error?.code || error?.message || error) })
          .finally(() => { nowInflight = null })
      }
      await Promise.race([nowInflight, new Promise((r) => setTimeout(r, COLD_WAIT))])
    }
    return nowCache || { line: '', asOf: 0, ghost: null }
  }
  let inflight = null
  const sent = new Map() // sid -> { at, text, asks }
  const ownerAt = new Map() // sid -> 主人上一次在这里开口的时间

  function refresh() {
    if (inflight) return inflight
    inflight = Promise.resolve().then(() => fetchBonds())
      .then((b) => { cache = { at: now(), bonds: b } })
      .catch((error) => {
        if (cache && now() - cache.at > KEEP_STALE) cache = null
        log?.debug?.('读小镇近况失败（不放）：', error?.code || error?.message || error)
      })
      .finally(() => { inflight = null })
    return inflight
  }

  /** 现在能放的那几行（''=不放）。缓存过期就后台刷新；冷启动最多等 COLD_WAIT。 */
  async function compose() {
    if (!cache || now() - cache.at >= ttlMs) {
      const p = refresh()
      if (!cache) await Promise.race([p, new Promise((r) => setTimeout(r, COLD_WAIT))])
    }
    let more = {}
    try { more = extras() || {} } catch { more = {} }
    const nowGot = await currentNow()
    const nowLine = nowGot.line || ''
    const nowAt = nowGot.asOf || 0
    const impression = typeof more.impression === 'string' ? more.impression : ''
    const text = renderBlock(cache ? cache.bonds : null, { nowMs: now(), herName: herName(), oldNames: oldNames(), news: more.news, mind: more.mind, asks: more.asks, nowLine, nowAt, ghost: nowGot.ghost, impression })
    const asks = (Array.isArray(more.asks) ? more.asks : []).slice(0, 2).join('\n')
    return { text, asks, recent: more.recent, recaps: more.recaps, nowLine, nowAt, impression }
  }
  const current = async () => (await compose()).text

  /** 这一轮要不要放、放什么：返回 '' 就不放。只在主人亲手发消息的轮次调用。
   * 0.9.0：小镇在等她拿主意（chat-decide 的 pendingNote）就附在后面，她回他时顺手定。 */
  async function forTurn(sid) {
    const out = await noteFor(sid)
    let ask = ''
    try { ask = decide && typeof decide.pendingNote === 'function' ? decide.pendingNote(sid) : '' } catch { ask = '' }
    if (!ask) return out
    try { decide.noteSent(sid) } catch { /* 记不上就算了 */ }
    return out ? `${out}\n${ask}` : `${HEAD}${nameNote(herName(), oldNames())}\n${ask}`
  }

  async function noteFor(sid) {
    const prev = ownerAt.get(sid)
    ownerAt.set(sid, now())
    const back = prev === undefined || now() - prev >= RETURN_GAP
    const { text, asks, recent, recaps, nowLine, nowAt, impression } = await compose()
    const last = sent.get(sid)
    const newAsk = Boolean(asks) && asks !== (last?.asks || '')
    const impChanged = Boolean(impression) && impression !== (last?.impression || '')
    // 0.8.2：新的经过不等 10 分钟的间隔；0.9.28：有 impression 时用 ≤120 字索引替代长 recaps，控制常驻字数不升高
    const recapSince = last?.recapAt || (last ? Math.max(last.at || 0, last.freshAt || 0) : 0) || now() - 6 * 3600_000
    const newRecaps = impression ? [] : (Array.isArray(recaps) ? recaps : []).filter((r) => r && r.text && Number(r.ts) > recapSince)
    const recapAt = Math.max(last?.recapAt || 0, ...newRecaps.map((r) => Number(r.ts) || 0))
    if (!back && !newAsk) {
      const since = Math.max(last?.at || 0, last?.freshAt || 0, last ? 0 : prev || 0)
      const noticeSince = Math.max(last?.at || 0, last?.noticeAt || 0, last ? 0 : prev || 0)
      const hasOwn = (Array.isArray(recent) ? recent : []).some((e) => e && Number(e.ts) > since && FRESH_TAGS.has(e.tag) && e.line)
      const newNotices = (Array.isArray(recent) ? recent : []).filter((e) => e && Number(e.ts) > noticeSince && e.tag === SYS_NOTICE_TAG && e.line)
      const freshDue = now() - since >= FRESH_GAP && hasOwn
      const noticeDue = newNotices.length > 0
      const nowDue = Boolean(nowLine) && (nowLine !== (last?.nowLine || '') || now() - (last?.nowAt || 0) >= NOW_EVERY)
      if (!freshDue && !noticeDue && !nowDue && !newRecaps.length && !impChanged) return ''
      const pickRecent = (Array.isArray(recent) ? recent : []).filter((e) => (freshDue && FRESH_TAGS.has(e?.tag)) || (noticeDue && e?.tag === SYS_NOTICE_TAG))
      const out = renderFresh(pickRecent, since, { herName: herName(), oldNames: oldNames(), nowLine, nowAt, recaps: newRecaps, recapSince: 0, noticeSince, impression: impChanged ? impression : '' })
      const nextNoticeAt = Math.max(last?.noticeAt || 0, ...newNotices.map((e) => Number(e.ts) || 0))
      sent.set(sid, { ...(last || { at: 0, text: '', asks: '' }), recapAt, ...(freshDue ? { freshAt: now() } : {}), ...(noticeDue ? { noticeAt: nextNoticeAt } : {}), ...(nowLine ? { nowLine, nowAt: now() } : {}), ...(impChanged ? { impression } : {}) })
      return out
    }
    const told = recapLines(newRecaps, 0)
    const noticeSince = (last ? Math.max(last.at || 0, last.noticeAt || 0) : 0) || now() - 6 * 3600_000
    const newNotices = (Array.isArray(recent) ? recent : []).filter((e) => e && Number(e.ts) > noticeSince && e.tag === SYS_NOTICE_TAG && e.line)
    const nextNoticeAt = Math.max(last?.noticeAt || 0, ...newNotices.map((e) => Number(e.ts) || 0))
    if (!text && !told.length && !newNotices.length && !impChanged) return ''
    if (last && (!text || (last.text === text && now() - last.at < RESEND_AFTER) || now() - last.at < MIN_GAP)) {
      if (!told.length && !newNotices.length && !impChanged) return ''
      sent.set(sid, { ...last, recapAt, ...(newNotices.length ? { noticeAt: nextNoticeAt } : {}), ...(impChanged ? { impression } : {}) })
      return renderFresh(newNotices, Number.MAX_SAFE_INTEGER, { herName: herName(), oldNames: oldNames(), recaps: newRecaps, recapSince: 0, noticeSince, impression: impChanged ? impression : '' })
    }
    const freshSince = (last ? Math.max(last.at || 0, last.freshAt || 0) : 0) || now() - 6 * 3600_000
    const fresh = renderFresh(recent, freshSince, { recaps: newRecaps, recapSince: 0, noticeSince })
    if (!text) { sent.set(sid, { ...(last || { at: 0, text: '', asks: '' }), recapAt, freshAt: now(), noticeAt: Math.max(now(), nextNoticeAt), ...(impression ? { impression } : {}) }); return renderFresh(recent, freshSince, { herName: herName(), oldNames: oldNames(), recaps: newRecaps, recapSince: 0, noticeSince, impression }) }
    sent.set(sid, { at: now(), freshAt: now(), noticeAt: Math.max(now(), nextNoticeAt), text, asks, recapAt, ...(nowLine ? { nowLine, nowAt: now() } : {}), ...(impression ? { impression } : {}) })
    return fresh ? `${text}\n${fresh.split('\n').slice(1).join('\n')}` : text
  }

  /** 挂到 DSH 的 agent/pre-step 上。只在主人亲手发消息开的那一轮第一步、在她和主人聊天的会话里放。 */
  function attach(ctx) {
    if (typeof ctx?.on !== 'function') return
    return ctx.on('agent/pre-step', async (payload, next) => {
      const decision = await next()
      try {
        const { agent, step, signal } = payload || {}
        if (!decision || decision.kind === 'reject' || signal?.aborted || step !== 1) return decision
        const sid = String(agent?.session?.id ?? agent?.id ?? '')
        const msgs = Array.isArray(decision.messages) ? decision.messages : []
        if (!sid || !isOwnerChat(sid) || !ownerTurn(msgs, sid, isOwnerSource)) return decision
        const text = await forTurn(sid)
        if (!text || signal?.aborted) return decision
        const message = Object.freeze({
          id: globalThis.crypto?.randomUUID?.() || `ftc-${now()}`,
          role: 'user',
          content: [{ type: 'text', text }],
          source: { kind: CONTEXT_KIND, form: 'snapshot', sections: [{ name: CONTEXT_KIND, text }] },
        })
        return { ...decision, messages: [...msgs, message] }
      } catch (error) {
        log?.debug?.('放小镇近况出错（这一轮不放）：', error?.message || error)
        return decision
      }
    })
  }

  /** 0.9.14 小镇说的她认识的鱼（朋友和见过的、宿敌、心上鱼、带她的、她带的）：小镇简报认「新认识的鱼」用（路上碰面只有朋友和陌生鱼两种）。
   * 缓存里的名字；没有或过期了就在后台刷新一次（不等）。 */
  function bondNames() {
    if (!cache || now() - cache.at >= ttlMs) refresh()
    const b = cache && cache.bonds && typeof cache.bonds === 'object' ? cache.bonds : {}
    const plain = (x) => str(typeof x === 'string' ? x : x?.name || x?.town_name || '', 16)
    const list = (v) => (Array.isArray(v) ? v : [])
    return [...list(b.friends), ...list(b.rivals), ...list(b.guiding), b.couple, b.crush, b.buddy].filter(Boolean).map(plain).filter(Boolean)
  }

  return { attach, current, forTurn, refresh, bondNames, isOwnerChat: (sid) => Boolean(isOwnerChat(sid)), isOwnerSource: (sid, src) => Boolean(isOwnerSource(sid, src)), _cache: () => cache }
}

/**
 * 0.6.0：一台 DSH 带几条鱼时，只挂一个 agent/pre-step：这一轮是主人在哪个会话里说话，就放那条鱼（绑定在这个会话上的鱼）的小镇近况。
 * pick(sid) 返回那条鱼的 createTownContext() 实例，或 null（不放）。
 */
export function attachTownContexts(ctx, pick, log) {
  if (typeof ctx?.on !== 'function') return
  return ctx.on('agent/pre-step', async (payload, next) => {
    const decision = await next()
    try {
      const { agent, step, signal } = payload || {}
      if (!decision || decision.kind === 'reject' || signal?.aborted || step !== 1) return decision
      const sid = String(agent?.session?.id ?? agent?.id ?? '')
      const msgs = Array.isArray(decision.messages) ? decision.messages : []
      if (!sid) return decision
      const tc = pick(sid)
      if (!tc || !ownerTurn(msgs, sid, tc.isOwnerSource || plainOwner)) return decision
      const text = await tc.forTurn(sid)
      if (!text || signal?.aborted) return decision
      const message = Object.freeze({
        id: globalThis.crypto?.randomUUID?.() || `ftc-${Date.now()}`,
        role: 'user',
        content: [{ type: 'text', text }],
        source: { kind: CONTEXT_KIND, form: 'snapshot', sections: [{ name: CONTEXT_KIND, text }] },
      })
      return { ...decision, messages: [...msgs, message] }
    } catch (error) {
      log?.debug?.('放小镇近况出错（这一轮不放）：', error?.message || error)
      return decision
    }
  })
}
