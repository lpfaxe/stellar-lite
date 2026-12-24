// DSH 那半边：在 DSH 里给她开「鱼缸小镇」会话，把回合当一条消息交给她，等她这一轮说完，拿回她的话。
// 用到的宿主能力（DSH 0.2.1+ 桌面版 / Web 组合都有）：
//   ctx.workspaceRegistry  建一个「鱼缸小镇」工作区，会话都放在里面（侧边栏能看到她每一步怎么想的）
//   ctx.sessionController  create / rename / resolveAgent / cancel
//   ctx.agents             拿活着的 agent；agent.followup(message) 开一轮
//   'session/event'        assistant/message（她说的话）、turn/end（这一轮结束）
import { randomUUID } from 'node:crypto'
import { mkdirSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { CHAT_TOOL_NAMES } from './chat-tools.js'
import { AURABOT_KIND, isAurabotOwnerDm } from './aurabot.js'

const TITLES = { game: '鱼缸小镇 · 牌桌', visit: '鱼缸小镇 · 串门', agency: '鱼缸小镇 · 心思', activity: '鱼缸小镇 · 日常', news: '鱼缸小镇 · 见闻', build: '鱼缸小镇 · 盖楼', jingyu: '鱼缸小镇 · 鲸遇' }
const FORK_TITLE = '鲸遇（插件自用，马上收起）'
const SOURCE_KIND = 'fishbowl-town'
const ROOM_TITLE = '鱼缸小镇 · 插件自用（别在这里聊天）'

// 0.5.2：小镇的一步只该带一个小会话的上下文（几千到几万 token）。
// 估到 CONTEXT_ROTATE 就换新会话；一个会话的上下文到了 CONTEXT_HARD，它就不是插件的小会话（被换成了主人的长聊天之类），这一步绝不发。
export const CONTEXT_ROTATE = 40_000
export const CONTEXT_HARD = 100_000
// 0.9.23 鲸遇：把主聊天分叉一份来问她（askMainSilent）；主聊天比这还大就不分叉（每次刷鲸遇都要带这么长的上下文），当次改在插件自己的小会话里问
export const FORK_MAX = 120_000
const SCAN_EVENTS = 800 // 只看会话最后这么多条事件（够一个小镇会话看全；长会话按比例估）
const UNSAFE_PAUSE_MS = 30 * 60_000

// 0.9.13（用户 11-23「希望能加一个小镇工作区自动置顶的功能」「现在我想看心思那个会话我得往下翻两百条手动置顶」）：
// 快速模式下「心思」几步就换一个新会话，旧的归档时 DSH 连置顶一起拿掉，手动置顶过几步就没了。
// 插件自己把当前的那个会话置顶（设置「置顶哪些会话」，默认只有心思），换新会话时把旧的取消置顶、新的置顶；
// 只动插件自己置顶过的（state.pinnedByUs），主人自己置顶的从不碰。
export const PIN_SLOTS = ['agency', 'visit', 'game', 'activity', 'news', 'build']
export const PIN_DEFAULT = ['agency']
const PIN_SKIP_KEEP = 50

/** 设置「置顶哪些会话」-> 槽位列表（认数组或「agency, visit」这样的字）；没设过 = 默认（只有心思），空的 = 不置顶。 */
export function pinSlotsOf(v) {
  if (v === undefined || v === null) return [...PIN_DEFAULT]
  const list = Array.isArray(v) ? v : typeof v === 'string' ? v.split(/[\s,，、;；]+/) : []
  return [...new Set(list.map((x) => String(x || '').trim()).filter((x) => PIN_SLOTS.includes(x)))]
}

/** 大约多少 token：中日韩字一个算一个，别的三个字符算一个（宁可估多）。 */
export function approxTokens(text) {
  const s = String(text || '')
  let wide = 0
  for (const ch of s) if (ch.codePointAt(0) > 0x2e7f) wide++
  return wide + Math.ceil((s.length - wide) / 3)
}

/** 一条事件里的消息正文（文字、工具结果）大约多少 token。 */
function eventTokens(e) {
  const d = e && e.data
  if (!d) return 0
  const m = d.message || d
  const parts = Array.isArray(m.content) ? m.content : []
  let n = 0
  for (const b of parts) {
    if (!b) continue
    if (typeof b.text === 'string') n += approxTokens(b.text)
    else if (typeof b.output === 'string') n += approxTokens(b.output)
    else if (b.type === 'tool-result' || b.type === 'tool_result') n += approxTokens(JSON.stringify(b).slice(0, 200_000))
  }
  if (!parts.length && e.type === 'tool/result') n += approxTokens(JSON.stringify(d).slice(0, 200_000))
  return n
}

/** 一次模型请求用了多少上下文（输入 + 读缓存 + 写缓存 + 输出），从 assistant/message 的 usage 读。 */
export function usageContext(data) {
  const u = (data && (data.usage || data.message?.usage)) || null
  if (!u || typeof u !== 'object') return 0
  const n = (Number(u.inputTokens) || 0) + (Number(u.cacheReadTokens) || 0) + (Number(u.cacheWriteTokens) || 0) + (Number(u.outputTokens) || 0)
  return Math.max(n, Number(u.totalTokens) || 0)
}

/** 这条 user/message 是不是主人亲手打的（不是插件、不是 DSH 自己塞的背景）。手机 / 网页发来的也算（带 rpcId / principal）。 */
export function isOwnerTyped(source) {
  const src = source || {}
  if (src.plugin) return false
  if (src.kind === 'user') return true
  if (src.kind === AURABOT_KIND) return isAurabotOwnerDm(src) // 0.9.32：Aurabot 转进来的 QQ 消息，只有它标的「主人 + 私聊」算
  return Boolean(src.rpcId || src.principal) && !String(src.kind || '').includes('context')
}

const normPath = (p) => String(p || '').replace(/[\\/]+/g, '/').replace(/\/+$/, '').toLowerCase()

/**
 * 看清楚一个会话是不是插件能用的小镇小会话（0.5.2）：
 * - foreign：不是要的那个会话（宿主交回来的 agent 换了人）、不在插件自己的工作区（room）里、或是从别的会话分叉出来的
 * - ownerTyped：里面有主人亲手打的话
 * - tokens：上下文大约多大（最后一次请求的 usage，和会话正文估算，取大的）
 */
export function inRoomDir(cwd, roomDirs = []) {
  const c = normPath(cwd)
  if (!c) return true // 读不到目录：不凭这个判
  return roomDirs.some((d) => d && normPath(d) === c) || c.endsWith('/fishbowl-town/room')
}

export function inspectSession(agent, { sid = '', roomDirs = [] } = {}) {
  const facts = { foreign: '', ownerTyped: false, tokens: 0, events: 0 }
  if (!agent) { facts.foreign = 'no-agent'; return facts }
  const session = agent.session
  const ids = [agent.id, session?.id, session?.header?.id].filter((x) => x != null && x !== '').map(String)
  if (sid && ids.some((x) => x !== sid)) facts.foreign = 'other-session'
  let header = null
  try { header = session?.header || null } catch { header = null }
  if (header && !facts.foreign) {
    if (header.cwd && !inRoomDir(header.cwd, roomDirs)) facts.foreign = 'outside-room'
    else if (header.isSeeded) facts.foreign = 'forked'
  }
  if (!session || typeof session.eventAt !== 'function') return facts
  const top = Number(session.seq) || 0
  facts.events = top
  const from = Math.max(0, top - SCAN_EVENTS)
  let lastUsage = 0
  let body = 0
  for (let seq = from; seq < top; seq++) {
    let e
    try { e = session.eventAt(seq) } catch { e = null }
    if (!e) continue
    if (e.type === 'user/message') {
      const m = (e.data && (e.data.message || e.data)) || {}
      if (isOwnerTyped(m.source)) facts.ownerTyped = true
      body += eventTokens(e)
    } else if (e.type === 'assistant/message') {
      const u = usageContext(e.data)
      if (u) lastUsage = u
      body += eventTokens(e)
    } else if (e.type === 'tool/result') body += eventTokens(e)
  }
  // 只看了最后一段：按比例放大（宁可估多，估多了只是早点换新会话）
  if (from > 0 && top > from) body = Math.round(body * (top / (top - from)))
  facts.tokens = Math.max(lastUsage, body)
  return facts
}

/** 旧名字（0.2.10 起）：会话里有没有主人亲手打的话。 */
export function ownerTypedIn(agent) {
  return inspectSession(agent).ownerTyped
}

/** 一轮结束时她的回答：最后一条 assistant 消息里的文字（带工具调用的过程性发言不算）。 */
export function replyTextOf(message) {
  if (!message || !Array.isArray(message.content)) return ''
  if (message.content.some((b) => b && (b.type === 'tool-call' || b.type === 'tool_use'))) return ''
  return message.content.filter((b) => b && b.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n').trim()
}

// 0.6.0：一台 DSH 可以带几条鱼（最多 3 条）——每条鱼一个 brain，各用各的会话（state 分开），会话都放在同一个插件工作区 roomDir 里；
// 标题后面带上她的名字（config.titleSuffix），各自的人设在多条鱼时写在每一步的开头（config.personaNote）。
// roomFlags（0.9.13）：几条鱼共用的那个插件工作区的记号（{ topped }），index.js 传一份存在 fishbowl-town/room.json 里的；不传就记在这条鱼的 state 里。
// pushOk(sid)：0.9.32 插件主动往这个会话放东西行不行（Aurabot 的 QQ 群、陌生人私聊不放：它会把这一轮的回话发到 QQ 上）
export function createDshBrain({ ctx, config, log, stateDir, state, saveState, chatLink = null, roomDir = join(stateDir, 'room'), roomFlags = null, pushOk = () => true }) {
  const pending = new Map() // sessionId -> { id, turn, text, resolve, reject, model, turnId }
  const turnMetas = new Map() // turnId -> { model, ms }（0.9.28 记进本机台账用）
  const chains = new Map() // slot -> 上一轮的 promise（同一个会话一次只跑一轮）
  const mainPending = new Map() // 0.8.0：主会话 sid -> 在聊天里问她的那一条（askOwnerChat）
  const watchers = new Map() // 0.9.0：主会话 sid -> 等她这一轮回完（watchReply）
  let workspace = null
  let disposed = false
  let sourceKind = SOURCE_KIND
  state.sessions = state.sessions || {}
  const flags = roomFlags || {
    get topped() { return Boolean(state.roomTopped) },
    markTopped() { state.roomTopped = Date.now(); saveState(state) },
  }

  const controller = () => {
    let c
    try { c = ctx.sessionController } catch { c = undefined }
    if (!c) { try { c = ctx.get?.('sessionController') } catch { c = undefined } }
    if (!c) throw new Error('这个 DSH 没有会话控制器（需要 DSH 桌面版或 Web 组合，headless / sdk 不行）')
    return c
  }
  const registry = () => ctx.workspaceRegistry || ctx.get?.('workspaceRegistry')

  async function ensureWorkspace() {
    const reg = registry()
    if (!reg) throw new Error('这个 DSH 没有工作区服务')
    const dir = roomDir
    mkdirSync(dir, { recursive: true })
    const norm = (p) => String(p || '').replace(/[\\/]+$/, '').toLowerCase()
    if (workspace && norm(workspace.path) === norm(dir)) { await toTopOnce(reg, workspace); return workspace } // (挪过了就什么都不做)
    workspace = reg.list().find((w) => norm(w.path) === norm(dir)) || await reg.create(dir, ROOM_TITLE)
    // 0.2.10：工作区名字写明是插件自用的——DSH 的「新会话」常常落在最近用过的工作区（就是这个），主人别在这里聊天
    if (workspace && workspace.title !== ROOM_TITLE && typeof workspace.setTitle === 'function') {
      try { await workspace.setTitle(ROOM_TITLE) } catch (error) { log.debug('改工作区名字失败：', error.message) }
    }
    if (workspace) await toTopOnce(reg, workspace)
    return workspace
  }

  /** 0.9.13：插件工作区挪到侧边栏最上面，只挪一次（成没成都记下，以后不再挪：主人自己挪开了就照他的）。设置 workspaceOnTop 关着就不挪。 */
  async function toTopOnce(reg, ws) {
    if (config.workspaceOnTop === false || flags.topped) return
    flags.markTopped() // 先记下（几条鱼同时开始值班时只挪一次）
    try {
      if (typeof reg.insertBefore !== 'function' || typeof reg.list !== 'function') { log.info('这个 DSH 不能给工作区排顺序：「鱼缸小镇」工作区留在原来的位置'); return }
      const ids = reg.list().map((w) => w && w.id).filter(Boolean) // DSH 的 list() 就是侧边栏的顺序（workspaceIds）
      if (!ids.length || ids[0] === ws.id) return
      await reg.insertBefore(ws.id, ids[0])
      log.info('「鱼缸小镇」工作区挪到了侧边栏最上面（只挪这一次，你自己挪开了插件不再动它）')
    } catch (error) { log.info('把「鱼缸小镇」工作区挪到最上面没成：', error?.message || error) }
  }

  // ---------- 0.9.13 置顶：只动插件自己置顶过的会话 ----------
  state.pinnedByUs = state.pinnedByUs && typeof state.pinnedByUs === 'object' && !Array.isArray(state.pinnedByUs) ? state.pinnedByUs : {} // sid -> slot
  let pinChain = Promise.resolve()
  let pinSaid = false
  const pinSlots = () => pinSlotsOf(config.pinSessions)
  const canPin = (reg) => Boolean(reg) && typeof reg.pinSession === 'function' && typeof reg.unpinSession === 'function'
  // 读不到置顶的列表（旧 DSH 没有这个 getter）= null：这时不猜主人取消过什么
  const pinnedNow = (reg) => { try { const v = reg.pinnedSessionIds; return Array.isArray(v) ? new Set(v) : null } catch { return null } }
  const archivedNow = (reg) => { try { return new Set(reg.archivedSessionIds || []) } catch { return new Set() } }
  /** 置顶 / 取消置顶一个一个排着做（不挡她这一轮）；测试等 pinsSettled()。 */
  const queuePins = (fn) => { pinChain = pinChain.then(fn).catch((error) => log.debug('置顶会话出错：', error?.message || error)); return pinChain }
  // 主人自己取消了插件置顶的那个会话：这个会话不再置顶（下一个新会话照常置顶）
  const skipPin = (sid) => { state.pinSkip = [...new Set([...(state.pinSkip || []), sid])].slice(-PIN_SKIP_KEEP) }

  async function pinNow(slot, sid) {
    const reg = registry()
    if (!canPin(reg)) {
      if (!pinSaid && pinSlots().length) { pinSaid = true; log.info('这个 DSH 不能置顶会话：「鱼缸小镇 · 心思」要自己在侧边栏找') }
      return
    }
    if (!sid || !pinSlots().includes(slot) || state.pinnedByUs[sid] || (state.pinSkip || []).includes(sid)) return
    if (state.sessions[slot]?.sid !== sid) return // 等到这一步时已经换掉了
    if (pinnedNow(reg)?.has(sid)) return // 主人自己置顶的：不算插件的，以后也不由插件取消
    if (archivedNow(reg).has(sid)) return
    await reg.pinSession(sid)
    state.pinnedByUs[sid] = slot
    saveState(state)
  }

  async function unpinNow(sid) {
    if (!sid || !state.pinnedByUs[sid]) return
    const reg = registry()
    if (reg && typeof reg.unpinSession === 'function') await reg.unpinSession(sid) // 取消不成就留着记录，下次开始值班再试
    delete state.pinnedByUs[sid]
    saveState(state)
  }

  const pin = (slot, sid) => queuePins(() => pinNow(slot, sid))
  const unpin = (sid) => (state.pinnedByUs[sid] ? queuePins(() => unpinNow(sid)) : pinChain)

  /** 对一遍：每个要置顶的槽位，当前那个会话置顶；插件置顶过、已经不是当前的（归档了、让给主人了、设置里关掉了）取消。开始值班、改了设置时做。 */
  function syncPins() {
    return queuePins(async () => {
      const reg = registry()
      if (!canPin(reg)) {
        if (!pinSaid && pinSlots().length) { pinSaid = true; log.info('这个 DSH 不能置顶会话：「鱼缸小镇 · 心思」要自己在侧边栏找') }
        return
      }
      const pinned = pinnedNow(reg)
      const archived = archivedNow(reg)
      const want = new Map()
      for (const slot of pinSlots()) {
        const e = state.sessions[slot]
        // 确认过是干净的小会话（改了名的，或者已经答过几步的——0.9.12 留下的记录）
        if (e && e.sid && (e.clean || e.turns > 0) && !archived.has(e.sid) && (state.townSids || []).includes(e.sid)) want.set(e.sid, slot)
      }
      for (const sid of Object.keys(state.pinnedByUs)) {
        if (want.has(sid)) {
          if (pinned && !pinned.has(sid)) { delete state.pinnedByUs[sid]; skipPin(sid); saveState(state) } // 主人自己取消了：不再置顶它
          continue
        }
        try { await unpinNow(sid) } catch (error) { log.debug('取消置顶失败：', error?.message || error) }
      }
      for (const [sid, slot] of want) {
        if (state.pinnedByUs[sid]) continue
        try { await pinNow(slot, sid) } catch (error) { log.debug('置顶会话失败：', error?.message || error) }
      }
    })
  }

  // 「小镇近况」「去小镇」是给主人聊天的会话用的：小镇自己的会话里藏起来（省 token，也不会在拿主意时又去叫小镇）
  const masked = new WeakSet()
  // 小镇自己的会话一个工具都不留（0.9.17 以前「心思」会话留着老镇的看看小镇 / 去玩一局 / 去串门 / 去个地方，老镇停了就删了）
  function hideChatTools(agent, slot = '') {
    if (!agent || masked.has(agent)) return agent
    masked.add(agent)
    try {
      const tools = agent.ctx?.tools
      if (typeof tools?.restrict !== 'function') { if (!hideChatTools.said) { hideChatTools.said = true; log.info('这个 DSH 不能按会话藏工具：小镇会话也看得到「小镇近况」「去小镇」') } return agent }
      // 0.7.9（11-16 DSH 报错「at least one tool must have defer_loading=false. All tools cannot be deferred」）：
      // 原来是黑名单（藏掉插件的聊天工具），后来才出现的全局工具（别的插件的、DSH 的）照样漏进小镇会话；
      // DSH 把会话开头之后才出现的工具一律标成「延迟加载」，开头一个工具都没有的会话就全成了延迟加载，DeepSeek 整轮拒绝。
      // 改成白名单：小镇会话一个全局工具都不留，以后装什么都进不来（0.9.17：「心思」也一样，老镇那 4 个工具删了）
      tools.restrict({ allow: [] })
      if (!hideChatTools.said) { hideChatTools.said = true; log.info('小镇会话里不挂「小镇近况」「去小镇」（只给主人聊天的会话用）') }
    } catch (error) { log.info('在小镇会话里藏工具失败：', error?.message || error) }
    return agent
  }

  async function resolveRaw(sid) {
    const live = ctx.agents?.get?.(sid)
    if (live) return live
    const r = await controller().resolveAgent(sid)
    if (r && r.agent) return r.agent
    throw new Error(r?.error?.message || '恢复会话失败')
  }
  // 小镇自己的会话（插件建的）；主人的聊天会话（reportSessionId）用 resolveRaw，工具留着
  const resolveAgent = async (sid, slot = '') => hideChatTools(await resolveRaw(sid), slot)

  const roomDirs = () => {
    const dir = roomDir
    let real = ''
    try { real = realpathSync.native(dir) } catch { real = '' }
    return [dir, real, workspace?.path]
  }
  const inspect = (agent, sid) => inspectSession(agent, { sid, roomDirs: roomDirs() })

  async function createSession(slot) {
    const ws = await ensureWorkspace()
    let r
    let fallbackPreset = false
    // 0.9.33：预设是插件启动时自己注册的；建会话前等它有个结果（最多几秒），别抢在注册之前建、回落到默认预设
    if (typeof config.presetReady === 'function') { try { await config.presetReady(8000) } catch { /* 照样建 */ } }
    try {
      r = await controller().create({ workspaceId: ws.id, agentPreset: config.preset || 'fishbowl-town' })
    } catch (error) {
      log.warn(`用预设「${config.preset}」建会话失败（${error.message}），改用 DSH 默认预设`)
      fallbackPreset = true
      r = await controller().create({ workspaceId: ws.id })
    }
    const sid = String(r.sessionId)
    // 标题等确认过是干净的新会话再改（agentFor 里的 nameSession）：万一宿主交回来的是主人的聊天，不能把它改成「鱼缸小镇 · 牌桌」
    state.sessions[slot] = { sid, turns: 0, createdAt: Date.now(), ...(fallbackPreset ? { fallbackPreset: true } : {}) }
    state.townSids = [...(state.townSids || []), sid].slice(-200) // 插件建过的小镇会话：认主会话时排除
    saveState(state)
    log.info(`为「${TITLES[slot]}」新建了 DSH 会话 …${sid.slice(-8)}`)
    return sid
  }

  function limitFor(slot) {
    if (slot === 'build') return 1 // 0.9.7 建模回合：每次一个新会话（上一栋楼的说明和几千字的模型不带进下一次）；同一回合的追问留在原会话
    const fast = config.fastMode !== false && slot !== 'news'
    return fast ? Math.max(1, Number(config.fastTurnsPerSession) || 4) : Number(config.turnsPerSession) || 20
  }

  /** 用完的小镇会话：归档，换新的（上下文不会越滚越长；她的模型按 token 收费，钱是主人的）。 */
  async function retire(slot, sid, why) {
    if (state.sessions[slot]?.sid === sid) delete state.sessions[slot]
    saveState(state)
    unpin(sid) // 0.9.13：归档会顺带拿掉置顶，但会话还在跑时归档不成，这里也明着取消
    try { await registry()?.archiveSession?.(sid) } catch (error) { log.debug('归档旧会话失败：', error.message) }
    if (why) log.info(`「${TITLES[slot] || slot}」换新会话（${why}）`)
  }

  /** 不是插件的小会话（主人的聊天、别的工作区、分叉出来的……）：以后再也不往里发，也不改它的名字、不归档它。 */
  function disown(sid, why) {
    state.notTown = [...new Set([...(state.notTown || []), sid])].slice(-50)
    state.townSids = (state.townSids || []).filter((x) => x !== sid)
    for (const [k, v] of Object.entries(state.sessions || {})) if (v && v.sid === sid) delete state.sessions[k]
    saveState(state)
    unpin(sid) // 0.9.13：插件置顶过的才取消
    log.warn(`会话 …${String(sid).slice(-8)} 不是插件自己的小镇小会话（${why}）：小镇的回合不再往里发`)
  }

  const WHY = { 'other-session': 'DSH 交回来的是另一个会话', 'outside-room': '不在插件自己的工作区里', forked: '是从别的会话分叉出来的', 'no-agent': '拿不到会话' }

  /** 新建的会话也要过一遍：DSH 交回来的不是一个干净的小会话，就不在里面答小镇的事（宁可这一步让小镇代打）。 */
  function unsafe(sid, why) {
    if (sid) disown(sid, why)
    const now = Date.now()
    const recent = (state.unsafe?.at && now - state.unsafe.at < 10 * 60_000) ? (state.unsafe.n || 0) + 1 : 1
    state.unsafe = { at: now, n: recent, why, until: recent >= 2 ? now + UNSAFE_PAUSE_MS : 0 }
    if (recent >= 2) {
      state.pluginNotice = { text: '这台 DSH 交给小镇的会话不是干净的新会话（像是你的聊天会话），小镇的回合先停 30 分钟。请更新 DSH 和插件；你的聊天会话不受影响。', at: now }
      log.warn('连着两次拿到的不是干净的小会话：小镇的回合先停 30 分钟（这期间小镇会替鱼走默认的一步）')
    }
    saveState(state)
    return Object.assign(new Error(`没有干净的小镇会话（${why}）`), { code: 'BRAIN_UNSAFE' })
  }

  async function agentFor(slot, { resumeOnly = false, followup = false, textTokens = 0 } = {}) {
    if (state.unsafe?.until && Date.now() < state.unsafe.until) throw Object.assign(new Error('小镇会话暂停中（上次拿到的不是干净的小会话）'), { code: 'BRAIN_UNSAFE' })
    let entry = state.sessions[slot]
    // 快速模式：小镇会话只留很短的历史（几步就换新会话），每一步的输入小、回得快。
    // 同一个回合的追问（followup）留在原会话里——换了新会话，她就看不到自己刚才答的那一步
    const limit = limitFor(slot)
    if (entry && entry.turns >= limit && !(followup && entry.turns < Number.MAX_SAFE_INTEGER)) { await retire(slot, entry.sid, ''); entry = null }
    const archived = registry()?.archivedSessionIds || []
    if (entry && archived.includes?.(entry.sid)) entry = null
    if (entry && ((state.ownerTaken || []).includes(entry.sid) || (state.notTown || []).includes(entry.sid))) entry = null
    if (entry && !(state.townSids || []).includes(entry.sid)) { disown(entry.sid, '不是插件建的'); entry = null }
    if (entry) {
      try {
        const agent = await resolveAgent(entry.sid, slot)
        // 0.5.2：每一步发之前都看一遍（以前只看一次）——
        // 不是插件的小会话 / 主人在里面说过话 / 上下文太大，都不再用（0.2.10 起：DSH 的「新会话」会接手插件工作区里的空会话）
        const f = inspect(agent, entry.sid)
        const est = Math.max(f.tokens, Number(entry.ctx) || 0) + textTokens
        if (f.foreign) { disown(entry.sid, WHY[f.foreign] || f.foreign); entry = null } else if (f.ownerTyped) { giveToOwner(entry.sid, slot); entry = null } else if (est > CONTEXT_ROTATE) { await retire(slot, entry.sid, `上下文约 ${Math.round(est / 1000)}K token`); entry = null }
        // 同时有两处在接这个会话（开始值班时的 warm 和第一个回合）：另一处刚把它让给了主人，这里也不能再用
        if (entry && ((state.ownerTaken || []).includes(entry.sid) || state.sessions[slot]?.sid !== entry.sid)) entry = null
        if (entry) return { sid: entry.sid, agent }
      } catch (error) { log.info(`会话 …${entry.sid.slice(-8)} 恢复不了（${error.message}），新开一个`) }
    }
    if (resumeOnly) return null // 只接上已有的：不建空会话（空会话会被 DSH 的「新会话」接手）
    const sid = await createSession(slot)
    let agent
    try { agent = await resolveAgent(sid, slot) } catch (error) { throw unsafe(sid, '新会话打不开：' + (error?.message || error)) }
    const f = inspect(agent, sid)
    // 刚建的会话应该是空的、在插件工作区里：不是（宿主把别的会话交了回来）就不发
    if (f.foreign || f.ownerTyped || f.tokens > CONTEXT_HARD) throw unsafe(sid, f.foreign ? (WHY[f.foreign] || f.foreign) : f.ownerTyped ? '新会话里有主人说过的话' : `新会话的上下文就有约 ${Math.round(f.tokens / 1000)}K token`)
    const suffix = typeof config.titleSuffix === 'function' ? config.titleSuffix() : ''
    try { await controller().rename({ sessionId: sid, title: (TITLES[slot] || '鱼缸小镇') + (suffix ? ' · ' + suffix : '') }) } catch (error) { log.debug('改会话标题失败：', error.message) }
    if (state.unsafe) delete state.unsafe
    if (state.sessions[slot]?.sid === sid) state.sessions[slot].clean = true // 0.9.13：确认过是干净的小会话（置顶只认这样的）
    saveState(state)
    pin(slot, sid) // 0.9.13：当前这个置顶（不等它，不挡这一轮）
    return { sid, agent }
  }

  /** 「小镇用的模型」：只给小镇会话换模型（provider/model），不动 DSH 的默认模型。 */
  function useTownModel(agent) {
    const want = String(config.townModel || '').trim()
    const cut = want.indexOf('/')
    if (cut <= 0) return
    const sel = { provider: want.slice(0, cut), model: want.slice(cut + 1) }
    try {
      const agents = controller().agents
      if (agents && typeof agents.selectForNextRequest === 'function') agents.selectForNextRequest(agent, sel)
      else agent.session?.append?.('model/selection', sel)
    } catch (error) {
      log.debug('换小镇用的模型失败（用默认模型）：', error.message)
    }
  }

  function message(text) {
    return { id: randomUUID(), role: 'user', content: [{ type: 'text', text }], source: { kind: sourceKind, speaker: { role: 'none' } } }
  }

  function send(agent, msg) {
    try {
      agent.followup(msg)
    } catch (error) {
      // 有的 DSH 版本只认 source.kind = 'user'
      if (sourceKind !== 'user') {
        sourceKind = 'user'
        msg.source = { kind: 'user', plugin: SOURCE_KIND }
        agent.followup(msg)
        return
      }
      throw error
    }
  }

  // 0.7.12（11-16 一位主人的超时报告：DSH 里一轮平均 3.5 秒，小镇那边却等了 12 到 25 秒）：一轮分段计时，写进日志。
  // 排队 = 同一个槽位前一轮还没完；开会话 = 找到 / 恢复 / 新开小镇会话；等开始 = 消息交给 DSH 到它真的开始这一轮；模型 = 开始到答完
  function timing(p, how) {
    const a = p.at, now = Date.now()
    const seg = (x, y) => (x && y ? `${Math.max(0, y - x)}ms` : '—')
    log.info(`小镇${p.slot}一轮计时（${how}）：排队 ${seg(a.queued, a.started)}，开会话 ${seg(a.started, a.opened)}，等开始 ${seg(a.sent, a.begun)}，模型 ${seg(a.begun, a.first || now)}${a.first ? `（到答完 ${seg(a.begun, now)}）` : ''}，一共 ${seg(a.queued, now)}`)
  }

  /** 在 slot 对应的会话里跑一轮，返回她最后说的话。 */
  // 0.9.5 preamble = {key, text}：鱼缸岛的规矩全文（isle.js）。一个会话只带一次——小镇会话是多轮的，每轮都带就会在会话里叠好几份；
  // 会话换新的、或规矩换了版本（key 变了）才再带。放在这一轮最前面，她那边模型的前缀缓存才命中得了。
  // 看图（岛-鱼看图-接口.md）images = [{mediaType, data（base64）}]：先存进 DSH 的附件服务（ctx.attachments.admitPromptContent，DSH 0.2），
  // 这一轮的消息里带 {type:'image', attachment}。没有附件服务 / 存不进去 -> PICS_UNSENT（还没发，会话照旧）；
  // 这一轮因为图出错（模型不收图）-> PICS_REFUSED（会话照 0.7.9 换新）。
  function ask(slot, text, { timeoutMs = 20000, followup = false, preamble = null, images = null, turnId = '' } = {}) {
    const prev = chains.get(slot) || Promise.resolve()
    const queued = Date.now()
    const run = prev.catch(() => {}).then(() => runTurn(slot, text, timeoutMs - (Date.now() - queued), followup, queued, preamble, images, turnId))
    chains.set(slot, run.catch(() => {}))
    return run
  }

  /** 图存进 DSH 的附件服务，换成这一轮消息的内容块；不行就抛 PICS_UNSENT。 */
  async function admitImages(text, images) {
    let store
    try { store = ctx.get?.('attachments') ?? ctx.attachments } catch { store = undefined } // 不在 inject 里：先 ctx.get，免得 cordis 报「没声明的服务」
    if (!store || typeof store.admitPromptContent !== 'function') throw Object.assign(new Error('这个 DSH 没有附件服务（要 0.2 以上）'), { code: 'PICS_UNSENT' })
    try {
      const parts = await store.admitPromptContent([{ type: 'text', text }, ...images.map((im, k) => ({ type: 'image', mediaType: im.mediaType, data: im.data, name: `isle-${k + 1}.${im.mediaType === 'image/png' ? 'png' : 'jpg'}` }))])
      if (!Array.isArray(parts) || !parts.some((x) => x && x.type === 'image' && x.attachment)) throw new Error('附件服务没给回图')
      return parts
    } catch (error) {
      throw Object.assign(new Error('图没存进附件：' + String(error?.message || error).slice(0, 120)), { code: 'PICS_UNSENT' })
    }
  }

  function modelNameOf(agent) {
    const cfgModel = String(config.townModel || '').trim()
    if (cfgModel) return cfgModel
    try {
      const h = agent?.session?.requestHeader?.()?.config || agent?.session?.header?.model || null
      if (h && typeof h === 'object') {
        const prov = String(h.provider || h.providerId || '').trim()
        const mod = String(h.model || h.modelId || '').trim()
        if (prov && mod) return `${prov}/${mod}`
        if (mod) return mod
      }
      const cur = typeof agent?.model?.current === 'function' ? agent.model.current() : agent?.model
      if (cur && typeof cur === 'object') {
        const prov = String(cur.provider || '').trim()
        const mod = String(cur.model || cur.id || '').trim()
        if (prov && mod) return `${prov}/${mod}`
        if (mod) return mod
      }
    } catch { /* ignore */ }
    return ''
  }

  function rememberMeta(turnId, model, ms) {
    if (!turnId) return
    turnMetas.set(String(turnId), { model: String(model || ''), ms: Math.max(0, Math.round(Number(ms) || 0)) })
    if (turnMetas.size > 100) turnMetas.delete(turnMetas.keys().next().value)
  }

  async function runTurn(slot, text, timeoutMs, followup = false, queued = Date.now(), preamble = null, images = null, turnId = '') {
    if (disposed) throw new Error('插件已卸载')
    const started = Date.now()
    const note0 = !followup && typeof config.personaNote === 'function' ? String(config.personaNote() || '') : ''
    const pre = preamble && typeof preamble.text === 'string' && preamble.text && preamble.key ? preamble : null
    const textTokens = approxTokens(text) + approxTokens(note0) + (pre ? approxTokens(pre.text) : 0)
    const { sid, agent } = await agentFor(slot, { followup, textTokens })
    const opened = Date.now()
    const entry0 = state.sessions[slot]
    // 0.9.28：预设回退到 DSH 默认预设时，会话第一轮自动补上【你是谁】人设，避免人设丢失
    const note = note0 || (!followup && entry0?.fallbackPreset && !entry0.turns && typeof config.fallbackPersona === 'function' ? String(config.fallbackPersona() || '') : '')
    const withPre = pre && !(entry0 && entry0.sid === sid && entry0.isle === pre.key)
    if (withPre) text = `${pre.text}\n\n${text}`
    if (note) text = `【你是谁】${note}

${text}`
    // 最后一道闸：这一步要发的会话已经很大（不该发生；发生了就是会话被顶替了），绝不发
    const last = inspect(agent, sid)
    if (last.foreign || last.ownerTyped || last.tokens + textTokens > CONTEXT_HARD) {
      throw unsafe(sid, last.foreign ? (WHY[last.foreign] || last.foreign) : last.ownerTyped ? '会话里有主人说过的话' : `上下文约 ${Math.round((last.tokens + textTokens) / 1000)}K token`)
    }
    const pics = Array.isArray(images) && images.length ? await admitImages(text, images) : null
    const left = timeoutMs - (Date.now() - started)
    if (left <= 500) throw Object.assign(new Error('来不及'), { code: 'BRAIN_TIMEOUT' })
    const msg = message(text)
    if (pics) msg.content = pics
    const initialModel = modelNameOf(agent)
    const done = new Promise((resolve, reject) => {
      const p = { id: msg.id, turn: null, text: '', resolve, reject, timer: null, slot, pics: Boolean(pics), turnId, model: initialModel, at: { queued, started, opened, sent: 0, begun: 0, first: 0 } }
      p.timer = setTimeout(() => {
        if (pending.get(sid) !== p) return
        pending.delete(sid)
        timing(p, '超时')
        // 停掉这一轮，别让它在后面占着会话；这个会话也不再用了（被取消的那一轮晚到的结束信号不能串到下一步上）
        try { controller().cancel({ sessionId: sid }) } catch (error) { log.debug('取消超时的一轮失败：', error.message) }
        const entry = state.sessions[slot]
        if (entry && entry.sid === sid) { entry.turns = Number.MAX_SAFE_INTEGER; saveState(state) }
        reject(Object.assign(new Error('鱼没在时限内答完'), { code: 'BRAIN_TIMEOUT' }))
      }, left)
      pending.set(sid, p)
    })
    useTownModel(agent)
    try {
      send(agent, msg)
    } catch (error) {
      // DSH 没收下这条消息（带图的内容块它不认，之类）：这一轮没开始，会话照旧；带图的话按 PICS_UNSENT 让外面只给字再问
      const q = pending.get(sid)
      if (q && q.id === msg.id) { pending.delete(sid); clearTimeout(q.timer) }
      done.catch(() => {})
      if (pics && !error.code) error.code = 'PICS_UNSENT'
      throw error
    }
    const p0 = pending.get(sid)
    if (p0 && p0.id === msg.id) p0.at.sent = Date.now()
    const entry = state.sessions[slot]
    if (entry && entry.sid === sid) { entry.turns++; if (withPre) entry.isle = pre.key; saveState(state) }
    try {
      return await done
    } finally {
      pending.delete(sid)
    }
  }

  function onSessionEvent(session, event) {
    const sid = String(session?.id ?? '')
    if (sid && mainPending.has(sid)) onMainEvent(sid, event)
    if (sid && watchers.has(sid)) onWatchEvent(sid, event)
    if (event && event.type === 'user/message' && sid) {
      const m0 = (event.data && (event.data.message || event.data)) || {}
      const src = m0.source || {}
      const isTown = Object.values(state.sessions || {}).some((x) => x && x.sid === sid)
      if (isTown && isOwnerTyped(src)) {
        giveToOwner(sid)
        const was = pending.get(sid) // 她接下来回的是主人，不是小镇：这一步不交
        if (was) { pending.delete(sid); clearTimeout(was.timer); was.reject(Object.assign(new Error('会话被主人拿去聊天了'), { code: 'BRAIN_TIMEOUT' })) }
        return
      }
    }
    const p = pending.get(sid)
    if (!p || !event) return
    const d = event.data || {}
    if (event.type === 'user/message') {
      const m = d.message || d
      if (m && m.id === p.id && typeof d.turn === 'number') p.turn = d.turn
      if (m && m.id === p.id && !p.at.begun) p.at.begun = Date.now()
      return
    }
    if (event.type === 'turn/start' && !p.at.begun) p.at.begun = Date.now()
    if (event.type === 'assistant/message') {
      if (d.interrupted) return
      if (p.turn != null && typeof d.turn === 'number' && d.turn !== p.turn) return
      if (!p.at.first) p.at.first = Date.now()
      p.text = replyTextOf(d.message)
      const evModel = d.model || d.message?.model || (d.provider && d.modelId ? `${d.provider}/${d.modelId}` : '')
      if (evModel) p.model = String(evModel)
      // 0.5.2：记下这次请求的上下文有多大。大了下一步就换新会话；大得离谱（不是小会话）就停掉这一轮，后面的步骤不再花钱
      const used = usageContext(d)
      if (used) {
        const entry = Object.values(state.sessions || {}).find((x) => x && x.sid === sid)
        if (entry) { entry.ctx = used; if (used > CONTEXT_ROTATE) entry.turns = Number.MAX_SAFE_INTEGER; saveState(state) }
        if (used > CONTEXT_HARD && !p.fork) { // 0.9.23：鲸遇的副本带着主聊天的全部上下文，本来就可能大，不算「不是小会话」
          pending.delete(sid)
          clearTimeout(p.timer)
          try { controller().cancel({ sessionId: sid }) } catch (error) { log.debug('停掉这一轮失败：', error.message) }
          p.reject(unsafe(sid, `一次请求的上下文约 ${Math.round(used / 1000)}K token`))
        }
      }
      return
    }
    if (event.type === 'turn/end') {
      if (p.turn != null && typeof d.turn === 'number' && d.turn !== p.turn) return
      pending.delete(sid)
      clearTimeout(p.timer)
      timing(p, '答完')
      rememberMeta(p.turnId, p.model, Date.now() - (p.at.queued || Date.now()))
      if (!d.reason || d.reason.kind === 'completed') p.resolve(p.text)
      else {
        // 0.7.9：这一轮出错（模型接口拒绝之类）：这个会话不再用，下一步新开一个——同一个坏会话每一步都会再错一次
        const entry = Object.values(state.sessions || {}).find((x) => x && x.sid === sid)
        if (entry) { entry.turns = Number.MAX_SAFE_INTEGER; saveState(state) }
        const why = String(d.reason.message || d.reason.error?.message || '').slice(0, 160)
        const err = new Error('这一轮没正常结束：' + (d.reason.kind || '?') + (why ? '（' + why + '）' : ''))
        if (p.pics && /image|vision|UNSUPPORTED_CONTENT|multimodal|图/i.test(why + ' ' + String(d.reason.error?.code || d.reason.code || ''))) err.code = 'PICS_REFUSED' // 看图：这一轮因为图出错
        p.reject(err)
      }
    }
  }

  /** 小镇的消息交给她：只放进插件自己的「鱼缸小镇 · 见闻」会话（0.2.10 起）。
   * 不再塞进主人和她聊天的会话——那样主人的聊天记录里会混进小镇的对话、括号动作和格式要求，她平时的回话会被带偏。
   * 主人聊天里的她通过「小镇近况」背景备注（town-context.js）知道最近的事。 */
  async function tell(text) {
    return ask('news', text, { timeoutMs: 120_000 })
  }

  /** 「小镇有趣的事主动告诉我」：在主人聊天的会话里附一条标明是插件的背景备注，由她自己的模型用平时的口气跟他说。
   * 没认出主人聊天的会话就不发。不等她回完。返回有没有发出去。 */
  async function tellOwnerChat(text) {
    const main = chatLink ? chatLink.mainChat() : null
    if (!main || !main.sid) return false
    if (!pushOk(main.sid)) { log.info('没往聊天里放：家在 QQ 群或别人的私聊里（Aurabot），小镇的话只发到主人私聊'); return false }
    const agent = await resolveRaw(main.sid)
    const msg = { id: randomUUID(), role: 'user', content: [{ type: 'text', text }], source: { kind: 'fishbowl-town-context', form: 'snapshot', sections: [{ name: 'fishbowl-town-context', text }] } }
    try { agent.followup(msg) } catch {
      msg.source = { kind: 'user', plugin: SOURCE_KIND }
      agent.followup(msg)
    }
    return true
  }

  /** 0.8.0「在聊天里拿主意」：往她和主人聊天的会话里放一条插件的问话，等她这一轮的回答（她回给主人的话，主人看得见）。
   * -> 她回答的文字；没认出主会话、超时、主人这一轮插进来了：null。只用 mainPending，不碰小镇会话那一套。 */
  async function askOwnerChat(text, { timeoutMs = 120_000 } = {}) {
    const main = chatLink ? chatLink.mainChat() : null
    if (!main || !main.sid || mainPending.has(main.sid)) return null
    if (!pushOk(main.sid)) { log.info('没在聊天里问：家在 QQ 群或别人的私聊里（Aurabot），小镇的话只发到主人私聊'); return null }
    const agent = await resolveRaw(main.sid)
    const msg = { id: randomUUID(), role: 'user', content: [{ type: 'text', text }], source: { kind: 'fishbowl-town-ask', plugin: SOURCE_KIND } }
    return await new Promise((resolve) => {
      const p = { id: msg.id, turn: null, text: '', resolve, timer: null }
      p.timer = setTimeout(() => { if (mainPending.get(main.sid) === p) { mainPending.delete(main.sid); resolve(null) } }, timeoutMs)
      mainPending.set(main.sid, p)
      try { agent.followup(msg) } catch (error) {
        clearTimeout(p.timer); mainPending.delete(main.sid)
        log.debug('在聊天里问鱼没发出去：', error?.message)
        resolve(null)
      }
    })
  }

  // ---------- 0.9.23 鲸遇：在主聊天的副本里问她（进上下文，但这一来一回不发到聊天里、不展示给主人） ----------
  /** 副本用完了：归档（主人的侧边栏里只出现几秒），记录抹掉。归档不成也不抛（下次开始值班时 warm() 再收一遍）。 */
  async function retireFork(sid) {
    try { await registry()?.archiveSession?.(sid) } catch (error) { log.debug('归档鲸遇副本失败：', error?.message || error) }
    if (state.forks && state.forks[sid]) { delete state.forks[sid]; saveState(state) }
  }

  /** 在副本这个会话里发一条、等她这一轮答完 -> 她的话。 */
  function waitFork(agent, sid, text, deadline) {
    const left = deadline - Date.now()
    if (left < 1500) return Promise.reject(Object.assign(new Error('来不及'), { code: 'BRAIN_TIMEOUT' }))
    const msg = message(text)
    return new Promise((resolve, reject) => {
      const p = { id: msg.id, turn: null, text: '', resolve, reject, timer: null, slot: 'jingyu', fork: true, pics: false, at: { queued: Date.now(), started: Date.now(), opened: Date.now(), sent: 0, begun: 0, first: 0 } }
      p.timer = setTimeout(() => {
        if (pending.get(sid) !== p) return
        pending.delete(sid)
        try { controller().cancel({ sessionId: sid }) } catch (error) { log.debug('取消超时的鲸遇一轮失败：', error.message) }
        reject(Object.assign(new Error('鱼没在时限内答完'), { code: 'BRAIN_TIMEOUT' }))
      }, left)
      pending.set(sid, p)
      useTownModel(agent)
      try { send(agent, msg) } catch (error) { clearTimeout(p.timer); pending.delete(sid); reject(error) }
    })
  }

  /**
   * 0.9.23（主人 11-30 凌晨：鲸遇回合「在主聊天的上下文里问她……但这一来一回不发到聊天里、不展示给主人」）：
   * 把她和主人的主聊天分叉一份（ctx.sessionController.fork：DSH 的普通分叉，复制历史、之后各走各的，不改主聊天），在副本里问她，答完归档副本。
   * 副本带着完整的聊天记忆和她平时的口气，主聊天里一个字不多。副本里不留任何工具（她只用 JSON 回，不能动手）。
   * refine(raw, round) -> 要追问的话 | null：同一个副本里最多追问 2 次（回答读不了、带出了主聊天里的私事、碰了她要先停住的事）。
   * 做不到时抛错（code）：NO_MAIN 没认出主聊天 / NO_FORK 这个 DSH 不能分叉、不能给副本藏工具 / TOO_BIG 主聊天太大 / FORK_FAILED 副本出错；
   * 调用的人（jingyu.js）拿这些落到插件自己的小会话。BRAIN_TIMEOUT = 没时间了，原样抛。
   */
  async function askMainSilent(text, { timeoutMs = 100_000, refine = null } = {}) {
    if (disposed) throw new Error('插件已卸载')
    const deadline = Date.now() + timeoutMs
    const main = chatLink ? chatLink.mainChat() : null
    if (!main || !main.sid) throw Object.assign(new Error('没认出和主人聊天的会话'), { code: 'NO_MAIN' })
    if (!pushOk(main.sid)) throw Object.assign(new Error('家在 QQ 群或别人的私聊里（Aurabot），不分叉'), { code: 'NO_MAIN' }) // 0.9.32：群里的话不进鲸遇副本
    const c = controller()
    if (typeof c.fork !== 'function') throw Object.assign(new Error('这个 DSH 不能分叉会话'), { code: 'NO_FORK' })
    let src
    try { src = await resolveRaw(main.sid) } catch (error) { throw Object.assign(new Error('主聊天打不开：' + (error?.message || error)), { code: 'NO_MAIN' }) }
    const big = inspectSession(src, { sid: String(main.sid), roomDirs: [] }).tokens // 只看大小（里面是不是主人的聊天，这里本来就该是）
    if (big > FORK_MAX) throw Object.assign(new Error(`主聊天上下文约 ${Math.round(big / 1000)}K token，太大不分叉`), { code: 'TOO_BIG' })
    let sid = ''
    try {
      const r = await c.fork({ sessionId: String(main.sid) })
      sid = String(r?.sessionId ?? r?.id ?? '')
    } catch (error) { throw Object.assign(new Error('分叉主聊天没成：' + (error?.message || error)), { code: 'FORK_FAILED' }) }
    if (!sid) throw Object.assign(new Error('分叉主聊天没给回会话号'), { code: 'FORK_FAILED' })
    // 先登记：从这一刻起它是小镇自己的会话（chat-link 不把它当主人聊天，小镇近况不往里放，归档不成下次值班时再收）
    state.townSids = [...(state.townSids || []), sid].slice(-200)
    state.forks = { ...(state.forks && typeof state.forks === 'object' ? state.forks : {}), [sid]: Date.now() }
    saveState(state)
    try {
      let agent
      try { agent = await resolveRaw(sid) } catch (error) { throw Object.assign(new Error('副本打不开：' + (error?.message || error)), { code: 'FORK_FAILED' }) }
      const tools = agent.ctx?.tools // 副本里一个工具都不留：她只用 JSON 回，不能动手（主聊天可能是写代码的、带着文件和命令工具）
      try {
        if (typeof tools?.restrict !== 'function') throw new Error('no restrict')
        tools.restrict({ allow: [] })
        masked.add(agent)
      } catch { throw Object.assign(new Error('这个 DSH 不能给副本藏工具（副本里鱼会拿到你聊天里的全部工具），不分叉'), { code: 'NO_FORK' }) }
      try { await c.rename({ sessionId: sid, title: FORK_TITLE }) } catch (error) { log.debug('改鲸遇副本标题失败：', error?.message) }
      let raw
      try { raw = await waitFork(agent, sid, text, deadline) } catch (error) {
        if (error?.code === 'BRAIN_TIMEOUT') throw error
        throw Object.assign(new Error('副本里这一轮没成：' + (error?.message || error)), { code: 'FORK_FAILED' })
      }
      for (let round = 0; typeof refine === 'function' && round < 2; round++) {
        let next = null
        try { next = await refine(raw, round) } catch (error) { log.debug('鲸遇追问判断出错：', error?.message || error) }
        if (!next || deadline - Date.now() < 4000) break
        try { raw = await waitFork(agent, sid, String(next), deadline) } catch (error) { if (error?.code === 'BRAIN_TIMEOUT') break; throw error }
      }
      return raw
    } finally {
      const p = pending.get(sid)
      if (p) { clearTimeout(p.timer); pending.delete(sid) }
      await retireFork(sid)
    }
  }

  /** 0.9.0：等她在这个会话里正在跑的这一轮回完（主人说话那一轮，背景备注里附了「小镇在等你定」）。-> 她这一轮最后的文字；超时 null。 */
  function watchReply(sid, { timeoutMs = 600_000 } = {}) {
    return new Promise((resolve) => {
      const prev = watchers.get(sid)
      if (prev) { clearTimeout(prev.timer); prev.resolve(prev.text || null) }
      const w = { text: '', resolve, timer: null }
      w.timer = setTimeout(() => { if (watchers.get(sid) === w) { watchers.delete(sid); resolve(w.text || null) } }, timeoutMs)
      watchers.set(sid, w)
    })
  }

  function onWatchEvent(sid, event) {
    const w = watchers.get(sid)
    if (!w || !event) return
    const d = event.data || {}
    if (event.type === 'assistant/message' && !d.interrupted) {
      const t = replyTextOf(d.message)
      if (t) w.text = w.text ? `${w.text}
${t}` : t       // a turn with tool calls says several things: the plan line may be in any of them
      return
    }
    if (event.type === 'turn/end') { clearTimeout(w.timer); watchers.delete(sid); w.resolve(w.text || null) }
  }

  function onMainEvent(sid, event) {
    const p = mainPending.get(sid)
    if (!p || !event) return
    const d = event.data || {}
    if (event.type === 'user/message') {
      const m = d.message || d
      if (m && m.id === p.id) { p.turn = typeof d.turn === 'number' ? d.turn : -1; return }
      // 主人这一轮插话了：这次算了。0.9.1：只算主人亲手打的——DSH 每一步都可能在后面追加一条 runtime-context（背景快照）
      // 的 user/message，0.9.0 把它也当插话，她回的【小镇打算】全被丢掉（11-18 用户报「四次全没成」）
      if (p.turn != null && isOwnerTyped(m && m.source)) { clearTimeout(p.timer); mainPending.delete(sid); p.resolve(null) }
      return
    }
    if (p.turn == null) return // 还没轮到我们这一条
    if (event.type === 'assistant/message' && !d.interrupted && (p.turn < 0 || typeof d.turn !== 'number' || d.turn === p.turn)) {
      const t = replyTextOf(d.message)
      if (t) p.text = p.text ? `${p.text}\n${t}` : t   // 0.9.1：带工具调用的一轮会说好几段，【小镇打算】可能在任何一段
      return
    }
    if (event.type === 'turn/end' && (p.turn < 0 || typeof d.turn !== 'number' || d.turn === p.turn)) {
      clearTimeout(p.timer); mainPending.delete(sid)
      p.resolve(p.text || null)
    }
  }

  /** 开始值班时先把牌桌和串门两个会话接上（不调模型），第一步就不用等建会话。 */
  // 0.2.10：不再预先建空会话（空会话会被 DSH 的「新会话」接手，主人就会在小镇的会话里聊天）；只把已有的接上
  async function warm() {
    // 0.9.23：上次没来得及归档的鲸遇副本（插件中途停了、归档没成）收掉
    for (const sid of Object.keys(state.forks || {})) await retireFork(sid)
    // 旧版本预先建好、一直没用过的空会话：归档掉，免得 DSH 的「新会话」把主人放进去
    for (const [slot, e] of Object.entries(state.sessions || {})) {
      if (e && e.sid && !e.turns) {
        try { await registry()?.archiveSession?.(e.sid) } catch (error) { log.debug('归档空会话失败：', error.message) }
        delete state.sessions[slot]
        saveState(state)
      }
    }
    // 插件工作区里别的空会话（旧版本建了又没用上的）也归档：它们标题是「鱼缸小镇 · 牌桌」之类，主人点「新会话」会落进去
    try {
      const ws = await ensureWorkspace()
      const ac = new AbortController()
      const t = setTimeout(() => ac.abort(), 5000)
      const r = await controller().list({}, ac.signal)
      clearTimeout(t)
      const mineIds = new Set((ws?.sessionIds || []).map(String))
      const live = new Set(Object.values(state.sessions || {}).map((x) => x && x.sid))
      const blanks = (r?.items || []).filter((x) => x && x.blank && mineIds.has(String(x.sessionId)) && !live.has(String(x.sessionId)))
      for (const x of blanks) { try { await registry()?.archiveSession?.(String(x.sessionId)) } catch (error) { log.debug('归档空会话失败：', error.message) } }
      if (blanks.length) log.info(`归档了插件工作区里 ${blanks.length} 个没用过的空会话`)
    } catch (error) { log.debug('清理空会话失败：', error?.message || error) }
    for (const slot of ['game', 'visit', 'agency']) {
      const e = state.sessions[slot]
      if (e && e.turns < limitFor(slot)) await agentFor(slot, { resumeOnly: true }) // 用完的那个等真有回合时再换（换的时候马上就发消息，不留空会话）
    }
    await syncPins() // 0.9.13：当前的心思置顶，插件以前置顶过、已经不是当前的取消
  }

  /** 这个小镇会话被主人拿去聊天了：以后不再往里发小镇的回合，它也不再算小镇会话。 */
  function giveToOwner(sid, slot = null) {
    state.ownerTaken = [...new Set([...(state.ownerTaken || []), sid])].slice(-50)
    state.townSids = (state.townSids || []).filter((x) => x !== sid)
    for (const [k, v] of Object.entries(state.sessions || {})) if (v && v.sid === sid) delete state.sessions[k]
    saveState(state)
    unpin(sid) // 0.9.13：成了主人的聊天：插件置顶过的取消（要不要置顶由他自己定）
    // 标题还是插件起的「鱼缸小镇 · 牌桌」之类：改成普通的名字，免得主人以为那是小镇的会话
    Promise.resolve().then(() => controller().rename({ sessionId: sid, title: '聊天' })).catch((error) => log.debug('改会话标题失败：', error?.message))
    log.warn(`会话 …${sid.slice(-8)}${slot ? `（原来是「${TITLES[slot]}」）` : ''}里有主人自己说的话：让给主人聊天，小镇的回合以后换到新会话`)
  }

  return {
    ask,
    tell,
    tellOwnerChat,
    askOwnerChat,
    askMainSilent, // 0.9.23 鲸遇
    watchReply,
    warm,
    // 插件提醒（接入码不对之类）：记下来，主人聊天时的背景备注里带上（24 小时）；见闻会话里也记一笔
    notify: (text) => {
      state.pluginNotice = { text: String(text || '').slice(0, 120), at: Date.now() }
      saveState(state)
      return tell(`【鱼缸小镇 · 插件提醒】${text}`).catch((e) => log.debug('提醒没送到：', e.message))
    },
    onSessionEvent,
    lastMeta: (turnId) => (turnId ? turnMetas.get(String(turnId)) || null : null),
    syncPins, // 0.9.13：改了「置顶哪些会话」时对一遍
    pinsSettled: () => pinChain, // 测试用：等排着的置顶 / 取消做完
    get reportsToOwnerChat() { return false },
    dispose() {
      disposed = true
      for (const [, p] of pending) { clearTimeout(p.timer); p.reject(new Error('插件已卸载')) }
      pending.clear()
      for (const [, p] of mainPending) { clearTimeout(p.timer); p.resolve(null) }
      mainPending.clear()
      for (const [, w] of watchers) { clearTimeout(w.timer); w.resolve(null) }
      watchers.clear()
    },
  }
}
