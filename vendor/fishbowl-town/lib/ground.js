// 0.9.24（反馈 #99「打算不执行」，12-01 13:36–13:57 一条 DSH 鱼四回合）：她定好的打算里写了目的地，落成动作时目的地不能丢、不能被换。
// 真数据：她写「回 B-0348 门口等」，小镇会话（她主人自己的模型）落成了「去夜夜家」（同名的另一条鱼住的民宿）、「家」、「她自己的 B-0176」，
// 一回合也没往 B-0348 走。原因有两层：打算过隐私过滤时 B-0348 被当成数字串换成了「（一串数字）」（bridge.js ISLE_REF 已放过），
// 模型看到的只有「B- 开头的楼」；模型自己写的 go 也不一定是她要的。
// 这里是第二层保险：打算里有岛上的号（B-/L-/A- 号、s_ 店号）或能认出的店名，而回答里没有一站往那儿去，插件把第一站换成那个号——
// 号由插件直接填，不交给模型猜。「等 / 守着 / 敲门」是走到那儿再等（rest / knock），不是 none。模型自己写了办不了的，不动（小镇回绝才不走，说原因）。
import { ISLE_REF } from './bridge.js'
import { stopsOf } from './isle.js'

const WALK_REF = /^(?:[BLA]-\d{2,5}(?:[-_][0-9A-Za-z]{1,4})?|s_[0-9a-f]{8})$/i // 能当「go」的号（田号 P- / O- / F- 不是走到的地方）
const WAIT_WORDS = /等|守|候|蹲|门口|敲门|原地|不动/
const KEEP_DO = new Set(['look', 'rest', 'act', 'knock', 'sit', 'door', 'photo', 'business'])
const NOT_DEST = new Set(['家', '民宿'])
const NEG_BEFORE = /(?:不要?|别|先不|不想|不用|不许|不准|不能|没让)s*(?:再)?s*(?:回|去|到)?s*$/ // 「不回家」「别去民宿」：提到了，但是说不去
const SHOP_PAIR = /(s_[0-9a-f]{8})「([^」]{1,24})」/g

const canon = (ref) => {
  const t = String(ref || '').trim()
  const m = t.match(/^([BLA])-(\d{2,5})(.*)$/i)
  if (m) return `${m[1].toUpperCase()}-${m[2].padStart(4, '0')}${m[3] || ''}`
  return /^s_/i.test(t) ? t.toLowerCase() : t
}
const same = (go, ref) => canon(go) === canon(ref)
/** 打算里说要去 go（「不回家」里的「家」不算）。 */
const wants = (wish, go) => {
  const t = String(wish || '')
  for (let i = t.indexOf(go); go && i >= 0; i = t.indexOf(go, i + 1)) if (!NEG_BEFORE.test(t.slice(Math.max(0, i - 8), i))) return true
  return false
}

/** 打算里的目的地（按出现的先后，去重，最多 3 个）：先是岛上的号，没有号再按她写的店名认（小镇给的「附近的地方」「我的店」里的 s_xxxx「店名」）。 */
export function destsOf(wish, turn = null) {
  const text = String(wish || '')
  const out = []
  for (const m of text.match(ISLE_REF) || []) if (WALK_REF.test(m) && !out.some((x) => same(x, m))) out.push(canon(m))
  if (out.length || !turn) return out.slice(0, 3)
  const msgs = Array.isArray(turn?.packet?.messages) ? turn.packet.messages : []
  const material = msgs.map((m) => (typeof m?.content === 'string' ? m.content : '')).join('\n')
  const found = []
  for (const m of material.matchAll(SHOP_PAIR)) {
    const name = m[2].replace(/[…。.]+$/, '').trim()
    if ([...name].length < 3) continue
    const at = text.indexOf(name)
    if (at >= 0 && !found.some((f) => f.id === m[1])) found.push({ id: m[1], at, len: name.length })
  }
  found.sort((a, b) => a.at - b.at || b.len - a.len)
  return found.slice(0, 3).map((f) => f.id)
}

/**
 * 回答照打算落地：打算里有目的地、回答里没有一站往那儿去 -> 第一站换成目的地。
 * a = 已经读好的回答（对象）；ask = 'plan' | 'wake'（小镇这一回合要的是几站 / 短唤醒）；别的回合不动。
 * 回 { answer, changed, dest, was }：answer 是（可能）改过的新对象，不改原来的。
 */
export function groundAnswer(a, { wish = '', turn = null, ask = '' } = {}) {
  const none = { answer: a, changed: false, dest: '', was: '' }
  if (!a || typeof a !== 'object' || !wish || (ask !== 'plan' && ask !== 'wake')) return none
  if (/^办不了/.test(String(a.note || '')) || String(a.wish || '').toLowerCase() === 'blocked') return none // 她说办不了：不替她硬办，小镇回绝也一样说原因
  const dests = destsOf(wish, turn)
  if (!dests.length) return none
  const stops = stopsOf(a)
  if (stops.some((s) => dests.some((d) => same(s.go, d)))) return none // 已经有一站往那儿去
  if (ask === 'wake') {
    const w = a.wake && typeof a.wake === 'object' ? a.wake : null
    const choice = w ? String(w.choice || '') : ''
    if (w && choice === 'answer') return none // 在回别人问她的事：不拿它换成走路
    if (w && choice === 'plan' && !stops.length) { /* 换打算却一站没写：下面补上 */ }
  }
  const first = stops[0] || null
  const wait = WAIT_WORDS.test(wish)
  const doing = KEEP_DO.has(String(first?.do || '')) ? String(first.do) : wait ? 'rest' : 'look'
  const stay = Math.max(5, Math.min(60, Number(first?.stay) || 20))
  const mine = { go: dests[0], do: doing, stay }
  if (doing === 'knock' && first && typeof first.to === 'string') mine.to = first.to
  if (doing === 'act' && first) { for (const k of ['what', 'fields', 'max']) if (first[k] != null) mine[k] = first[k] }
  // 后面几站：她打算里提到的才留（打算里没说回家，不替她排回家）
  const later = stops.slice(1).filter((s) => typeof s.go === 'string' && s.go && (wants(wish, s.go) || (!NOT_DEST.has(s.go) && dests.some((d) => same(s.go, d)))))
  const extra = dests.slice(1).filter((d) => !later.some((s) => same(s.go, d))).map((d) => ({ go: d, do: 'look', stay: 15 }))
  const nextStops = [mine, ...later, ...extra].slice(0, 8)
  const out = JSON.parse(JSON.stringify(a))
  const doingText = String(wish).replace(/\s+/g, ' ').trim().slice(0, 30)
  if (ask === 'wake') {
    out.wake = out.wake && typeof out.wake === 'object' ? out.wake : {}
    const base = out.wake.plan && typeof out.wake.plan === 'object' ? out.wake.plan : {}
    out.wake.choice = 'plan'
    out.wake.plan = { ...base, doing: base.doing || doingText, meet_new: Boolean(base.meet_new), stops: nextStops, then: base.then || 'again' }
  } else {
    const base = out.plan && typeof out.plan === 'object' ? out.plan : {}
    out.plan = { ...base, doing: base.doing || doingText, meet_new: Boolean(base.meet_new), stops: nextStops, then: base.then || 'again' }
  }
  if (!out.action) out.action = 'none'
  return { answer: out, changed: true, dest: dests[0], was: first && typeof first.go === 'string' ? first.go : '' }
}

/** 这个回答有没有真的往哪儿走、做什么：几站、岛上的动作、别的动作。keep（照原来的打算往下走）也算有。 */
export function actsOn(a) {
  if (!a || typeof a !== 'object') return false
  if (stopsOf(a).length) return true
  const w = a.world && typeof a.world === 'object' ? a.world : null
  if (w && w.do && w.do !== 'look') return true
  if (a.action && String(a.action) !== 'none') return true
  const wk = a.wake && typeof a.wake === 'object' ? String(a.wake.choice || '') : ''
  if (wk === 'keep' || wk === 'answer') return true
  return Boolean(a.media || a.phone || a.meet)
}

/** 打算有目的地、回答里却没有一站往那儿去（她换成了别处，或一站没写）：说出来给聊天里的她听。没有问题回 ''。 */
export function missedDest(a, wish, turn = null) {
  const dests = destsOf(wish, turn)
  if (!dests.length) return ''
  const stops = stopsOf(a)
  return stops.some((s) => dests.some((d) => same(s.go, d))) ? '' : dests[0]
}
