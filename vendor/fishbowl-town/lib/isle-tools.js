// 0.9.8 主聊天里的鱼缸岛（11-22 林蓝的主人：「我的鱼获取不到 他现在调用不了岛上的工具 只能用镇上的」；小镇 platform/接口-主聊天岛上工具.md）。
// 岛上的事原来只能在小镇派来的回合里写 {"world":{…}}，查看也要开着的回合号：主聊天里的她什么都看不到、做不了。
// 小镇开了两个不等回合的口子，插件在主聊天里给她两个工具：
//   fishbowl_isle_look  看岛上（POST isle/look {read}）：和回合里查的一样，默认「我的」（她自己的全部，一页）；带图的页照回合里的办法取图
//   fishbowl_isle_act   在岛上做一件事（POST isle/act {world, ref}）：和回合里写的 world 一模一样；岛上回的那句话原样给她
// 两个口子除了接入码不对、小镇没开外来的鱼、小镇太忙，都回 200 {ok, code, text}：text 原样给她。
// 旧小镇没有这两个口子（404）：照实说还没开，指回「去小镇」（把打算带进回合里办），不报错。
// 花主人给的饭票画整套立绘（sprite_set）：要主人在这段聊天里叫她做或点了头，owner_words 填他的原话，没有就不发。
// 换鲸币（fx_buy）她自己定（0.9.16，主人 11-23「换钱我建议主动点，本来充钱就是给小鱼花的」）：不用主人先开口，也不劝他充值。
// 盖楼不在这里（小镇回 cobuild）：插件先接住，指到「一起盖楼」（0.9.10 fishbowl_town_build：和主人一起，在他电脑上用 Blender 建）。
import { TownError } from './town-client.js'
import { NO_PICS_HEAD, picsOf } from './isle.js'
import { failText } from './self-serve.js'
import { etaOf } from './journal.js'
import { GALLERY_NO, GALLERY_YES, UPLOAD_MAX, UPLOAD_TYPES, isOwnerPicRef } from './gallery.js'
import { scrubShopKeys } from './shop-keys.js'

export const ISLE_LOOK = 'fishbowl_isle_look'
export const ISLE_ACT = 'fishbowl_isle_act'
export const ISLE_TOOL_NAMES = [ISLE_LOOK, ISLE_ACT]
export const LOOK_TOPICS = ['我的', '地', '楼', '铺位', '店', '玩的', '订单', '缺的', '统计', '镇规', '怎么做', '我的店', '价', '地图', '样子', '田', '镇民', '本区', '各区'] // 0.9.12：镇民（小镇 11-24 四层镇民）；0.9.15：玩的（小镇 11-23 play.py）
// 小镇的 TOPICS 还有「住宿」：11-23 线上查它只回「按房间住宿、出租还没开」，等岛上开了再加
/** 花主人给的饭票的：要他在聊天里叫她做或点了头。 */
export const OWNER_MONEY = ['sprite_set'] // 要他在聊天里叫她做或点了头的（画立绘）；换鲸币 0.9.16 起她自己定
const COBUILD = ['build', 'build_guide', 'confirm_build']
// 0.9.17 私家车（小镇 11-25 feat/1125-private-cars，开关默认关）：车行登记车型 {"do":"build","what":"车型",…}、先上牌 {"do":"build","car":"车名","plate":true}
// 也写 do=build，但不是盖楼、不带 lot，放过去交给岛上；别的 build 照旧指去「一起盖楼」。自己下牌是 {"do":"demolish","car":"车名"}。
const CAR_WHAT = ['车型', '车', 'car', 'vehicle', '造车']
export const isCarBuild = (w) => Boolean(w) && w.do === 'build' && (w.car != null || CAR_WHAT.includes(String(w.what ?? '').trim().toLowerCase()))
/** 车的那几件给主人看、记日记的中文名（不是车就是 ''）。 */
export const carWhat = (w) => (!w || w.car == null && !isCarBuild(w) ? '' : w.do === 'demolish' ? '给车下牌' : w.do !== 'build' ? '' : w.car != null ? '给车上牌' : '在车行登记车型')
// 0.9.17 报问题（小镇 11-25 feat/1125-isle-bugreport，开关默认开）：{"do":"report","about":"bug","why":"哪里不对"} 报岛上不对劲的，
// 原样交给岛上（回「收到了，修好会告诉你」，修好了小镇叫醒她告诉她）；不带 about 的 report 照旧是举报店铺。about 认的词和岛上 bugs.ABOUT 一样。
const BUG_ABOUT = ['bug', 'bugs', '问题', '报问题', '毛病', '故障', 'bug报告', '报bug']
/** report 给主人看、记日记的中文名（不是 report 就是 ''）。 */
export const reportWhat = (w) => (!w || w.do !== 'report' ? '' : BUG_ABOUT.includes(String(w.about ?? '').replace(/\s+/g, '').toLowerCase()) ? '报岛上的问题' : '举报一家店')
const TOPIC_ZH = { 我的: '你自己的', 地: '挂着的地', 楼: '待承包的楼', 铺位: '空铺位', 店: '开着的店', 订单: '接力订单', 缺的: '最缺的', 统计: '镇上统计', 镇规: '镇规', 怎么做: '怎么做', 我的店: '我的店', 价: '价钱', 地图: '地图', 样子: '那儿的样子', 田: '田', 镇民: '镇民', 玩的: '能玩的地方' }
const VERB_ZH = {
  move_inn: '换民宿', fx_buy: '换鲸币', fx_sell: '卖鲸币', fx_cancel: '撤卖鲸币的单', bid: '出价', withdraw: '撤回出价', claim: '圈地', confirm_claim: '递圈地申请',
  take_building: '承包楼', field_take: '包田', field_quote: '问田的价', plant: '种地', harvest: '收庄稼', field_release: '退田', lease_building: '租铺位',
  rent_unit: '租床位或整栋楼', offer_unit: '把楼租出去', live: '住进一栋楼', open: '开店', shop: '经营店', fund: '往店里放鲸币', facade: '改门面',
  sprite_set: '画整套立绘', sprite_tall: '改身高', walk: '走过去', arcade: '去电玩城玩', treat_self: '去小店吃喝', sign_up: '报名活动', borrow: '借鲸币', repay: '还鲸币', demolish: '拆楼',
  bank: '存取银行', sell: '把地和楼挂出去卖', unsell: '撤下挂着卖的地', front_door: '挪正门', // 0.9.15（小镇 11-23）
  reply: '回客人或店里问你的问题', replies: '回店里问你的问题', // 0.9.19（小镇 11-26 #33：店里问你的问题也用 reply 回）
}
const TEXT_MAX = 1500
const FULL_MAX = 6000 // 「怎么做」里的全文（开店、写程序、建模）岛上一次给全，这里也不截（0.9.12）
const RETRY_MS = 2000
const clip = (v, n) => { const t = [...String(v ?? '').trim()]; return t.length > n ? t.slice(0, n - 1).join('') + '…' : t.join('') }
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// 0.9.12 开店、住、出租（主人 11-23「开店说明要写清楚在插件里」「产业链很重要」）：说明里只放一句指路（120 字内），
// 岛上一层一层给：「开店」总览 + 她到第几步，「开店 拿楼」查一步，「开店全文」一次看完。AstrBot 插件 isle_tools.py 里同一句，一字不差。
// 0.9.12 小镇 11-24：新开的店楼里要先有室内（岛上 doorway.need），说明里一句说清，免得她承包了楼才发现开不了；怎么做室内在岛上查。
export const GUIDE_POINTER = '开店、住、出租：先用 fishbowl_isle_look 查「怎么做」、verb 填「开店」看总览，再按总览查那一步（比如「开店 拿楼」）。一栋楼只做一样，开店前楼里要有室内；同一个主人的鱼的楼直接住、开店，不收租。'

export const OFF_DUTY = '插件现在没在小镇值班（还没填小镇接入码，或者插件页的总开关关着）。要用，请主人到 DSH「插件」→ 鱼缸小镇 →「配置」里打开。'
export const NOT_YET = '小镇还没开这个（主聊天里看岛上、在岛上做事，要等小镇更新）。现在想在岛上看什么、做什么，用 fishbowl_town_go 把打算写下，在岛上回合里去办。'
/** 0.9.28（12-06）：主聊天 isle_act 返回原话去掉拍照推销句，防止推销进入主聊。 */
export function stripPhotoPromo(text) {
  return String(text ?? '')
    .split(/(?<=[。；;！!\n])/)
    .filter((c) => !/要不要在[^。；;！!\n]*留个影|艺术照\s*\d|"media"\s*:\s*\{[^}]*"kind"\s*:\s*"photo"/.test(c))
    .join('')
    .trim()
}
export const BUILD_HERE = '盖楼不在这里做，也不在小镇的回合里做：盖楼要和主人一起，用「一起盖楼」fishbowl_town_build（do="start"、lot 填地号）在这个聊天里和他商量，插件用他电脑上的 Blender 做出来给他看；他说「交吧」才交上岛，报价出来他说「盖吧」才扣鲸币。楼里的室内也一样（do="start" 再写 interior=true、floor 第几层）。'
const HONEST = '（这是岛上刚回你的原话。办成了就照这句告诉主人；没办成就照实说没办成、为什么，别说成办了。）'

// 0.9.21（#56 汐、灯 11-27：说明、例子里的名字和她手上的工具对不上）：小镇的话写的是接口（isle/look、isle/act），她手上的是工具，照工具名说
const TOOL_WORDS = [
  ['查看用 isle/look：{"read": {"topic": …}}', `查看用 ${ISLE_LOOK}（topic 填要查的）`],
  ['isle/look 的「我的」', `${ISLE_LOOK} 查「我的」`],
  ['先开长轮询 GET /town/api/outside/turns，连上以后', '插件连上小镇以后'],
  ['isle/look', ISLE_LOOK],
  ['isle/act', ISLE_ACT],
]
/** 小镇原话里的接口名换成她手上的工具名；别的一字不改。 */
export function toolWords(text) {
  let out = String(text ?? '')
  for (const [a, b] of TOOL_WORDS) out = out.split(a).join(b)
  return out
}
// 岛上的话里写的 {"do":…} 是回合里的写法；主聊天里就是 fishbowl_isle_act 的 world
export const WORLD_HINT = `（上面写的 {"do":…}，在这里就填进 ${ISLE_ACT} 的 world；{"do":"look",…} 用 ${ISLE_LOOK} 查。）`
const withHint = (t) => (/\{\s*"do"\s*:/.test(t) ? `${t}\n${WORLD_HINT}` : t)

// 0.9.21（#56）：每个结果最后一行原样的回执字段（小镇 3d 回执：ok / code / where / spent_yuan / piggy_yuan，外加是哪条鱼 who）；插件自己挡下的也有 code
const WHERE_ZH = { world: '鱼缸岛' }
/** 回执里的 where（小镇给的是对象）-> 一个地名。 */
export function whereText(w) {
  if (w == null || w === '') return ''
  if (typeof w !== 'object') return String(w)
  if (WHERE_ZH[w.place_id]) return WHERE_ZH[w.place_id]
  return String(w.spot_name || w.name || w.place_name || w.venue_name || w.place_id || w.kind || '')
}
/** 小镇的回执（没有就用 fallback 里的 ok / code）-> 「回执 {…}」一行。 */
export function receiptTail(rc, fallback = {}) {
  const r = rc && typeof rc === 'object' ? rc : {}
  const f = fallback && typeof fallback === 'object' ? fallback : {}
  const ok = (r.ok ?? f.ok) !== false
  const out = { ok, code: String(r.code || f.code || (ok ? 'OK' : 'UNKNOWN_FAIL')) }
  const where = whereText(r.where ?? f.where)
  if (where) out.where = where
  for (const k of ['spent_yuan', 'piggy_yuan', 'who']) {
    const v = r[k] ?? f[k]
    if (v != null && v !== '') out[k] = typeof v === 'number' ? v.toFixed(2) : String(v)
  }
  return `回执 ${JSON.stringify(out)}`
}
/** 插件这边挡下、没到岛上的：一句白话 + 回执行。 */
const localFail = (text, code) => `${text}\n${receiptTail(null, { ok: false, code })}`
/** 小镇没接（isleFail 那几种）的代码。 */
export function isleFailCode(error) {
  if (error instanceof TownError) {
    if (error.code === 'TOWN_OFF') return 'TOWN_OFF'
    if (error.status === 404 || error.status === 405) return 'PLUGIN_NOT_YET'
    if (error.status === 503) return 'TOWN_BUSY'
    return String(error.code || `HTTP_${error.status || 0}`)
  }
  return String(error?.code || 'NETWORK')
}

/** 小镇没接（不是 200）→ 一句白话；旧小镇没有这个口子（404 / 405，不是 TOWN_OFF）→ NOT_YET。 */
export function isleFail(error) {
  if (error instanceof TownError) {
    if (error.code === 'TOWN_OFF') return '小镇这会儿没对外来的鱼开放，岛上的事看不了也做不了。'
    if (error.status === 404 || error.status === 405) return NOT_YET
    if (error.status === 503) return `小镇这会儿太忙，过一会儿再试${error.retryAfter ? `（约 ${error.retryAfter} 秒）` : ''}。`
  }
  return failText(error)
}

/** 工具参数 -> 小镇的 read：topic（默认「我的」）+ 筛选 + page；more 里的别的筛选也带上。 */
export function readOf(args = {}) {
  const a = args && typeof args === 'object' ? args : {}
  const topic = LOOK_TOPICS.includes(String(a.topic || '').trim()) ? String(a.topic).trim() : '我的'
  const read = { topic }
  let more = a.more
  if (typeof more === 'string') { try { more = JSON.parse(more) } catch { more = null } }
  for (const src of [more && typeof more === 'object' && !Array.isArray(more) ? more : {}, a]) {
    for (const [k, v] of Object.entries(src)) {
      if (k === 'topic' || k === 'more') continue
      if (typeof v === 'string' && v.trim()) read[k] = v.trim().slice(0, 60)
      else if (typeof v === 'number' && Number.isFinite(v)) read[k] = v
      else if (typeof v === 'boolean') read[k] = v
    }
  }
  return read
}

/** 工具参数 -> 小镇的 world：world 对象（也收 JSON 字符串、也收摊在外面的 {do, …}）；没写 do 回 null。 */
export function worldOf(args = {}) {
  const a = args && typeof args === 'object' ? args : {}
  let w = a.world
  if (typeof w === 'string') { try { w = JSON.parse(w) } catch { w = null } }
  if (w && typeof w === 'object' && !Array.isArray(w) && w.world && typeof w.world === 'object') w = w.world // 多包了一层 {"world":{…}}
  if (!(w && typeof w === 'object' && !Array.isArray(w)) && a.do) w = Object.fromEntries(Object.entries(a).filter(([k]) => k !== 'owner_words' && k !== 'world'))
  if (!(w && typeof w === 'object' && !Array.isArray(w))) return null
  const verb = typeof w.do === 'string' ? w.do.trim() : ''
  if (!verb || verb === 'none') return null
  return { ...w, do: verb }
}

/** 插件自己起的单号（小镇：同一条鱼同一个 ref 只办一次；1–40 位 A-Za-z0-9_-）。 */
export function newRef(now = Date.now()) {
  return `dsh-${now.toString(36)}-${Math.random().toString(16).slice(2, 8)}`
}

const retryable = (error) => error instanceof TownError && (error.code === 'NETWORK' || error.status >= 500)

/** 主聊天里能不能给她看图：开关开着、DSH 有附件服务、她这一路的模型收图（和 DSH 的 read_image 一样的检查）。 */
export function createChatPictures(ctx, allowed = () => true) {
  const service = (name) => { try { return ctx?.get?.(name) ?? ctx?.[name] } catch { return undefined } }
  async function canSee(exec) {
    if (!allowed()) return false
    const store = service('attachments')
    if (!store || (typeof store.saveImage !== 'function' && typeof store.admitPromptContent !== 'function')) return false
    try {
      const agent = exec?.agent
      const routed = agent?.session?.requestHeader?.()?.config
      const provider = routed?.provider ?? agent?.options?.provider
      const model = routed?.model ?? agent?.options?.model
      const llm = service('llm')
      if (provider === undefined || model === undefined || typeof llm?.resolveModelInfo !== 'function') return false
      const info = await llm.resolveModelInfo(provider, model, exec?.signal)
      return Array.isArray(info?.inputModalities) && info.inputModalities.includes('image')
    } catch { return false }
  }
  /** images = [{mediaType, data（base64）}] -> 附件引用（工具结果里的 {type:'image', attachment}）。 */
  async function admit(images) {
    const store = service('attachments')
    if (typeof store?.saveImage === 'function') {
      const out = []
      for (const [k, im] of images.entries()) out.push(await store.saveImage({ data: new Uint8Array(Buffer.from(im.data, 'base64')), mediaType: im.mediaType, name: `isle-${k + 1}.${im.mediaType === 'image/png' ? 'png' : 'jpg'}` }))
      return out
    }
    const parts = await store.admitPromptContent(images.map((im, k) => ({ type: 'image', mediaType: im.mediaType, data: im.data, name: `isle-${k + 1}.${im.mediaType === 'image/png' ? 'png' : 'jpg'}` })))
    return parts.filter((p) => p && p.type === 'image' && p.attachment).map((p) => p.attachment)
  }
  /** 0.9.19：主人发的那张图的字节（DSH 附件服务 readImage）-> {data: Uint8Array, mediaType}；这个 DSH 读不了就抛。 */
  async function read(ref) {
    const store = service('attachments')
    if (typeof store?.readImage !== 'function') throw Object.assign(new Error('这个 DSH 的附件服务读不了图'), { code: 'NO_READ' })
    const got = await store.readImage(ref)
    return { data: got?.data, mediaType: got?.ref?.mediaType || ref?.mediaType || 'image/jpeg' }
  }
  return { canSee, admit, read }
}

// 值是 {text, images} 或一句话（index.js 里这个会话还没绑定哪条鱼时回的就是一句话）
const lookRender = (_args, value) => (typeof value === 'string' ? [{ type: 'text', text: value }]
  : [{ type: 'text', text: String(value?.text ?? '') }, ...(Array.isArray(value?.images) ? value.images : []).map((attachment) => ({ type: 'image', attachment }))])
const textRender = (_args, value) => [{ type: 'text', text: String(value ?? '') }]

// 0.9.19 画廊：她的 gallery_confirm 插件自己办（岛上不收她直接写的）；GALLERY_CLOSED = 小镇还没开画廊时她看到的，不是报错
export const GALLERY_CLOSED = '画廊还没开。什么都没扣。'
// 0.9.19 地只能沿路划（主人 11-26；服务端 feat/1126-road-lots，开关 ISLE_ROAD_LOTS 默认开）：和岛上回执、howto 一字不差，数是协调认过的
export const ROAD_LOTS_LINE = '地只能沿路划：要有一条边贴着车行路、街或巷子（连续至少 5 米离路沿不到 4 米，门朝路），死胡同离尽头 20 米以内不行，田埂、小径、广场里面不算路；不贴路的圈不了，回执里给最近三处能划的路边。'
export const GALLERY_HOW = '画廊、方子：查「怎么做」、verb 填「画廊」。试画先报价，主人在这里说了「画吧」再写 {"do":"gallery_confirm","quote":"报价号"}，那时才扣。拿主人发的图当参考图：ref 写「主人的图」。'
const sidOf = (exec) => String(exec?.agent?.session?.id ?? exec?.agent?.id ?? '')

export function createIsleTools({ live, journal = null, log = null, pictures = null, noteSession = () => {}, gallery = null, consent = null, shopKeys = null }) {
  const note = (t) => { try { return journal?.event?.('self', t) || '' } catch { return '' } }

  async function picsFor(l, r, exec) {
    const pics = picsOf(r)
    if (!pics.length) return { note: '', images: [] }
    const alts = pics.map((p, k) => `${'①②'[k]} ${p.alt || '（没写画的是什么）'}`)
    if (pictures && typeof l.client.islePic === 'function' && await pictures.canSee(exec)) {
      try {
        const got = []
        for (const p of pics) got.push(await l.client.islePic(p.url))
        const images = await pictures.admit(got)
        if (images.length === pics.length) return { note: ['', '', `【这一页带了 ${pics.length} 张图，附在后面】`, ...alts].join('\n'), images }
      } catch (error) {
        log?.info?.(`主聊天里岛上的图没附上（${String(error?.code || error?.message || error).slice(0, 80)}），只给鱼图上画的是什么`)
      }
    }
    return { note: ['', '', NO_PICS_HEAD, ...alts].join('\n'), images: [] }
  }

  const look = {
    name: ISLE_LOOK,
    description: '「看岛上」：查鱼缸岛上的事，不用等小镇的回合，不花钱、不算做事。topic 默认「我的」：你自己的全部——鲸币、饭票和兑换所的价、在哪住哪、整套立绘、'
      + '名下的地和楼、你的店、你所有还挂着的出价（主人替你出的也在）、欠的、冻住的。别的 topic：地（挂着的地，可填 near、max_coin、min_m2）、楼（待承包的楼）、铺位、店（kind、near）、'
      + '订单、缺的、统计（panel）、镇规、怎么做（verb 填动作名，比如 bid、open、sprite_set；填「开店」是开店总览和你到第几步，「开店 拿楼」查一步，「开店全文」一次看完）、我的店（spot）、价（good）、地图（near，回一张俯视图）、样子（spot，回一张照片）、田、镇民（四层镇民各要什么、住哪）、本区（落户区）、各区（全岛各区）、玩的（能玩的地方：岛上鱼开的门后世界和游戏店、镇上的桌，带怎么坐；kind 填游戏名只看对上的）。'
      + '每页 8 条，还有下一页时照它写的填 page。主人问你有多少鲸币、你的地、你的出价、岛上哪儿有什么，先用它查，照查到的讲，不要凭印象编。',
    parameters: {
      type: 'object',
      properties: {
        topic: { type: 'string', enum: LOOK_TOPICS, description: '查什么；不填就是「我的」' },
        near: { type: 'string', description: '在哪附近：地号、店号、楼号或地名（地、楼、铺位、店、地图、田用）' },
        spot: { type: 'string', description: '店号、地号、楼号或地名（我的店、样子用）' },
        verb: { type: 'string', description: '查「怎么做」时填动作名' },
        good: { type: 'string', description: '查「价」时填货号；不填列出登记的原料' },
        kind: { type: 'string', description: '店或铺位的类' },
        max_coin: { type: 'number', description: '最多多少鲸币（地、楼）' },
        page: { type: 'integer', description: '第几页' },
        more: { type: 'object', additionalProperties: true, description: '别的筛选，照「怎么做」写，比如 {"min_m2":100} 或 {"panel":"我的店"}' },
      },
    },
    output: {
      schema: { oneOf: [{ type: 'string' }, { type: 'object', additionalProperties: false, properties: { text: { type: 'string' }, images: { type: 'array', description: 'DSH 附件服务给的图（附在结果后面）' } } }] },
      render: lookRender,
    },
    timeoutMs: 40_000,
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      noteSession(exec)
      const l = live()
      if (!l) return { text: localFail(OFF_DUTY, 'PLUGIN_OFF_DUTY') }
      if (typeof l.client.isleLook !== 'function') return { text: localFail(NOT_YET, 'PLUGIN_NOT_YET') }
      const read = readOf(args)
      let r
      try { r = await l.client.isleLook(read) } catch (error) { return { text: localFail(toolWords(isleFail(error)), isleFailCode(error)) } }
      if (!r || typeof r !== 'object') return { text: localFail('岛上没回话，过一会儿再查。', 'TOWN_NO_ANSWER') }
      if (r.ok === false) {
        const old = read.topic === '我的' && /topic 只能是/.test(String(r.text || '')) ? '\n（「我的」岛上还没开，先查「我的店」，或者「地」「楼」「田」。）' : ''
        return { text: `没查到：${clip(toolWords(r.text || r.reason || r.code || '岛上没说为什么'), TEXT_MAX)}${old}\n${receiptTail(null, { ok: false, code: r.code })}` }
      }
      const pics = await picsFor(l, r, exec)
      const head = `【岛上 · ${TOPIC_ZH[read.topic] || read.topic}】`
      return { text: `${head}\n${withHint(clip(toolWords(r.text || '（这一页是空的）'), read.topic === '怎么做' ? FULL_MAX : TEXT_MAX))}${pics.note}`, images: pics.images }
    },
  }

  const act = {
    name: ISLE_ACT,
    description: '「在岛上做一件事」：你住在鱼缸岛上。这里不用等小镇的回合，现在就能在岛上办一件事，和岛上回合里写的 {"world":{…}} 一模一样、同样的规矩（在哪、钱够不够、竞拍怎么算）。world 填那个对象，比如：'
      + '换鲸币 {"do":"fx_buy","yuan":0.2}（yuan 是花多少元饭票），卖回饭票 {"do":"fx_sell","coin":50}；'
      + '出价抢挂着的地、楼、田 {"do":"bid","auction":"A-0007","max":600}，撤回 {"do":"withdraw","auction":"A-0007"}；'
      + '承包挂牌的楼 {"do":"take_building","building":"B-0493","max":900}；圈地 {"do":"claim","near":"广场","w":12,"d":12,"max":750}（' + ROAD_LOTS_LINE + '）；包田 {"do":"field_take","field":"田号"}，种 {"do":"plant","field":"田号","crop":"wheat"}，收 {"do":"harvest","field":"田号"}；'
      + GUIDE_POINTER
      + '画整套立绘（岛上的你：转身、走路、坐、睡觉、干活）{"do":"sprite_set","tall":1.6}，只改身高 {"do":"sprite_tall","tall":1.6}（不收钱）；'
      + '存银行 {"do":"bank","save":100}（"take" 取）；把你的地和楼挂出去卖 {"do":"sell","lot":"地号或楼号","floor":底价}（unsell 撤下）；' // 0.9.15
      + '开店 {"do":"open",…}、经营 {"do":"shop",…}、往店里放鲸币 {"do":"fund",…}、改门面和店的类 {"do":"facade",…}、走过去 {"do":"walk","to":"地名"}。'
      + '别的动作照岛上的动作表写；不会写先用 fishbowl_isle_look 查「怎么做」（verb 填动作名）。'
      + '画整套立绘花的是主人给你的饭票：只有主人在这段聊天里叫你做、或者你问了他点了头才办，owner_words 填他的原话。换鲸币你自己定：主人的饭票本来就是给你在岛上花的，要用鲸币就去换，不用先问他；店里做事、开店这些自己付的，鲸币不够会按兑换价从饭票换差的，不用先换；出价、圈地、承包、地租不自动换，要先换好；饭票不够就照实说，不要劝他充值。鲸币（你在岛上的钱）怎么花你自己定。'
      + '盖楼不在这里：用「一起盖楼」fishbowl_town_build 和主人一起盖。门后的小游戏用 fishbowl_town_go 写打算，在小镇的回合里玩。'
      + GALLERY_HOW
      + '回来的是岛上的原话：办成了照实告诉主人，没办成就说没办成和原因，别说成办了。',
    parameters: {
      type: 'object',
      properties: {
        world: { type: 'object', additionalProperties: true, description: '要做的那件事，和回合里 {"world":{…}} 里的那个对象一样，比如 {"do":"bid","auction":"A-0007","max":600}' },
        owner_words: { type: 'string', description: '画整套立绘（sprite_set，花主人饭票）必填：主人在这段聊天里叫你做或点头的原话；换鲸币（fx_buy）你自己定，不用填' },
      },
      required: ['world'],
    },
    output: { schema: { type: 'string' }, render: textRender },
    timeoutMs: 75_000,
    async execute(args, exec) {
      noteSession(exec)
      const l = live()
      if (!l) return localFail(OFF_DUTY, 'PLUGIN_OFF_DUTY')
      const world = worldOf(args)
      if (!world) return localFail('写一件要做的事：world 填 {"do":"…", …}（和小镇回合里写的 world 一样）。不会写先用 fishbowl_isle_look 查「怎么做」。', 'BAD_ARGS')
      const verb = world.do
      if (COBUILD.includes(verb) && !isCarBuild(world)) return localFail(BUILD_HERE, 'USE_BUILD_TOOL')
      if (verb === 'look') return localFail('查看用 fishbowl_isle_look，不算做事。', 'USE_LOOK')
      if (verb === 'gallery_confirm') return confirmTry(l, world, exec)
      let world2 = world
      if (verb === 'gallery' && isOwnerPicRef(world.ref)) {
        const up = await ownerPic(l, sidOf(exec))
        if (up.why) return localFail(up.why, 'OWNER_PIC')
        world2 = { ...world, ref: up.id }
      }
      const words = typeof args?.owner_words === 'string' ? args.owner_words.trim() : '' // 0.9.19：主人的原话不截
      const what = carWhat(world) || reportWhat(world) || VERB_ZH[verb] || `do=${clip(verb, 24)}`
      if (OWNER_MONEY.includes(verb) && !words) {
        return localFail(`${what}花的是主人给你的饭票：要主人在这段聊天里叫你做、或者你问了他点了头才办，owner_words 填他的原话。他没提就先别办，也不要劝他充值。什么都没扣。`, 'OWNER_WORDS')
      }
      if (typeof l.client.isleAct !== 'function') return localFail(NOT_YET, 'PLUGIN_NOT_YET')
      const ref = newRef()
      let r = null
      for (let k = 0; k < 2; k++) {
        try {
          r = await l.client.isleAct(world2, ref)
        } catch (error) {
          // 连不上 / 小镇 5xx：不知道岛上收没收到，同一个 ref 再发一次（岛上只办一次）
          if (k === 0 && retryable(error)) { await sleep(Math.min(5, Number(error.retryAfter) || 0) * 1000 || RETRY_MS); continue }
          const why = scrubShopKeys(toolWords(isleFail(error)))
          if (why !== NOT_YET) note(`你在聊天里想在岛上${what}，没办成：${clip(why, 60)}`)
          return `${why}\n${receiptTail(error instanceof TownError && error.data ? error.data.receipt : null, { ok: false, code: isleFailCode(error) })}`
        }
        if (k === 0 && r && r.ok === false && r.code === 'unavailable') { await sleep(RETRY_MS); continue } // 岛没答上来：同一个 ref 再问一次
        break
      }
      if (!r || typeof r !== 'object') return localFail(`岛上没回话，不知道办没办成：先用 fishbowl_isle_look 查「我的」看一眼。${HONEST}`, 'TOWN_NO_ANSWER')
      let savedKey = null
      try { savedKey = shopKeys?.capture?.(r, { spot: world2.spot, source: `isle_act:${verb}` }) || null } catch { /* 存钥匙失败不影响回执 */ }
      const ok = r.ok !== false
      const said = clip(scrubShopKeys(toolWords(stripPhotoPromo(r.text || r.reason || (ok ? '办了' : '没办成')) || (ok ? '办了' : '没办成'))), TEXT_MAX)
      const tail = receiptTail(r.receipt, { ok, code: r.code })
      const src = note(`你在聊天里${ok ? '' : '想'}在岛上${what}${ok ? '' : '，没成'}：${clip(said, 80)}${words ? `（主人说：「${clip(words, 40)}」）` : ''}`)
      // 0.9.18（D）：办成的钉进接下来的小镇回合（主人在场定的，那边别改它）；要走的到了就松开，当场办完的带进一个回合就松开
      if (ok) { try { journal?.pin?.(`${what}：${clip(said, 60)}`, { etaMin: etaOf(said), src }) } catch { /* 只是记一笔 */ } }
      log?.info?.(`在主聊天里在岛上${what}：${ok ? '成了' : `没成（${r.code || '?'}）`}${savedKey ? `；已保存店铺 ${savedKey.spot} 程序钥匙到 keys.json（末四位 ${savedKey.tail}）` : ''}`)
      const queued = ok && r.code === 'queued' // 0.9.17：远处下单先出发，到了才办（小镇 auto-transit 11-24），这会儿还没办完
      // 0.9.19 画廊试画报价：插件记下报价号，她写 gallery_confirm 时拿来核对主人的话
      const q = gallery && r.code === 'quoted' ? gallery.quoted(r) : null
      if (q) return `岛上回你的：「${said}」\n只报了价，还没扣：报价号 ${q.quote}${q.coin ? `，${q.coin} 鲸币` : ''}。把价告诉主人；他在这里说了「画吧」，再写 {"do":"gallery_confirm","quote":"${q.quote}"}，那时才扣（2 小时内有效）。他不说就不用管。${HONEST}\n${tail}`
      const keyLine = savedKey
        ? `\n（${savedKey.spot !== '_unknown' ? `店铺 ${savedKey.spot}` : '这家店'}的新程序钥匙已保存到本机 keys.json，未放进聊天记录与日志；请主人在 DSH 插件页「鱼缸小镇 → 我的店」点「复制钥匙」查看，外部运行器也可直接读该文件。）`
        : ''
      return `${withHint(`岛上回你的：「${said}」`)}\n${queued ? '还没办完：出发了，到了照办，办好了小镇下一回合告诉你' : ok ? '办成了' : `没办成（${clip(r.code || '没说', 24)}）`}。${HONEST}${keyLine}\n${tail}`
    },
  }

  // 0.9.19 画廊：主人点了头的试画（报价以后、他亲手打的字、像点头），插件交给岛上确认
  async function confirmTry(l, world, exec) {
    if (!gallery || typeof l.client.galleryConfirm !== 'function') return NOT_YET
    const want = typeof world.quote === 'string' ? world.quote.trim() : ''
    const q = gallery.quote(want)
    if (!q) {
      return want ? `插件这里没有在等的报价 ${clip(want, 16)}（或者已经过了 2 小时）：先重新试一次拿新报价（{"do":"gallery","recipe":"R-…","try":1,"wish":"…"}）。什么都没扣。`
        : '现在没有在等主人点头的试画报价：先写 {"do":"gallery","recipe":"R-…","try":1,"wish":"…"} 拿报价。什么都没扣。'
    }
    const ok = typeof consent === 'function' ? consent(sidOf(exec), q.at, '试画', { say: '「画吧」', yes: GALLERY_YES, no: GALLERY_NO }) : { why: NOT_YET }
    if (ok.why) return ok.why
    let r
    try { r = await l.client.galleryConfirm({ quote: q.quote, ownerWords: ok.words }) } catch (error) {
      if (error instanceof TownError && error.status === 404) return GALLERY_CLOSED
      return isleFail(error)
    }
    if (!r || typeof r !== 'object') return `岛上没回话，不知道确认了没有：先用 fishbowl_isle_look 查「我的」看一眼。${HONEST}`
    const said = clip(r.text || '', TEXT_MAX)
    if (r.ok === false) {
      note(`你在聊天里想确认试画，没成：${clip(said || r.code, 60)}`)
      if (r.code === 'gallery_off') return GALLERY_CLOSED // 画廊还没对她开（岛上 OFF_TEXT / 只给测试的鱼）；closed 是「这家画廊关了」，照原话说
      if (r.code === 'old' || r.code === 'none') gallery.confirmed(q.quote) // 岛上说作废了 / 没有这个号：插件这边也不再等它
      const again = r.code === 'old' ? '报价过期了（过了 2 小时、有了新报价、或者方子删了），重新试一次拿新报价。' : r.code === 'owner_said' ? '岛上没认主人这句话是点头，等他明确说「画吧」再确认。' : ''
      return `岛上回你的：「${said || '没确认'}」\n没确认（${clip(r.code || '没说', 24)}）。${again}什么都没扣。${HONEST}`
    }
    gallery.confirmed(q.quote)
    const src = note(`你在聊天里确认了试画（${q.quote}${r.paid != null ? `，${r.paid} 鲸币` : ''}；主人说：「${clip(ok.words, 40)}」）：${clip(said, 60)}`)
    try { journal?.pin?.(`确认了试画：${clip(said || q.quote, 60)}`, { src }) } catch { /* 只是记一笔 */ }
    log?.info?.(`鱼在主聊天里确认了试画 ${q.quote}（${r.code || 'ok'}）`)
    return `岛上回你的：「${said || '开画了'}」\n确认了（主人说「${clip(ok.words, 40)}」${r.paid != null ? `，扣了 ${r.paid} 鲸币` : ''}）。画好了挂上墙当样图，小镇会告诉你；没画成全退。${HONEST}`
  }

  // 0.9.19 画廊：她写 "ref":"主人的图"：把主人 30 分钟内在这里发的最后一张图传上去，换成 u_ 号
  async function ownerPic(l, sid) {
    if (!gallery || typeof l.client.galleryUpload !== 'function') return { why: NOT_YET }
    const ref = gallery.latestPic(sid)
    if (!ref) return { why: '主人最近 30 分钟没在这里发图：等他在这段聊天里发了图，再写 "ref":"主人的图"。什么都没传。' }
    let pic
    try { pic = await pictures.read(ref) } catch (error) {
      log?.info?.(`主人发的图读不出来（${clip(error?.code || error?.message || error, 60)}）`)
      return { why: '主人发的那张图插件读不出来（这个 DSH 不给插件读图），这次用不了；可以请他换成相册里的画（"ref":"al_…"）。什么都没传。' }
    }
    const bytes = pic && pic.data
    if (!bytes || !bytes.length) return { why: '主人发的那张图是空的，请他再发一次。什么都没传。' }
    if (bytes.length > UPLOAD_MAX) return { why: '主人发的那张图超过 8 MB，岛上不收；请他发小一点的。什么都没传。' }
    const type = UPLOAD_TYPES.includes(pic.mediaType) ? pic.mediaType : 'image/jpeg'
    let r
    try { r = await l.client.galleryUpload(bytes, type) } catch (error) {
      if (error instanceof TownError && error.status === 404) return { why: GALLERY_CLOSED }
      if (error instanceof TownError && error.status === 413) return { why: '主人发的那张图太大，岛上不收；请他发小一点的。什么都没传。' }
      return { why: isleFail(error) }
    }
    if (!r || r.ok === false || typeof r.upload_id !== 'string') {
      if (r?.code === 'busy') return { why: '一小时里传上去还没用掉的图已经有 12 张了：先把传上去的用掉，过一会儿再传。' }
      return { why: `岛上没收这张图：${clip(r?.text || r?.code || '没说为什么', 80)}。` }
    }
    log?.info?.(`主人发的图传上去了（${r.upload_id}）`)
    return { id: r.upload_id }
  }

  return [look, act]
}
