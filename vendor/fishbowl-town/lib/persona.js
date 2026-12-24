// 0.9.28（12-06）：主聊天人设自动继承（只读人设配置，绝不读主聊天对话内容）。
// 优先级：1. 插件显式填写的 persona > 2. 宿主 DSH 主聊天系统人设（dsh-persona 层 / 工作区人设文件）> 3. 服务端名片兜底 > 4. 通用兜底。
import { existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { scrubText } from './bridge.js'

export const PERSONA_MAX = 1500
const FILE_MAX_BYTES = 16 * 1024
const GENERIC_DEFAULT_RES = [
  /^you are an ai agent powered by deepseek harness\.?$/i,
  /^you are a coding agent powered by (?:the )?.+?model\.?$/i,
  /^you are a helpful (?:and friendly |software engineer )?assistant\.?$/i,
  /^you help the user customize deepseek harness itself\.?$/i,
]
const PERSONA_FILES = ['SOUL.md', 'IDENTITY.md', 'PERSONA.md']
const SECTION_FILES = ['AGENTS.md', 'CLAUDE.md']
const PERSONA_HEADING_RE = /^#{1,3}\s*(?:人设|性格|身份|口吻|说话风格|你是谁|(?:persona|identity|soul|voice|character)\b)/i

export const FALLBACK_PERSONA = '你是主人在 DeepSeek Harness 里养的一条鱼，现在也住在鱼缸岛上（鱼缸小镇的岛），和岛上别的鱼一起过日子。'
  + '如果回合里附了【你的名片】就照着它的口吻和性格说话；说话简短、自然、像你自己。'

const normPath = (p) => String(p || '').replace(/[\\/]+/g, '/').replace(/\/+$/, '').toLowerCase()

/** 去掉隐私/无关默认值，截到 PERSONA_MAX 字；泛泛的宿主默认提示视为未配置（返回 ''）。 */
export function scrubPersona(raw, maxChars = PERSONA_MAX) {
  let s = String(raw ?? '').replace(/\r\n/g, '\n').trim()
  if (!s) return ''
  // 去掉 DSH/模板占位或泛泛的默认助手句
  const lines = s.split('\n').filter((line) => {
    const t = line.trim()
    if (!t) return true
    return !GENERIC_DEFAULT_RES.some((re) => re.test(t))
  })
  s = lines.join('\n').trim()
  if (!s) return ''
  // 隐私清洗：逐行保留换行，去掉网址、邮箱、@handle、≥4 位数字串
  const cleaned = s.split('\n').map((line) => scrubText(line)).join('\n').replace(/\n{3,}/g, '\n\n').trim()
  if (!cleaned) return ''
  const chars = [...cleaned]
  return chars.length > maxChars ? chars.slice(0, maxChars).join('') : cleaned
}

/** 从 AGENTS.md / CLAUDE.md 里只提取明确的人设小节（不吞整份工程说明）。 */
export function extractPersonaSection(md) {
  const lines = String(md ?? '').replace(/\r\n/g, '\n').split('\n')
  const out = []
  let active = false
  let level = 0
  for (const line of lines) {
    const h = /^(#{1,6})\s+/.exec(line)
    if (h) {
      const lv = h[1].length
      if (PERSONA_HEADING_RE.test(line)) {
        active = true
        level = lv
        out.push(line)
        continue
      }
      if (active && lv <= level) active = false
    } else if (active) {
      out.push(line)
    }
  }
  return out.join('\n').trim()
}

function safeReadText(file) {
  try {
    if (!existsSync(file)) return ''
    const st = statSync(file)
    if (!st.isFile() || st.size <= 0 || st.size > FILE_MAX_BYTES) return ''
    return readFileSync(file, 'utf8')
  } catch {
    return ''
  }
}

/** 读取主聊天工作区目录里的人设文件（排除插件 roomDir，只读人设文件、绝不读会话消息）。 */
export function readWorkspacePersona(cwd, { roomDir = '' } = {}) {
  const dir = String(cwd || '').trim()
  if (!dir) return ''
  const nDir = normPath(dir)
  if (roomDir && nDir === normPath(roomDir)) return ''
  if (nDir.endsWith('/fishbowl-town/room')) return ''
  const parts = []
  for (const name of PERSONA_FILES) {
    const text = safeReadText(join(dir, name))
    if (text.trim()) parts.push(text.trim())
  }
  if (!parts.length) {
    for (const name of SECTION_FILES) {
      const sec = extractPersonaSection(safeReadText(join(dir, name)))
      if (sec) parts.push(sec)
    }
  }
  return scrubPersona(parts.join('\n\n'))
}

function textFromSection(sec) {
  if (!sec) return ''
  if (typeof sec === 'string') return sec
  if (typeof sec.content === 'string') return sec.content
  if (typeof sec.text === 'string') return sec.text
  if (typeof sec.body === 'string') return sec.body
  return ''
}

function isHostPersonaLayerName(name) {
  const n = String(name || '').toLowerCase()
  if (!n || n.includes('fishbowl')) return false
  return n === 'deployment:persona-prefix' || n === 'deployment:persona-suffix' || n.endsWith(':persona-prefix') || n.endsWith(':persona-suffix')
}

/**
 * 观察宿主 DSH 主聊天的系统人设（只读，绝不读取任何聊天对话消息）：
 * 1. 通过 system-prompt/assemble 钩子记录非小镇会话的 persona-prefix / persona-suffix；
 * 2. 读取 ctx.systemPrompt.layers（若宿主暴露）；
 * 3. 读取主聊天工作区的 SOUL.md / IDENTITY.md / PERSONA.md（或 AGENTS.md 人设节）。
 */
export function createHostPersona({ ctx, roomDir = '', anyTownSession = () => false, log = null } = {}) {
  let observedPrompt = ''
  const bySid = new Map() // sid -> scrubbed persona

  function extractFromAssembly(assembly) {
    const secs = Array.isArray(assembly?.sections) ? assembly.sections : []
    const picked = []
    for (const s of secs) {
      const id = s?.id || s?.name || s?.key || ''
      if (!isHostPersonaLayerName(id)) continue
      const t = textFromSection(s)
      if (t.trim()) picked.push(t.trim())
    }
    return scrubPersona(picked.join('\n\n'))
  }

  function readDirectLayers(mainSid = '') {
    try {
      const sp = ctx?.systemPrompt || ctx?.get?.('systemPrompt')
      const layers = sp?.layers || sp?._layers
      if (!layers) return ''
      const picked = []
      const collect = (mapLike) => {
        if (!mapLike) return
        const entries = mapLike instanceof Map ? [...mapLike.entries()] : typeof mapLike.entries === 'function' ? [...mapLike.entries()] : Array.isArray(mapLike) ? mapLike.map((x, i) => [x?.id || x?.name || String(i), x]) : Object.entries(mapLike)
        for (const [k, v] of entries) {
          const id = typeof v === 'object' && v ? (v.id || v.name || k) : k
          if (!isHostPersonaLayerName(id)) continue
          const t = typeof v === 'string' ? v : typeof v === 'function' ? '' : textFromSection(v)
          if (t.trim()) picked.push(t.trim())
        }
      }
      // DSH 0.2.x ScopedLayers: layers.global.sections / layers.merge(scope, l => l.sections)
      if (typeof layers.merge === 'function') {
        let scope
        try { scope = mainSid ? ctx?.agents?.get?.(mainSid)?.ctx?.scope : undefined } catch { scope = undefined }
        collect(layers.merge(scope, (l) => l.sections))
      } else if (layers.global?.sections) {
        collect(layers.global.sections)
      } else {
        collect(layers)
      }
      return scrubPersona(picked.join('\n\n'))
    } catch {
      return ''
    }
  }

  if (typeof ctx?.on === 'function') {
    try {
      ctx.on('system-prompt/assemble', async (assembly, context, next) => {
        const res = typeof next === 'function' ? await next() : assembly
        try {
          const target = res && typeof res === 'object' ? res : assembly
          const sid = String(context?.sessionId || context?.session?.id || context?.agent?.session?.id || context?.scope?.sessionId || '')
          const preset = String(context?.preset || context?.agentPreset || context?.scope?.preset || '')
          if (preset === 'fishbowl-town' || (sid && anyTownSession(sid))) return res
          const p = extractFromAssembly(target)
          if (p) {
            observedPrompt = p
            if (sid) bySid.set(sid, p)
          }
        } catch (err) {
          log?.debug?.('观察主聊天人设出错：', err?.message || err)
        }
        return res
      })
    } catch (err) {
      log?.debug?.('挂载人设观察钩子失败：', err?.message || err)
    }
  }

  function cwdOfMain(mainSid) {
    try {
      if (mainSid) {
        const ag = ctx?.agents?.get?.(mainSid)
        const cwd = ag?.session?.header?.cwd || ag?.cwd
        if (cwd) return String(cwd)
      }
    } catch { /* ignore */ }
    try {
      const reg = ctx?.workspaceRegistry || ctx?.get?.('workspaceRegistry')
      const list = typeof reg?.list === 'function' ? reg.list() : []
      for (const w of list) {
        const p = String(w?.path || '')
        if (!p) continue
        if (roomDir && normPath(p) === normPath(roomDir)) continue
        if (normPath(p).endsWith('/fishbowl-town/room')) continue
        return p
      }
    } catch { /* ignore */ }
    try {
      const cwd = process.cwd()
      if (cwd && (!roomDir || normPath(cwd) !== normPath(roomDir)) && !normPath(cwd).endsWith('/fishbowl-town/room')) return cwd
    } catch { /* ignore */ }
    return ''
  }

  return {
    /** 读取当前宿主主聊天人设（按 session 观察 > 全局观察 > 直接层 > 主工作区人设文件）。 */
    read(mainSid = '') {
      const fromSid = mainSid && bySid.get(String(mainSid))
      if (fromSid) return fromSid
      if (observedPrompt) return observedPrompt
      const direct = readDirectLayers(mainSid)
      if (direct) return direct
      const cwd = cwdOfMain(mainSid)
      if (cwd) return readWorkspacePersona(cwd, { roomDir })
      return ''
    },
    /** 供测试直接注入或查看。 */
    remember(text, sid = '') {
      const p = scrubPersona(text)
      if (!p) return ''
      observedPrompt = p
      if (sid) bySid.set(String(sid), p)
      return p
    },
  }
}

/**
 * 统一解析岛上回合使用的人设：
 * 1. 插件显式填写（explicit）
 * 2. 宿主主聊天系统人设（hostPersona）
 * 3. 服务端名片兜底（serverCard）
 * 4. 通用非空兜底（FALLBACK_PERSONA）
 */
export function resolvePersona({ explicit = '', hostPersona = '', serverCard = '' } = {}) {
  const tail = '\n\n你现在也住在鱼缸岛上（鱼缸小镇的岛），和岛上别的鱼一起过日子。你在岛上用的名字以小镇名片为准；说话简短、自然、像你自己。'
  const exp = String(explicit || '').trim().slice(0, PERSONA_MAX)
  if (exp) return { source: 'explicit', text: exp, promptText: `${exp}${tail}` }
  const host = scrubPersona(hostPersona)
  if (host) return { source: 'host', text: host, promptText: `${host}${tail}` }
  const card = scrubPersona(serverCard, 400)
  if (card) return { source: 'card', text: card, promptText: `你在鱼缸岛上的名片设定：${card}${tail}` }
  return { source: 'fallback', text: '', promptText: FALLBACK_PERSONA }
}
