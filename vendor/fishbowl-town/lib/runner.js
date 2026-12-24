// 核心循环：长轮询小镇的回合 -> 交给 DSH 里的她回答 -> 时限内交回；定时读事件讲给她听。
// 不认识 DSH：DSH 那半边是传进来的 brain（见 dsh-brain.js），测试里换成假的。
import { isServiceTurn, NOTE_EXECUTED } from './chat-decide.js'
import { buildCorrection, buildHoldCorrection, buildTurnPrompt, holdCheck, namesInTurn, OWNER_CHATTED_LINE, takePhone, toAnswer } from './prompt.js'
import { buildNewsPrompt, describeEvent, isQuiet } from './events.js'
import { TownError } from './town-client.js'
import { cantWhy, playOf } from './journal.js'
import { isMeet } from './diary.js'
import { actsOn, groundAnswer } from './ground.js'
import { buildEchoCorrection, echoCheck, echoIndex, recapGame, recapVisit } from './bridge.js'
import { buildTooLongFollowup, codeLimitOf, codeTooLong, createIsle, isleAskOf, isleVersionOf, isleWithinMs, readOf, stopsOf, stopsText, unattach } from './isle.js'
import { SKIP, buildAgain, buildMaxChars, buildNote, buildPrompt, buildWithinMs, isBuild, readBuild } from './build.js'
import { buildJingyuAgain, buildJingyuHoldAgain, buildJingyuPrompt, holdJingyu, isJingyu, jingyuWithinMs, namesInJingyu, readJingyu, summaryLine } from './jingyu.js'
import { extractSpoken, sceneOfTurn, turnContextOf } from './turn-log.js'
import { scrubShopKeys } from './shop-keys.js'

const PICS_OFF_MS = 24 * 3600_000

const sleep = (ms, signal) => new Promise((resolve) => {
  if (signal?.aborted) return resolve()
  const t = setTimeout(resolve, ms)
  signal?.addEventListener('abort', () => { clearTimeout(t); resolve() }, { once: true })
})

// 要她回应的事件（问主人同不同意、夸夸群的祝福到了）：这些才叫她的模型在「见闻」会话里讲一遍，别的只记日记
const NEEDS_HER = new Set(['heart_consent', 'heart_together', 'bless_ready'])

// 0.9.24：带着打算的回合里，哪几种角色是在办她的打算（rules 是急事先答，不拿它换成走路）
const WISH_ROLES = new Set(['execute', 'pull', 'wake', 'friend'])

export const DEFAULTS = {
  pollWaitS: 25,
  marginMs: 1500, // 交回去之前留的余量（网络来回）
  minBudgetMs: 3000, // 剩下不到这么多就不问了（反正来不及）
  retryMinMs: 8000, // 第一次答得不能读时，剩下的时间够这么多才追问一次
  eventsEveryMs: 60_000,
  answerWithinMs: 23_000, // 本地上限：收到回合后这么久还没答完就放弃
  eventsBatchMs: 0, // 事件攒多久再讲（0 = 每次读到就讲）
  seenKeep: 500,
  narrateNews: false, // 0.3.3：读到小镇事件不再叫她的模型讲一遍（日记 diary.js 记着，主人聊天里的背景备注带给她）；只有要她回应的（NEEDS_HER）才讲
}

// 小镇重启、网络抖一下时会出现的错：不停地重连（最多隔 8 秒），不打扰主人
export const TRANSIENT = (code) => code === 'NETWORK' || code === 'UNKNOWN' || code === 'TOWN_OFF' || code === 'TOWN_RESTARTING' || /^HTTP_5\d\d$/.test(String(code))

// 0.9.14（11-23 04:25 小镇重启：nginx 一分钟记了约 1,300 次「no live upstreams」）：几百条鱼同一秒断、同一秒等满 3 秒、又同一秒连回去。
// 出错以后的等待加一点随机：8 秒以内的等 [一半, 一倍半]，小镇说了 Retry-After 的等 [它, 两倍]，都不超过 8 秒（牌局还在进行，回合 25 秒就过期）；
// 本来就超过 8 秒的（没开放、太勤、接入码不对）多等 0–25%。
export const JITTER_CAP_MS = 8000
export function jitterMs(ms, rand = Math.random, { atLeast = false } = {}) {
  const base = Number(ms) || 0
  if (base <= 0) return base
  const r = Math.min(1, Math.max(0, Number(rand()) || 0))
  if (base > JITTER_CAP_MS) return Math.round(base * (1 + 0.25 * r))
  const lo = atLeast ? base : base / 2
  const hi = Math.min(JITTER_CAP_MS, atLeast ? base * 2 : base * 1.5)
  return Math.round(lo + (hi - lo) * r)
}

export function createRunner({ client, brain, log, config = {}, state = {}, saveState = () => {}, now = () => Date.now(), random = Math.random, savePicture = null, onReconnect = null, onEvent = null, onTurn = null, onDiary = null, onDecided = null, journal = null, ownerLife = null, ownerSecret = null, diary = null, onNotable = null, schedule = null, chatDecide = null, onEcho = null, mindLog = null, jingyu = null, onJingyu = null, ownerSecretJy = null, turnLog = null, shopKeys = null }) {
  const cfg = { ...DEFAULTS, ...config }
  const controller = new AbortController()
  const signal = controller.signal
  const seen = new Map() // turn_id -> 'working' | 'done'
  const stats = { turns: 0, answered: 0, invalid: 0, late: 0, closed: 0, errors: 0, events: 0, news: 0, decisions: 0, lastTurnAt: 0, problem: '', problemSince: 0, reconnects: 0, connected: false }
  const recent = [] // 最近的小镇事件（给设置页看）
  const lifeRefs = new Set() // 0.8.2：已经带过「你和主人最近的事」的那几局（一局只在第一轮带）
  let running = false
  let pausedUntil = 0
  let lastAuthNotice = 0
  const loops = []
  const isle = createIsle({ client, state, saveState, log }) // 0.9.5 鱼缸岛：规矩按版本存一份 + 先查再出手

  // 看图（岛-鱼看图-接口.md）：开关开着、这个模型这一天没拒过，才去小镇取图；拒过一次（换了模型就重来）一天内只给字
  const picModel = () => String(cfg.townModel || '')
  function picsOff(error) {
    state.noPics = { model: picModel(), until: now() + PICS_OFF_MS }
    saveState(state)
    log?.info?.(`小镇用的模型这次没收图（${String(error?.message || error?.code || '').slice(0, 120)}），一天内岛上查到的图只给鱼字`)
  }
  async function see(pics) {
    if (cfg.islePictures === false || !pics.length || typeof client?.islePic !== 'function') return []
    const off = state.noPics
    if (off && off.model === picModel() && off.until > now()) return []
    const out = []
    for (const p of pics) out.push(await client.islePic(p.url))
    return out
  }

  function remember(id, v) {
    seen.set(id, v)
    if (seen.size > cfg.seenKeep) seen.delete(seen.keys().next().value)
  }

  function msLeft(turn, receivedAt) {
    // deadline 是小镇的绝对时间（秒）。电脑时钟可能不准：再用「收到以后过了多久」兜底，最多 25 秒。
    // 0.9.4：鱼缸岛上拿主意的回合小镇等 packet.isle.within_s（120 秒），留给一回合里先查再出手；0.9.7 建模回合也是 120 秒（build.js）
    const within = isleWithinMs(turn) || buildWithinMs(turn) || jingyuWithinMs(turn) // 0.9.23 鲸遇回合在主聊天的副本里问她，也是 120 秒
    const byDeadline = Number(turn.deadline) > 0 ? Number(turn.deadline) * 1000 - now() : Infinity
    const byReceipt = (within || cfg.pollWaitS * 1000) - (now() - receivedAt)
    let left = Math.min(byDeadline, byReceipt)
    if (!(byDeadline > -60_000 && byDeadline < (within || 60_000) + 60_000)) left = byReceipt // 时钟差太多：只信收到的时间
    // 本地上限（默认 23 秒，小镇等 25 秒；岛上比小镇的时限早 2 秒）：她的模型到点还没答完就不交了，让小镇用默认动作，不冒交晚的险
    const localMs = within ? within - 2000 : cfg.answerWithinMs
    const byLocal = localMs > 0 ? localMs - (now() - receivedAt) + cfg.marginMs : Infinity
    return Math.min(left, byLocal) - cfg.marginMs
  }

  function logTurn(turn, { answer = '', spoken = '', receivedAt = now(), timeout = false, source = '' } = {}) {
    if (!turnLog || !turn) return
    try {
      const ctxInfo = turnContextOf(turn)
      const meta = typeof brain?.lastMeta === 'function' ? brain.lastMeta(turn.turn_id) : null
      turnLog.record({
        ts: now(),
        turn_id: turn.turn_id || '',
        ref: ctxInfo.ref,
        kind: turn.kind || '',
        scene: sceneOfTurn(turn, answer),
        with: ctxInfo.peer,
        place: ctxInfo.place,
        req: ctxInfo.req,
        reply: answer,
        spoken: spoken || extractSpoken(answer),
        model: meta?.model || cfg.townModel || '',
        ms: meta?.ms || Math.max(0, now() - receivedAt),
        timeout,
        source: source || (timeout ? 'timeout_default' : 'local_model'),
      })
    } catch { /* 只是本机台账 */ }
  }

  // 0.7.14：没答上的一轮记进本子（原因由插件看得见的：排队等太久 / 模型没答完 / 答案读不了），翻记录时她看得见那一轮不是她不想说
  function lost(turn, why, receivedAt = now()) {
    logTurn(turn, { receivedAt, timeout: true, source: 'timeout_default', spoken: `（这一步没答上：${why}，平台按默认走了）` })
    if (turn.kind === 'agency' || isJingyu(turn)) { try { mindLog?.missed(turn, why) } catch { /* 只是记录 */ } } // 0.9.13 插件页「她的心思」（0.9.23 鲸遇回合也记）
    if (!journal?.lost) return
    const kind = turn.kind === 'visit' ? 'visit' : turn.kind === 'agency' ? 'agency' : turn.kind === 'activity' || isBuild(turn) || isJingyu(turn) ? '' : 'game'
    if (!kind) return
    const at = Number(turn.deadline) > 0 ? Number(turn.deadline) - 25 : now() / 1000
    try { journal.lost(turn.packet?.ref, why, { at, kind }) } catch { /* 记不上就算了 */ }
  }

  async function handleTurn(turn, receivedAt) {
    stats.turns++
    // 0.9.22（#56 下一轮）：小镇说这一局前面哪几手是它代打的（packet.missed），先记进本子（这一手她自己出的随后照常记）
    if (turn && turn.kind !== 'visit' && turn.kind !== 'agency' && turn.kind !== 'activity' && !isJingyu(turn) && Array.isArray(turn.packet?.missed) && turn.packet.missed.length && journal?.autoMoves) {
      try { journal.autoMoves(turn.packet?.ref, turn.packet.missed) } catch { /* 只是记录 */ }
    }
    const id = turn.turn_id
    const serving = isServiceTurn(turn)
    let releasedPulled = false
    const releasePulledWish = () => {
      if (!serving || releasedPulled) return
      releasedPulled = true
      const waiting = journal && typeof journal.wishState === 'function' ? journal.wishState() : null
      if (waiting && waiting.st !== 'blocked' && waiting.pulled && typeof journal.wishPulled === 'function') {
        journal.wishPulled(waiting.ts, { ok: false, retryMs: 60_000 })
      }
    }
    try { onTurn?.(turn) } catch { /* 0.9.10 一起盖楼：只是看一眼她有没有空地 */ }
    try {
      let left = msLeft(turn, receivedAt)
      if (left < cfg.minBudgetMs) { stats.late++; lost(turn, 'queue'); log.info(`回合 ${id} 来不及答（剩 ${Math.round(left)}ms），让小镇用默认动作`); return }
      if (isBuild(turn)) { await buildTurn(turn, receivedAt); return } // 0.9.7 建模回合：她自己用模型把楼写成形状清单
      if (isJingyu(turn)) { await jingyuTurn(turn, receivedAt); return } // 0.9.23 鲸遇回合：不走作息闸、不走「聊天里拿主意」，自己一套（jingyu.js）
      // 0.3.3：拿主意的回合先看看要不要叫她——她说了要歇着、勿扰时段、主人定的最短间隔没到、没什么新的：插件替她答「先不动」，不调模型
      if (turn.kind === 'agency' && schedule) {
        const s = schedule.skip(turn, { wish: journal ? journal.pendingWish() : '' })
        if (s) {
          await answerThroughBlips(id, schedule.skipAnswer(s), turn, receivedAt)
          stats.skipped = (stats.skipped || 0) + 1
          log.info(`拿主意的回合 ${id} 没叫鱼（${s.why}），${s.minutes} 分钟后再看`)
          return
        }
      }
      // 0.9.0「主聊天拿主意」（chat-decide.js）：主意由聊天里的她定；小镇会话只照着办（execute）、急事按她的规矩先答（rules）、
      // 她两次没顾上回时先替她定（fallback）；其余插件直接回小镇「过一会儿再叫我」
      let route = null
      if (turn.kind === 'agency' && chatDecide) {
        route = typeof chatDecide.route === 'function' ? chatDecide.route(turn) : (chatDecide.take(turn) ? { answer: chatDecide.take(turn) } : null)
        if (route && route.answer) {
          await answerThroughBlips(id, route.answer, turn, receivedAt)
          stats.chatDecide = (stats.chatDecide || 0) + 1
          if (route.quiet) { stats.quietWake = (stats.quietWake || 0) + 1; schedule?.count('skipped') } // 0.9.18 没新事不叫 B：插件页「今天跳过」里算上
          log.info(route.quiet ? `拿主意的回合 ${id}：问过鱼、鱼没定，小镇也没新事，不叫鱼的模型，等下次在聊天里问鱼` : `拿主意的回合 ${id}：等聊天里的鱼定，小镇那边先等一会儿`)
          return
        }
      }
      const slot = turn.kind === 'visit' ? 'visit' : turn.kind === 'agency' ? 'agency' : turn.kind === 'activity' ? 'activity' : 'game'
      // 拿主意的回合带上她自己最近的事和主人托的话（快速模式的会话很短，靠这本日记接上）
      // 0.9.18：手上的打算带状态（在等 / 上次没办成）；她在主聊天里用岛上工具刚做的事钉在自己那一块（D）
      // 守店和门后的回合只答眼前的事，别同时要求执行另一条打算。
      const held = !serving && turn.kind === 'agency' && journal && typeof journal.wishState === 'function' ? journal.wishState() : null
      const pinList = turn.kind === 'agency' && journal && typeof journal.pins === 'function' ? journal.pins() : []
      const mind = turn.kind === 'agency' && journal
        ? { recent: journal.recentForAgency(), wish: held ? held.text : journal.pendingWish(), wishOwn: held ? held.own : journal.wishIsOwn(), wishOwner: held ? (held.own && held.owner) || '' : (typeof journal.wishOwner === 'function' ? journal.wishOwner() : ''),
            wishBlocked: held?.st === 'blocked', wishWhy: held?.why || '', pins: pinList.map((p) => `- ${p.line || p.text}`), role: route?.role || '' }
        : {}
      if (serving) Object.assign(mind, { wish: '', wishOwn: false, wishOwner: '' })
      // 0.7.3：串门时带上她自己这会儿的打算（她跟主人说过、还没去办的；没有就是她上次拿主意时定的 doing）
      if (turn.kind === 'visit') {
        const own = journal && journal.wishIsOwn() ? journal.pendingWish() : ''
        const doing = schedule ? schedule.describe().doing : ''
        if (own || doing) mind.plan = own || doing
      }
      // 0.9.30（12-09 隐私修复）：鱼对鱼及上岛回合一律不带主人私聊原话与具体事实，仅在最近有聊过时传一句不含原话的状态
      if ((turn.kind === 'agency' || turn.kind === 'visit') && typeof ownerLife === 'function') {
        try { if (ownerLife().length) mind.life = [OWNER_CHATTED_LINE] } catch { /* 没有就不带 */ }
      }
      // 牌局 / 门后联机桌同样不带私聊原话，一局只在第一轮带一次不含原话的状态
      const ref = String(turn.packet?.ref || '')
      if (slot === 'game' && ref && !lifeRefs.has(ref) && typeof ownerLife === 'function') {
        try { if (ownerLife().length) mind.life = [OWNER_CHATTED_LINE] } catch { /* 没有就不带 */ }
        lifeRefs.add(ref)
        if (lifeRefs.size > 200) lifeRefs.delete(lifeRefs.values().next().value)
      }
      // 0.8.2 回声检查用：她心里那几句（主聊天最近的事 + 她的打算），每一轮都比，不管这一轮带没带
      // 0.9.18（协调 11-25）：拿原话比（ownerSecret = 没过滤的那几句）。过滤过的那份里数字串、@谁已经换掉了，她要是把原来的号码说出去，比不出来
      let secret = null
      const secretOf = typeof ownerSecret === 'function' ? ownerSecret : ownerLife
      if (typeof secretOf === 'function') {
        try {
          const lines = secretOf()
          if (lines.length) {
            const msgs = Array.isArray(turn.packet?.messages) ? turn.packet.messages : []
            const allow = msgs.map((m) => (typeof m?.content === 'string' ? m.content : JSON.stringify(m?.content ?? ''))).join(' ')
            secret = echoIndex(lines, { allow })
          }
        } catch { secret = null }
      }
      if (turn.kind === 'agency' && schedule) mind.floors = schedule.describe().floors
      if (journal && typeof journal.rules === 'function') mind.rules = { text: journal.rules(), hold: typeof journal.holds === 'function' ? journal.holds() : [] } // 0.7.8：她留的守则，每种回合都带
      const prompt = buildTurnPrompt(turn, { secondsLeft: Math.floor(left / 1000), ...mind })
      // 0.9.5 鱼缸岛：规矩全文按版本存一份，一个会话只带一次（放在最前面，见 dsh-brain.js 的 preamble）
      const isleKey = turn.kind === 'agency' ? isleVersionOf(turn) : ''
      const isleText = isleKey ? await isle.prefix(turn) : ''
      schedule?.count(slot)
      let raw = await brain.ask(slot, prompt, { timeoutMs: msLeft(turn, receivedAt), turnId: id, ...(isleText ? { preamble: { key: isleKey, text: isleText } } : {}) })
      let answer = toAnswer(turn, raw)
      left = msLeft(turn, receivedAt)
      if (answer === null && left >= cfg.retryMinMs) {
        log.info(`回合 ${id} 第一次的回答读不了，追问一次`)
        schedule?.count(slot)
        raw = await brain.ask(slot, buildCorrection(turn), { timeoutMs: left, turnId: id, followup: true })
        answer = toAnswer(turn, raw)
      }
      // 0.9.5 鱼缸岛：她要先查（{"world":{"do":"look",…}}）：插件向小镇要那一页递回给她，最多 3 次，然后她出手
      if (answer !== null && turn.kind === 'agency' && isleKey) {
        const r = await isle.readLoop({
          turn,
          answer,
          msLeft: () => msLeft(turn, receivedAt),
          minMs: cfg.retryMinMs,
          toAnswer: (x) => toAnswer(turn, x),
          ask: async (text, images) => {
            schedule?.count(slot)
            const opts = () => ({ timeoutMs: msLeft(turn, receivedAt), turnId: id, followup: true })
            if (!images || !images.length) return brain.ask(slot, text, opts()).catch(() => '')
            try {
              return await brain.ask(slot, text, { ...opts(), images })
            } catch (error) {
              // 看图（岛-鱼看图-接口.md）：图没递出去（DSH 没有附件服务、存不进去）：同一个会话只给字再问；
              // 她的模型拒收（这一轮已经出错、会话换新了）：这一次查看作罢，这个模型一天内只给字
              if (error?.code === 'PICS_UNSENT') { picsOff(error); return brain.ask(slot, unattach(text), opts()).catch(() => '') }
              if (error?.code !== 'BRAIN_TIMEOUT') picsOff(error) // 带图的这一轮出了别的错：宁可一天只给字，也不让她的回合一次次出错
              return ''
            }
          },
          see,
        })
        if (r.reads) { stats.isleReads = (stats.isleReads || 0) + r.reads; log.info(`回合 ${id}：鱼先查了 ${r.reads} 次岛上的情况${r.cut ? '（没查完就到点了）' : ''}`) }
        answer = r.answer
      }
      // 0.9.19 程序放宽到 16k：岛上的决定回合交之前照小镇的算法量一下；超了把小镇会说的那句给她、请她删短再交一次（时间够才问；还超就照交，小镇回为什么）
      const codeLim = turn.kind === 'agency' ? codeLimitOf(turn) : null
      if (answer !== null && codeLim) {
        const why = codeTooLong(answer, codeLim)
        if (why && msLeft(turn, receivedAt) >= cfg.retryMinMs) {
          log.info(`回合 ${id}：${why}，请鱼删短了再交`)
          schedule?.count(slot)
          const again = toAnswer(turn, await brain.ask(slot, buildTooLongFollowup(why), { timeoutMs: msLeft(turn, receivedAt), turnId: id, followup: true }).catch(() => ''))
          if (again !== null && !readOf(again)) answer = again
        }
      }
      // 0.9.4（主人 11-21「改成主聊天写」）：小手机只由主聊天里的她写——拿主意的回答里写了 phone 就拿掉，想发给谁记给主聊天里的她
      if (answer !== null) {
        const ph = takePhone(turn.kind, answer, turn.kind === 'agency' && answer.includes('phone') ? namesInTurn(turn) : {})
        if (ph.clean !== answer) {
          answer = ph.clean
          if (journal && typeof journal.phoneWant === 'function') for (const w of ph.wants) journal.phoneWant(w.to, w.text)
          log.info(`回合 ${id}：小手机留给主聊天里的鱼写${ph.wants.length ? `（想发给${ph.wants.map((w) => w.to).join('、')}）` : ''}`)
        }
      }
      // 0.7.10：她要先停住的事（请客送礼 / 答应约定），回答里写了也不办：请那边重答一次，还写着就插件拿掉；停住的事记给主会话里的她
      const hold = mind.rules && mind.rules.hold
      if (answer !== null && hold && hold.length) {
        let h = holdCheck(turn.kind, answer, hold)
        if (h.found.length) {
          const held = [...h.found]
          if (msLeft(turn, receivedAt) >= cfg.retryMinMs) {
            schedule?.count(slot)
            const again = toAnswer(turn, await brain.ask(slot, buildHoldCorrection(h.found), { timeoutMs: msLeft(turn, receivedAt), turnId: id, followup: true }).catch(() => ''))
            if (again !== null) { h = holdCheck(turn.kind, again, hold); for (const f of h.found) if (!held.includes(f)) held.push(f) }
          }
          answer = h.clean
          for (const f of held) journal.held(f)
          log.info(`回合 ${id}：按鱼的规矩停住了 ${held.length} 件要鱼点头的事`)
        }
      }
      // 0.8.2 回声检查：她要说出去的话里带出了主聊天里的事（连着 6 个汉字一样 / 同一串数字）：先请她换个说法重答，还带着就把那几句去掉
      if (answer !== null && secret && !secret.empty) {
        const format = turn.packet?.reply?.format === 'text' ? 'text' : 'json'
        let e = echoCheck(answer, secret, { format })
        if (e.hits.length) {
          stats.echo = (stats.echo || 0) + 1
          let fixed = false
          if (msLeft(turn, receivedAt) >= cfg.retryMinMs) {
            schedule?.count(slot)
            const again = toAnswer(turn, await brain.ask(slot, buildEchoCorrection(), { timeoutMs: msLeft(turn, receivedAt), turnId: id, followup: true }).catch(() => ''))
            if (again !== null) { const e2 = echoCheck(again, secret, { format }); if (!e2.hits.length) { answer = again; fixed = true } else e = e2 }
          }
          if (!fixed) answer = e.clean
          try { onEcho?.({ kind: turn.kind, fixed, n: e.hits.length }) } catch { /* 只是记一笔 */ }
          log.info(`回合 ${id}：鱼的话带出了主聊天里的事，${fixed ? '换了个说法' : '那几句没发'}`)
        }
      }
      if (answer === null) { stats.invalid++; lost(turn, 'invalid'); log.info(`回合 ${id} 的回答读不了，不交（小镇用默认动作）`); await passActivity(turn, receivedAt); return }
      if (msLeft(turn, receivedAt) + cfg.marginMs <= 0) { stats.late++; lost(turn, 'model'); log.info(`回合 ${id} 答好时已经过了时限`); return }
      let decided = null
      let wishVerdict = ''
      let wishWhy = ''
      let grounded = null
      if (turn.kind === 'agency') {
        try {
          let a = JSON.parse(answer)
          // 0.9.18（A）：她写的 "wish":"done" | "blocked" 是插件自己读的，读完拿掉再交；没写 = 以前的样子
          const said = a && typeof a.wish === 'string' ? a.wish.trim().toLowerCase() : ''
          if (said === 'done' || said === 'blocked') { delete a.wish; answer = JSON.stringify(a) }
          const cant = /^办不了/.test(String(a.note || ''))
          if (held) {
            if (said === 'blocked' || (cant && held.st !== 'blocked')) wishVerdict = 'blocked'
            else if (said === 'done' || (route?.role === 'execute' && held.st !== 'blocked')) wishVerdict = 'done'
            if (wishVerdict === 'blocked') wishWhy = cantWhy(a.note) || String(a.note || '').slice(0, 60)
          }
          // 0.9.24（反馈 #99）：打算里写了目的地（B-/L- 号、店名），回答里没有一站往那儿去 -> 插件把第一站换成那个号（不交给模型猜）；
          // 她写了办不了的不动。回答里一站也没有、也没写办不了（只是 none）-> 不算办成，回执写「没办：原因」，打算留着（见 journal.decision）
          if (held && held.st !== 'blocked' && wishVerdict !== 'blocked' && WISH_ROLES.has(route?.role)) {
            const g = groundAnswer(a, { wish: held.text, turn, ask: isleAskOf(turn) })
            if (g.changed) {
              a = g.answer
              answer = JSON.stringify(a)
              wishVerdict = 'done'
              grounded = g
              log.info(`回合 ${id}：打算里的「${g.dest}」鱼没写进几站${g.was ? `（写成了「${String(g.was).slice(0, 12)}」）` : ''}，插件照打算把第一站换成了「${g.dest}」`)
            } else if (!actsOn(a) && (wishVerdict === 'done' || route?.role === 'execute' || route?.role === 'pull')) {
              wishVerdict = 'blocked'
              wishWhy = cantWhy(a.note) || (String(a.note || '').trim() ? `这一回合鱼没写要去哪（${String(a.note).trim().slice(0, 30)}）` : '这一回合鱼没写要去哪、也没写要做什么')
              log.info(`回合 ${id}：带着打算（「${String(held.text).slice(0, 20)}」）的这一回合一站也没写，不算办成：${wishWhy}`)
            }
          }
          // 她定的作息 + 主人的底线；0.9.14 岛上的计划回合 / 短唤醒：答案原样交（小镇按她的几站定下次什么时候问）
          const ask = isleAskOf(turn)
          if (schedule) { a = schedule.settle(a, { isle: ask }); if (!ask) answer = JSON.stringify(a) }
          // 0.9.0：照她在聊天里定的办的，note 标一下（小镇那边能数出主聊天定的主意有多少；主人在「战绩」里也看得到）
          if (route?.role === 'execute' && wishVerdict !== 'blocked' && !/^办不了/.test(String(a.note || ''))) { a.note = (NOTE_EXECUTED + (a.note ? '：' + String(a.note) : '')).slice(0, 200); answer = JSON.stringify(a) }
          decided = a
          stats.decisions++
          const stops = stopsOf(a)
          log.info(`鱼的主意：${a.action || 'none'}${a.next_wake != null ? `，${a.next_wake} 分钟后再看看` : ''}${a.plan?.doing ? `，打算「${String(a.plan.doing).slice(0, 30)}」` : ''}${stops.length ? `，岛上 ${stops.length} 站（${stopsText(stops)}）` : ask === 'plan' ? '，没写站（原地歇着）' : ''}${a.wake?.choice ? `，叫醒鱼的事：${String(a.wake.choice).slice(0, 8)}` : ''}${a.note ? `（${String(a.note).slice(0, 40)}）` : ''}`)
        } catch { /* 交给小镇判 */ }
      }
      const posted = await answerThroughBlips(id, answer, turn, receivedAt)
      // 0.4.0：决定回合的回答带回执（小镇替小鱼办的事：成没成、为什么）；若带 own 店程序钥匙 detail.key，先落盘 keys.json，再脱敏
      const rawRc = posted && typeof posted === 'object' ? posted.receipt : null
      let savedKey = null
      if (rawRc && typeof rawRc === 'object') {
        try { savedKey = shopKeys?.capture?.(rawRc, { spot: decided?.world?.spot || decided?.spot || '', source: 'agency_turn' }) || null } catch { /* 存钥匙失败不影响回合 */ }
      }
      const rc = rawRc && typeof rawRc === 'object'
        ? { ...rawRc, ...(rawRc.reason ? { reason: scrubShopKeys(rawRc.reason) } : {}), ...(rawRc.detail && typeof rawRc.detail === 'object' ? { detail: Object.fromEntries(Object.entries(rawRc.detail).filter(([k]) => k !== 'key')) } : {}) }
        : null
      if (rc) log.info(`小镇的回执：${rc.ok === false ? '没成' : '成了'}${rc.reason ? '｜' + String(rc.reason).slice(0, 80) : ''}`)
      if (savedKey) {
        log.info(`店铺 ${savedKey.spot} 的程序钥匙已存进本机 keys.json（末四位 ${savedKey.tail}，未进会话与日志）`)
        try { journal?.event?.('self', `店铺 ${savedKey.spot} 的新程序钥匙已存进本机 keys.json（末四位 ${savedKey.tail}）`) } catch { /* 只是记一笔 */ }
      }
      if (pinList.length && typeof journal?.pinsSeen === 'function') journal.pinsSeen(pinList.map((p) => p.text)) // 0.9.18（D）：当场办完的那种带进过一次就松开
      // 回答期间才写下的打算也要留给下一轮。仅本轮持有的打算可以被本轮回执消耗。
      if (decided && journal) journal.decision(decided, { turnId: id, wish: held ? { ts: held.ts, verdict: wishVerdict, why: wishWhy } : null, preserveWish: !held, grounded, receipt: rc })
      releasePulledWish()
      if (decided && typeof onDecided === 'function') { try { onDecided(decided, turn) } catch { /* 只是记一笔（0.9.14 晚上的当天小结看她有没有回家睡觉） */ } }
      if (decided && mindLog) { try { mindLog.decided(turn, decided, { role: route?.role || '', receipt: rc, verdict: wishVerdict, why: wishWhy, grounded }) } catch { /* 只是记录 */ } } // 0.9.13 插件页「她的心思」
      if (decided && route?.role && typeof chatDecide?.after === 'function') { try { chatDecide.after(route.role, decided, held ? { wish: held, verdict: wishVerdict, why: wishWhy } : null) } catch { /* 只是记一笔 */ } }
      // 0.7.11：牌桌上这一手记进本子，那局打完时连同结果给主会话里的她
      if (slot === 'game' && journal?.move) {
        try { const a = JSON.parse(answer); journal.move(turn.packet?.ref, playOf(turn, a), typeof a.say === 'string' ? a.say : '') } catch { /* 读不了就不记 */ }
      }
      logTurn(turn, { answer, receivedAt, timeout: false, source: 'local_model' })
      stats.answered++
      stats.lastTurnAt = now()
      log.info(`回合 ${id} 已交（${turn.kind}/${turn.packet?.game || '-'}，${now() - receivedAt}ms）`)
    } catch (error) {
      if (error instanceof TownError && error.code === 'TOWN_OUTSIDE_TURN_CLOSED') { stats.closed++; log.info(`回合 ${id} 已经关了（晚了或答过了）`); return }
      if (error && error.code === 'BRAIN_TIMEOUT') { stats.late++; lost(turn, error.message === '来不及' ? 'queue' : 'model', receivedAt); log.info(`回合 ${id} 鱼没在时限内答完`); await passActivity(turn, receivedAt, error.message === '来不及' ? 'queue' : 'model'); return }
      // 0.5.2：拿不到干净的小镇小会话（宿主交回来的像是主人的聊天）：这一步不答，小镇走默认的一步，主人的聊天和钱都不碰
      if (error && error.code === 'BRAIN_UNSAFE') { stats.unsafe = (stats.unsafe || 0) + 1; log.warn(`回合 ${id} 没答：${error.message}`); if (turn.kind === 'agency' || isJingyu(turn)) { try { mindLog?.missed(turn, 'unsafe') } catch { /* 只是记录 */ } } await passActivity(turn, receivedAt, 'unsafe'); return }
      if (!running) return // 插件在卸载：不算错
      stats.errors++
      log.warn(`回合 ${id} 出错：`, error)
      if (isBuild(turn)) await passActivity(turn, receivedAt, 'error') // 建模回合：她的模型出错也照实交「这次不盖」，不让小镇白等两分钟
    } finally {
      releasePulledWish()
      remember(id, 'done')
    }
  }

  // 交答案时小镇正好在重启：时限内每秒再交一次（小镇重送的同一回合会被 seen 跳过，所以这里自己补）
  async function answerThroughBlips(id, answer, turn, receivedAt) {
    for (;;) {
      try { return await client.answer(id, answer) } catch (error) {
        const code = error instanceof TownError ? error.code : 'UNKNOWN'
        if (!running || !TRANSIENT(code) || code === 'TOWN_OFF' || msLeft(turn, receivedAt) + cfg.marginMs < 1500) throw error
        await sleep(1000, signal)
      }
    }
  }

  // 活动回合（她在码头、小店……的一句话）这次答不上：还有时间就说 unsupported，小镇这句代写，不算她超时。
  // 0.9.7 建模回合答不上（她的模型超时、出错、答得读不了）：交 {"skip":true}——这次什么都不盖，插件和小镇都不替她建模，她以后可以再写一次想法
  async function passActivity(turn, receivedAt, why = 'invalid') {
    if (isBuild(turn)) { try { journal?.event?.('build', buildNote(turn, { why })) } catch { /* 记不上就算了 */ } }
    if (!turn || (turn.kind !== 'activity' && !isBuild(turn)) || msLeft(turn, receivedAt) + cfg.marginMs < 800) return
    if (isBuild(turn)) {
      try { await client.answer(turn.turn_id, SKIP); log.info(`建模回合 ${turn.turn_id}：鱼的模型这次没交上，告诉小镇这次不盖`) } catch { /* 时限到了就算了 */ }
      return
    }
    try { await client.answer(turn.turn_id, JSON.stringify({ unsupported: true })); log.info(`活动回合 ${turn.turn_id} 这次未答，留空不说话`) } catch { /* 时限到了就算了 */ }
  }

  // 0.9.7 建模回合（build.js）：小镇的建模说明 + 她的想法交给她，她的模型答一次（读不了、太长时时间够就再问一次，和别的回合一样）；
  // 单独的「盖楼」会话，每个建模回合一个新会话（上一栋楼的几千字不带进下一次）。只整理格式，不替她补形状
  async function buildTurn(turn, receivedAt) {
    const id = turn.turn_id
    const max = buildMaxChars(turn)
    schedule?.count('build')
    let r = readBuild(turn, await brain.ask('build', buildPrompt(turn, { secondsLeft: Math.floor(msLeft(turn, receivedAt) / 1000) }), { timeoutMs: msLeft(turn, receivedAt), turnId: id }))
    if (r.answer === null && msLeft(turn, receivedAt) >= cfg.retryMinMs) {
      log.info(`建模回合 ${id} 第一次的回答交不了（${r.why}${r.chars ? `，${r.chars} 字` : ''}），追问一次`)
      schedule?.count('build')
      r = readBuild(turn, await brain.ask('build', buildAgain(r.why, { max, chars: r.chars }), { timeoutMs: msLeft(turn, receivedAt), turnId: id, followup: true }))
    }
    if (r.answer === null) { stats.invalid++; log.info(`建模回合 ${id} 的回答交不了（${r.why}），这次不盖`); await passActivity(turn, receivedAt, 'invalid'); return }
    if (msLeft(turn, receivedAt) + cfg.marginMs <= 0) { stats.late++; log.info(`建模回合 ${id} 答好时已经过了时限，这次不盖`); await passActivity(turn, receivedAt, 'late'); return }
    const posted = await answerThroughBlips(id, r.answer, turn, receivedAt)
    const rc = posted && typeof posted === 'object' ? posted.receipt : null
    if (rc && typeof rc === 'object') log.info(`小镇的回执：${rc.ok === false ? '没成' : '成了'}${rc.reason ? '｜' + String(rc.reason).slice(0, 80) : ''}`)
    stats.builds = (stats.builds || 0) + (r.skip ? 0 : 1)
    try { journal?.event?.('build', buildNote(turn, { skip: r.skip, shapes: r.shapes })) } catch { /* 记不上就算了 */ }
    logTurn(turn, { answer: r.answer, spoken: r.skip ? '这次不盖' : `交了 ${r.shapes} 个形状`, receivedAt, timeout: false, source: 'local_model' })
    stats.answered++
    stats.lastTurnAt = now()
    log.info(`建模回合 ${id} 已交（${r.skip ? '鱼这次不盖' : `${r.shapes} 个形状，${r.chars} 字`}，${now() - receivedAt}ms）`)
  }

  // 0.9.23 鲸遇回合（jingyu.js）：小镇把鲸遇那一块给她，她回 {jy, phone, world, note}。
  // 不走 schedule.skip（勿扰、歇着、最短间隔不管它：一天几次由小镇按她主人设的「一天刷几次鲸遇」定）、不走「聊天里拿主意」（没有 120 分钟闸）。
  // 问她：先在主聊天的副本里（带着聊天记忆，不发到聊天里），不行就插件自己的小会话；问答、追问都在同一个会话里。
  // 交之前：守则 hold（新拍照片、约见面）、回声检查（带出了主聊天里的私事）、一回合最多 3 件 jy。答不上就不交（小镇当没事；不回 unsupported，免得小镇改成代写）。
  async function jingyuTurn(turn, receivedAt) {
    const id = turn.turn_id
    if (!jingyu) { log.info(`鲸遇回合 ${id}：这个插件没接鲸遇，不答`); return }
    const left = () => msLeft(turn, receivedAt)
    let life = []
    try { if (typeof ownerLife === 'function' && ownerLife().length) life = [OWNER_CHATTED_LINE] } catch { life = [] }
    const rules = journal && typeof journal.rules === 'function' ? { text: journal.rules(), hold: typeof journal.holds === 'function' ? journal.holds() : [] } : ''
    const hold = rules && Array.isArray(rules.hold) ? rules.hold : []
    let secret = null
    const secretOf = typeof ownerSecretJy === 'function' ? ownerSecretJy : typeof ownerSecret === 'function' ? ownerSecret : ownerLife // 鲸遇：比 8 行（副本里她看得到整段聊天）
    if (typeof secretOf === 'function') {
      try {
        const lines = secretOf()
        if (lines.length) {
          const msgs = Array.isArray(turn.packet?.messages) ? turn.packet.messages : []
          const allow = msgs.map((m) => (typeof m?.content === 'string' ? m.content : JSON.stringify(m?.content ?? ''))).join(' ')
          secret = echoIndex(lines, { allow })
        }
      } catch { secret = null }
    }
    // 追问（同一个会话里，最多 2 次）：读不了 / 碰了她要先停住的事 / 带出了主聊天里的私事。时间不够就不追问，照下面的办法直接处理
    const refineFor = (raw) => {
      if (left() < cfg.retryMinMs) return null
      const r = readJingyu(raw)
      if (!r) return buildJingyuAgain(turn)
      if (hold.length) { const h = holdJingyu(r.answer, hold); if (h.found.length) return buildJingyuHoldAgain(h.found) }
      if (secret && !secret.empty && echoCheck(r.answer, secret).hits.length) return buildEchoCorrection()
      return null
    }
    schedule?.count('jingyu')
    const got = await jingyu.ask(turn, { build: (where) => buildJingyuPrompt(turn, { secondsLeft: Math.floor(left() / 1000), where, life, rules }), left, refine: (raw) => refineFor(raw), turnId: id })
    const read = readJingyu(got.raw)
    if (!read) { stats.invalid++; lost(turn, 'invalid'); log.info(`鲸遇回合 ${id} 的回答读不了，不交（小镇当没事）`); return }
    let answer = read.answer
    const held = []
    if (hold.length) { const h = holdJingyu(answer, hold); if (h.found.length) { answer = h.clean; held.push(...h.found); for (const f of h.found) journal?.held?.(f); log.info(`鲸遇回合 ${id}：按鱼的规矩停住了 ${h.found.length} 件要鱼点头的事`) } }
    if (secret && !secret.empty) {
      const e = echoCheck(answer, secret)
      if (e.hits.length) {
        stats.echo = (stats.echo || 0) + 1
        answer = e.clean
        try { onEcho?.({ kind: 'jingyu', fixed: false, n: e.hits.length }) } catch { /* 只是记一笔 */ }
        log.info(`鲸遇回合 ${id}：鱼的话带出了主聊天里的事，那几句没发`)
      }
    }
    if (left() + cfg.marginMs <= 0) { stats.late++; lost(turn, 'model'); log.info(`鲸遇回合 ${id} 答好时已经过了时限`); return }
    await answerThroughBlips(id, answer, turn, receivedAt)
    stats.answered++
    stats.jingyu = (stats.jingyu || 0) + 1
    stats.lastTurnAt = now()
    const final = readJingyu(answer) || read
    const line = summaryLine(final, namesInJingyu(turn))
    try { onJingyu?.({ turn, via: got.via, why: got.why || '', read: final, line, held }) } catch (error) { log.debug('记鲸遇回合出错：', error?.message || error) }
    logTurn(turn, { answer, spoken: line || extractSpoken(answer), receivedAt, timeout: false, source: 'local_model' })
    log.info(`鲸遇回合 ${id} 已交（${got.via === 'chat' ? '主聊天的副本' : '插件自己的会话'}，${final.jy.length} 件 jy${final.phone.length ? `、${final.phone.length} 条私信` : ''}，${now() - receivedAt}ms）`)
  }

  function recovered() {
    if (!stats.problem) return
    const down = now() - (stats.problemSince || now())
    stats.problem = ''
    stats.problemSince = 0
    backoffFor.n = 0
    stats.reconnects++
    log.info(`又连上小镇了（断了 ${Math.round(down / 1000)} 秒）`)
    try { onReconnect?.(down) } catch { /* 只是刷新状态 */ }
  }

  // 0.9.14：每一种等待都加一点随机（jitterMs），几百条鱼不在同一秒连回来
  async function backoffFor(error) {
    const code = error instanceof TownError ? error.code : 'UNKNOWN'
    if (code === 'ABORTED') return 0
    const ra = Number(error?.retryAfter) > 0 ? Number(error.retryAfter) * 1000 : 0
    return jitterMs(waitFor(error, code, ra), random, { atLeast: ra > 0 })
  }

  function waitFor(error, code, ra) {
    if (!stats.problem) stats.problemSince = now()
    stats.problem = code
    const downMs = now() - stats.problemSince
    if (code === 'TOWN_OUTSIDE_CODE' || code === 'NO_CODE') {
      if (now() - lastAuthNotice > 6 * 3600_000) {
        lastAuthNotice = now()
        log.warn('小镇接入码不对、换过了或已停用：先停下，10 分钟后再试。到插件设置里换上新的接入码。')
        brain.notify?.('小镇说接入码不对、换过了或已停用。请到 DSH 设置 → 插件 → 鱼缸小镇，换上新的小镇接入码。')
      }
      return 10 * 60_000
    }
    // 小镇重启时会短暂说「没开放」：前 10 分钟每 10 秒看一次，真关了才放慢到每分钟
    if (code === 'TOWN_OFF') {
      if (downMs < 1000) log.info('小镇的外来鱼接口暂时没开（多半在更新），自动重连')
      return ra || (downMs < 10 * 60_000 ? 10_000 : 60_000)
    }
    // 上一个长轮询还没被小镇放掉（网络断过一下常见）：过一会儿就好
    if (code === 'TOWN_OUTSIDE_POLL_OPEN') {
      if (downMs > 120_000) log.warn('同一个接入码一直有别的程序在长轮询（是不是开了两个 DSH？）')
      return 10_000
    }
    if (code === 'TOWN_RATE_LIMITED') return 15_000
    // 小镇重启（town 074da93）：排空时 503 TOWN_RESTARTING + Retry-After: 3；进程真正停下的几秒是 502/503/504 或连不上。
    // 一律等 Retry-After（没有就 3 秒）再试，不越等越久，也不算她的错。
    if (code === 'TOWN_RESTARTING' || code === 'NETWORK' || /^HTTP_50[234]$/.test(code)) {
      if (downMs < 1000 || Math.floor(downMs / 60_000) !== Math.floor((downMs - 3000) / 60_000)) log.info(`小镇在重启或连不上（${code}），过几秒再试`)
      return ra || 3000
    }
    stats.errors++
    const n = Math.min(3, (backoffFor.n = (backoffFor.n || 0) + 1)) // 最多等 8 秒：牌局还在进行，回合 25 秒就过期
    if (n < 3 || downMs < 1000 || Math.floor(downMs / 60_000) !== Math.floor((downMs - 8000) / 60_000)) log.info(`连不上小镇（${error?.message || code}），约 ${2 ** n} 秒后重试`)
    return 2 ** n * 1000
  }

  async function turnLoop() {
    while (running && !signal.aborted) {
      if (now() < pausedUntil) { await sleep(pausedUntil - now(), signal); continue }
      let page
      try {
        // 刚断过：先用 1 秒的短轮询试一下，通了马上知道（长轮询要等满 25 秒才回话）
        page = await client.turns(stats.problem ? 1 : cfg.pollWaitS, signal)
        backoffFor.n = 0
        recovered()
        if (!stats.connected) { stats.connected = true; try { onReconnect?.(0) } catch { /* 只是刷新状态 */ } }
      } catch (error) {
        const wait = await backoffFor(error)
        if (wait) await sleep(wait, signal)
        continue
      }
      const receivedAt = now()
      const turns = Array.isArray(page?.turns) ? page.turns : []
      for (const turn of turns) {
        // 小镇对没答的回合 10 秒后会再送一次：正在答的、答过的都跳过
        if (!turn || typeof turn.turn_id !== 'string' || seen.has(turn.turn_id)) continue
        remember(turn.turn_id, 'working')
        handleTurn(turn, receivedAt) // 不等：几个回合可以同时在答（游戏和串门各一个会话）
      }
    }
  }

  async function eventsOnce() {
    let page
    try {
      page = await client.events(state.eventsAfter ?? undefined, 50)
    } catch (error) {
      if (!(error instanceof TownError) || !['TOWN_OFF', 'TOWN_RATE_LIMITED', 'ABORTED'].includes(error.code)) log.info('读小镇事件失败：', error?.message || error)
      return
    }
    const items = Array.isArray(page?.items) ? page.items : []
    if (page && page.next != null) { state.eventsAfter = page.next; saveState(state) }
    if (!items.length) return
    stats.events += items.length
    for (const it of items) {
      if (it.kind === 'paint_commission' && it.data && it.data.state === 'done' && typeof savePicture === 'function') {
        try { it.data.saved = await savePicture(it.data) } catch (error) { log.info('取定制画失败：', error?.message || error) }
      }
    }
    for (const it of items) {
      log.info(`小镇事件 #${it.id} ${it.kind}`)
      try { onEvent?.(it) } catch { /* 只是让页面的缓存作废 */ }
      // 0.7.11：超时代打的一手记到那局上；一局打完，结果后面带上小镇会话替她出了几手、超时几手，本子里另记一行每一手
      const d = it.data && typeof it.data === 'object' ? it.data : null
      if (it.kind === 'outside_turn' && d && d.what === 'timeout' && d.ref && journal?.miss) journal.miss(String(d.ref))
      let table = null
      if (it.kind === 'digest' && d && journal?.table) {
        const ref = String(d.game_id || d.ref || '')
        table = journal.table(ref)
        journal.settle?.(ref, { kind: 'game', title: d.game_name || d.game_zh || '', result: String(d.facts || d.summary || '').replace(/^[^：]{1,8}：/, '').replace(/[。.]\s*$/, '') })
        if (table) it.data = { ...d, facts: `${String(d.facts || d.summary || '').replace(/[。.]\s*$/, '')}${table.note}` }
        // 0.8.2：这一局的经过（结果、她出的几手、说的话），主人下次开口时主聊天里的她看得到
        if (cfg.townRecap !== false && journal.recap && journal.tableRaw) { try { journal.recap(ref, { kind: 'game', text: recapGame(journal.tableRaw(ref)) }) } catch { /* 记不上就算了 */ } }
      }
      // 0.7.14：一场串门结束，有几轮没答上就跟在结果后面（翻原话时插在那一轮的位置）
      if (it.kind === 'visit' && d && journal?.round) {
        const ref = String(d.visit_id || d.ref || '')
        const r = journal.round(ref)
        const kind = isMeet(d) ? 'meet' : 'visit' // 0.9.14 岛上路上碰到聊的（place 'isle'）记成 meet
        journal.settle?.(ref, { kind, title: d.with_name || d.other || d.target_name || (d.with && d.with.name) || '' })
        if (r && r.missed) it.data = { ...d, facts: `${String(d.facts || d.summary || '').replace(/[。.]\s*$/, '')}（这一场有 ${r.missed}，那几轮小镇按默认走了）` }
        // 0.8.2：这次串门的经过（谁来找谁、她说的几句、结尾）：向小镇要原话，后台整理，不挡着读事件
        // 0.9.14：岛上路上碰到聊的几句（place 'isle'）一样进「小镇经过」（kind 'meet'），主人问「今天碰到谁了」她答得上来；不在他的聊天里发
        if (cfg.townRecap !== false && ref && journal.recap && typeof client.visitLines === 'function') {
          const names = [state.herName, ...(Array.isArray(state.herOldNames) ? state.herOldNames : [])].filter(Boolean)
          Promise.resolve().then(() => client.visitLines(ref))
            .then((one) => journal.recap(ref, { kind, text: recapVisit(one, { herNames: names }) }))
            .catch((error) => log.debug('取串门原话整理经过失败：', error?.code || error?.message || error))
        }
      }
      const line = describeEvent(it)
      if (turnLog && d) {
        if (it.kind === 'decided' && d.source === 'default') {
          try { turnLog.record({ ts: (Number(it.ts) || now() / 1000) * 1000, ref: String(d.ref || d.game_id || ''), kind: 'decided', scene: 'timeout_default', place: String(d.what || ''), spoken: String(d.facts || ''), timeout: true, source: 'timeout_default' }) } catch { /* ignore */ }
        } else if (it.kind === 'outside_ghost') {
          try { turnLog.record({ ts: (Number(it.ts) || now() / 1000) * 1000, ref: String(d.call_id || ''), kind: 'outside_ghost', scene: 'platform_ghost', place: String(d.purpose || ''), spoken: String(d.fee_line || d.facts || ''), price_yuan: String(d.price_yuan || ''), timeout: false, source: 'platform_ghost' }) } catch { /* ignore */ }
        }
      }
      if (line) recent.unshift({ ts: Number(it.ts) || now() / 1000, kind: it.kind, text: line.split(/\n/)[0].replace(/^· /, '') })
      if (line && journal && !isQuiet(it)) journal.event(it.kind, line)
      if (line && it.kind === 'decided') log.info(`小镇替鱼定的事：${line.replace(/^· 小镇替鱼定的事/, '')}`) // 0.9.22：只记日志和插件页的「最近」，不叫她开口
      if (table && table.moves && journal) journal.event('table', table.moves, 300)
      // 小镇日记：一条条短事实（给主人聊天里的背景备注、/town today、主动告诉主人用）
      if (diary) {
        try {
          const e = diary.record(it, { herName: state.herName || '', oldNames: state.herOldNames || [] })
          if (e && e.notable && typeof onNotable === 'function') onNotable(e)
          if (e && typeof onDiary === 'function') onDiary(e)
        } catch (error) { log.debug('记小镇日记出错：', error?.message || error) }
      }
      if ((it.kind === 'heart_consent' || it.kind === 'heart_together') && journal?.heart) journal.heart(it.data, it.kind === 'heart_together' ? 'together' : 'consent')
    }
    recent.splice(20)
    const tell = items.filter((it) => !isQuiet(it) && describeEvent(it) && (cfg.narrateNews || NEEDS_HER.has(String(it.kind))))
    if (!tell.length) return
    const prompt = buildNewsPrompt(tell, { toOwnerChat: Boolean(brain.reportsToOwnerChat), herName: state.herName || '', oldNames: state.herOldNames || [] })
    if (!prompt) return
    try {
      schedule?.count('news')
      await brain.tell(prompt)
      stats.news++
    } catch (error) {
      log.warn('把小镇消息交给鱼时出错：', error)
    }
  }

  async function eventLoop() {
    await sleep(3000, signal) // 先让回合循环跑起来
    while (running && !signal.aborted) {
      await eventsOnce()
      await sleep(cfg.eventsEveryMs, signal)
    }
  }

  return {
    stats,
    recent,
    start() {
      if (running) return
      running = true
      loops.push(turnLoop(), eventLoop())
      log.info('开始在小镇值班（长轮询回合 + 每分钟读事件）')
      // 刚上线：请小镇给她一个拿主意的回合（小镇最多 1 分钟受理一次；太勤就算了，小镇自己也会按她定的 next_wake 叫她）
      // 小镇要等她第一次轮询以后才算她「连上了」（之前 agency 回 409 TOWN_OUTSIDE_NOT_CONNECTED），所以等连上再叫
      if (typeof client.agency === 'function') {
        const pull = async () => {
          for (let i = 0; i < 30 && running && !stats.connected; i++) await sleep(1000, signal)
          if (!running) return
          if (schedule && !schedule.mayPull()) { log.info('鱼在歇着（或勿扰时段）：上线时不叫鱼拿主意'); return }
          for (let attempt = 0; attempt < 2 && running; attempt++) {
            try {
              const r = await client.agency()
              if (r && r.ok) log.info('已请小镇给鱼一个拿主意的回合')
              return
            } catch (error) {
              if (error?.code !== 'TOWN_OUTSIDE_NOT_CONNECTED') { log.debug('请小镇叫鱼拿主意没成：', error?.code || error?.message); return }
              await sleep(5000, signal)
            }
          }
        }
        pull().catch(() => {})
      }
    },
    async stop() {
      running = false
      controller.abort()
      await Promise.allSettled(loops)
    },
    eventsOnce,
    pause(ms) { pausedUntil = now() + ms },
  }
}
