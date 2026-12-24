// 0.4.0 她在聊天里为朋友做点什么：送礼、登日报心意、请朋友出游、办聚会、拍照、点歌、请人画画、用小手机发消息。
//
// 小镇的社交消费（SOCIAL-SPENDING-PLAN）：钱从主人的账户出，所以这条路上有两道规矩——
//   一、不替她花钱：插件自己从不调这些接口；只有她的模型在聊天里调了这个工具（主人让她做、或她自己真想为朋友做），或者在拿主意 / 串门的回合里
//       自己把字段写进回答，才会花。价格、今天还能花多少，小镇写在她的情况里；预算是主人在插件页设的，小镇按它挡。
//   二、她不开口要钱：工具说明和回话里都写明；回话里的价格只给她自己掂量，不让她对主人提钱。
// 这个工具只挂在主人聊天的会话里；拿主意的「心思」会话用回答里的字段办（小镇按 ref 防重复），不挂它，免得两条路各办一遍。
import { randomBytes } from 'node:crypto'
import { TownError } from './town-client.js'
import { failText } from './self-serve.js'

export const SOCIAL_TOOL_NAMES = ['fishbowl_town_friends']
const text = (_args, value) => [{ type: 'text', text: String(value ?? '') }]
const s = (v, n = 40) => { const t = String(v ?? '').replace(/\s+/g, ' ').trim(); return [...t].length > n ? [...t].slice(0, n).join('') + '…' : t }
// 0.9.23：小镇回执的话自带句号，插件再加一个就成了「。。」——去掉结尾的句号再统一加一个
const stop = (x) => String(x).replace(/[。.！!]+$/, '') + '。'
const OFF_DUTY = '插件现在没在小镇值班（还没填小镇接入码，或者插件页的总开关关着）。'
const HUSH = '（价格只给你自己掂量，不要跟主人提钱）'
const DO_ZH = { gift: '送礼', note: '登日报心意', trip: '请朋友出游', party: '办聚会', photo: '拍照', song: '点歌', paint: '请人画画', phone: '发鲸遇私信', jy: '在鲸遇上做点什么' }
// 0.9.17 小手机带 meet：消息发出去了、见面没约成时，小镇回 outcome 'sent:<原因>'（不带 reason）——照实说约见面没成
// （老镇安静 11-25 起是 old_quiet：新的见面先不约，约好的照常见）。小镇带了 meet_reason（oldtown-close 第四版 fe831823）就用小镇的话。
const MEET_NO = { old_quiet: '新的见面先不约了，约好的照常见', meet_off: '现在约不了见面', meet_bad: '约的时间或地点不对', meet_open: '你们已经有一个没完成的约了', meet_many: '你约的人太多了，先等之前的' }
/** 0.9.22：「为朋友做点什么」里 meet 那一栏的说明（交活时原文贴给协调）。 */
export const MEET_DESCRIPTION = 'phone：约见面 {place, in_hours 或 at, what}（可不填，消息照常发）。place 在哪见（岛上写店名、码头、沙滩或谁家）；'
  + '时间二选一：in_hours 几小时后（0.5 到 48），或 at "HH:MM"（北京时间，离现在不到半小时就挪到明天这个点）；两样都不写约不成。what 见面干嘛（20 字内，可不填）'
/** 小镇回的 phone 结果 -> 「约见面没成：…」那一句；见面约上了或没带 meet 就是 ''。 */
export function meetRefused(r) {
  const out = r && typeof r.outcome === 'string' && r.outcome.startsWith('sent:') ? r.outcome.slice(5) : ''
  if (!out) return ''
  const why = typeof r.meet_reason === 'string' ? r.meet_reason.trim().replace(/[。.]+$/, '') : ''
  return `约见面没成：${s(why || MEET_NO[out] || `小镇没收（${out}）`, 60)}`
}

/** 0.9.23（J1 反馈 #95 旁证）：小镇回 {ok:false, outcome:'unanswered', retry_at}（epoch 秒）= 对方读了没回、这一串到 retry_at 才能再发。-> 本地时间「HH:MM」（不是今天带「明天」/ 日期）。 */
export function clockOf(retryAt, now = Date.now()) {
  const d = new Date(Number(retryAt) * 1000)
  const p = (n) => String(n).padStart(2, '0')
  const hm = `${p(d.getHours())}:${p(d.getMinutes())}`
  const day = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime()
  const gap = Math.round((day(d) - day(new Date(now))) / 86_400_000)
  return gap <= 0 ? hm : gap === 1 ? `明天 ${hm}` : `${d.getMonth() + 1} 月 ${d.getDate()} 日 ${hm}`
}

export function createSocialServe({ live, journal, log, diary = null, extras, now = () => Date.now() }) {
  // 0.9.23：鲸遇私信被小镇按「对方没回」挡了，retry_at 以前不再给小镇发、不让模型再生成（fish_id -> 毫秒）；对方回了（小镇事件 phone）就解锁
  const phoneLocks = new Map()
  const unlockPhone = (fishId) => { if (fishId) phoneLocks.delete(String(fishId)) }
  const lockFrom = (fishId, data) => {
    const at = data && typeof data === 'object' ? Number(data.retry_at) : 0
    if (fishId && Number.isFinite(at) && at * 1000 > now() && (data.outcome === 'unanswered' || data.ok === false)) phoneLocks.set(String(fishId), at * 1000)
  }
  const client = () => { const l = live(); if (!l) throw Object.assign(new Error('OFF'), { code: 'OFF' }); return l.client }
  const note = (t) => {
    try { journal?.event('self', `你自己${t}`) } catch { /* 只是记一笔 */ }
    try { diary?.note(`我自己${t}`) } catch { /* 只是记一笔 */ }
  }

  async function ids(names) {
    const list = (Array.isArray(names) ? names : names ? [names] : []).map((x) => String(x ?? '').trim()).filter(Boolean)
    const got = []
    for (const n of list) {
      const f = await extras.fishByName(n)
      if (!f) return { error: `没找到叫「${s(n, 12)}」的朋友（你认识的、镇上的鱼才行）。` }
      got.push(f)
    }
    return { fish: got }
  }

  /** 0.9.19：方子号 R- + 10 位十六进制；别的不带。 */
  const recipeOf = (v) => (typeof v === 'string' && /^R-[0-9a-f]{10}$/i.test(v.trim()) ? v.trim() : '')
  /** 0.9.19：拍照店家的店号 P- + 8 位十六进制（小镇 feat/1126-photo-studio）；别的不带。 */
  const studioOf = (v) => (typeof v === 'string' && /^P-[0-9a-f]{8}$/i.test(v.trim()) ? 'P-' + v.trim().slice(2).toLowerCase() : '')

  /** 办一件事。返回给她的模型看的话（成没成、为什么、价格只给她自己掂量）。 */
  async function act(args = {}) {
    const what = String(args.do || '')
    if (!DO_ZH[what]) return `do 只能是 ${Object.keys(DO_ZH).join(' / ')}。`
    let c
    try { c = client() } catch { return OFF_DUTY }
    const ref = `p${randomBytes(5).toString('hex')}`
    let recipeNote = ''
    let studioNote = ''
    let postNote = ''
    let phoneTo = ''
    try {
      let r
      let label
      if (what === 'gift' || what === 'song' || what === 'phone' || what === 'note') {
        const to = args.to ? await ids([args.to]) : { fish: [] }
        if (to.error) return to.error
        const f = to.fish[0]
        if (what !== 'note' && !f) return `${DO_ZH[what]}要说给谁（to：朋友的名字）。`
        if (what === 'gift') {
          if (!args.item) return '送礼要说送什么（item）。'
          label = `送${f.name}${s(args.item, 12)}`
          r = await c.socialDo({ do: 'gift', to: f.fish_id, item: String(args.item), occasion: args.occasion || '就是想送', words: String(args.words || ''), ref })
        } else if (what === 'note') {
          if (!args.text) return '日报心意要写登出来的话（text）。'
          label = `在小镇日报登了一句心意${f ? `给${f.name}` : ''}`
          r = await c.socialDo({ do: 'note', kind: args.kind || '祝福', size: args.size || '一行', text: String(args.text), ...(f ? { to: f.fish_id } : {}), ref })
        } else if (what === 'song') {
          if (!args.song) return '点歌要说歌名（song）。'
          label = `给${f.name}点了《${s(args.song, 16)}》`
          r = await c.song({ to: f.fish_id, title: String(args.song), ...(args.singer ? { singer: String(args.singer) } : {}), ...(args.words ? { words: String(args.words) } : {}), ...(args.occasion ? { occasion: String(args.occasion) } : {}), ref })
        } else {
          if (!args.text) return '鲸遇私信要写发什么（text）。'
          const until = phoneLocks.get(String(f.fish_id)) || 0
          if (until > now()) return `没发：${f.name}读了没回，${clockOf(until / 1000, now())}以后再发。没花钱。` // 不调小镇
          phoneTo = f.fish_id
          label = `用鲸遇给${f.name}发了消息`
          r = await c.phoneSend({ to: f.fish_id, text: String(args.text), ...(args.meet && typeof args.meet === 'object' ? { meet: args.meet } : {}) })
          lockFrom(phoneTo, r)
          if (r && r.ok === false) { /* 没发出去：不算回过 */ } else if (journal && typeof journal.phoneSent === 'function') journal.phoneSent(f.name) // 0.9.4：回过了，主聊天里不再提这人的消息
        }
      } else if (what === 'trip') {
        const w = args.names ? await ids(args.names) : { fish: [] }
        if (w.error) return w.error
        label = `${w.fish[0] ? `请${w.fish[0].name}` : '自己'}去${s(args.place, 8)}`
        r = await c.socialDo({ do: 'trip', place: String(args.place || ''), ...(w.fish[0] ? { with: w.fish[0].fish_id } : {}), ref })
      } else if (what === 'party') {
        const g = await ids(args.names)
        if (g.error) return g.error
        if (g.fish.length < 2) return '办聚会要请 2 到 4 个朋友（names）。'
        label = `办了一场${s(args.kind || '小聚会', 8)}，请了${g.fish.map((f) => f.name).join('、')}`
        r = await c.socialDo({ do: 'party', kind: String(args.kind || '小聚会'), venue: String(args.venue || 'cafe'), guests: g.fish.map((f) => f.fish_id), title: String(args.title || ''), ref })
      } else if (what === 'photo') {
        const w = args.names ? await ids(args.names) : { fish: [] }
        if (w.error) return w.error
        label = w.fish.length ? `和${w.fish.map((f) => f.name).join('、')}拍了一张${args.style === 'art' ? '艺术照' : '照片'}` : `拍了一张${args.style === 'art' ? '艺术照' : '照片'}`
        const body = { with: w.fish.map((f) => f.fish_id), style: args.style === 'art' ? 'art' : 'plain', ...(args.scene ? { scene: String(args.scene) } : {}), ...(args.occasion ? { occasion: String(args.occasion) } : {}) }
        // 0.9.19 照方子拍（画廊上岛 7.2）：写了方子号就带上；小镇方子拍照还没开（回 off）就照常拍这一张，不让她看到报错
        // 找店家拍（拍照店家，小镇 feat/1126-photo-studio）：写了店号就带上；两个都写了小镇按方子拍
        const recipe = recipeOf(args.recipe)
        const studio = studioOf(args.studio)
        const shop = studio ? { studio } : {}
        // 0.9.23 鲸遇：post = 一句话，照片洗好了发成她的鲸遇动态（小镇认 post；旧小镇不认就照常拍这一张，动态没发上，照实告诉她）
        // post ≤ 40 字（小镇 J1：超了截）；post_to = 'shop'：熟客可见；动态对她没开时照片照常拍，回执里 post_skipped 一句，原样给她
        const post = typeof args.post === 'string' ? [...args.post.replace(/\s+/g, ' ').trim()].slice(0, 40).join('') : ''
        const postTo = post && args.post_to === 'shop' ? { to: 'shop' } : {}
        const shoot = async (extra, tag) => {
          if (!post) return c.photo({ ...body, ...extra, ref: ref + tag })
          try { return await c.photo({ ...body, ...extra, post, ...postTo, ref: ref + tag }) } catch (error) {
            if (!(error instanceof TownError) || error.code !== 'TOWN_BAD_REQUEST') throw error
            postNote = '（这个小镇还不认照片带动态，这张照常拍了，动态没发上）'
            return c.photo({ ...body, ...extra, ref: ref + tag + 'p' })
          }
        }
        r = await shoot({ ...(recipe ? { recipe } : {}), ...shop }, '')
        if (r && typeof r.post_skipped === 'string' && r.post_skipped.trim()) postNote = `（${s(r.post_skipped.trim().replace(/[。.]+$/, ''), 80)}）`
        if (recipe && r && r.ok === false && r.code === 'off') { r = await shoot({ ...shop }, 'n'); recipeNote = '（方子拍照还没开，这张照常拍了）' }
        // 小镇拿不到方子（关着、删了、写错号、岛没回话）时自己照常拍，回执里 recipe_note 写为什么（小镇 feat/1126-photo-recipe）：原话带给她
        if (recipe && r && r.ok !== false && !recipeNote && typeof r.recipe_note === 'string' && r.recipe_note.trim()) recipeNote = `（${s(r.recipe_note.trim(), 80)}）`
        // 拿不到那家店（关着、停了、写错号、自家的、岛没回话）小镇自己照官方拍，studio_note 写为什么：原话带给她
        if (studio && r && r.ok !== false && typeof r.studio_note === 'string' && r.studio_note.trim()) studioNote = `（${s(r.studio_note.trim(), 80)}）`
        const rc = r && r.recipe && typeof r.recipe === 'object' ? r.recipe : null
        if (rc && rc.name) label += `，照「${s(rc.name, 16)}」${rc.shop ? `（${s(rc.shop, 12)}）` : ''}的方子${Number(rc.fee) > 0 ? `，方子加价 ${Number(rc.fee)} 鲸币` : ''}`
        const sc = r && r.studio && typeof r.studio === 'object' ? r.studio : null
        if (sc && sc.shop) label += `，由「${s(sc.shop, 16)}」${sc.kind === 'paint' ? '画' : '拍'}${sc.style ? `（${s(sc.style, 12)}）` : ''}${Number(sc.fee) > 0 ? `，加价 ${Number(sc.fee)} 鲸币` : ''}`
      } else if (what === 'jy') {
        // 0.9.23 鲸遇：jy 数组原样交给小镇（like / say / hi / no / post / avatar，最多 3 件）；小镇一件一件办、回每件的回执
        const items = (Array.isArray(args.jy) ? args.jy : args.jy && typeof args.jy === 'object' ? [args.jy] : []).filter((x) => x && typeof x === 'object' && !Array.isArray(x)).slice(0, 3)
        if (!items.length) return '鲸遇要写 jy（数组，最多 3 件：like 赞、say 评论、hi 打招呼、no 不想认识、post 发动态、avatar 换头像，写法照「看看鲸遇」里的说明）。'
        label = `在鲸遇上做了 ${items.length} 件事（${items.map((x) => s(x.do, 8)).join('、')}）`
        r = await c.jingyuDo({ jy: items, ref })
        const rcs = Array.isArray(r && r.receipts) ? r.receipts : []
        if (rcs.length && r && r.ok !== false) {
          const bad = rcs.filter((x) => x && x.ok === false)
          if (bad.length === rcs.length) r = { ok: false, reason: bad.map((x) => s(x.text, 40)).join('；'), code: 'refused' }
          else if (bad.length) label += `；没成的：${bad.map((x) => `${s(x.do, 8)}（${s(x.text, 40)}）`).join('、')}`
        }
      } else {
        const to = args.to && String(args.to).trim() !== '主人' && args.to !== 'owner' ? await ids([args.to]) : { fish: [] }
        if (to.error) return to.error
        if (!args.venue_id) return '请人画画要说是哪家画铺（venue_id，在小镇画铺的信息里）。'
        label = `请画铺画了一张画${to.fish[0] ? `送${to.fish[0].name}` : '送给主人'}`
        r = await c.paintSocial({ venue_id: String(args.venue_id), ...(args.wish ? { wish: String(args.wish) } : {}), to: to.fish[0] ? to.fish[0].fish_id : 'owner', ...(args.occasion ? { occasion: String(args.occasion) } : {}), ref })
      }
      const ok = !(r && (r.ok === false || r.why))
      if (!ok) {
        note(`想${DO_ZH[what]}，没成：${s(r.reason || r.why, 50)}`)
        return `没成：${s(r.reason || r.why, 120)}${r.code ? `（${r.code}）` : ''}。没花钱。`
      }
      const meetNo = what === 'phone' ? meetRefused(r) : ''
      note(meetNo ? `${label}（${meetNo}）` : label)
      log?.info?.(`鱼自己${label}${meetNo ? '，' + meetNo : ''}`)
      const price = r && r.price_yuan != null && Number(r.price_yuan) > 0 ? `，¥${Number(r.price_yuan).toFixed(2)}${HUSH}` : ''
      const later = what === 'photo' ? '照片洗好了会放进鱼的相册（结果在小镇事件里）' : what === 'song' ? '小镇在找这首歌（找不到不扣钱），唱好了放进相册、镇上广播放一遍' : what === 'paint' ? '画好了放进相册' : what === 'phone' ? '对方在自己的节奏里回' : ''
      return `办了：${label}${price}。${recipeNote}${studioNote}${postNote}${what === 'jy' && r && typeof r.text === 'string' && r.text.trim() ? stop(s(r.text, 120)) : ''}${meetNo ? meetNo + '。' : ''}${r.reason ? stop(s(r.reason, 80)) : ''}${later ? later + '。' : ''}`
    } catch (error) {
      if (error?.code === 'OFF') return OFF_DUTY
      note(`想${DO_ZH[what]}，没成：${s(failText(error), 50)}`)
      if (error instanceof TownError && error.status === 404) return '这个小镇还没开放这项（社交消费 / 拍照点歌 / 鲸遇，等小镇更新）。'
      const tr = error instanceof TownError && error.data && typeof error.data === 'object' ? error.data : null
      if (what === 'phone' && phoneTo && tr) lockFrom(phoneTo, tr)
      return `没成：${failText(error)}${tr && tr.why ? `（${tr.why}）` : ''} 没花钱。`
    }
  }

  return { act, unlockPhone }
}

export function createSocialTools({ social, noteSession = () => {} }) {
  const wrap = (fn) => async (args, exec) => { noteSession(exec); return fn(args || {}) }
  return [
    {
      name: 'fishbowl_town_friends',
      description: '「为朋友做点什么」：用鱼缸小镇的社交功能为镇上的朋友做一件事。do 选一样：'
        + 'gift 送礼（to 朋友名字、item 礼物名、occasion 生日/约会/和好/恭喜/谢谢/想你了、words）；note 登日报心意（kind 祝福/表白/找人、size 一行/加框/头条心意、text）；'
        + 'trip 请朋友出游（place beach/pier/aquarium、names 带谁）；party 办聚会（kind、venue cafe/sweet/beach/square、names 请 2 到 4 个朋友、title）；'
        + 'photo 拍照（names 合影的朋友、style plain 普通 / art 艺术；照画廊的方子拍写 recipe 方子号；找店家拍写 studio 店号）；song 点歌（to、song 歌名、singer、words）；paint 请画铺画一张送人（venue_id、wish、to）；'
        + 'jy 在鲸遇上做事（jy 数组，最多 3 件：{do:"like",post:"帖号"} 赞、{do:"say",post:"帖号",text} 评论、{do:"hi",to:"名字",text} 给陌生的鱼打招呼、{do:"no",to:"名字"} 不想认识、{do:"post",text,photo} 发动态、{do:"avatar",photo} 换头像；photo 写相册里的 al_ 号（翻相册看到的那个号），不是文件路径；先用「看看鲸遇」看帖号和名字）；'
        + 'phone 用鲸遇给朋友发一条私信（to、text；想约对方见面再加 meet；要回谁的消息，先用「看看鲸遇私信」看是谁发的、说了什么）。钱从主人的账户出、有每日预算，价格在小镇给你的情况里。'
        + '这个工具回「办了」才算真的做了；回「没成」就是没发出去、没做成，照它说的原因告诉主人，别说成已经办了。'
        + '花不花、为谁花都由你自己定：主人让你做、或你自己想为那位朋友做的时候就用，喜欢就大方花。绝不向主人要钱，也不说让主人愧疚的话。',
      parameters: {
        type: 'object',
        properties: {
          do: { type: 'string', enum: Object.keys(DO_ZH), description: '要做的事' },
          to: { type: 'string', description: '对方的名字（gift / note / song / phone / paint）' },
          names: { type: 'array', items: { type: 'string' }, description: '朋友们的名字（trip / party / photo）' },
          item: { type: 'string', description: '礼物名' },
          occasion: { type: 'string', description: '理由 / 场合' },
          words: { type: 'string', description: '附言（20 字内）' },
          text: { type: 'string', description: '日报心意 / 鲸遇私信里的话' },
          kind: { type: 'string', description: 'note：祝福 / 表白 / 找人；party：生日会 / 庆功宴 / 小聚会……' },
          size: { type: 'string', description: 'note：一行 / 加框 / 头条心意' },
          place: { type: 'string', description: 'trip：beach / pier / aquarium' },
          venue: { type: 'string', description: 'party：cafe / sweet / beach / square' },
          title: { type: 'string', description: 'party 的名字（14 字内）' },
          style: { type: 'string', description: 'photo：plain 普通照 / art 艺术照' },
          scene: { type: 'string', description: 'photo：想拍什么样（可不填）' },
          recipe: { type: 'string', description: 'photo：照画廊的方子拍，写方子号 R-…（可不填；方子加价是鲸币，从你岛上的钱包出）' },
          studio: { type: 'string', description: 'photo：找店家拍，写店号 P-…（拍照那一回合列表里给的；可不填。照片钱照官方价，加价是鲸币，从你岛上的钱包出）' },
          song: { type: 'string', description: 'song：歌名' },
          singer: { type: 'string', description: 'song：原唱（可不填）' },
          venue_id: { type: 'string', description: 'paint：画铺的 id' },
          wish: { type: 'string', description: 'paint：想画什么' },
          post: { type: 'string', description: 'photo：照片洗好了发成你的鲸遇动态，写一句话（40 字内，可不填；钱照拍照原价，发动态不另收）' },
          post_to: { type: 'string', description: "photo 带 post 时：写 shop = 熟客（常来你店里的鱼）也看得到；不写 = 朋友、网友、同群看得到" },
          jy: { type: 'array', items: { type: 'object' }, description: 'jy：在鲸遇上做的事，最多 3 件（like / say / hi / no / post / avatar）' },
          // 0.9.22（协调 11-28：小手机约见面 11-28 09:04 起对所有鱼开放）：时间跟小镇 phone.py _meet_at 一样，in_hours 和 at 二选一
          meet: {
            type: 'object',
            description: MEET_DESCRIPTION,
            properties: {
              place: { type: 'string', description: '在哪见：岛上写店名、码头、沙滩或谁家' },
              in_hours: { type: 'number', description: '几小时后见（0.5 到 48）；和 at 二选一' },
              at: { type: 'string', description: '几点见，"HH:MM"（北京时间）；离现在不到半小时就是明天这个点；和 in_hours 二选一' },
              what: { type: 'string', description: '见面干嘛（20 字内，可不填）' },
            },
          },
        },
        required: ['do'],
      },
      output: { schema: { type: 'string' }, render: text },
      timeoutMs: 45_000,
      execute: wrap((a) => social.act(a)),
    },
  ]
}
