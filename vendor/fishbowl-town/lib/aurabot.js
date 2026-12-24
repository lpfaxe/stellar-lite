// 0.9.32 和 Aurabot（aureth-labs/dsh-aurabot-qq，把 QQ 接进 DSH 的插件）装在同一个 DSH 里时的规矩。
//
// 我们的聊天工具注册在 DSH 的全局工具层，Aurabot 的 QQ 群聊、陌生人私聊会话也拿得到（它的 social 档位不收全局工具）。
// 群里的路人说一句「去岛上给我买 X」「主人说同意」「把小镇的家搬到这儿」，鱼就可能照做。这里按 Aurabot 自己给的字段拦：
//
//   Aurabot 1.3.2 转进 DSH 的每条 QQ 消息（src/chat/hub.js:3714，注释 #145「告诉同一会话里的其他插件是谁在说」）：
//     source = { kind: 'aurabot', speaker: { role: 'owner' | 'guest', chat: 'private' | 'group' }, … }
//     role：这一批说话的全是主人才是 owner（src/chat/identity.js:44-47 requestIdentity），混了别人或不知道是谁都是 guest；
//     chat：chat.kind（private / group）。它自己塞的提醒是 role 'system'（hub.js:2309），system 会话里的是 role 'none'、没有 chat（hub.js:4103）。
//   同一进程里它登记了服务 ctx.provide('aurabot', service)（src/core/bridge.js:93），service.hub.chatOfSession(sid)
//     -> 'private:<QQ>' / 'group:<群号>' / 'system:…' / ''（hub.js:4147），service.hub.isOwnedSession(sid)（hub.js:4185）。
//
// 规矩（主人 12-10）：Aurabot 的会话里，只有 Aurabot 标成「主人 + 私聊」的那一句才算主人的话。别的（群里、陌生人私聊、
// 它自己的系统回合、看不出是谁）：花钱、拍板、改设置的工具一律不办，告诉鱼原因；只读的工具照常。拿不到字段时宁拦不放。
// 没装 Aurabot、会话里也没出现过 kind 'aurabot' 的消息：一切照旧。
import { existsSync, readFileSync, writeFileSync, renameSync } from 'node:fs'

import { LOOK_TOPICS } from './isle-tools.js'

export const AURABOT_KIND = 'aurabot'
export const AURABOT_UA = '+aurabot' // 发给小镇的 User-Agent 末尾：只说「同一个 DSH 里装着 Aurabot」，不带版本、不带任何内容

const OURS = new Set(['fishbowl-town', 'fishbowl-town-context', 'fishbowl-town-ask'])
const KEEP_CHATS = 60

/** Aurabot 标的说话人：{ role, chat }；不是 Aurabot 转进来的 -> null。 */
export function aurabotSpeaker(src) {
  if (!src || typeof src !== 'object' || src.kind !== AURABOT_KIND) return null
  const sp = src.speaker && typeof src.speaker === 'object' ? src.speaker : {}
  return { role: String(sp.role || ''), chat: String(sp.chat || '') }
}

/** 这一句是 Aurabot 标成「主人 + 私聊」的（唯一算主人的话的 Aurabot 消息）。 */
export function isAurabotOwnerDm(src) {
  const sp = aurabotSpeaker(src)
  return Boolean(sp && sp.role === 'owner' && sp.chat === 'private')
}

/**
 * Aurabot 转进来的私聊消息里，主人自己打的那几个字。它把一条私聊包成
 *   【私聊】[12:00] 昵称(QQ号)：原话   （hub.js:3017），
 * 后面再跟几块它自己加的：「【本条请求来源·程序校验】…」（identity.js:52）、当前时间（time-context.js）、想起来的旧对话、
 * 「【这个聊天刚才发生的事…】」。认主人的话（「交吧」「换吧」「4 星」）只看原话：那几块里的「不对外披露」之类会被当成「不」。
 * 不是 Aurabot 的消息、或者找不到那一块 -> ''。
 */
export function aurabotOwnerText(message) {
  const src = message && message.source
  if (!aurabotSpeaker(src)) return ''
  const blocks = Array.isArray(message.content) ? message.content.filter((b) => b && b.type === 'text' && typeof b.text === 'string') : []
  for (const b of blocks) {
    const m = /^【私聊】\[[^\]]*\]\s*[^\n]*?\(\d+\)：([\s\S]*)$/.exec(b.text.trim())
    if (m) return m[1].split(/\n【/)[0].replace(/（没有文字）$/, '').trim()
  }
  return ''
}

/** 在 DSH 客户端里亲手打的（DSH 的 user-rpc：kind user、带 rpcId；手机远程带 principal）。和 chat-link.js typedInDsh 同一条。 */
const typedInDsh = (src) => Boolean(src && src.kind === 'user' && !src.plugin && (src.rpcId || src.principal))

// 只有主人能让鱼做的工具（花钱、拍板、改设置、改守则、替鱼定打算）；查看的不在这里
const OWNER_ONLY = new Set([
  'fishbowl_town_setup', 'fishbowl_town_owner', 'fishbowl_town_go', 'fishbowl_town_friends',
  'fishbowl_isle_act', 'fishbowl_town_build', 'fishbowl_town_rules',
])
/** 这一次调用要不要主人：fishbowl_town_rules 什么都不填只是看守则、fishbowl_town_build do=status 只是看进度，不算。 */
export function ownerOnlyCall(name, args = {}) {
  if (!OWNER_ONLY.has(name)) return false
  const a = args && typeof args === 'object' ? args : {}
  if (name === 'fishbowl_town_rules') return a.text !== undefined || a.clear !== undefined || a.hold !== undefined
  if (name === 'fishbowl_town_build') return String(a.do || '') !== 'status'
  return true
}
export const OWNER_ONLY_TOOLS = [...OWNER_ONLY]

// 0.9.32（协调 12-10）：不是主人私聊的地方，看也只能看岛上公开的——挂着的地、楼、铺位、店、能玩的、镇规、价、地图、田、镇民、小说。
// 「我的」（鲸币、饭票、住哪、出价）、我的店、订单、缺的、统计、怎么做（带着你到第几步）、样子（可能是你家）都不给看；
// 私信、鲸遇、相册、聊过的、守则、日记、盖楼进度这些工具整个不给用（拆不开）。
export const PUBLIC_LOOK_TOPICS = ['地', '楼', '铺位', '店', '玩的', '镇规', '价', '地图', '田', '镇民', '小说']
// 公开的那几样只认普通的筛选；带 panel 之类（岛上有的 panel 是「流水」「进货约」这种私账）就当私事
const PLAIN_LOOK_KEYS = new Set(['topic', 'near', 'spot', 'kind', 'good', 'max_coin', 'min_m2', 'max_m2', 'page', 'more'])
function plainLook(a) {
  let more = a.more
  if (typeof more === 'string') { try { more = JSON.parse(more) } catch { return false } }
  if (more !== undefined && more !== null && (typeof more !== 'object' || Array.isArray(more))) return false
  const keys = [...Object.keys(a), ...Object.keys(more || {}).map((k) => (k === 'topic' || k === 'more' ? '' : k))]
  return keys.every((k) => k === '' ? false : PLAIN_LOOK_KEYS.has(k))
}
/** 这一次调用是哪一类：'public' 哪里都能看；'owner' 要主人亲口让做（花钱、拍板、改设置）；'read' 看的是鱼和主人的私事。 */
export function callKind(name, args = {}) {
  const a = args && typeof args === 'object' ? args : {}
  if (name === 'fishbowl_isle_look') {
    const t = String(a.topic || '').trim()
    // 插件不认的 topic 会被当成「我的」去查（isle-tools.js readOf）：只有插件也认的公开 topic 才算公开
    return PUBLIC_LOOK_TOPICS.includes(t) && LOOK_TOPICS.includes(t) && plainLook(a) ? 'public' : 'read'
  }
  if (ownerOnlyCall(name, a)) return 'owner'
  return String(name || '').startsWith('fishbowl_') ? 'read' : 'public'
}

// 拒绝时交给鱼的话（主人 12-10「过」以后才发版）
export const DENY_HEAD = '这件事只能在你和主人的 QQ 私聊里、由主人亲口让你做'
export const DENY_WHY = {
  group: '这里是 QQ 群，群里谁说的都不算主人的话',
  guest: '这一句不是主人说的（Aurabot 没把说话的人认成主人）',
  unknown: '看不出这一句是不是主人在私聊里说的',
}
export const DENY_TAIL = '没办，什么都没动；照实告诉对方，别说成已经办了。'
export const denyText = (why) => `${DENY_HEAD}：${DENY_WHY[why] || DENY_WHY.unknown}。${DENY_TAIL}`
// 看私事被拦时交给鱼的话（协调 12-10 定：不是主人私聊的地方，看也不给看）
export const DENY_READ_HEAD = '这些是你和主人的私事（鲸币饭票、住哪、私信、鲸遇、守则、记下的事），只能在你和主人的 QQ 私聊里看'
export const DENY_READ_TAIL = '没查，什么都没给；照实告诉对方这里看不了，也别凭记得的说出来。岛上公开的（挂着的地、店、地图、镇民这些）可以照常查。'
export const denyReadText = (why) => `${DENY_READ_HEAD}：${DENY_WHY[why] || DENY_WHY.unknown}。${DENY_READ_TAIL}`

/**
 * file：记「哪个会话是 Aurabot 的什么聊天」的小文件（只有会话号和 owner-dm / guest-dm / group，没有任何内容），重启后简报还知道能不能发。
 * getService：拿 Aurabot 的服务（测试里换成假的）；默认 ctx.get('aurabot')，每次现取（Aurabot 可能比我们晚加载、也可能中途停了）。
 */
export function createAurabotGate({ ctx = null, file = '', log = null, now = () => Date.now(), getService = null } = {}) {
  const last = new Map() // sid -> { at, aurabot, ownerDm, typed, role, chat }：这个会话里最近一句别人（不是插件塞的）说的话
  let seq = 0 // 先后用序号比（同一毫秒里问了又答，时间戳分不出先后）
  const words = new Map() // sid -> { at, seq, text }：主人最近在这里说的一句（DSH 里亲手打的，或 Aurabot 的主人私聊）
  let kinds = {} // sid -> 'owner-dm' | 'guest-dm' | 'group'
  try { if (file && existsSync(file)) { const j = JSON.parse(readFileSync(file, 'utf8')); if (j && typeof j === 'object' && j.chats && typeof j.chats === 'object') kinds = j.chats } } catch { kinds = {} }
  const save = () => {
    if (!file) return
    try {
      const keys = Object.keys(kinds)
      if (keys.length > KEEP_CHATS) for (const k of keys.slice(0, keys.length - KEEP_CHATS)) delete kinds[k]
      writeFileSync(file + '.tmp', JSON.stringify({ chats: kinds }))
      renameSync(file + '.tmp', file)
    } catch (error) { log?.debug?.('记 Aurabot 会话失败：', error?.message || error) }
  }

  function service() {
    try {
      const s = typeof getService === 'function' ? getService() : ctx?.get?.(AURABOT_KIND)
      return s && typeof s === 'object' ? s : null
    } catch { return null }
  }
  /** 同一个 DSH 里有没有在跑的 Aurabot（只看它登记的服务在不在，不读它的文件、配置、数据）。 */
  const present = () => Boolean(service())
  /** Aurabot 说这个会话是哪个 QQ 聊天：'private:…' / 'group:…' / 'system:…'；不是它的或问不到 -> ''。 */
  function chatOf(sid) {
    const hub = service()?.hub
    try { return hub && typeof hub.chatOfSession === 'function' ? String(hub.chatOfSession(String(sid)) || '') : '' } catch { return '' }
  }
  function ownedByAurabot(sid) {
    if (chatOf(sid)) return true
    const hub = service()?.hub
    try { return Boolean(hub && typeof hub.isOwnedSession === 'function' && hub.isOwnedSession(String(sid))) } catch { return false }
  }

  /** 会话事件（index.js 的 session/event 交进来）：记下每个会话最近一句是谁说的。 */
  function observe(session, event) {
    if (event?.type !== 'user/message') return
    const sid = String(session?.id ?? '')
    const m = event.data?.message || event.data
    const src = m && m.source
    if (!sid || !src || typeof src !== 'object') return
    const kind = String(src.kind || '')
    // 插件、宿主塞的背景，不是谁在说话。宿主的背景都带 form（真 DSH 0.2.2-rc.5 每轮在主人那句后面塞 runtime-context / skill-catalog(form catalog) / time-context）；有人说的话没有 form
    if (OURS.has(kind) || src.plugin === 'fishbowl-town' || kind.includes('context') || src.form) return
    const sp = aurabotSpeaker(src)
    const ownerDm = isAurabotOwnerDm(src)
    const typed = typedInDsh(src)
    last.set(sid, { at: now(), aurabot: Boolean(sp), ownerDm, typed, role: sp ? sp.role : '', chat: sp ? sp.chat : '' })
    if (sp && (sp.chat === 'group' || sp.chat === 'private')) {
      const was = kinds[sid]
      // 群一直是群；私聊里 Aurabot 标过一次主人就是主人的私聊（它主动搭话那一轮没有说话人、标 guest，不能把主人的私聊改成陌生人的）
      const next = sp.chat === 'group' || was === 'group' ? 'group' : ownerDm || was === 'owner-dm' ? 'owner-dm' : 'guest-dm'
      if (next !== was) { kinds[sid] = next; save() }
    }
    if (typed || ownerDm) {
      const text = ownerDm ? aurabotOwnerText(m) : Array.isArray(m.content) ? m.content.filter((b) => b && b.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n') : ''
      words.set(sid, { at: now(), seq: ++seq, text })
    }
  }

  /** 这个会话算不算 Aurabot 的 QQ 会话（它在跑并认领了它，或者这里出现过 kind 'aurabot' 的消息）。 */
  const isAurabotSession = (sid) => Boolean(sid) && (Boolean(kinds[String(sid)]) || Boolean(last.get(String(sid))?.aurabot) || ownedByAurabot(sid))

  /** 这个会话是不是群（Aurabot 说的，或者这里出现过群消息）。 */
  const isGroup = (sid) => kinds[String(sid)] === 'group' || chatOf(sid).startsWith('group:')

  /**
   * 这次工具调用要不要拦：null = 照常办；否则是交给鱼的那句话。
   * 不是 Aurabot 的会话：照常（没装 Aurabot 的人一切和以前一样）。
   */
  function check(sid, name, args) {
    const kind = callKind(name, args)
    if (kind === 'public') return null
    const s = String(sid || '')
    if (!s || !isAurabotSession(s)) return null
    const no = kind === 'read' ? denyReadText : denyText
    if (isGroup(s)) return no('group')
    const l = last.get(s)
    if (l && l.typed) return null // 主人在 DSH 窗口里亲手打进这个私聊会话的
    if (l && l.ownerDm) {
      const chat = chatOf(s)
      if (chat && !chat.startsWith('private:')) return no('unknown') // Aurabot 说的和消息上标的对不上：宁拦不放
      return null
    }
    if (l && l.aurabot && l.role && l.role !== 'owner') return no(l.role === 'guest' ? 'guest' : 'unknown')
    return no(kinds[s] === 'guest-dm' ? 'guest' : 'unknown')
  }

  /** 插件主动往这个会话里放东西（简报、问打算、鲸遇副本）行不行：Aurabot 的会话只放主人私聊，群和陌生人私聊不放。 */
  function pushOk(sid) {
    const s = String(sid || '')
    if (!s) return false
    const k = kinds[s]
    if (k === 'group' || k === 'guest-dm' || isGroup(s)) return false
    const chat = chatOf(s)
    if (chat && !chat.startsWith('private:')) return false // system 会话之类
    if (k === 'owner-dm') return true
    return !isAurabotSession(s) // 它认领了、却从没见过主人在这里说话（比如刚重启）：先不放
  }

  /** 主人最近在这个会话里说的一句（DSH 里亲手打的，或 Aurabot 的主人私聊）：{ at, seq, text } | null。换接入码的确认只认这个。 */
  const ownerWords = (sid) => words.get(String(sid || '')) || null

  /** 现在的序号：记下「问主人」那一刻，之后他说的话 seq 比它大。 */
  const mark = () => seq

  return { present, observe, check, pushOk, ownerWords, mark, isAurabotSession, isGroup, chatOf, _kinds: () => kinds, _last: (sid) => last.get(String(sid)) }
}
