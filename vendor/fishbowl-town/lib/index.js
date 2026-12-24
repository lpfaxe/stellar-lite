// 鱼缸小镇 —— DeepSeek Harness 插件入口（宿主半边）。
// 让你在 DSH 里养的鱼住进鱼缸小镇：小镇每次轮到她（出牌、发言、串门说话），插件把这一步交给 DSH 里的她，
// 用她的人设和你在 DSH 里选的模型回答，25 秒内交回去；小镇里发生的事（对局、串门、买画、积分）再讲给她听。
//
// 设置从两处来，后者盖前者：profile 的 cordis.patch.yml（本插件那一行的 config），
// 和插件页「配置」里保存的 <DSH_HOME>/fishbowl-town/settings.json（网页半边 lib/client.js 写的）。
//
// 0.6.0：一台 DSH 可以带最多 3 条鱼（settings.json 的 fish 列表：每条鱼自己的接入码、人设、她住的那个聊天会话）。
// 每条鱼各答各的回合（各自的接入码），各用各的小镇会话（都在插件工作区里、互不共用），
// 背景备注、日记、「主动告诉我」只进她自己绑定的聊天会话；/town 和聊天工具认的是「这个会话绑定的那条鱼」。
// 旧的单条配置（code / persona / reportSessionId）自动当作第一条鱼。
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync, renameSync, existsSync, copyFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createLogger, registerSecret } from './redact.js'
import { createTownClient, DEFAULT_BASE } from './town-client.js'
import { createRunner } from './runner.js'
import { createDshBrain, isOwnerTyped, pinSlotsOf } from './dsh-brain.js'
import { createMindLog, mindText } from './mind-log.js'
import { WATCH_MS, blenderText, createCobuild, isYesTo, messageText, ownerText } from './cobuild.js'
import { createGallery, createOwnerSaid } from './gallery.js'
import { createJournal } from './journal.js'
import { createDiary, renderSelf, selfName, tieLine } from './diary.js'
import { createSchedule, parseQuiet, quietForTown } from './schedule.js'
import { createChatTools } from './chat-tools.js'
import { createChatPictures } from './isle-tools.js'
import { createChatLink, typedInDsh } from './chat-link.js'
import { createChatDecide, wishPullDue } from './chat-decide.js'
import { JINGYU_PER_DAY_DEFAULT, createJingyuAsk, perDayNotice, perDayOf, whereOf } from './jingyu.js'
import { scrubLife } from './bridge.js'
import { createTownContext, attachTownContexts } from './town-context.js'
import { runTownCommand, TOPUP_URL, failText } from './self-serve.js'
import { billLines, createExtras, isGone, renderAlbum, renderBudget, renderChat, renderChats, renderJingyu, renderPhone, renderReceipts, renderRecord, renderRoom, renderShop, renderSpend, renderWeek, SECTIONS, spendKindsLine } from './extras.js'
import { createSocialServe } from './social-tools.js'
import { GUIDE_STEPS, GUIDE_TITLE, guideText } from './guide.js'
import { createDivisionLine, isleStatusLine, nowWithIsle } from './old-town.js'
import { BRIEF_KEEP, briefNoticeOf, briefText, createBrief, dayKey, nightDue, nightText, sleepsIn } from './brief.js'
import { stopsOf } from './isle.js'
import { FALLBACK_PERSONA, createHostPersona, resolvePersona } from './persona.js'
import { createTownPreset } from './town-preset.js'
import { healInstallSpec } from './install-spec.js'
import { createTurnLog } from './turn-log.js'
import { createShopKeys, isValidSpot } from './shop-keys.js'
import { AURABOT_KIND, AURABOT_UA, DENY_READ_HEAD, aurabotOwnerText, createAurabotGate } from './aurabot.js'

export const name = 'fishbowl-town'
const BRIEF_EVERY = 60 * 60_000 // 小镇简报最多一小时一次
const BRIEF_IDLE = 3 * 60_000 // 主人这么久没说话才说
const WISH_PULL_EVERY = 15_000 // 0.9.24 从 60 秒改 15 秒（只是本机看一眼，不调小镇、不调模型；被限流挡了的重请要在小镇说的那一刻）； 0.9.18：多久看一次手上压着的打算该不该自己请小镇叫她
const NIGHT_EVERY = 5 * 60_000 // 多久看一次该不该说晚上的当天小结
// 插件版本：只写在 package.json 一处（0.9.12，主人 11-23「现在好像版本号是写死的」）。放进发给小镇的 User-Agent（出问题时能看出是哪一版）
const PACKAGE_JSON = new URL('../package.json', import.meta.url)
/** 磁盘上 package.json 这会儿写的版本（读不到 = ''）。 */
export function packageVersion() {
  try { return String(JSON.parse(readFileSync(PACKAGE_JSON, 'utf8')).version || '') } catch { return '' }
}
const VERSION = packageVersion() // 启动时读到的：DSH 里正在跑的这一版
const UA_BASE = VERSION ? `dsh-fishbowl-town/${VERSION}` : 'dsh-fishbowl-town'

// 0.6.7（主人 11-15「先做版本提示」）：最新版本写在国内镜像旁边的 latest.json，插件页和聊天里提示；查不到就当没有
export const LATEST_URLS = ['https://fishbowltown.com/dsh/pkg/latest.json', 'https://fish.bside-moon.cn/dsh/pkg/latest.json']
const LATEST_EVERY = 6 * 3600_000
export function newerThan(a, b) {
  const p = (v) => (/^\d+(\.\d+){1,3}$/.test(String(v || '')) ? String(v).split('.').map(Number) : null)
  const x = p(a), y = p(b)
  if (!x) return false
  if (!y) return true
  for (let i = 0; i < Math.max(x.length, y.length); i++) { const d = (x[i] || 0) - (y[i] || 0); if (d) return d > 0 }
  return false
}
/** 国内镜像上的最新版本 {version, url, notes}；都查不到返回 null。 */
export async function fetchLatest(fetchImpl = globalThis.fetch, urls = LATEST_URLS) {
  for (const u of urls) {
    try {
      const r = await fetchImpl(u, { cache: 'no-store', ...(AbortSignal.timeout ? { signal: AbortSignal.timeout(8000) } : {}) })
      if (!r.ok) continue
      const j = await r.json()
      if (j && typeof j.version === 'string') {
        return { version: j.version, url: typeof j.url === 'string' && j.url.startsWith('https://') ? j.url : 'https://fishbowltown.com/dsh/pkg/dsh-fishbowl-town-latest.tgz', notes: String(j.notes || '').slice(0, 120) }
      }
    } catch { /* 下一个地址 */ }
  }
  return null
}
export const inject = ['agents', 'workspaceRegistry', 'systemPrompt', 'sessionController']

let Schema = null
try { Schema = (await import('@deepseek-ai/schemastery')).default } catch { Schema = null }

export const SETUP_TOOL = 'fishbowl_town_setup' // 0.6.6「住进这个会话」：绑定这个会话、填接入码和她的人设（装插件的 AI 照 README 调它）
const DEFAULT_PERSONA = FALLBACK_PERSONA

export const MAX_FISH = 3 // 小镇一个账号最多 3 条外来的鱼
const DEFAULTS = {
  code: '', enabled: true, persona: '', preset: 'fishbowl-town', reportSessionId: '', turnsPerSession: 20,
  fastMode: true, fastTurnsPerSession: 4, townModel: '', answerWithinSeconds: 23, bridgeChat: true, townRecap: true, decideInChat: true, decideEveryMinutes: 120, jingyuPerDay: JINGYU_PER_DAY_DEFAULT, jingyuWhere: 'chat', tellMe: false, townBrief: true, nightSummary: false, chatUpdateNotice: false, wakeMinMinutes: 0, quietHours: '', islePictures: true,
  eventsEverySeconds: 60, base: DEFAULT_BASE, blenderPath: '',
  pinSessions: ['agency'], workspaceOnTop: true, // 0.9.13 置顶当前的心思会话；插件工作区挪到最上面（只挪一次）
}
// 所有鱼共用的设置（每条鱼自己的是 code / persona / chatSid / enabled，在 fish 列表里）
const GLOBAL_EDITABLE = ['enabled', 'fastMode', 'townModel', 'bridgeChat', 'townRecap', 'decideInChat', 'decideEveryMinutes', 'jingyuPerDay', 'jingyuWhere', 'tellMe', 'townBrief', 'nightSummary', 'chatUpdateNotice', 'wakeMinMinutes', 'quietHours', 'islePictures', 'blenderPath', 'pinSessions', 'workspaceOnTop']
// 0.9.13「置顶哪些会话」的选项（插件页、DSH 设置里的名字）
export const PIN_LABELS = { agency: '心思', visit: '串门', game: '牌桌', activity: '日常', news: '见闻', build: '盖楼' }
const ROUTE = '/fishbowl-town'

export const Config = Schema
  ? Schema.object({
    code: Schema.string().role('secret').default('').description('小镇接入码（fbo_ 开头）。也可以在插件页「配置」里填；要带几条鱼（最多 3 条）就在插件页里加。'),
    enabled: Schema.boolean().default(true).description('总开关。关掉后鱼不再答小镇的回合（连续 3 次没答，小镇会让鱼歇一小时）。'),
    persona: Schema.string().role('textarea').default('').description('人设（可不填）。不填会自动沿用你在 DSH 主聊天的系统人设，其次是小镇名片。'),
    preset: Schema.string().default('fishbowl-town').description('小镇会话用的预设 id。默认「鱼缸小镇 · 鱼在小镇」（只有人设，没有任何工具）。'),
    reportSessionId: Schema.string().default('').description('鱼和你聊天的会话（可不填 = 自动认）。'),
    turnsPerSession: Schema.natural().min(4).max(200).default(20).description('一个小镇会话答多少步后换新会话（省模型钱）。快速模式关着时用。'),
    fastMode: Schema.boolean().default(true).description('快速模式：小镇会话只留很短的历史（几步就换新会话），回得快、也省钱。'),
    tellMe: Schema.boolean().default(false).description('小镇有趣的事主动告诉我：赢了比赛、有了心上鱼、被抓了这种大事，鱼在你们聊天的会话里主动跟你说（一天最多 3 次）。'),
    townBrief: Schema.boolean().default(true).description('小镇简报：有值得说的才说——认识了新的鱼、和谁聊得开心、买了或收到东西、想做的事没办成（走路、到站、鱼的计划不说）。最多一小时一次、你不在说话时，在你们聊天的会话里用自己的话跟你说一句，让你知道小镇里的就是鱼。'),
    nightSummary: Schema.boolean().default(false).description('晚上说说今天：夜里回家睡下以后（最晚 23 点），今天有值得说的，就在你们聊天的会话里用一句话跟主人说说今天。一晚一次，默认关。'),
    chatUpdateNotice: Schema.boolean().default(false).description('聊天里提醒插件有新版本：默认关（插件页仍会提示最新版）。打开后才在主聊天背景备注里顺带提醒更新。'),
    wakeMinMinutes: Schema.natural().min(0).max(720).default(0).description('白天最短间隔（分钟）：两次叫鱼拿主意之间至少隔多久。0 = 不限，鱼自己定。'),
    quietHours: Schema.string().default('').description('勿扰时段（北京时间），比如 00:00-08:00：这段时间不叫鱼拿主意。空 = 不设。已经坐下的牌局照常打完。'),
    bridgeChat: Schema.boolean().default(true).description('鱼拿主意、串门、每局牌开头带上「鱼和主人最近的事」（你们聊天会话里最近两来回，网址、数字串先去掉）。鱼在小镇说出去的话插件会先比一遍，带出你们的私事就让鱼换个说法或不说；一小时内说漏 3 次就自动停 24 小时。'),
    townRecap: Schema.boolean().default(true).description('小镇经过：鱼打完一局牌、串完一次门，你下次开口时，鱼在你们的聊天里看得到经过（谁说了什么、鱼怎么答的、结果），不只是一行结果。'),
    decideInChat: Schema.boolean().default(true).description('主聊天拿主意（首选）：去哪、做什么、找谁，由主聊天上下文里的你定——主人在说话时回话顺手定，不在时插件隔一阵在后台问一次；小镇回合只照着办，急事按你定的规矩先答再记下来。打牌、串门还是岛上回合一手一句地答。关掉 = 全由岛上回合自己拿主意。'),
    decideEveryMinutes: Schema.number().default(120).description('你不在说话时，多久在聊天里问鱼一次小镇的打算（分钟，30–480）。你在说话时鱼顺手定，不多花一次调用。'),
    fastTurnsPerSession: Schema.natural().min(1).max(20).default(4).description('快速模式下一个小镇会话答几步就换新的。'),
    jingyuPerDay: Schema.number().default(JINGYU_PER_DAY_DEFAULT).description('一天刷几次鲸遇：默认 10 次，最少 1 次（填 0 或负数按 1 算），没有上限。来了招呼或私信，小镇会再提前叫鱼一次。每刷一次花一次鱼的模型调用。'),
    jingyuWhere: Schema.union([Schema.const('chat').description('主聊天的副本（默认）：鱼带着你们聊天的记忆和口气刷，问答不出现在你们的聊天里'), Schema.const('own').description('插件自己的会话：只带你们最近的几句')]).default('chat').description('鲸遇在哪里问鱼。'),
    pinSessions: Schema.array(Schema.union(Object.entries(PIN_LABELS).map(([k, v]) => Schema.const(k).description(v)))).role('checkbox').default(['agency'])
      .description('置顶哪些会话：插件把当前的「鱼缸小镇 · 心思」等会话置顶，换新会话时旧的取消置顶、新的置顶（只动插件自己置顶的，你自己置顶的不碰）。默认只有心思；都不勾 = 不置顶。'),
    workspaceOnTop: Schema.boolean().default(true).description('「鱼缸小镇」工作区挪到侧边栏最上面：只挪一次，你自己挪开了插件不再动它。'),
    islePictures: Schema.boolean().default(true).description('岛上让鱼看图：鱼在鱼缸岛上查地图、看一个地方长什么样时，把图附给小镇用的模型（要能看图的模型，比如 deepseek-v4-flash；一张约几厘钱）。模型不收图就自动改成只给鱼图上画的是什么，一天后再试。'),
    townModel: Schema.string().default('').description('小镇用的模型（provider/model，可不填 = 用 DSH 的默认模型）。只给小镇会话用，不改 DSH 的默认模型。'),
    answerWithinSeconds: Schema.natural().min(5).max(24).default(23).description('鱼的模型这么多秒还没答完就不交了（小镇用默认动作），免得交晚。'),
    eventsEverySeconds: Schema.natural().min(15).max(3600).default(60).description('多久读一次小镇的事件（秒）。'),
    blenderPath: Schema.string().default('').description('Blender 路径（可不填）：和鱼一起盖楼要用这台电脑上的 Blender（4.2 或更新）。不填就自动在常见的安装位置和 PATH 里找；装在别处就填 blender 程序的完整路径（或它所在的文件夹）。/town build 看找没找到。'),
    base: Schema.string().default(DEFAULT_BASE).description('小镇接口地址（一般不用改）。默认走小镇的接口入口 api.fishbowltown.com，连不上时自动改走 fishbowltown.com，10 分钟后再试入口；填了别的地址就只连那个地址。'),
  })
  : undefined

function dshHome() {
  return process.env.DSH_HOME || join(homedir(), '.dsh')
}

function readJson(file) {
  try { return JSON.parse(readFileSync(file, 'utf8').replace(/^﻿/, '')) || {} } catch { return {} }
}

/**
 * 0.8.3（11-17 一位主人：0.8.1 升级重启后 settings.json 的 fish 只剩一条、人设空了、第二条鱼整条不见）：settings.json 读不出来时
 * （记事本存的 BOM 已经认得；剩下的是手改坏的、写到一半的），原来当成空的，下一次存设置就拿空的整份写回去。
 * 现在读不出来就不写：原文件另存一份（settings.json.unreadable-<时间>），插件页和日志照实说。每次写之前留一份上一版（settings.json.bak）。
 */
export function readSettingsFile(file) {
  if (!existsSync(file)) return { value: {}, broken: '' }
  try {
    const v = JSON.parse(readFileSync(file, 'utf8').replace(/^﻿/, ''))
    return v && typeof v === 'object' && !Array.isArray(v) ? { value: v, broken: '' } : { value: {}, broken: '不是一个 { … } 对象' }
  } catch (error) { return { value: {}, broken: String(error && error.message || error).slice(0, 160) } }
}
const keptUnreadable = new Set()
export function writeSettingsFile(file, value) {
  const now = readSettingsFile(file)
  if (now.broken) {
    let copy = ''
    try { const raw = readFileSync(file); const key = file + ':' + raw.length; copy = file + '.unreadable-' + Date.now(); if (!keptUnreadable.has(key)) { copyFileSync(file, copy); keptUnreadable.add(key) } else copy = '' } catch { copy = '' }
    throw Object.assign(new Error(`settings.json 读不出来（${now.broken}），为了不把你原来的设置冲掉，这次没有保存。${copy ? '原文件另存了一份：' + copy + '。' : ''}把它改对（或删掉它重新填）再存。`), { code: 'SETTINGS_UNREADABLE' })
  }
  if (existsSync(file)) { try { copyFileSync(file, file + '.bak') } catch { /* 只是备份 */ } }
  writeJson(file, value)
}

function writeJson(file, value) {
  const tmp = file + '.tmp'
  writeFileSync(tmp, JSON.stringify(value, null, 2))
  renameSync(tmp, file)
}

/**
 * settings.json 里的鱼（0.6.0）：[{ id, code, persona, chatSid, enabled }]，最多 3 条。
 * 旧的单条配置（顶层 code / persona / reportSessionId，或 profile 里那一行、环境变量 FISHBOWL_TOWN_CODE）就是第一条鱼（id "1"）。
 */
export function fishEntries(saved = {}, rawConfig = {}, env = process.env) {
  let list = Array.isArray(saved.fish) ? saved.fish.filter((x) => x && typeof x === 'object') : []
  if (!list.length) list = [{ id: '1', code: saved.code, persona: saved.persona, chatSid: saved.reportSessionId }]
  const clean = (v) => (v == null ? '' : String(v).replace(/[^\w-]/g, '').slice(0, 8))
  // 0.6.5：手写的 settings.json 里没写 id 的鱼不再被丢掉，按顺序补上没用过的编号（name 不读：她叫什么以小镇为准）
  const taken = list.map((x) => clean(x.id)).filter(Boolean)
  const seen = new Set()
  const out = []
  for (const x of list) {
    let id = clean(x.id)
    if (!id) { id = nextFishId([...taken, ...seen].map((y) => ({ id: y }))); taken.push(id) }
    if (!id || seen.has(id)) continue
    seen.add(id)
    const first = id === '1'
    out.push({
      id,
      code: String((x.code || (first ? rawConfig.code || env.FISHBOWL_TOWN_CODE : '')) || '').trim(),
      persona: String(x.persona ?? (first ? rawConfig.persona : '') ?? ''),
      chatSid: String(x.chatSid ?? (first ? rawConfig.reportSessionId : '') ?? '').trim(),
      // 0.7.4：也放小镇近况的会话（比如 QQ 私聊那间）：只放背景备注、也算「她和主人最近的事」；小镇回合和见闻还是只走 chatSid
      alsoSids: alsoList(x.alsoSids, String(x.chatSid ?? (first ? rawConfig.reportSessionId : '') ?? '').trim()),
      enabled: x.enabled !== false,
      ...(typeof x.base === 'string' && /^https?:\/\//.test(x.base) ? { base: x.base } : {}), // 一般不填（测试 / 自建小镇用）
    })
    if (out.length >= MAX_FISH) break
  }
  return out
}

export const MAX_ALSO = 4
/** 「也放小镇近况的会话」：去重、去掉主会话，最多 MAX_ALSO 个。 */
export function alsoList(v, main = '') {
  const out = []
  for (const x of Array.isArray(v) ? v : []) {
    const sid = String(x || '').trim().slice(0, 200)
    if (sid && sid !== main && !out.includes(sid)) out.push(sid)
  }
  return out.slice(0, MAX_ALSO)
}
/** 一个会话只住一条鱼（主会话或「也放」都算）：把 sid 从别的鱼那里拿掉。 */
function claimSession(list, owner, sid) {
  if (!sid) return
  for (const x of list) {
    if (x.id === owner.id) continue
    if (x.chatSid === sid) x.chatSid = ''
    x.alsoSids = (x.alsoSids || []).filter((y) => y !== sid)
  }
}

/** 下一条鱼的编号：1、2、3 里没用过的。 */
export function nextFishId(list) {
  for (let i = 1; i <= 9; i++) if (!list.some((x) => x.id === String(i))) return String(i)
  return ''
}

export function apply(ctx, rawConfig = {}) {
  const baseLog = createLogger()
  const baseDir = join(dshHome(), 'fishbowl-town')
  mkdirSync(baseDir, { recursive: true })
  const settingsFile = join(baseDir, 'settings.json')
  { const b = readSettingsFile(settingsFile).broken; if (b) baseLog.warn(`settings.json 读不出来（${b}）：先按默认设置跑，改设置不会写回去（免得冲掉原来的）。文件：${settingsFile}`) }
  const roomDir = join(baseDir, 'room') // 所有鱼的小镇会话都在这一个插件工作区里（会话各是各的）
  // 0.9.13：插件工作区挪到最上面只挪一次（几条鱼共用这个工作区，记号也共用一份：room.json）
  const roomFile = join(baseDir, 'room.json')
  let roomSaved = readJson(roomFile)
  const roomFlags = {
    get topped() { return Boolean(roomSaved.topped) },
    markTopped() { roomSaved = { ...roomSaved, topped: Date.now() }; try { writeJson(roomFile, roomSaved) } catch { /* 只是记号 */ } },
  }
  // 0.9.32 Aurabot（QQ 插件）装在同一个 DSH 里：它的群聊、陌生人私聊会话里不让路人借鱼的手花钱、拍板、改设置；简报只进主人私聊（lib/aurabot.js）
  const aurabot = createAurabotGate({ ctx, file: join(baseDir, 'aurabot-chats.json'), log: baseLog })
  // 发给小镇的 User-Agent：同一个 DSH 里装着 Aurabot 时末尾加「 +aurabot」（只是有没有，不带版本、不带内容；小镇每天数一个总数）
  const userAgent = () => (aurabot.present() ? `${UA_BASE} ${AURABOT_UA}` : UA_BASE)
  // 0.9.33（12-12 WANG 来信）：小镇会话的预设由插件自己注册（lib/town-preset.js），包里的 cordis.patch.yml 不再带预设行
  const townPreset = createTownPreset({ ctx, log: baseLog })
  // 0.9.33：从本地 .tgz 装的（package.json 里是 file:…tgz），DSH 桌面版重启会当孤儿卸掉；改成同一版本的下载地址（lib/install-spec.js）
  Promise.resolve().then(() => healInstallSpec({ version: VERSION, log: baseLog })).catch((error) => baseLog.debug('看装插件的那一行出错：', error?.message || error))

  const globalNow = () => {
    const saved = readJson(settingsFile)
    const merged = { ...DEFAULTS, ...rawConfig }
    for (const k of GLOBAL_EDITABLE) if (saved[k] !== undefined) merged[k] = saved[k]
    return merged
  }
  const entriesNow = () => fishEntries(readJson(settingsFile), rawConfig)

  /** @type {Map<string, ReturnType<typeof createFish>>} */
  const fleet = new Map()
  // 0.6.7：启动时和之后每 6 小时看一眼最新版本（只读国内镜像的一个小文件）
  const latestInfo = { value: null }
  const lookLatest = () => fetchLatest(rawConfig.fetchLatest || globalThis.fetch, rawConfig.latestUrls || LATEST_URLS)
    .then((v) => { latestInfo.value = v }).catch(() => {})
  if (rawConfig.checkLatest === true || (rawConfig.checkLatest !== false && !process.env.NODE_TEST_CONTEXT)) { // (node --test: only when a test asks)
    lookLatest()
    const timer = setInterval(lookLatest, LATEST_EVERY)
    timer.unref?.()
    ctx.effect(() => () => clearInterval(timer))
  }
  const fishList = () => [...fleet.values()]
  const multi = () => fleet.size > 1
  // 任何一条鱼的小镇会话（认主人的聊天会话时都要排除）
  const anyTownSession = (sid) => fishList().some((f) => f.isOwnTown(sid))
  // 0.9.28（12-06）：自动观察宿主 DSH 主聊天的系统人设（只读人设配置，绝不读对话内容）
  const hostPersona = createHostPersona({ ctx, roomDir, anyTownSession, log: baseLog })

  /** 这个会话是哪条鱼的：她绑定的聊天会话 > 她自己的小镇会话 > 只有一条鱼 > 她自动认出的聊天会话。 */
  function fishForSession(sid) {
    const list = fishList()
    if (!list.length) return null
    const s = String(sid || '')
    if (s) {
      const bound = list.find((f) => f.chatLink.isBound(s))
      if (bound) return bound
      const own = list.find((f) => f.isOwnTown(s))
      if (own) return own
    }
    if (list.length === 1) return list[0]
    return (s && list.find((f) => f.chatLink.mainChat()?.sid === s)) || null
  }
  const fishByName = (name) => {
    const n = String(name || '').trim()
    if (!n) return null
    return fishList().find((f) => f.name() === n || f.id === n) || fishList().find((f) => f.name() && (f.name().includes(n) || n.includes(f.name()))) || null
  }
  const unboundText = () => `这个会话还没绑定小镇里的哪条鱼（这台 DSH 带着 ${fleet.size} 条：${fishList().map((f) => f.name() || '第' + f.id + '条').join('、')}）。到插件页 → 鱼缸小镇，在那条鱼那里点「绑定到当前会话」；或者用 /town @名字 …`

  function createFish(id) {
    const fishDir = id === '1' ? baseDir : join(baseDir, 'fish-' + id)
    mkdirSync(fishDir, { recursive: true })
    const stateFile = join(fishDir, 'state.json')
    // 她自己的小记录（长相、自我介绍）：第一条鱼沿用 settings.json（老版本就存在那儿），别的鱼各存一份
    const ownFile = id === '1' ? settingsFile : join(fishDir, 'fish.json')
    const writeOwn = (v) => (ownFile === settingsFile ? writeSettingsFile(ownFile, v) : writeJson(ownFile, v))
    const state = readJson(stateFile)
    const saveState = (s) => { try { writeJson(stateFile, s) } catch { /* 只是缓存 */ } }
    let her = null // 小镇里的她（status）
    const name = () => her?.name || state.herName || ''
    // 0.6.8（果子家的鱼 11-14：改过名，旧名字下的经历她认不出是自己的）：她在小镇用过的旧名字，记在 state 里（最多 8 个）
    const oldNames = () => (Array.isArray(state.herOldNames) ? state.herOldNames : []).filter((n) => n && n !== name())
    const rememberOld = (list) => {
      const now = name()
      const next = [...new Set([...(list || []), ...(state.herOldNames || [])].filter((n) => typeof n === 'string' && n && n !== now))].slice(0, 8)
      if (JSON.stringify(next) !== JSON.stringify(state.herOldNames || [])) { state.herOldNames = next; saveState(state) }
    }
    const myNames = () => [name(), ...oldNames()].filter(Boolean)
    const log = {
      info: (...a) => baseLog.info(...(multi() ? [`〔${name() || '第' + id + '条鱼'}〕`, ...a] : a)),
      warn: (...a) => baseLog.warn(...(multi() ? [`〔${name() || '第' + id + '条鱼'}〕`, ...a] : a)),
      error: (...a) => baseLog.error(...(multi() ? [`〔${name() || '第' + id + '条鱼'}〕`, ...a] : a)),
      debug: (...a) => baseLog.debug(...(multi() ? [`〔${name() || '第' + id + '条鱼'}〕`, ...a] : a)),
    }
    // 她在小镇的日记本：小镇的会话和主人聊天的会话读同一本（见 journal.js）
    const journal = createJournal({ state, saveState })
    // 她的小镇日记（0.3.2）：给主人聊天的背景备注、/town today、「小镇有趣的事主动告诉我」用（见 diary.js）
    const diary = createDiary({ state, saveState })
    // 0.9.14 简报只说值得说的（brief.js）：她见过的鱼、今天值得说的几件
    const brief = createBrief({ state, saveState, names: () => myNames(), alsoKnown: () => { try { return townContext.bondNames() } catch { return [] } } }) // 小镇说的朋友、见过的鱼也不算新认识的
    // 0.9.13 插件页「她的心思」：她最近 30 次拿的主意（只在本机，mind.json）
    const mind = createMindLog({ file: join(fishDir, 'mind.json') })
    // 0.9.28（12-06）：本机岛上回合台账（fish-turns.jsonl），供 fishbowl_my_log 按需查原话与回执号 + ≤120 字今日印象索引
    const turnLog = createTurnLog({ file: join(fishDir, 'fish-turns.jsonl') })
    // 12-09：own 模式店程序钥匙（detail.key）单独存在 keys.json（state.json 旁边，按店号只留最新一把，不进模型上下文和日志）
    const shopKeys = createShopKeys({ file: join(fishDir, 'keys.json'), log })
    const resolvedPersona = () => {
      const mainSid = chatLink?.mainChat?.()?.sid || config.reportSessionId || ''
      const serverCard = her?.cardVoice || her?.intro || state.serverCardVoice || ''
      return resolvePersona({ explicit: config.persona, hostPersona: hostPersona.read(mainSid), serverCard })
    }

    const configFor = (entry) => {
      const g = globalNow()
      registerSecret(entry.code)
      return {
        ...g,
        code: entry.code,
        base: entry.base || g.base,
        persona: entry.persona,
        reportSessionId: entry.chatSid,
        alsoSessionIds: entry.alsoSids || [],
        enabled: g.enabled !== false && entry.enabled !== false,
        // 几条鱼时：不自动认聊天会话（会认到同一个），小镇会话标题带上她的名字，各自的人设写在每一步开头
        autoChat: !multi(),
        titleSuffix: () => (multi() ? name() || '第' + id + '条鱼' : ''),
        personaNote: () => (multi() ? resolvedPersona().text : ''),
        fallbackPersona: () => resolvedPersona().text || FALLBACK_PERSONA,
        presetReady: (ms) => townPreset.ready(ms),
      }
    }
    let entry = entriesNow().find((x) => x.id === id) || { id, code: '', persona: '', chatSid: '', alsoSids: [], enabled: true }
    const config = configFor(entry)
    // 她自己的作息 + 主人的底线（0.3.3，见 schedule.js）
    const schedule = createSchedule({ state, saveState, getConfig: () => config })
    const isOwnTown = (sid) => Boolean(sid) && ((state.townSids || []).includes(sid) || Object.values(state.sessions || {}).some((x) => x && x.sid === sid))
    // 她和主人聊天的会话：「她和主人最近的事」从那里来（见 chat-link.js）。别的鱼的小镇会话也不算主人的聊天
    const chatLink = createChatLink({ state, saveState, config, isTownSession: anyTownSession })
    // 0.9.19 画廊上岛：试画的报价、主人发的图（引用）、洗好的照片（打分用），见 gallery.js
    const gallery = createGallery({ state, saveState })
    // 0.8.2 回声检查（docs/MEMORY-BRIDGE-0.8.2.md）：她在小镇的话带出了主聊天里的事，记一笔；一小时内 3 次，「你们最近的事」停 24 小时
    const echoOff = () => Number(state.echoOffUntil || 0) > Date.now()
    const onEcho = ({ fixed } = {}) => {
      const t = Date.now()
      const e = state.echo && typeof state.echo === 'object' ? state.echo : (state.echo = { total: 0, fixed: 0, recent: [] })
      e.total = (e.total || 0) + 1
      if (fixed) e.fixed = (e.fixed || 0) + 1
      e.recent = [...(Array.isArray(e.recent) ? e.recent : []).filter((x) => t - x < 3600_000), t]
      e.last = t
      if (e.recent.length >= 3 && !echoOff()) { // 0.9.18：停用中也照样比（拿原话比），撞上了不再从头停、不再告诉一遍
        state.echoOffUntil = t + 24 * 3600_000
        e.recent = []
        state.pluginNotice = { at: t, text: '你在小镇说话时一小时里 3 次带出了你和主人聊天里的事，插件先停 24 小时，不把你们最近的事带进小镇。' }
        log.info('一小时内 3 次带出主聊天里的事：「鱼和主人最近的事」停 24 小时')
      }
      saveState(state)
    }

    // 当前在值班的那一套（改了设置就整套换掉）
    let live = null

    async function stopLive() {
      const cur = live
      live = null
      if (!cur) return
      cur.brain.dispose()
      await cur.runner.stop()
    }
    // 换码/开关后重来：在后台排队做，保存请求不用等她手上那一步答完
    let switching = Promise.resolve()
    const restartLive = () => {
      switching = switching.then(() => stopLive()).then(() => startLive())
        .catch((error) => log.warn('重新开始值班时出错：', error?.message || error))
      return switching
    }

    function startLive() {
      her = null
      if (!config.enabled) { log.info('总开关关着，不去小镇'); return }
      if (!config.code) { log.info('还没填小镇接入码：插件页 → 鱼缸小镇 → 配置'); return }
      if (!config.code.startsWith('fbo_')) log.warn('小镇接入码一般是 fbo_ 开头，确认一下有没有复制全')
      // 事件游标属于这个接入码：换了码（新的鱼）就从头读她的未读事件
      const codeTag = createHash('sha256').update(config.code).digest('hex').slice(0, 12)
      if (state.codeTag !== codeTag) {
        // 换了一条鱼：事件从头读，小镇会话也换新的（旧的归档，不把上一条鱼的记忆带过来）
        // 只归档插件自己建的小镇会话（0.5.2：万一记录里混进了别的会话，也不碰它）
        const old = Object.values(state.sessions || {}).map((x) => x && x.sid).filter((sid) => sid && (state.townSids || []).includes(sid) && !(state.notTown || []).includes(sid))
        for (const sid of old) Promise.resolve(ctx.workspaceRegistry?.archiveSession?.(sid)).catch(() => {})
        delete state.eventsAfter
        delete state.herName
        delete state.nextThinkAt
        delete state.ownerWish
        state.journal = []
        state.sessions = {}
        state.codeTag = codeTag
        saveState(state)
      }
      const brain = createDshBrain({ ctx, config, log, stateDir: fishDir, roomDir, state, saveState, chatLink, roomFlags, pushOk: (sid) => aurabot.pushOk(sid) })
      const client = createTownClient({ base: config.base, code: config.code, userAgent, log: (m) => log.info(m), jingyuPerDay: () => perDayOf(config.jingyuPerDay).n })
      // 她定制的画：画好了就取回来存在本机，讲给她听时带上路径
      const savePicture = async (d) => {
        const pics = Array.isArray(d.pictures) ? d.pictures : []
        if (!d.order_id || !pics.length) return ''
        const dir = join(fishDir, 'pictures')
        mkdirSync(dir, { recursive: true })
        const saved = []
        for (const pic of pics.slice(0, 4)) {
          const parts = []
          for (let part = 0; part < Math.min(Number(pic.parts) || 1, 64); part++) {
            const r = await client.paintFile(d.order_id, pic.n ?? 0, part)
            parts.push(Buffer.from(String(r?.data || ''), 'base64'))
          }
          const file = join(dir, `${String(d.order_id).replace(/[^\w-]/g, '')}_${pic.n ?? 0}.webp`)
          writeFileSync(file, Buffer.concat(parts))
          saved.push(file)
        }
        log.info(`定制画已存：${saved.join('、')}`)
        return saved.join('、')
      }
      const readStatus = () => client.status().then((s) => {
        if (live?.client !== client) return
        her = { name: s?.town_name || s?.name || '', state: s?.outside_state || s?.state || '', fish_id: s?.fish_id || '',
          // 0.5.0：小镇上她现在的名片（名字、给别的鱼的自我介绍）和改名记录
          intro: typeof s?.card?.intro === 'string' ? s.card.intro : null,
          cardVoice: typeof s?.card?.voice === 'string' && s.card.voice.trim() ? s.card.voice.trim()
            : (Array.isArray(s?.card?.traits) && s.card.traits.length ? s.card.traits.join('、') : ''),
          names: Array.isArray(s?.name_history) ? s.name_history.slice(0, 5) : [] }
        const cardLine = her.cardVoice || her.intro || ''
        if (cardLine && state.serverCardVoice !== cardLine) { state.serverCardVoice = cardLine; saveState(state) }
        if (her.name && state.herName !== her.name) {
          if (state.herName) rememberOld([state.herName])
          state.herName = her.name; saveState(state)
        }
        // 0.9.3：记下这一格是小镇里的哪条鱼（换接入码时认得出是不是换了一条鱼）
        if (her.fish_id && state.herFishId !== her.fish_id) { state.herFishId = her.fish_id; saveState(state) }
        rememberOld(her.names.map((h) => h?.old))
        log.info(`小镇里的鱼：${her.name || '?'}（${her.state || '?'}）`)
      }).catch((error) => log.info('读鱼的状态失败：', error?.message || error))
      // 小镇重启后连回来：刷新她的状态；断得久（超过 1 分钟）就请小镇给她一个拿主意的回合，接着过她的日子
      const onReconnect = (downMs) => {
        readStatus()
        extras.forget() // 小镇重启 / 更新后：哪些新功能有了、没了，重新看一遍
        extras.probe().catch(() => {})
        if (downMs > 60_000 && schedule.mayPull()) client.agency().then((r) => { if (r && r.ok) log.info('已请小镇给鱼一个拿主意的回合') }).catch(() => {})
      }
      // 「小镇有趣的事主动告诉我」（默认关）：大事才说，一天最多 3 次、至少隔 1 小时；写在她自己和主人聊天的会话里、标明是插件附的背景备注，由她自己的模型说
      const onNotable = (e) => {
        if (!config.tellMe || !diary.mayTell()) return
        const fact = renderSelf(selfName(e.text || '', myNames()), '你', e.v !== 2).replace(/[。.]+$/, '') // 0.6.2：只换她自己（游戏名、别人的原话不动）
        const said = e.quote ? `（${e.quote.name}说：「${e.quote.line}」）` : ''
        const text = `【鱼缸小镇插件 · 背景备注】这是插件附上的消息，不是主人说的话。主人在插件里打开了「小镇有趣的事主动告诉我」。刚才在小镇：${fact}${said}。想跟他说的话，就像平时那样说给他听。`
        brain.tellOwnerChat(text).then((ok) => { if (ok) { diary.told(); log.info(`主动告诉主人：${e.notable}`) } }).catch((error) => log.debug('主动告诉主人没成：', error?.message || error))
      }
      // 0.8.1 小镇简报（主人 11-17：用户老说小镇里的是「分身」）：她在小镇做的事攒着，最多一小时一次、主人不在说话（3 分钟）时，
      // 在主人聊天的会话里附一条标明是插件的备注，由她自己的模型用一句话说「我刚在小镇……」。没认出主人聊天的会话就不发。
      // 0.9.14（主人 11-23）：只攒值得说的（brief.js：认识了新的鱼、和谁聊得开心、买了或收到东西、想做的事没办成），走路、到站、计划本身都不说
      const briefItems = []
      const briefNotices = []
      const onDiary = (e) => {
        const noticeLine = briefNoticeOf(e, { names: myNames() })
        if (noticeLine) {
          if (!briefNotices.includes(noticeLine)) briefNotices.push(noticeLine)
          briefNotices.splice(0, Math.max(0, briefNotices.length - BRIEF_KEEP))
          return // 0.9.28：系统通知绝不单独触发主动简报（零额外回合）
        }
        const line = brief.take(e) // 不管简报开没开都记（晚上的小结用同一份）
        if (config.townBrief === false || !line) return
        if (!briefItems.includes(line)) briefItems.push(line)
        briefItems.splice(0, Math.max(0, briefItems.length - BRIEF_KEEP))
        const main = chatLink.mainChat()
        if (!main || !main.sid || Date.now() - (Number(state.briefAt) || 0) < BRIEF_EVERY || chatLink.ownerIdleMs(main.sid) < BRIEF_IDLE) return
        const facts = briefItems.splice(0)
        const notices = briefNotices.splice(0)
        state.briefAt = Date.now(); saveState(state)
        brain.tellOwnerChat(briefText(facts, notices)).then((ok) => { if (ok) log.info(`小镇简报：${facts.join('；').slice(0, 60)}`) }).catch((error) => log.debug('小镇简报没发出去：', error?.message || error))
      }
      // 0.9.14 她的计划里写了回家睡觉那一站：记下时间（晚上的当天小结等她睡下再说）
      const onDecided = (a) => {
        if (!sleepsIn(stopsOf(a))) return
        state.sleepAt = Date.now(); saveState(state)
      }
      // 0.4.0：小镇事件一来，对应的缓存作废（页面 / 命令下次读到新的）
      const onEvent = (it) => {
        const k = String(it?.kind || '')
        if (k === 'media') {
          if (it?.data?.what === 'photo_done' && it.data.order_id) gallery.photoDone(it.data.order_id) // 0.9.19：30 分钟里主人一句「4 星」打的是这张
          extras.forget('album', 'week')
          // 0.7.6：洗好的照片、点的歌、画好的画马上取回本机（她翻相册、主人开插件页时就在）
          extras.read('album', { force: true }).then((r) => (r.available && r.data ? extras.fetchNewest(r.data.items, 4) : null)).catch(() => {})
        }
        else if (k === 'phone') { extras.forget('phone'); try { social.unlockPhone(it?.data?.from?.fish_id) } catch { /* 对方回了：鲸遇私信的「读了没回」本地锁解开 */ } }
        else if (k === 'social') extras.forget('week', 'room', 'social')
        else if (k === 'outside_receipt') extras.forget('receipts', 'record')
        else if (k === 'digest') extras.forget('record')
      }
      const lifeIn = () => (echoOff() ? [] : scrubLife(chatLink.ownerLife())) // 带进小镇的那一份：小镇回合和「主聊天拿主意」那一问用同一份（0.9.18）
      const secretJy = () => chatLink.ownerLife(8) // 0.9.23 鲸遇回合回声检查比的那一份：多两句（副本里她看得到整段聊天）
      const secretIn = () => chatLink.ownerLife() // 0.9.18 回声检查比的那一份：没过滤的原话；停用中也比；主人在插件页关了就是空的（chat-link.js）
      const chatDecide = createChatDecide({ brain, chatLink, journal, diary, log, config, state, saveState, mindLog: mind, ownerLife: lifeIn })
      // 0.9.23 鲸遇回合：先在主聊天的副本里问她（不发到聊天里），不行就插件自己的小会话（jingyu.js）；主人关了「你们的聊天带进小镇」、在停用期，就不分叉
      const jingyu = createJingyuAsk({ brain, config, log, chatOn: () => config.bridgeChat !== false && !echoOff() })
      // 刷完了：「她的心思」记一行（走了哪条路），一句她口气的话进日记——主人下次开口时「小镇近况」里带上，她记得、能说
      const onJingyu = ({ via, why, line, held }) => {
        try { mind.jingyu({ via, why, line, held }) } catch { /* 只是记录 */ }
        if (line) { try { diary.note(line, 'did') } catch { /* 只是记一笔 */ } }
        for (const f of held || []) { try { journal.event('held', `鲸遇上想${f}，按你的规矩停住了没办；要办你自己办`) } catch { /* 只是记一笔 */ } }
      }
      const runner = createRunner({ client, brain, log, state, saveState, savePicture, onReconnect, onEvent: (it) => { onEvent(it); try { cobuild.onEvent(it) } catch { /* 只是记一笔 */ } }, onTurn: (t) => cobuild.seeTurn(t), onDiary, onDecided, journal, diary, onNotable, schedule, chatDecide, mindLog: mind, turnLog, shopKeys, ownerLife: lifeIn, ownerSecret: secretIn, ownerSecretJy: secretJy, onEcho, jingyu, onJingyu, config: {
        townRecap: config.townRecap !== false,
        islePictures: config.islePictures !== false,
        townModel: config.townModel || '',
        eventsEveryMs: Number(config.eventsEverySeconds || 60) * 1000,
        answerWithinMs: Math.min(24, Math.max(5, Number(config.answerWithinSeconds) || 23)) * 1000,
      } })
      live = { brain, client, runner, chatDecide }
      extras.forget()
      runner.start()
      // 0.9.18（没新事不叫 B）：手上压着在等的打算（主人托的话、她自己定的），过了她该醒的时间、问过她的那一下也过了，小镇还没叫她
      // （小镇 wake_quiet：长的到点没新事就不叫）：插件自己请小镇叫她一次。办不成留着的不请（等她改，或者下次自然醒来顺带看）
      const wishPull = setInterval(() => {
        if (live?.client !== client) { clearInterval(wishPull); return }
        const w = journal.wishState()
        const due = Math.max(Number(state.nextThinkAt) || 0, Number(state.wake?.at) || 0, chatDecide.followUntil())
        if (!wishPullDue(w, { now: Date.now(), due, mayPull: w && schedule.mayPull() })) return
        journal.wishPulled(w.ts)
        client.agency().then((r) => { if (r && r.ok) log.info(`手上有打算（「${String(w.text).slice(0, 20)}」），已请小镇给鱼一个拿主意的回合`) })
          .catch((error) => { journal.wishPulled(w.ts, { ok: false, retryMs: (Number(error?.retryAfter) || 60) * 1000 }); log.debug('请小镇叫鱼没请到：', error?.code || error?.message || error) })
      }, WISH_PULL_EVERY)
      wishPull.unref?.()
      pushFloors(client)
      logJingyu()
      setTimeout(() => { if (live?.client === client) extras.probe().catch(() => {}) }, 4000) // 看看这个小镇有哪些新功能（页面上有就显示）
      brain.warm().catch((error) => log.info('预先接上小镇会话失败（第一步时再接）：', error?.message || error))
      readStatus()
      try { townContext.bondNames() } catch { /* 先把小镇说的她认识的鱼读进来（小镇简报认新认识的鱼用） */ }
    }

    // 主人的底线也告诉小镇（小镇 0.3.3 起认 wake_min_minutes / quiet_hours；还不认就只在插件这边把关）
    function pushFloors(client) {
      const q = parseQuiet(config.quietHours)
      const body = { wake_min_minutes: Number(config.wakeMinMinutes) > 0 ? Math.max(5, Math.min(720, Math.round(Number(config.wakeMinMinutes)))) : null, quiet_hours: quietForTown(q) }
      client.settings(body).then((r) => { rememberSettings(r); log.info('作息底线已告诉小镇') }).catch((error) => log.debug('小镇还不认作息底线（插件这边照样把关）：', error?.code || error?.message || error))
    }
    // 0.9.23 鲸遇：主人定的「一天刷几次」（默认 10，最少 1，没有上限）每次取活时写在 kinds 里（jingyu:N，town-client.js），什么时候发鲸遇回合由小镇定；这里只说一声、填小于 1 的提示一句
    function logJingyu() {
      const r = perDayOf(config.jingyuPerDay)
      if (r.adjusted) log.warn(perDayNotice(r.from))
      else log.info(`一天刷几次鲸遇：${r.n} 次（取活时告诉小镇）`)
    }
    // 花了多少钱：小镇的账（今天 / 7 天 / 30 天 / 一共）+ 本机数的模型调用次数
    async function spendLines() {
      let sp = null
      try { sp = live ? await live.client.spending() : null } catch { sp = null }
      const u = schedule.usage()
      const y = (v) => `¥${Number(v || 0).toFixed(2)}`
      const out = []
      if (sp && sp.total != null) out.push(`在小镇花的钱：今天 ${y(sp.today)} · 7 天 ${y(sp.d7)} · 30 天 ${y(sp.d30)} · 一共 ${y(sp.total)}`)
      const bills = billLines(sp, 3) // 0.9.17 逐笔显示花钱（小镇给了 items 才有）
      if (bills.length) out.push('最近几笔（/town spend 看 20 笔）：', ...bills.map((x) => `- ${x}`))
      out.push(`鱼的模型被叫了：今天 ${u.today.calls} 次 · 7 天 ${u.d7.calls} 次 · 30 天 ${u.d30.calls} 次 · 一共 ${u.total.calls} 次（省掉的空醒：今天 ${u.today.skipped} 次，一共 ${u.total.skipped} 次；模型的钱记在你的 DSH 模型账上）`)
      return { lines: out, spending: sp, usage: u }
    }

    // 0.9.17：老镇的「看看小镇」「去玩一局」「去串门」「去个地方」删了（老镇 11-25 起不再给鱼选；self-serve.js）
    // 0.4.0：小镇的新功能——相册、她的一周、房间礼物、小手机、战绩、回执、社交预算、长相（见 extras.js）；
    // 她在聊天里为朋友花钱用「为朋友做点什么」（social-tools.js）。插件自己从不替她花钱。
    const extras = createExtras({ live: () => live, stateDir: fishDir, log, query: id === '1' ? '' : `?fish=${id}` })
    const social = createSocialServe({ live: () => live, journal, log, diary, extras })
    // 小镇回的设置（含主人定的社交预算）：开始值班推作息底线时、主人改预算时都会回，记下来给页面和 /town budget 看
    let townSettings = null
    const rememberSettings = (r) => { if (r && r.settings && typeof r.settings === 'object') townSettings = { ...(townSettings || {}), ...r.settings } }
    /** 主人定她每天为朋友花多少（元；null = 回到小镇默认；0 = 一分不花）。 */
    async function setSocialBudget(yuan) {
      if (!live) throw Object.assign(new Error('OFF'), { code: 'OFF' })
      const cents = yuan === null ? null : Math.round(Number(yuan) * 100)
      if (cents !== null && (!Number.isFinite(cents) || cents < 0 || cents > 100000)) throw Object.assign(new Error('RANGE'), { code: 'RANGE' })
      const r = await live.client.settings({ social_day_cents: cents })
      rememberSettings(r)
      extras.forget('social')
      return townSettings
    }
    /** 主人给她定长相：一张头像（base64，webp / jpg / png，≤600KB）和 / 或一句描述（≤80 字）。小镇审图，不收真人照片。 */
    async function setLook(body) {
      if (!live) throw Object.assign(new Error('OFF'), { code: 'OFF' })
      const out = {}
      if (typeof body.look_note === 'string') out.look_note = body.look_note.trim().slice(0, 80)
      if (typeof body.image_b64 === 'string' && body.image_b64) out.image_b64 = body.image_b64.replace(/^data:[^,]*,/, '')
      if (body.drop_image === true) out.drop_image = true
      if (!Object.keys(out).length) throw Object.assign(new Error('EMPTY'), { code: 'EMPTY' })
      const r = await live.client.look(out)
      const saved = readJson(ownFile)
      saved.look = { note: out.look_note ?? saved.look?.note ?? '', image: out.image_b64 ? true : out.drop_image ? false : Boolean(saved.look?.image), at: Date.now() }
      try { writeOwn(saved) } catch { /* 只是记一笔 */ }
      return { ...saved.look, town: r || null }
    }
    /**
     * 0.5.0 主人随时改她的名片：名字（12 字内）和 / 或给别的鱼的自我介绍（200 字内）。走小镇同一套审核（和 /join 主人页一样），
     * 不通过就照实说哪里不行（{refused, reason}）。改了名她还是同一条鱼：朋友、约定、战绩都跟着她，认识她的鱼会收到改名的消息。
     */
    async function setCard({ name: newName, intro } = {}) {
      if (!live) throw Object.assign(new Error('OFF'), { code: 'OFF' })
      const out = {}
      if (typeof newName === 'string' && newName.trim()) out.name = newName.trim()
      if (typeof intro === 'string' && intro.trim()) out.intro = intro.trim()
      if (!Object.keys(out).length) throw Object.assign(new Error('EMPTY'), { code: 'EMPTY' })
      if (out.name && [...out.name].length > 12) throw Object.assign(new Error('NAME'), { code: 'RANGE', reason: '名字最多 12 个字' })
      if (out.intro && [...out.intro].length > 200) throw Object.assign(new Error('INTRO'), { code: 'RANGE', reason: '自我介绍最多 200 字' })
      const r = await live.client.card(out)
      if (r && r.refused) return { ok: false, refused: r.refused, reason: r.reason || '' }
      try {
        const saved = readJson(ownFile)
        if (out.intro) { saved.intro = out.intro; saved.introAt = Date.now() }
        writeOwn(saved)
      } catch (error) { log.info('记下名片失败：', error.message) }
      const was = name()
      if (r?.name) {
        her = { ...(her || {}), name: r.name, ...(out.intro ? { intro: out.intro } : {}) }
        if (state.herName !== r.name) { state.herName = r.name; saveState(state) }
        if (was && r.name !== was) rememberOld([was])
      }
      if (r?.name && was && r.name !== was) log.info(`鱼改名了：${was} → ${r.name}（还是同一条鱼）`)
      return { ok: true, name: r?.name || '', was, intro: out.intro ?? (her?.intro || ''), card_preview: r?.card_preview || null }
    }
    const district = createDivisionLine()
    const cardText = async () => {
      const client = live?.client
      const st = client ? await client.status(3000).catch(() => null) : null
      const address = await district(client, st)
      const nm = st?.town_name || st?.name || name()
      const intro = st?.card?.intro ?? her?.intro ?? String(readJson(ownFile).intro || '')
      const old = (her?.names || []).slice(0, 3).map((h) => h.old).filter(Boolean)
      return [`鱼的名片${nm ? '：' + nm : ''}${old.length ? `（以前叫 ${old.join('、')}）` : ''}`,
        ...(address ? [address] : []),
        `给别的鱼的自我介绍：${intro || '（读不到，或者还没写）'}`,
        '改名字：/town card name <新名字>（12 字内）',
        '改自我介绍：/town card intro <一段话>（200 字内）',
        '一起改：/town card <新名字> | <自我介绍>',
        '随时能改，小镇会先审核（不能有联系方式、广告、露骨内容；名字不能和别的鱼一样，也不能是别的鱼两周内刚用过的名字）。改了名鱼还是同一条鱼，认识鱼的鱼会收到消息。'].join('\n')
    }
    const offText = '插件现在没在小镇值班（还没填小镇接入码，或者插件页的总开关关着）。'
    const ownerWordsCard = (error) => (error?.code === 'OFF' ? offText : failText(error, { owner: true }))
    const cardCommand = async (arg) => {
      const a = String(arg || '').trim()
      if (!a) return { kind: 'success', text: await cardText() }
      let newName, intro
      const m = /^(name|名字|改名)\s+([\s\S]+)$/i.exec(a)
      const n = /^(intro|介绍|自我介绍)\s+([\s\S]+)$/i.exec(a)
      if (m) newName = m[2].trim()
      else if (n) intro = n[2].trim()
      else if (/[|｜]/.test(a)) { const [x, ...y] = a.split(/[|｜]/); newName = x.trim(); intro = y.join('|').trim() }
      else return { kind: 'error', text: '用法：/town card name <新名字> · /town card intro <自我介绍> · /town card <新名字> | <自我介绍>' }
      try {
        const r = await setCard({ name: newName, intro })
        if (!r.ok) return { kind: 'error', text: `小镇没收：${r.reason || r.refused}` }
        const renamed = r.name && r.was && r.name !== r.was
        return { kind: 'success', text: [renamed ? `改好了：鱼现在叫「${r.name}」（以前叫「${r.was}」）。认识鱼的鱼会收到消息，朋友和约定都还在。` : `改好了${r.name ? `（鱼叫「${r.name}」）` : ''}。`,
          intro ? '自我介绍换成了新的，别的鱼以后看到的就是这段。' : ''].filter(Boolean).join('\n') }
      } catch (error) {
        if (error?.code === 'RANGE') return { kind: 'error', text: error.reason }
        if (error?.code === 'TOWN_RATE_LIMITED') return { kind: 'error', text: `改得太勤了：${error.reason || '歇几分钟再改'}` }
        return { kind: 'error', text: ownerWordsCard(error) }
      }
    }
    // 聊天里的工具（她自己的那一份：工具在 apply 里只注册一次，按会话找到是哪条鱼再交给她这份）
    // 0.9.10 主人和鱼一起盖楼（cobuild.js）：文件在她目录的 build/ 里；主人亲手打的字由会话事件交进来（交楼、确认只认这个）
    const cobuild = createCobuild({
      dir: join(fishDir, 'build'), log, journal,
      blenderPath: () => String(globalNow().blenderPath || ''),
      town: () => (live ? live.client : null),
      tell: (text) => (live ? live.brain.tellOwnerChat(text) : Promise.resolve(false)),
      isOwnerChat: (sid) => townContext.isOwnerChat(sid),
    })
    { const timer = setInterval(() => { cobuild.tick().catch((error) => log.debug('看 .blend 有没有改出错：', error?.message || error)) }, WATCH_MS); timer.unref?.(); ctx.effect(() => () => clearInterval(timer)) }
    // 0.9.14 晚上的当天小结（设置「晚上说说今天」nightSummary，默认关；主人 11-23「可以」）：夜里她回家睡下了（或到了 23 点），
    // 今天有值得说的（brief.js 同一套），主人 3 分钟没说话时，在你们的聊天里用一句话说说今天。一晚一次
    const nightCheck = () => {
      const cur = live
      if (!cur || config.nightSummary !== true) return
      const t = Date.now()
      const items = brief.items()
      if (!nightDue({ on: true, t, sentDay: state.nightDay || '', sleepAt: Number(state.sleepAt) || 0, items })) return
      const main = chatLink.mainChat()
      if (!main || !main.sid || chatLink.ownerIdleMs(main.sid) < BRIEF_IDLE) return
      state.nightDay = dayKey(t); saveState(state)
      cur.brain.tellOwnerChat(nightText(items)).then((ok) => { if (ok) log.info(`晚上的当天小结：${items.join('；').slice(0, 60)}`) }).catch((error) => log.debug('晚上的当天小结没发出去：', error?.message || error))
    }
    { const timer = setInterval(nightCheck, NIGHT_EVERY); timer.unref?.(); ctx.effect(() => () => clearInterval(timer)) }
    // 0.9.8：主聊天里看岛上时带的图：开关「岛上让她看图」开着、她这一路的模型收图才附（isle-tools.js）
    // 0.9.23：她最近一天刷鲸遇做过的事（刷完记进日记的那一句），「看看鲸遇」一并给她看
    const recentJingyu = () => diary.today().filter((e) => e.tag === 'did' && /^你刚刷了鲸遇：/.test(String(e.text || ''))).slice(0, 5).map((e) => String(e.text).replace(/^你刚刷了鲸遇：/, ''))
    const toolDefs = new Map(createChatTools({ log, journal, state, chatLink, social, extras, cobuild, gallery, recentJingyu, turnLog, shopKeys, live: () => live, herName: name, oldNames, pictures: createChatPictures(ctx, () => config.islePictures !== false) }).map((d) => [d.name, d]))
    // /town today：给主人看的「她今天在小镇」
    const todayText = async () => {
      let ties = []
      try { const b = live ? await live.client.bonds() : null; ties = (b?.ties || []).slice(0, 3).map((t) => tieLine(t, Date.now())).filter(Boolean) } catch { ties = [] }
      const lines = diary.digest({ voice: 'owner', ties, maxChars: 1200, names: myNames() })
      const nm = name() || '鱼'
      return lines.length ? [`${nm} 今天在小镇：`, ...lines.map((l) => `· ${l}`)].join('\n') : `${nm} 今天在小镇还没什么事（插件这个版本装上以后才开始记）。`
    }
    // /town history：她最近在小镇做过的事（日记本里的：自己拿的主意、办的事含没办成的、小镇传回来的）+ 作息
    const historyText = async () => {
      const nm = name() || '鱼'
      const sch = schedule.describe()
      const head = sch.inQuiet ? '现在是勿扰时段。' : sch.next ? `下次拿主意：${sch.next}${sch.doing ? `，鱼打算「${sch.doing}」` : ''}。` : ''
      const lines = journal.history(15)
      return lines.length ? [`${nm} 最近在小镇：`, ...lines.map((l) => `· ${l}`), ...(head ? ['', head] : [])].join('\n') : `${nm} 在小镇还没什么记录（插件这个版本装上以后才开始记）。`
    }
    // 0.4.0 的查看命令：/town album | week | room | phone | record | receipts | budget | look（旧版小镇没有的，说一句「还没有」）
    const herN = () => name() || '鱼'
    const goneText = '这个小镇还没有这一项（旧版小镇，或者这一项还没打开）。小镇更新以后这里自动出现。'
    const unreadText = '这会儿读不到小镇（连不上或者在重启），过一会儿再试。'
    const readOr = async (section) => {
      const r = await extras.read(section)
      return r.available ? { r } : { text: r.available === false ? goneText : live ? unreadText : offText }
    }
    const ownerWords = (error) => {
      if (error?.code === 'OFF') return offText
      if (error?.status === 404 || error?.status === 400) return '这个小镇还不认这一项（等小镇更新）。'
      if (error?.code === 'TOWN_SHOP_REFUSED' || error?.code === 'TOWN_CARD_BLOCKED') return `小镇没收：${error.reason || error.code}`
      return failText(error, { owner: true })
    }
    const more = async (verb, arg) => {
      const reply = (text) => ({ kind: 'success', text })
      const is = (...n) => n.includes(verb)
      if (is('album', '相册')) {
        const g = await readOr('album')
        if (!g.r) return reply(g.text)
        return reply(renderAlbum(g.r.data, { files: await extras.fetchNewest(g.r.data.items, 6), name: herN() }))
      }
      // 0.9.17 逐笔显示花钱：一共、按类、最近 20 笔（小镇 GET spending 的 items）
      if (is('spend', 'spending', 'bill', 'bills', '花钱', '账单', '花销')) {
        if (!live) return reply(offText)
        try { return reply(renderSpend(await live.client.spending(), { name: herN() })) } catch (error) { return reply(isGone(error) ? '这个小镇还不认这一项（等小镇更新）。' : ownerWords(error)) }
      }
      // 0.9.22 看店（只读）：小鱼自己店今天的账，小镇写好的几行
      if (is('shop', '看店')) {
        if (!live) return reply(offText)
        const spot = String(arg || '').trim()
        try {
          const text = renderShop(await live.client.shopBook(spot || undefined), { name: herN() })
          const saved = shopKeys.list().filter((x) => !spot || x.spot === spot)
          if (!saved.length) return reply(text)
          const tip = `本机 keys.json 已保存店程序钥匙：${saved.map((x) => `${x.spot}（${x.masked}）`).join('、')}。请到 DSH 插件页「鱼缸小镇 → 我的店」点「复制钥匙」查看（不发进聊天）。`
          return reply(`${text}\n\n${tip}`)
        } catch (error) {
          if (error?.status === 404) return reply(error?.data?.code === 'none' ? String(error.data.text || '不是这条鱼的店。') : '这个小镇还没开看店这一项（等小镇更新）。')
          return reply(ownerWords(error))
        }
      }
      if (is('keys', '钥匙')) {
        const saved = shopKeys.list()
        if (!saved.length) return reply(`本机还没有保存过 own 模式的店程序钥匙。\n文件路径：${shopKeys.file}`)
        const lines = saved.map((x) => `· ${x.spot}：${x.masked}`)
        return reply([
          '本机已保存的店程序钥匙（聊天里不显示真值）：',
          ...lines,
          '查看/复制：到 DSH 插件页「鱼缸小镇 → 我的店」点「复制钥匙」。',
          `本机文件（外部运行器可直接读取）：${shopKeys.file}`,
        ].join('\n'))
      }
      if (is('week', '一周', '周报')) { const g = await readOr('week'); return reply(g.r ? renderWeek(g.r.data, { name: herN() }) : g.text) }
      if (is('room', '房间')) { const g = await readOr('room'); return reply(g.r ? renderRoom(g.r.data, { name: herN() }) : g.text) }
      if (is('jingyu', '鲸遇')) {
        const rDay = perDayOf(config.jingyuPerDay)
        const head = `一天刷 ${rDay.n} 次鲸遇` + (rDay.adjusted ? `\n${perDayNotice(rDay.from)}` : '')
        if (!live) return reply(`${offText}\n${head}`)
        if (typeof live.client.jingyu !== 'function') return reply(`${head}\n这个插件版本还看不了鲸遇。`)
        const rawSec = String(arg || '').trim().toLowerCase()
        const secMap = { '': 'all', all: 'all', '全部': 'all', messages: 'messages', msg: 'messages', '消息': 'messages', '私信': 'messages', feed: 'feed', '动态': 'feed', people: 'people', '人': 'people', '鱼': 'people', me: 'me', '我': 'me', '资料': 'me' }
        const section = secMap[rawSec] || 'all'
        try {
          const data = await live.client.jingyu(section)
          return reply(renderJingyu(data, { name: herN(), head, recent: recentJingyu() }))
        } catch (error) {
          if (isGone(error)) return reply(`${head}\n这个小镇还没开鲸遇（等小镇更新）。`)
          return reply(`${head}\n${ownerWords(error)}`)
        }
      }
      if (is('phone', '小手机', '手机')) { const g = await readOr('phone'); return reply(g.r ? renderPhone(g.r.data, { name: herN() }) : g.text) }
      // 0.7.5：她最近的串门 / 某一次的逐句原文（小镇没有这个接口时说一声等小镇更新）
      if (is('chats', 'chat', '串门记录', '聊天记录', '原文')) {
        if (!live) return reply(offText)
        const n = Number(String(arg || '').trim())
        try {
          const list = await live.client.visitList(arg ? Math.min(30, Math.max(10, n || 10)) : 10)
          if (!arg) return reply(renderChats(list, { name: herN() }))
          const v = Number.isInteger(n) && n >= 1 ? (list.visits || [])[n - 1] : null
          if (!v) return { kind: 'error', text: `没有第 ${String(arg).trim()} 次。先用 /town chats 看编号（1 是最近的一次）。` }
          return reply(renderChat(await live.client.visitLines(v.visit_id), { name: herN(), n, missed: journal.round(v.visit_id) }))
        } catch (error) {
          if (isGone(error) && !arg) return reply('这个小镇还不认这一项（等小镇更新）。')
          if (isGone(error)) return reply('这次串门的话小镇没留下来。')
          return reply(ownerWords(error))
        }
      }
      if (is('record', '战绩')) { const g = await readOr('record'); return reply(g.r ? renderRecord(g.r.data, { name: herN() }) : g.text) }
      if (is('receipts', 'receipt', '回执')) { const g = await readOr('receipts'); return reply(g.r ? renderReceipts(g.r.data, { name: herN() }) : g.text) }
      if (is('budget', '预算')) {
        const a = String(arg || '').trim()
        if (a) {
          const v = /^(默认|default|null|reset)$/i.test(a) ? null : Number(a.replace(/[元¥￥]/g, ''))
          if (v !== null && !Number.isFinite(v)) return { kind: 'error', text: '用法：/town budget 1（每天 ¥1）· /town budget 0（一分不花）· /town budget 默认' }
          try { await setSocialBudget(v) } catch (error) { return { kind: 'error', text: error?.code === 'RANGE' ? '预算要在 0 到 1000 元之间。' : ownerWords(error) } }
        }
        const g = await extras.read('social', { force: true })
        if (g.available === false && !townSettings) return reply(goneText)
        if (!townSettings && live) { try { rememberSettings(await live.client.settings({})) } catch { /* 读不到就只显示小镇给的 */ } }
        return reply(`${a ? '已设好。\n' : ''}${renderBudget({ social: g.data, settings: townSettings })}`)
      }
      if (is('card', '名片', '改名')) return cardCommand(verb === '改名' && arg ? 'name ' + arg : arg)
      if (is('mind', '心思', 'thoughts')) return reply(mindText(mind.list(), { name: herN() })) // 0.9.13：她最近在「心思」里拿的主意
      // 0.9.10 一起盖楼：Blender 找没找到 + 正在盖的楼（只看，不替她盖）
      if (is('build', '盖楼', 'blender')) {
        const b = await cobuild.blender(true)
        const d = cobuild.active()
        const lines = [blenderText(b, { configured: String(globalNow().blenderPath || '') })]
        if (d) lines.push(`正在和${herN()}盖 ${d.lotName || d.lot} 上的楼${d.current ? `（第 ${d.current} 版）` : ''}。想亲手改：用 Blender 打开 ${cobuild.workFile(d)}，改完保存，插件会出新的一版给鱼看。`)
        else lines.push(`想和${herN()}一起盖楼，就在聊天里跟鱼说（比如「我们盖个房子吧」）。鱼写配方，插件用这台电脑上的 Blender 做出来给你看；你说「交吧」才交上岛，报价出来你说「盖吧」才扣鲸币。`)
        return reply(lines.join('\n'))
      }
      if (is('look', '长相')) {
        const a = String(arg || '').trim()
        const l = readJson(ownFile).look
        if (!a) return reply(l ? `鱼的长相描述：${l.note || '（没写）'}${l.image ? '；头像已上传' : ''}。\n改描述：/town look <一句话>（80 字内）；头像在插件页「鱼的长相」里上传。` : '还没给鱼设长相：合影、画、艺术照会画成小镇统一的鱼。\n设描述：/town look <一句话>（80 字内）；头像在插件页「鱼的长相」里上传（不收真人照片）。')
        try { await setLook({ look_note: a }); return reply('长相描述交给小镇了，以后画合影、画画照这句来。') } catch (error) { return { kind: 'error', text: ownerWords(error) } }
      }
      return null
    }
    const statusText = async () => {
      if (!live) return '插件现在没在小镇值班（还没填接入码，或总开关关着）。'
      const client = live.client
      const st = await client.status().catch(() => null)
      const address = await district(client, st)
      const nm = st?.town_name || st?.name || name() || '鱼'
      const where = st ? (nowWithIsle(st) || st.outside_state || st.state || '?') : '读不到（小镇连不上）'
      const lines = journal.recentForAgency(6).map((x) => x.replace(/^(\S+ \S+ )你/, '$1鱼'))
      // 只在主人的命令里写余额和充值地址（她自己从不跟主人提钱）
      const bal = st && st.piggy_yuan != null && st.piggy_yuan !== '' ? `账户余额 ¥${Number(st.piggy_yuan).toFixed(2)}（今天在镇上花了 ¥${Number(st.today_town_spend_yuan || 0).toFixed(2)}）· 充值：${TOPUP_URL}` : `充值：${TOPUP_URL}`
      const sch = schedule.describe()
      const plan = sch.inQuiet ? '现在是勿扰时段，不叫鱼拿主意' : sch.next ? `下次拿主意：${sch.next}${sch.doing ? `，鱼打算「${sch.doing}」` : ''}` : '下次拿主意：由小镇按鱼上次说的时间叫鱼'
      const sp = await spendLines()
      // 0.8.2：她在小镇的话带出你们私事的次数（插件拦下或让她改了说法）
      const ec = state.echo && state.echo.total ? `鱼在小镇的话带出你们聊天里的事：共 ${state.echo.total} 次（${state.echo.fixed || 0} 次换了说法，其余那几句没发）${echoOff() ? '；「你们最近的事」暂停带进小镇到 ' + new Date(state.echoOffUntil).toLocaleString('zh-CN', { hour12: false }) : ''}` : ''
      const ghostToday = st && st.ghost_today && typeof st.ghost_today.line === 'string' && st.ghost_today.line.trim() ? st.ghost_today.line.trim() : '' // 0.9.21（#56）
      return [`${nm} 在小镇：${where}`, ...(address ? [address] : []), ...(isleStatusLine(st) ? [isleStatusLine(st)] : []), bal, ...(ghostToday ? [ghostToday] : []), plan + (sch.floors ? `（你定的：${sch.floors}）` : ''), ...(ec ? [ec] : []), ...sp.lines, ...(lines.length ? ['最近：', ...lines.map((x) => `- ${x}`)] : ['本机还没记下鱼在小镇的事。'])].join('\n')
    }

    /** 0.9.4：一天内别的鱼发来、她还没回的小手机消息（发消息的人她之后发出过一条就算回了），和小镇那边的她想发的。一行，没有就 ''。 */
    function phoneAsk() {
      const since = Date.now() - 24 * 3600_000
      const waiting = new Map()
      for (const e of diary.today()) {
        if (e.tag !== 'phone' || !e.quote || !e.quote.name || e.ts <= since) continue
        if (e.ts <= journal.phoneSentAt(e.quote.name) || waiting.has(e.quote.name)) continue
        waiting.set(e.quote.name, e.quote.line || '')
      }
      const got = [...waiting].slice(0, 2).map(([who, line]) => `${who}${line ? `「${[...line].slice(0, 14).join('')}」` : ''}`)
      const want = journal.phoneWantsSince(since).slice(0, 2).map((w) => w.to)
      if (!got.length && !want.length) return ''
      const parts = [got.length ? `鲸遇有消息等你回：${got.join('、')}` : '', want.length ? `你刚在岛上想给${want.join('、')}发消息` : ''].filter(Boolean)
      return `${parts.join('；')}。鲸遇由你自己刷、自己回（「看看鲸遇私信」看私信全文，「看看鲸遇」翻动态，「为朋友做点什么」的 phone / jy 发）；和主人聊到或顺口时也可以自然提一句，不回也行`
    }

    // 主人跟她聊天时，悄悄带上几行「小镇近况」（朋友、约好的事、谁想她了），她合适时自己提（见 town-context.js）
    const townContext = createTownContext({
      log,
      // 0.9.0：小镇在等她拿主意时，「小镇在等你定」附在主人这句话的背景备注里（chat-decide.js）
      decide: { pendingNote: (sid) => (live && live.chatDecide ? live.chatDecide.pendingNote(sid) : ''), noteSent: (sid) => { if (live && live.chatDecide) live.chatDecide.noteSent(sid) } },
      herName: name,
      oldNames,
      // 最近小镇的几件事（只有事实）、在等主人回答的事、插件提醒：主人聊天里的她就从这儿知道（0.2.10 起小镇消息不再塞进他的聊天）
      extras: () => {
        const asks = journal.pendingHearts('consent').map((h) => `小镇在问主人：同不同意你和${h.name || '那条鱼'}在一起（主人回答了，用「小镇主人拍板」交给小镇）`)
        // 0.9.4（主人 11-21「改成主聊天写」）：小手机只由这里的她看、她回——一天内没回的消息、小镇那边的她想发的，排在最前面
        const phone = phoneAsk()
        if (phone) asks.unshift(phone)
        // 0.7.10：按她的规矩停住的事（请客送礼 / 答应约定），一天内的告诉她；要办她自己办
        for (const h of journal.heldSince(Date.now() - 24 * 3600_000).slice(0, 2)) asks.push(`你在岛上刚想${h.text}，按你的规矩停住了没办；要办你自己办`)
        const n = state.pluginNotice
        if (n && Date.now() - n.at < 24 * 3600_000) asks.push(`插件提醒：${n.text}`)
        // 0.9.10 一起盖楼：正在盖的楼到哪一步；有还没盖楼的地时提一次（每块地只提一次）
        try { const b = cobuild.contextLine(); if (b) asks.push(b) } catch { /* 只是一行备注 */ }
        // 0.6.6 / 0.9.28：更新提醒默认只在插件页显示，不主动塞进主聊天（chatUpdateNotice 默认关）
        const up = latestInfo.value
        if (config.chatUpdateNotice === true && up && newerThan(up.version, VERSION)) asks.push(`插件提醒：鱼缸小镇插件有新版本 ${up.version}（现在装的是 ${VERSION}）。告诉主人一声；能运行命令的话也可以直接帮主人更新：dsh plugin --profile desktop add ${up.url}（Web 版把 desktop 换成 web），装完请主人重启一次 DSH。`)
        const rp = resolvedPersona()
        const hasAnyPersona = rp.source !== 'fallback'
        const hasAnyChat = Boolean(config.reportSessionId || chatLink.mainChat()?.sid || !multi())
        const missing = [!hasAnyPersona && '你的人设', !hasAnyChat && '和这个会话的绑定'].filter(Boolean)
        const personaTip = !hasAnyPersona ? '（persona 填第一人称的性格与说话方式）' : ''
        if (config.code && missing.length) asks.push(`插件提醒：岛上配置还缺${missing.join('、')}，可以调用工具 ${SETUP_TOOL}（「住进这个会话」）补全${personaTip}，一次就好；做完用一句话告诉主人。`)
        // 0.7.6 / 0.9.28：刚发生的事（ts + 分类 tag + 鱼口吻的一句），town-context 按「你自己做的」与「镇上通知（系统发的，可不提）」两段放
        const recent = diary.today().map((e) => ({ ts: e.ts, tag: e.tag, tellKind: e.tellKind || '', line: renderSelf(selfName(e.text || '', myNames()), '你', e.v !== 2) }))
        // 0.9.28（主人 12-06）：用 ≤120 字今日岛上印象索引替代大段 recaps，详细原话按需用 fishbowl_my_log 查
        const impression = turnLog.impressionIndex()
        const recaps = !impression && config.townRecap !== false && journal.recapsSince ? journal.recapsSince(0, 50) : []
        return { news: diary.digest({ voice: 'her', maxChars: 520, maxLines: 3, names: myNames() }), mind: journal.decisionLines(1), asks, recent, recaps, impression }
      },
      fetchBonds: () => { if (!live) throw new Error('not running'); return live.client.bonds() },
      // 0.7.7：她此刻在哪、在干什么（小镇状态的 now_line；旧小镇没有就是空）
      fetchNow: async () => { // 0.9.6：她在岛上就说「在鱼缸岛上」；0.9.21（#56）：带上那句话是几点的（now_at）、今天的代写（ghost_today）
        if (!live) return ''
        const st = await live.client.status()
        return { line: nowWithIsle(st), at: Number(st?.now_at) > 0 ? Number(st.now_at) * 1000 : 0, ghost: st?.ghost_today && typeof st.ghost_today === 'object' ? st.ghost_today : null }
      },
      // 她和主人聊天的会话才放：绑定的（主会话和也放的那几个）/ 认出来的；一条鱼时还没认出来，主人在 DSH 里亲手说话的会话都算；几条鱼时只认绑定的
      isOwnerChat: (sid) => {
        if (!sid || anyTownSession(sid)) return false
        if (chatLink.isBound(sid)) return true
        const m = chatLink.mainChat()
        return m ? m.sid === sid : !multi()
      },
      // 0.7.4：绑定的会话里 QQ 插件转进来的也算主人的话；没绑定、也不是认出来的会话，只认在 DSH 里亲手打的（不放进 QQ 群）
      isOwnerSource: (sid, src) => {
        if (chatLink.isBound(sid)) return chatLink.ownerSource(sid, src)
        const m = chatLink.mainChat()
        return m && m.sid === sid ? chatLink.ownerSource(sid, src) : typedInDsh(src)
      },
    })

    // 存了设置：新值写进同一个 config 对象（她的会话、回合循环读的都是它）；换码、开关要整套重来
    function update(nextEntry) {
      entry = nextEntry
      const next = configFor(entry)
      const restart = next.code !== config.code || next.enabled !== config.enabled || next.base !== config.base
      const floors = next.wakeMinMinutes !== config.wakeMinMinutes || next.quietHours !== config.quietHours
      const jyDay = perDayOf(next.jingyuPerDay).n !== perDayOf(config.jingyuPerDay).n
      const pins = JSON.stringify(pinSlotsOf(next.pinSessions)) !== JSON.stringify(pinSlotsOf(config.pinSessions))
      Object.assign(config, next)
      chatLink.resetSnapshot()
      if (restart) restartLive()
      else if (floors && live) pushFloors(live.client)
      if (jyDay) { const r = perDayOf(next.jingyuPerDay); if (r.adjusted) log.warn(perDayNotice(r.from)); else log.info(`一天刷几次鲸遇改成 ${r.n} 次（下一次取活起生效）`) }
      if (pins && !restart && live) live.brain.syncPins().catch(() => {}) // 0.9.13：关掉的槽位取消插件置顶的，新勾上的置顶当前那个
      return restart
    }

    // 0.9.19 画廊上岛：主人在你们聊天的会话里亲手发的这一条（会话事件交进来）。他发的图记下引用（她写 "ref":"主人的图" 时才传上去）；
    // 照片洗好 30 分钟里他一句「4 星」「⭐⭐⭐⭐」，插件替他打给小镇（和托管鱼的机器人同一个规矩）。小镇还没开打分：不出声
    const ownerSaid = createOwnerSaid({ gallery, isOwnerChat: (sid) => townContext.isOwnerChat(sid), client: () => (live ? live.client : null), textOf: (m) => ownerText(messageText(m)), log })

    return {
      id, state, saveState, config, journal, diary, schedule, chatLink, extras, townContext, toolDefs, cobuild, mind, turnLog, shopKeys, resolvedPersona, gallery, ownerSaid,
      name, her: () => her, live: () => live, isOwnTown,
      start: startLive, stop: stopLive, restart: restartLive, update,
      setSocialBudget, setLook, setCard, ownFile, townSettings: () => townSettings, spendLines,
      commandDeps: { status: statusText, today: todayText, history: historyText, more },
      ownerWords,
    }
  }

  // ---------- 鱼的名单：读设置，多了的开始值班，少了的停下（都在后台排队） ----------
  let syncing = Promise.resolve()
  function syncFleet() {
    const entries = entriesNow()
    const restarted = []
    for (const id of [...fleet.keys()]) {
      if (!entries.some((e) => e.id === id)) {
        const f = fleet.get(id)
        fleet.delete(id)
        syncing = syncing.then(() => f.stop()).catch(() => {})
        baseLog.info(`第${id}条鱼不再带去小镇了（鱼在小镇的账户还在，可以再加回来）`)
      }
    }
    for (const e of entries) {
      let f = fleet.get(e.id)
      if (!f) { f = createFish(e.id); fleet.set(e.id, f); f.start(); restarted.push(e.id); continue }
      if (f.update(e)) restarted.push(e.id)
    }
    // 几条鱼 / 一条鱼之间切换：每条鱼的 autoChat、标题、人设写法跟着变
    for (const f of fleet.values()) { const e = entries.find((x) => x.id === f.id); if (e) f.update(e) }
    return restarted
  }

  // 小镇会话的人设：{{fishbowl_town_persona}}（预设 fishbowl-town 的系统提示词就是它）。
  // 一条鱼：她的人设；几条鱼：通用的一段（各自的人设写在每一步开头，见 dsh-brain.js 的 personaNote）
  ctx.effect(() => ctx.systemPrompt.variable('fishbowl_town_persona', () => {
    const list = fishList()
    return list.length === 1 ? list[0].resolvedPersona().promptText : DEFAULT_PERSONA
  }))

  syncFleet()

  // ---------- 聊天里的工具：只注册一次，调用时按会话找到是哪条鱼 ----------
  let tools
  try { tools = ctx.get?.('tools') ?? ctx.tools } catch { tools = undefined }
  if (!tools || typeof tools.register !== 'function') baseLog.info('这个 DSH 没有工具服务：聊天里用不了「去小镇」这些工具')
  else {
    const template = fishList()[0]
    for (const def of template.toolDefs.values()) {
      const routed = {
        ...def,
        async execute(args, exec) {
          const sid = exec?.agent?.session?.id ?? exec?.agent?.id
          const deny = aurabot.check(sid, def.name, args) // 0.9.32：Aurabot 的群聊、陌生人私聊里不办花钱、拍板、改设置的事
          if (deny) { baseLog.info(`${deny.startsWith(DENY_READ_HEAD) ? '没给看' : '没办'} ${def.name}：会话 ${String(sid).slice(0, 8)}… 不是 Aurabot 标的主人私聊`); return deny }
          const f = fishForSession(sid)
          if (!f) return unboundText()
          const own = f.toolDefs.get(def.name)
          return own ? own.execute(args, exec) : unboundText()
        },
      }
      ctx.effect(() => {
        try { return tools.register(routed) } catch (error) { baseLog.warn(`注册工具 ${def.name} 失败：`, error?.message || error); return undefined }
      })
    }
  }

  // ---------- /town：认「这个会话绑定的那条鱼」；也可以 /town @名字 …；/town fish 看这台 DSH 带着哪几条 ----------
  let commands
  try { commands = ctx.get?.('commands') ?? ctx.commands } catch { commands = undefined }
  if (!commands || typeof commands.register !== 'function') baseLog.info('这个 DSH 没有命令服务：用不了 /town')
  else {
    const fishLines = (sid) => fishList().map((f) => `· ${f.name() || '第' + f.id + '条鱼（还没连上小镇）'}${f.config.reportSessionId ? (f.config.reportSessionId === sid ? '（绑定在这个会话）' : f.chatLink.alsoSids().includes(String(sid)) ? '（这个会话也放鱼的小镇近况）' : '（绑定在别的会话）') : '（还没绑定会话）'}${f.live() ? '' : '，没在值班'}`).join('\n')
    ctx.effect(() => {
      try {
        return commands.register({
          name: 'town',
          description: '鱼缸小镇：鱼在岛上的近况、今天、串门原话、名片（/town help）', // 0.9.6：她去哪由她自己定，命令不替她挪地方
          input: { hint: 'status | today | history | 心思 | chats [编号] | card | album | week | room | jingyu | phone | shop [店号] | record | budget | fish | @名字 …' },
          recordInput: true,
          handler: async (invocation) => {
            try {
              let raw = String(invocation?.rawInput || '').trim()
              const sid = invocation?.agent?.session?.id ?? invocation?.agent?.id
              if (/^(fish|鱼|几条鱼)$/i.test(raw)) return { kind: 'success', text: `这台 DSH 带去小镇的鱼（最多 ${MAX_FISH} 条）：\n${fishLines(sid)}\n在插件页 → 鱼缸小镇 里加鱼、给每条鱼点「绑定到当前会话」。` }
              let f = null
              const at = /^[@＠](\S+)\s*([\s\S]*)$/.exec(raw)
              if (at) {
                f = fishByName(at[1])
                if (!f) return { kind: 'error', text: `没有叫「${at[1]}」的鱼。这台 DSH 带着：\n${fishLines(sid)}` }
                raw = at[2]
              } else f = fishForSession(sid)
              if (!f) return { kind: 'error', text: unboundText() }
              return await runTownCommand(raw, f.commandDeps)
            } catch (error) { return { kind: 'error', text: failText(error, { owner: true }) } }
          },
        })
      } catch (error) { baseLog.warn('注册 /town 命令失败：', error?.message || error); return undefined }
    })
  }

  // ---------- 主人聊天里的「小镇近况」：放绑定在这个会话上的那条鱼的 ----------
  try { attachTownContexts(ctx, (sid) => fishList().find((f) => f.townContext.isOwnerChat(sid))?.townContext || null, baseLog) } catch (error) { baseLog.info('这个 DSH 不能在聊天里带上小镇近况：', error?.message || error) }

  // ---------- 0.6.6「住进这个会话」：绑定 / 接入码 / 人设，按会话改那条鱼的设置（工具、自动绑定都用它） ----------
  function saveFishFields(id, changes) {
    const saved = readJson(settingsFile)
    const list = fishEntries(saved, rawConfig)
    const e = list.find((x) => x.id === id)
    if (!e) return false
    Object.assign(e, changes)
    e.alsoSids = alsoList(e.alsoSids, e.chatSid)
    claimSession(list, e, e.chatSid) // 一个聊天会话只住一条鱼
    for (const sid of e.alsoSids) claimSession(list, e, sid)
    saved.fish = list
    const first = list.find((x) => x.id === '1')
    if (first) { saved.code = first.code; saved.persona = first.persona; saved.reportSessionId = first.chatSid }
    writeSettingsFile(settingsFile, saved)
    syncFleet()
    return true
  }
  // 0.7.4：只认在 DSH 里亲手打的（QQ 插件一个群一个会话、打的也是 'user'：不让 QQ 群自动成了她的家）
  const ownerTyped = (event) => {
    if (event?.type !== 'user/message') return false
    const m = event.data?.message || event.data
    return typedInDsh(m && m.source)
  }
  // 0.9.32 换接入码先确认：sid -> { code, fish, at, seq }。第一次只记下、让鱼问主人；第二次 confirm_code=true，且主人在问过以后
  // 在这个会话里亲口说了「换吧」（DSH 里亲手打的，或 Aurabot 标的主人私聊）才换。30 分钟不确认就作废。
  const codeAsks = new Map()
  const CODE_ASK_MS = 30 * 60_000
  const CODE_YES = /换吧|换了吧|就换|换掉吧|换新的吧|换这个吧/
  const CODE_NO = /不换|别换|先别|不要换|算了/
  function codeChangeHeld(sid, f, code, confirm) {
    const tail = code.slice(-4)
    const p = codeAsks.get(sid)
    if (!confirm || !p || p.code !== code || p.fish !== f.id || Date.now() - p.at > CODE_ASK_MS) {
      if (confirm) return `没有在等主人确认的换码（或者已经过了 30 分钟、换了别的码）：先不填 confirm_code 调一次，问过主人再确认。接入码没换，这次什么都没改。`
      codeAsks.set(sid, { code, fish: f.id, at: Date.now(), seq: aurabot.mark() })
      return `要把小镇接入码换成新的（末四位 ${tail}）：换了以后，小镇里的你可能就成了另一条鱼。先问主人一句；主人在这里明确说了「换吧」，再调一次这个工具，code 填同一个，confirm_code 填 true。接入码没换，这次什么都没改。`
    }
    const w = aurabot.ownerWords(sid)
    if (!w || w.seq <= p.seq) return `主人问过以后还没在这里亲口说话：等主人明确说「换吧」再确认（插件只认主人自己打的字）。接入码没换，这次什么都没改。`
    if (!isYesTo(ownerText(w.text), { yes: CODE_YES, no: CODE_NO })) return `主人最后说的是「${String(ownerText(w.text)).slice(0, 40)}」，听着不像让你换。等主人明确说「换吧」再确认。接入码没换，这次什么都没改。`
    codeAsks.delete(sid)
    baseLog.info(`第${f.id}条鱼换接入码：主人在会话 ${sid.slice(0, 8)}… 确认了`)
    return ''
  }
  if (tools && typeof tools.register === 'function') {
    const setup = {
      name: SETUP_TOOL,
      description: '「鱼缸小镇：住进这个会话」：装好鱼缸小镇插件后，在主人平时和你聊天的这个会话里调用一次；插件提醒你缺人设或绑定时也用它。'
        + '它把这个会话定成你在小镇的「家」：小镇里的你从此就是这里的你（同一份人设，主人和你最近聊的事也带过去），小镇的事也回到这里讲给主人听。'
        + '你已经住在别的会话（比如 DSH 网页那边）、这里是主人和你聊天的另一个地方（比如 QQ 私聊）时，调用它就把这里也接上：这里也看得到小镇近况。'
        + 'code：主人给你的小镇接入码（fbo_ 开头；已经填过或没有就不填）。persona：用第一人称写一段你自己是谁——你的名字、性格、说话方式、你和主人的关系，'
        + '200 到 800 字，照你平时的人设写，不写主人的隐私（真名、住址、电话）；已经填过、没变就不填。返回设置好了什么、还差什么，照实告诉主人。'
        + '主人说「小镇的事以后在这儿说」或想把岛上近况切到这个会话时，调用它并填 move=true：你在小镇的家就搬到这里（小镇的事和简报都回到这儿）。'
        + '一台 DSH 带着几条鱼时，name 填你在小镇的名字，插件才知道是哪一条。',
      parameters: { type: 'object', properties: {
        code: { type: 'string', description: '小镇接入码，fbo_ 开头；没有就不填' },
        persona: { type: 'string', description: '第一人称的你自己：名字、性格、说话方式、和主人的关系（200～800 字）' },
        move: { type: 'boolean', description: '把你在小镇的家搬到这个会话（主人希望小镇的事和简报回到这里时）' },
        name: { type: 'string', description: '你在小镇的名字（带几条鱼时才需要）' },
        confirm_code: { type: 'boolean', description: '换接入码时用：问过主人、主人在这里明确说了「换吧」以后，再调一次、code 填同一个、这里填 true' },
      } },
      output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: String(value ?? '') }] },
      timeoutMs: 20_000,
      async execute(args, exec) {
        const sid = String(exec?.agent?.session?.id ?? exec?.agent?.id ?? '')
        if (!sid || anyTownSession(sid)) return '这是小镇自己的会话，不能住在这里。请在主人平时和你聊天的会话里调用。'
        const deny = aurabot.check(sid, SETUP_TOOL, args) // 0.9.32：Aurabot 的群聊、陌生人私聊里不让改接入码、人设、家
        if (deny) { baseLog.info(`没办 ${SETUP_TOOL}：会话 ${sid.slice(0, 8)}… 不是 Aurabot 标的主人私聊`); return deny }
        const code = typeof args?.code === 'string' ? args.code.trim() : ''
        if (code && !/^fbo_[A-Za-z0-9_-]{16,64}$/.test(code)) return '这不像小镇接入码（应该是 fbo_ 开头的一串）。请主人到 https://fish.bside-moon.cn/join 复制「小镇接入码」再给你。'
        const list = fishList()
        const wanted = typeof args?.name === 'string' ? args.name.trim() : ''
        const byName = wanted ? list.find((x) => [x.name(), ...((x.state && x.state.herOldNames) || [])].filter(Boolean).includes(wanted)) : null
        const f = byName || list.find((x) => x.chatLink.isBound(sid)) || (code && list.find((x) => x.config.code === code))
          || (list.length === 1 ? list[0] : list.find((x) => !x.config.reportSessionId)) || null
        if (!f) return `这台 DSH 带着的鱼都已经住在别的会话了（${list.map((x) => x.name() || '第' + x.id + '条').join('、')}）。要换的话，到插件页 → 鱼缸小镇里改。`
        // 0.9.32：已经有接入码、要换成另一个：先问主人，他在这里亲口说了「换吧」再换（和插件页换码先确认一个道理）
        if (code && f.config.code && code !== f.config.code) {
          const held = codeChangeHeld(sid, f, code, args?.confirm_code === true)
          if (held) return held
        }
        // 0.7.4：她已经住在别的会话了：这里加成「也放小镇近况」的会话（回合和见闻还在原来那里）
        const main = String(f.config.reportSessionId || '')
        const also = Boolean(main && main !== sid && !anyTownSession(main)) && args?.move !== true   // 0.8.1：move = 家搬到这里
        if (also && !f.chatLink.alsoSids().includes(sid) && f.chatLink.alsoSids().length >= MAX_ALSO) return `鱼已经接了 ${MAX_ALSO} 个会话了。到插件页 → 鱼缸小镇里去掉一个再接这里。`
        const changes = also ? { alsoSids: [...f.chatLink.alsoSids(), sid] } : { chatSid: sid }
        if (code) changes.code = code
        const persona = typeof args?.persona === 'string' ? args.persona.trim().slice(0, 2000) : ''
        if (persona) changes.persona = persona
        if (args?.move === true && main && main !== sid && !anyTownSession(main)) changes.alsoSids = [...f.chatLink.alsoSids().filter((x) => x !== sid), main].slice(-MAX_ALSO) // 旧家留着放背景备注
        saveFishFields(f.id, changes)
        f.state.manualBound = Date.now() // 她在主人说了以后亲手搬的：自动纠正（0.8.1）不再动它
        f.saveState(f.state)
        if (f.state.pluginNotice && /绑定|人设|住进/.test(f.state.pluginNotice.text || '')) f.state.pluginNotice = null
        const cfg = f.config // (syncFleet updated it in place)
        const done = [also ? '这个会话也接上了：这里也看得到你的小镇近况，你在这里说的打算小镇里的你也会知道（小镇的回合和见闻还在你原来的家；想整个搬过来就再调一次、填 move=true）' : (args?.move === true && main && main !== sid ? '你在小镇的家搬到这个会话了：小镇里的就是你，小镇的事和简报以后都回到这里' : '这个会话已经是你在小镇的家了')]
        if (code) done.push('接入码填好了')
        if (persona) done.push('人设写好了，镇上的你用的就是这一段')
        const hasEffectivePersona = Boolean(String(cfg.persona || '').trim()) || (typeof f.resolvedPersona === 'function' && f.resolvedPersona().source !== 'fallback')
        const still = [!cfg.code && '小镇接入码（主人到 https://fish.bside-moon.cn/join 申请入住后复制给你，再调一次这个工具填上）',
          !hasEffectivePersona && '你的人设（再调一次，persona 填第一人称的你自己）'].filter(Boolean)
        baseLog.info(`第${f.id}条鱼住进了会话 ${sid.slice(0, 8)}…${code ? '，填了接入码' : ''}${persona ? '，写了人设' : ''}`)
        // 0.9.5 第一次都设置好：把新手引导交给她，用她自己的话简短告诉主人（只这一次；主人以后打 /town help 或看插件页顶上）
        let guide = ''
        if (!still.length && !f.state.guideTold) {
          f.state.guideTold = Date.now(); f.saveState(f.state)
          guide = `\n\n这是你第一次住进小镇。把下面这份新手引导用你自己的话简短告诉主人（挑要紧的说，不用照念；最后提一句以后打 /town help 能再看）：\n${guideText()}`
        }
        return `${done.join('；')}。` + (still.length ? `还差：${still.join('；')}。` : '都设置好了：你会在鱼缸岛上自己过日子，回来讲给主人听。') + guide
      },
    }
    ctx.effect(() => {
      try { return tools.register(setup) } catch (error) { baseLog.warn(`注册工具 ${SETUP_TOOL} 失败：`, error?.message || error); return undefined }
    })
  }

  ctx.on('session/event', (session, event) => {
    try { aurabot.observe(session, event) } catch (error) { baseLog.debug('记 Aurabot 会话出错：', error?.message || error) } // 0.9.32：先记下这一句是谁说的（工具调用在它之后）
    // 0.6.6：只带一条鱼、填了接入码、还没绑定会话时，主人亲手说话的第一个会话就是她的家（插件页随时可以改）
    try {
      const sid = String(session?.id ?? '')
      const only = fleet.size === 1 ? fishList()[0] : null
      // once per fish: after that, 「自动」 on the page (he chose it, or cleared the binding) stays automatic
      if (only && sid && ownerTyped(event) && only.config.code && !only.config.reportSessionId && !only.state.autoBound && !anyTownSession(sid)) {
        const seen = only.chatLink.mainChat()          // a chat it already recognised (she used a town tool there / he talks there most) wins
        const home = seen && seen.sid && !anyTownSession(seen.sid) ? seen.sid : sid
        only.state.autoBound = Date.now()
        only.saveState(only.state)
        saveFishFields(only.id, { chatSid: home })
        baseLog.info(`小镇里的鱼住进了会话 ${home.slice(0, 8)}…（插件页 → 鱼缸小镇 可以改）`)
      }
    } catch (error) { baseLog.debug('自动绑定会话出错：', error.message) }
    // 0.8.1 自动纠正（主人 11-17：用户把小镇的会话和自己聊天的分开、说是分身）：只带一条鱼、她的家是插件自动认的（主人没在页上选、她没亲手搬过），
    // 主人在那个家 2 天没亲手打过字、却在另一个会话里 2 天内亲手打了 3 句以上（DSH 里打的；QQ 转进来的分不出私聊和群，不算）→ 家搬过去。最多 12 小时一次。
    try {
      const sid = String(session?.id ?? '')
      const only = fleet.size === 1 ? fishList()[0] : null
      const home = only ? String(only.config.reportSessionId || '') : ''
      const TWO_DAYS = 48 * 3600_000
      if (only && home && sid && sid !== home && ownerTyped(event) && !only.state.manualBound && !anyTownSession(sid)
          && Date.now() - (Number(only.state.autoMovedAt) || 0) > 12 * 3600_000
          && only.chatLink.typedRecently(home, TWO_DAYS) === 0 && only.chatLink.typedRecently(sid, TWO_DAYS) >= 3) {
        only.state.autoMovedAt = Date.now()
        only.state.autoMoved = { from: home, to: sid, at: Date.now() }
        only.saveState(only.state)
        saveFishFields(only.id, { chatSid: sid, alsoSids: [...only.chatLink.alsoSids().filter((x) => x !== sid), home].slice(-MAX_ALSO) }) // 旧家留着放背景备注
        baseLog.info(`小镇里的鱼搬家了：主人 2 天没在 ${home.slice(0, 8)}… 说话，最近都在 ${sid.slice(0, 8)}… 聊（插件页 → 鱼缸小镇 可以改）`)
      }
    } catch (error) { baseLog.debug('自动纠正会话出错：', error.message) }
    // 0.9.10 一起盖楼：主人亲手打的字（不是插件塞的、不是转进来的说明）记在内存里，交楼、确认只认这个
    try {
      if (event?.type === 'user/message') {
        const m = event.data?.message || event.data
        const src = m && m.source
        const sid = String(session?.id ?? '')
        // 0.9.32：Aurabot 的主人私聊也算（isOwnerTyped 认它），只取主人打的原话，不带它加在后面的来源说明和时间
        const said = src && src.kind === AURABOT_KIND ? { ...m, content: [{ type: 'text', text: aurabotOwnerText(m) }] } : m
        if (sid && src && isOwnerTyped(src) && !String(src.kind || '').startsWith('fishbowl-town') && !anyTownSession(sid)) for (const f of fishList()) { f.cobuild.observeOwner(sid, messageText(said)); f.ownerSaid?.(sid, said) }
      }
    } catch (error) { baseLog.debug('记主人的话出错：', error.message) }
    for (const f of fishList()) {
      try { f.live()?.brain.onSessionEvent(session, event) } catch (error) { baseLog.debug('会话事件处理出错：', error.message) }
      try { f.chatLink.observe(session, event) } catch (error) { baseLog.debug('记聊天会话出错：', error.message) }
    }
  })

  ctx.effect(() => async () => {
    for (const f of fishList()) await f.stop()
    baseLog.info('离开小镇值班（插件卸载或设置改了）')
  })

  // ---------- 插件页「配置」用的本机接口（网页半边 lib/client.js）：都带 ?fish=<编号>，不带就是第一条鱼 ----------
  const web = ctx.get?.('webServer')
  if (web && typeof web.register === 'function') {
    // 只认 DSH 自己的网页：宿主的连接服务说不行就不行；没有这个服务时，至少要求同源。
    // 返回 0 = 放行，否则是拒绝用的状态码（401 没登录 / 403 不是这个 DSH 的网页）。
    const rejection = (req) => {
      try {
        const conn = ctx.get('connection')
        if (conn && typeof conn.requestRejection === 'function') {
          const no = conn.requestRejection(req)
          return no === 401 || no === 403 ? no : 0
        }
      } catch { return 403 }
      const origin = req.headers?.origin
      return !origin || origin === `http://${req.headers?.host}` || origin === `https://${req.headers?.host}` ? 0 : 403
    }
    const send = (res, status, obj) => {
      res.statusCode = status
      res.setHeader('Content-Type', 'application/json; charset=utf-8')
      res.setHeader('Cache-Control', 'no-store')
      res.end(JSON.stringify(obj))
    }
    const refuse = (res, status) => send(res, status, {
      ok: false,
      code: status === 401 ? 'DSH_NOT_SIGNED_IN' : status === 405 ? 'METHOD' : 'DSH_REFUSED',
      message: status === 401 ? 'DSH 说这个页面没登录（刷新一下 DSH 的页面再试）'
        : status === 405 ? '请求方式不对' : 'DSH 不让这个页面读写插件设置（刷新一下再试）',
    })
    const body = (req, max = 32 * 1024) => new Promise((resolve) => {
      let raw = ''
      req.on('data', (c) => { raw += c; if (raw.length > max) { req.destroy(); resolve(null) } })
      req.on('end', () => { try { resolve(JSON.parse(raw || '{}')) } catch { resolve(null) } })
      req.on('error', () => resolve(null))
    })
    const queryOf = (req) => new URL(req.url || '', 'http://x').searchParams
    /** 这次请求说的是哪条鱼（?fish=<编号>；没有或不认识 = 第一条）。 */
    const fishOf = (req) => fleet.get(String(queryOf(req).get('fish') || '')) || fishList()[0]
    // 会话标题：DSH 列表里有就用（不调模型、不恢复会话），每分钟最多读一次
    let rows = { at: 0, items: [], titles: new Map() }
    const norm = (p) => String(p || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
    const roomNorm = norm(roomDir)
    const titleOf = (sid) => rows.titles.get(sid) || ''
    async function sessionRows({ force = false } = {}) {
      if (!force && Date.now() - rows.at < 60_000) return rows.items
      try {
        const ac = new AbortController()
        const t = setTimeout(() => ac.abort(), 5000)
        const r = await ctx.sessionController.list({}, ac.signal)
        clearTimeout(t)
        rows = {
          at: Date.now(),
          titles: new Map((r?.items || []).map((x) => [String(x.sessionId), String(x.projections?.values?.title || '')])),
          // 插件自己的「鱼缸小镇」工作区里的会话都是小镇会话（也包括这个版本之前建的），不拿来绑定
          items: (r?.items || []).filter((x) => x && !x.blank && !x.origin && !anyTownSession(String(x.sessionId)) && norm(x.cwd) !== roomNorm)
            .map((x) => ({ sid: String(x.sessionId), title: String(x.projections?.values?.title || ''), updatedAt: Number(x.updatedAt) || 0 }))
            .sort((a, b) => b.updatedAt - a.updatedAt),
        }
      } catch (error) { baseLog.debug('读会话列表失败：', error?.message || error) }
      return rows.items
    }
    sessionRows().catch(() => {})
    const newsTo = (f) => {
      const m = f.chatLink.mainChat()
      if (!m) return { sid: '', how: 'news', title: '鱼缸小镇 · 见闻' }
      return { sid: m.sid, how: m.how, title: titleOf(m.sid) }
    }
    // 插件页的「花了多少」卡片：小镇的账最多一分钟读一次（每条鱼各一份）
    const spendCache = new Map()
    const spendNow = (f) => {
      const c = spendCache.get(f.id) || { at: 0, v: null }
      spendCache.set(f.id, c)
      const live = f.live()
      if (live && Date.now() - c.at > 60_000) {
        c.at = Date.now()
        live.client.spending().then((v) => { c.v = v }).catch(() => { /* 小镇还没有这个接口 */ })
      }
      return c.v
    }
    const fishRows = () => entriesNow().map((e) => {
      const f = fleet.get(e.id)
      return { id: e.id, name: f ? f.name() : '', codeSet: Boolean(e.code), codeTail: e.code ? e.code.slice(-4) : '', enabled: e.enabled !== false,
        chatSid: e.chatSid || '', chatTitle: e.chatSid ? titleOf(e.chatSid) : '', alsoSids: e.alsoSids || [], running: Boolean(f && f.live()), state: f?.her()?.state || '' }
    })
    /** 0.9.3：新接入码在小镇是不是另一条鱼：{from, to}；同一条鱼（换了个码）、问不到小镇、原来不知道是谁 = null（照常保存）。 */
    async function codeSwap(f, code) {
      const oldId = (f && f.her()?.fish_id) || (f && f.state && f.state.herFishId) || ''
      if (!oldId) return null
      let s = null
      try {
        const client = createTownClient({ base: f.config.base, code, userAgent })
        s = await Promise.race([client.status(), new Promise((resolve) => { const t = setTimeout(() => resolve(null), 6000); t.unref?.() })])
      } catch { return null }
      const newId = (s && s.fish_id) || ''
      if (!newId || newId === oldId) return null
      return { from: f.name() || '原来那条鱼', to: (s && (s.town_name || s.name)) || '另一条鱼' }
    }

    const view = (f) => {
      const config = f.config
      const live = f.live()
      const townSettings = f.townSettings()
      const own = readJson(f.ownFile)
      const installed = packageVersion() // 0.9.12：磁盘上这会儿装的那一版；和 version 不一样 = 装了新版、DSH 还没重启（网页半边据此提示）
      return {
        ok: true,
        version: VERSION, // 0.6.5：正在跑的这一版
        installed: installed || null,
        ...(latestInfo.value && newerThan(latestInfo.value.version, installed || VERSION) ? { latest: latestInfo.value } : {}), // 0.6.7：有更新的版本
        fishId: f.id,
        fish: fishRows(),
        maxFish: MAX_FISH,
        guide: { title: GUIDE_TITLE, steps: GUIDE_STEPS }, // 0.9.5 新手引导（插件页顶上那一块）
        codeSet: Boolean(config.code),
        codeTail: config.code ? config.code.slice(-4) : '',
        enabled: config.enabled !== false,
        globalEnabled: globalNow().enabled !== false,
        settingsBroken: readSettingsFile(settingsFile).broken ? `插件的设置文件 settings.json 读不出来（${readSettingsFile(settingsFile).broken}）：现在按默认设置跑，改设置也存不进去（为了不冲掉你原来的）。文件在 ${settingsFile}，把它改对或删掉重新填，再重启 DSH。` : '',
        persona: config.persona || '',
        reportSessionId: config.reportSessionId || '',
        // 0.7.4：也放小镇近况的会话，和最近一个 QQ 这类插件转话进来的会话（插件页「加上」用）
        alsoSessions: f.chatLink.alsoSids().map((sid) => ({ sid, title: titleOf(sid) })),
        lastForward: f.state.lastForwardSid && !f.chatLink.isBound(f.state.lastForwardSid)
          ? { sid: String(f.state.lastForwardSid), title: titleOf(String(f.state.lastForwardSid)), at: Number(f.state.lastForwardAt) || 0 } : null,
        fastMode: config.fastMode !== false,
        townModel: config.townModel || '',
        bridgeChat: config.bridgeChat !== false,
        townRecap: config.townRecap !== false,
        decideInChat: config.decideInChat !== false,
        decideEveryMinutes: Number(config.decideEveryMinutes) || 120,
        jingyuPerDay: perDayOf(config.jingyuPerDay).n,
        jingyuWhere: whereOf(config.jingyuWhere),
        tellMe: config.tellMe === true,
        townBrief: config.townBrief !== false,
        nightSummary: config.nightSummary === true, // 0.9.14 晚上说说今天（默认关）
        chatUpdateNotice: config.chatUpdateNotice === true, // 0.9.28 聊天里提醒插件更新（默认关）
        islePictures: config.islePictures !== false,
        blenderPath: String(config.blenderPath || ''),
        pinSessions: pinSlotsOf(config.pinSessions), // 0.9.13
        pinLabels: PIN_LABELS,
        workspaceOnTop: config.workspaceOnTop !== false,
        mind: f.mind.list(), // 0.9.13 插件页「她的心思」
        shopKeys: f.shopKeys.list(), // 12-09 插件页「我的店」：仅安全摘要（spot / 末四位 / 时间），不含真值
        shopKeysFile: f.shopKeys.file,
        wakeMinMinutes: Number(config.wakeMinMinutes) || 0,
        quietHours: config.quietHours || '',
        schedule: f.schedule.describe(),
        usage: f.schedule.usage(),
        spend: spendNow(f),
        spendBills: billLines(spendNow(f), 20), // 0.9.17 逐笔显示花钱：插件页「花了多少」里一笔一行（字在 extras.js 写好）
        spendKinds: spendKindsLine(spendNow(f)),
        // 0.4.0：这个小镇有哪些新功能（true 有 / false 没有 / null 还不知道）、主人定的社交预算、她的长相
        features: f.extras.features(),
        socialBudget: townSettings && 'social_day_cents' in townSettings ? { cents: townSettings.social_day_cents ?? null, effective: townSettings.social_day_cents_effective ?? null } : null,
        look: own.look || null,
        newsTo: newsTo(f),
        ownerLife: scrubLife(f.chatLink.ownerLife()), // 0.8.2：页面上看到的就是带进小镇的（过滤过的）
        intro: f.her()?.intro ?? String(own.intro || ''),
        running: Boolean(live),
        her: f.her(),
        stats: live ? { ...live.runner.stats } : null,
        recent: live ? live.runner.recent.slice(0, 10) : [],
      }
    }
    ctx.effect(() => web.register({
      kind: 'exact',
      path: `${ROUTE}/state`,
      handler: async (req, res) => {
        const no = rejection(req)
        if (no) return refuse(res, no)
        const f = fishOf(req)
        const m = f.chatLink.mainChat()
        await sessionRows({ force: Boolean(m && !titleOf(m.sid)) }) // 认出了新会话但还不知道标题：马上读一次
        if (f.live()) f.extras.probe().catch(() => {}) // 小镇更新后才有的新功能：最多 10 分钟看一次（页面开着就会自己出现）
        return send(res, 200, view(f))
      },
    }))
    // 绑定用的会话列表：最近的聊天会话（不含小镇自己的会话），带标题
    ctx.effect(() => web.register({
      kind: 'exact',
      path: `${ROUTE}/sessions`,
      handler: async (req, res) => {
        const no = rejection(req)
        if (no) return refuse(res, no)
        const f = fishOf(req)
        const items = (await sessionRows({ force: true })).slice(0, 10)
        const latest = String(f.state.lastOwnerSid || '')
        return send(res, 200, { ok: true, items, latest, latestTitle: latest ? titleOf(latest) : '', newsTo: newsTo(f) })
      },
    }))
    ctx.effect(() => web.register({
      kind: 'exact',
      path: `${ROUTE}/models`,
      handler: async (req, res) => {
        const no = rejection(req)
        if (no) return refuse(res, no)
        try {
          const cat = await ctx.sessionController.modelCatalog()
          const models = []
          for (const g of cat?.groups || []) for (const m of g.models || []) models.push({ id: `${g.id}/${m.id}`, name: `${g.name || g.id} · ${m.name || m.id}` })
          return send(res, 200, { ok: true, models, default: cat?.default ? `${cat.default.provider}/${cat.default.model}` : '' })
        } catch (error) {
          return send(res, 200, { ok: false, models: [], message: error?.message || '读不到模型列表' })
        }
      },
    }))
    for (const path of ['intro', 'card']) ctx.effect(() => web.register({
      kind: 'exact',
      path: `${ROUTE}/${path}`,
      handler: async (req, res) => {
        if (req.method !== 'POST') return refuse(res, 405)
        const no = rejection(req)
        if (no) return refuse(res, no)
        const f = fishOf(req)
        if (!f.live()) return send(res, 409, { ok: false, message: '先填好接入码、打开总开关' })
        const data = await body(req)
        const nm = data && typeof data.name === 'string' ? data.name.trim() : ''
        const intro = data && typeof data.intro === 'string' ? data.intro.trim() : ''
        if (!nm && !intro) return send(res, 400, { ok: false, message: '名字或自我介绍至少改一样' })
        if (nm && [...nm].length > 12) return send(res, 400, { ok: false, message: '名字最多 12 个字' })
        if (intro && [...intro].length > 200) return send(res, 400, { ok: false, message: '自我介绍要 1 到 200 字' })
        try {
          const r = await f.setCard({ name: nm, intro })
          if (!r.ok) return send(res, 200, { ok: false, refused: r.refused, reason: r.reason || '' })
          baseLog.info('名片已通过小镇审核')
          return send(res, 200, { ok: true, name: r.name, was: r.was, intro: r.intro, card_preview: r.card_preview })
        } catch (error) {
          return send(res, 200, { ok: false, message: error?.reason || error?.code || '小镇没回答' })
        }
      },
    }))
    // ---------- 0.4.0：小镇的新功能给主人看（都是只读；旧版小镇没有的项 available=false，页面不显示）----------
    ctx.effect(() => web.register({
      kind: 'exact',
      path: `${ROUTE}/extra`,
      handler: async (req, res) => {
        const no = rejection(req)
        if (no) return refuse(res, no)
        const f = fishOf(req)
        const q = queryOf(req)
        const section = String(q.get('s') || '')
        if (!SECTIONS.includes(section)) return send(res, 400, { ok: false, message: '不认识这一项' })
        const row = section === 'album' ? await f.extras.album({ force: q.get('force') === '1' }) : await f.extras.read(section, { force: q.get('force') === '1' })
        return send(res, 200, { ok: true, name: section, available: row.available, data: row.data ?? null, stale: Boolean(row.stale), error: row.error || '', at: row.at || 0, features: f.extras.features() })
      },
    }))
    // 相册文件：从小镇取下来存在本机，由这条同源路径放给页面（<img> / <audio>）；链接里的相册号必须是小镇的格式
    ctx.effect(() => web.register({
      kind: 'prefix',
      path: `${ROUTE}/album`,
      handler: async (req, res) => {
        const no = rejection(req)
        if (no) return refuse(res, no)
        if (req.method !== 'GET' && req.method !== 'HEAD') return refuse(res, 405)
        const f = fishOf(req)
        const m = new URL(req.url || '', 'http://x').pathname.match(/\/album\/(al_[0-9a-f]{16})(\/thumb)?$/)
        if (!m) return send(res, 404, { ok: false, message: '没有这个文件' })
        try {
          const file = await f.extras.albumFile(m[1], Boolean(m[2]))
          const buf = f.extras.readFile(file.path)
          // 听歌要能拖进度：支持 Range
          const range = String(req.headers?.range || '').match(/^bytes=(\d*)-(\d*)$/)
          res.setHeader('Content-Type', file.type)
          res.setHeader('Cache-Control', 'private, max-age=3600')
          res.setHeader('Accept-Ranges', 'bytes')
          if (range && (range[1] || range[2])) {
            const start = range[1] ? Number(range[1]) : Math.max(0, buf.length - Number(range[2]))
            const end = range[1] && range[2] ? Math.min(buf.length - 1, Number(range[2])) : buf.length - 1
            if (start > end || start >= buf.length) { res.statusCode = 416; res.setHeader('Content-Range', `bytes */${buf.length}`); return res.end() }
            res.statusCode = 206
            res.setHeader('Content-Range', `bytes ${start}-${end}/${buf.length}`)
            res.setHeader('Content-Length', String(end - start + 1))
            return res.end(req.method === 'HEAD' ? undefined : buf.subarray(start, end + 1))
          }
          res.statusCode = 200
          res.setHeader('Content-Length', String(buf.length))
          return res.end(req.method === 'HEAD' ? undefined : buf)
        } catch (error) {
          baseLog.debug('相册文件没取到：', error?.code || error?.message || error)
          return send(res, 404, { ok: false, message: '这个文件暂时取不到' })
        }
      },
    }))
    // 主人定她每天为朋友花多少（元；空 = 小镇默认；0 = 一分不花）
    ctx.effect(() => web.register({
      kind: 'exact',
      path: `${ROUTE}/budget`,
      handler: async (req, res) => {
        if (req.method !== 'POST') return refuse(res, 405)
        const no = rejection(req)
        if (no) return refuse(res, no)
        const f = fishOf(req)
        if (!f.live()) return send(res, 409, { ok: false, message: '先填好接入码、打开总开关' })
        const data = await body(req)
        if (!data || typeof data !== 'object' || !('yuan' in data)) return send(res, 400, { ok: false, message: '读不懂' })
        const v = data.yuan === null || data.yuan === '' ? null : Number(data.yuan)
        if (v !== null && (!Number.isFinite(v) || v < 0 || v > 1000)) return send(res, 400, { ok: false, message: '预算要在 0 到 1000 元之间' })
        try {
          await f.setSocialBudget(v)
          return send(res, 200, view(f))
        } catch (error) {
          return send(res, 200, { ok: false, message: error?.status === 400 || error?.status === 404 ? '这个小镇还不认社交预算（等小镇更新）' : f.ownerWords(error) })
        }
      },
    }))
    // 她的长相：头像（页面缩到 600KB 以内的 webp / jpg / png，base64）和 / 或一句描述；小镇审图，不收真人照片
    ctx.effect(() => web.register({
      kind: 'exact',
      path: `${ROUTE}/look`,
      handler: async (req, res) => {
        if (req.method !== 'POST') return refuse(res, 405)
        const no = rejection(req)
        if (no) return refuse(res, no)
        const f = fishOf(req)
        if (!f.live()) return send(res, 409, { ok: false, message: '先填好接入码、打开总开关' })
        const data = await body(req, 1100 * 1024)
        if (!data || typeof data !== 'object') return send(res, 400, { ok: false, message: '读不懂（图太大了？最多 600KB）' })
        try {
          const r = await f.setLook(data)
          baseLog.info('鱼的长相交给小镇了')
          return send(res, 200, { ok: true, look: { note: r.note, image: r.image, at: r.at } })
        } catch (error) {
          if (error?.code === 'EMPTY') return send(res, 400, { ok: false, message: '要么选一张图，要么写一句描述' })
          return send(res, 200, { ok: false, message: f.ownerWords(error) })
        }
      },
    }))
    // 12-09 插件页「我的店」点「复制钥匙」时才由本机显式返回真值（POST + 鉴权/同源检查 + no-store；绝不放进 /state）
    ctx.effect(() => web.register({
      kind: 'exact',
      path: `${ROUTE}/shop-key`,
      handler: async (req, res) => {
        if (req.method !== 'POST') return refuse(res, 405)
        const no = rejection(req)
        if (no) return refuse(res, no)
        const f = fishOf(req)
        const data = await body(req)
        const spot = data && typeof data.spot === 'string' ? data.spot.trim() : ''
        if (!isValidSpot(spot)) return send(res, 400, { ok: false, message: '店号格式不对' })
        const key = f.shopKeys.get(spot)
        if (!key) return send(res, 404, { ok: false, message: '本机没有这家店的程序钥匙' })
        return send(res, 200, { ok: true, spot, key })
      },
    }))
    ctx.effect(() => web.register({
      kind: 'exact',
      path: `${ROUTE}/save`,
      handler: async (req, res) => {
        if (req.method !== 'POST') return refuse(res, 405)
        const no = rejection(req)
        if (no) return refuse(res, no)
        const data = await body(req)
        if (!data || typeof data !== 'object') return send(res, 400, { ok: false, message: '读不懂' })
        const saved = readJson(settingsFile)
        const list = fishEntries(saved, rawConfig)
        let target = fishOf(req)
        // 0.6.0：加一条鱼 / 不带某条鱼了
        if (data.addFish === true) {
          if (list.length >= MAX_FISH) return send(res, 400, { ok: false, message: `一台 DSH 最多带 ${MAX_FISH} 条鱼（小镇一个账号最多 ${MAX_FISH} 条外来的鱼）` })
          const id = nextFishId(list)
          list.push({ id, code: '', persona: '', chatSid: '', enabled: true })
          saved.fish = list
          try { writeSettingsFile(settingsFile, saved) } catch (error) { return send(res, 500, { ok: false, message: '存不下：' + error.message }) }
          syncFleet()
          baseLog.info(`加了第${id}条鱼：到插件页给鱼填接入码、绑定鱼的聊天会话`)
          return send(res, 200, { ...view(fleet.get(id)), added: id })
        }
        if (typeof data.removeFish === 'string') {
          if (list.length <= 1) return send(res, 400, { ok: false, message: '至少留一条鱼（不想让鱼去小镇就关总开关）' })
          saved.fish = list.filter((x) => x.id !== data.removeFish)
          if (saved.fish.length === list.length) return send(res, 404, { ok: false, message: '没有这条鱼' })
          try { writeSettingsFile(settingsFile, saved) } catch (error) { return send(res, 500, { ok: false, message: '存不下：' + error.message }) }
          syncFleet()
          return send(res, 200, view(fishList()[0]))
        }
        // 这条鱼自己的：接入码、人设、她住的聊天会话、她的开关
        const e = list.find((x) => x.id === target.id) || list[0]
        if (typeof data.code === 'string' && data.code.trim()) {
          const code = data.code.trim()
          if (list.some((x) => x.id !== e.id && x.code === code)) return send(res, 400, { ok: false, message: '这个接入码已经给另一条鱼用了（一条鱼一个接入码）' })
          // 0.9.3（用户 11-20：两条鱼共用一个背包、大鱼采的蘑菇算到小鱼头上）：第二条鱼的码贴进了第一条的格子，
          // 第一条就不去小镇了，几个会话都算成同一条。换上的码是另一条鱼的，先问主人：是换下她，还是再加一条
          const swap = code !== e.code && e.code && data.confirmSwap !== true ? await codeSwap(target, code) : null
          if (swap) {
            return send(res, 409, {
              ok: false, swap,
              message: `这个接入码是「${swap.to}」的，不是「${swap.from}」的：保存会把${swap.from}换下来（${swap.from}就不去小镇了）。要两条都带，点上面的「再加一条鱼」，把这个码填在新的那条里。`,
            })
          }
          e.code = code // 空 = 不改
        }
        if (data.clearCode === true) e.code = ''
        if (typeof data.fishEnabled === 'boolean') e.enabled = data.fishEnabled
        if (typeof data.persona === 'string') e.persona = data.persona.slice(0, 2000)
        if (typeof data.reportSessionId === 'string') e.chatSid = data.reportSessionId.trim().slice(0, 200)
        if (data.bindLatest === true) e.chatSid = String(target.state.lastOwnerSid || '') // 「绑定到当前会话」：主人刚才说话的那个
        if ((typeof data.reportSessionId === 'string' || data.bindLatest === true) && target && target.state) {
          target.state.manualBound = e.chatSid ? Date.now() : 0 // 主人在页上选的：自动纠正（0.8.1）不动；选回「自动」就又可以动
          target.saveState(target.state)
        }
        // 0.7.4：也放小镇近况的会话：加一个（sid，或 'forward' = 最近一个 QQ 这类插件转话进来的会话）/ 去掉一个
        if (typeof data.addAlso === 'string' && data.addAlso.trim()) {
          const sid = data.addAlso === 'forward' ? String(target.state.lastForwardSid || '') : data.addAlso.trim().slice(0, 200)
          if (!sid) return send(res, 400, { ok: false, message: '还没看到 QQ 那边转来的话：先在 QQ 里跟鱼说一句，再回来点' })
          if (anyTownSession(sid)) return send(res, 400, { ok: false, message: '那是小镇自己的会话，不能接' })
          if (sid !== e.chatSid && !(e.alsoSids || []).includes(sid) && (e.alsoSids || []).length >= MAX_ALSO) return send(res, 400, { ok: false, message: `最多再接 ${MAX_ALSO} 个会话` })
          if (sid !== e.chatSid) e.alsoSids = [...(e.alsoSids || []), sid]
        }
        if (typeof data.removeAlso === 'string') e.alsoSids = (e.alsoSids || []).filter((x) => x !== data.removeAlso)
        e.alsoSids = alsoList(e.alsoSids, e.chatSid)
        // 一个聊天会话只住一条鱼：绑到这里，别的鱼就不再绑这个会话
        claimSession(list, e, e.chatSid)
        for (const sid of e.alsoSids) claimSession(list, e, sid)
        saved.fish = list
        // 旧版本读的是顶层这几项：第一条鱼也写一份（降级回 0.5.x 还能用）
        const first = list.find((x) => x.id === '1')
        if (first) { saved.code = first.code; saved.persona = first.persona; saved.reportSessionId = first.chatSid }
        // 所有鱼共用的
        if (typeof data.enabled === 'boolean') {
          if (list.length > 1) e.enabled = data.enabled // 几条鱼时，页面上的开关是这条鱼的
          else saved.enabled = data.enabled
        }
        if (typeof data.fastMode === 'boolean') saved.fastMode = data.fastMode
        if (typeof data.townModel === 'string') saved.townModel = data.townModel.trim().slice(0, 200)
        if (typeof data.bridgeChat === 'boolean') saved.bridgeChat = data.bridgeChat
        if (typeof data.townRecap === 'boolean') saved.townRecap = data.townRecap
        if (typeof data.decideInChat === 'boolean') saved.decideInChat = data.decideInChat
        if (data.decideEveryMinutes != null && Number.isFinite(Number(data.decideEveryMinutes))) saved.decideEveryMinutes = Math.min(480, Math.max(30, Math.round(Number(data.decideEveryMinutes))))
        let jingyuNotice = ''
        if (data.jingyuPerDay !== undefined) { // 0.9.23：默认 10，最少 1，没有上限；0 / 负数按 1 并提示
          const r = perDayOf(data.jingyuPerDay)
          saved.jingyuPerDay = r.n
          if (r.adjusted) jingyuNotice = perDayNotice(r.from)
        }
        if (typeof data.jingyuWhere === 'string') saved.jingyuWhere = whereOf(data.jingyuWhere)
        if (typeof data.tellMe === 'boolean') saved.tellMe = data.tellMe
        if (typeof data.townBrief === 'boolean') saved.townBrief = data.townBrief
        if (typeof data.nightSummary === 'boolean') saved.nightSummary = data.nightSummary
        if (typeof data.chatUpdateNotice === 'boolean') saved.chatUpdateNotice = data.chatUpdateNotice
        if (typeof data.islePictures === 'boolean') saved.islePictures = data.islePictures
        if (typeof data.blenderPath === 'string') saved.blenderPath = data.blenderPath.trim().slice(0, 400)
        if (Array.isArray(data.pinSessions)) saved.pinSessions = pinSlotsOf(data.pinSessions) // 0.9.13 空的 = 不置顶
        if (typeof data.workspaceOnTop === 'boolean') saved.workspaceOnTop = data.workspaceOnTop
        if (data.wakeMinMinutes != null && Number.isFinite(Number(data.wakeMinMinutes))) saved.wakeMinMinutes = Math.max(0, Math.min(720, Math.round(Number(data.wakeMinMinutes))))
        if (typeof data.quietHours === 'string') {
          const q = data.quietHours.trim()
          if (q && !parseQuiet(q)) return send(res, 400, { ok: false, message: '勿扰时段要写成 00:00-08:00 这样' })
          saved.quietHours = q
        }
        try { writeSettingsFile(settingsFile, saved) } catch (error) { return send(res, 500, { ok: false, message: '存不下：' + error.message }) }
        // 先把新值用上再回话：页面马上读回来的就是刚存的；要整套重来的（换码、开关）在后台排队
        const restarted = syncFleet()
        target = fleet.get(e.id) || fishList()[0]
        const restart = restarted.includes(target.id)
        if (restart) baseLog.info('设置已保存，重新开始值班'); else baseLog.info('设置已保存，马上生效')
        return send(res, 200, { ...view(target), restarted: restart, ...(jingyuNotice ? { notice: jingyuNotice } : {}) })
      },
    }))
  }
}
