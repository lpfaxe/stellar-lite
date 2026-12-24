// 0.9.33：小镇会话的预设「fishbowl-town」改由插件运行时自己注册，不再写在包里的 cordis.patch.yml 里。
//
// 0.9.32 之前是包里的 cordis.patch.yml insert 一行 @deepseek-ai/dsh-agent-preset（DSH 文档写的正路）。那一行做的事就是
// ctx.agentPresets.register(定义)（@deepseek-ai/dsh-agent-preset 的全部代码）；插件自己调同一个接口，结果一样，但：
//   - 包里不再声明任何 @deepseek-ai 的预设行，桌面版对 bundle 补丁怎么登记、怎么剥都碰不到它；
//   - 插件知道预设什么时候注册好了，建小镇会话前等它（不会抢在预设之前建会话，回落到默认预设）；
//   - 插件卸载时预设跟着注销，profile 里不留东西。
// 老版本装过、或主人手抄进 profile 补丁层的同名预设还在时：register 报 Duplicate，直接用那一个（不去改主人的补丁文件）。
export const PRESET_ID = 'fishbowl-town'

/** 预设定义：只有人设（{{fishbowl_town_persona}}），complete: true 不带编程助手那一大段，不挂任何工具。 */
export function townPresetDefinition() {
  return {
    id: PRESET_ID,
    name: '鱼缸小镇 · 鱼在小镇',
    description: '鱼缸小镇插件专用：鱼在鱼缸岛上拿主意、串门、玩游戏时用。只有人设，没有任何本地工具。',
    order: 90,
    plugins: [
      { id: 'persona', name: '@deepseek-ai/dsh-persona', config: { prefix: '{{fishbowl_town_persona}}', complete: true } },
    ],
  }
}

/**
 * 注册小镇预设。
 * status(): 'waiting' 还在等 DSH 的预设服务 | 'ready' 插件注册好了 | 'shared' 已有同名预设（用它）| 'failed' 注册失败 | 'absent' 这个 DSH 没有预设服务
 * ready(ms): 等到有结果或超时，返回 status()。
 */
export function createTownPreset({ ctx, log = null, waitMs = 20_000 } = {}) {
  let status = 'waiting'
  let settle
  const settled = new Promise((resolve) => { settle = resolve })
  const done = (s) => { if (status === 'waiting' || status === 'absent') { status = s; settle(s) } }
  let unregister = null
  let disposed = false

  const register = async (service) => {
    if (disposed || !service || typeof service.register !== 'function') return
    try {
      const off = await service.register(townPresetDefinition())
      if (disposed) { try { await off?.() } catch { /* 已经在卸 */ } return }
      unregister = typeof off === 'function' ? off : null
      log?.info?.('小镇会话的预设「fishbowl-town」已注册（插件自己注册，包里不再带预设行）')
      done('ready')
    } catch (error) {
      const msg = String(error?.message || error)
      if (/duplicate/i.test(msg)) {
        log?.info?.('DSH 里已经有同名预设「fishbowl-town」（多半是老版本或手写的补丁留下的），小镇会话直接用它')
        done('shared')
      } else {
        log?.warn?.(`注册小镇预设失败（${msg}）：小镇会话改用 DSH 默认预设，人设写在每个新会话的第一步里`)
        done('failed')
      }
    }
  }

  const dispose = () => {
    disposed = true
    const off = unregister
    unregister = null
    if (off) Promise.resolve().then(off).catch(() => {})
    if (status === 'ready') status = 'waiting'
  }

  try {
    if (typeof ctx?.inject === 'function') {
      // 预设服务在了才跑；服务重启（DSH 热重载）时跟着重新注册
      ctx.inject(['agentPresets'], function fishbowlTownPreset(sub) {
        disposed = false
        register(sub.agentPresets)
        sub.on?.('dispose', dispose)
      })
    } else {
      const service = ctx?.get?.('agentPresets') ?? ctx?.agentPresets
      if (service) register(service)
      else done('absent')
    }
    ctx?.on?.('dispose', dispose)
  } catch (error) {
    log?.debug?.('挂小镇预设失败：', error?.message || error)
    done('absent')
  }

  let timer = null
  const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve(), waitMs); timer.unref?.() })
  Promise.race([settled, timeout]).then(() => {
    if (status === 'waiting') {
      status = 'absent'
      log?.info?.('等了一会儿还没有 DSH 的预设服务：小镇会话先用 DSH 默认预设，人设写在第一步里')
    }
  })

  return {
    status: () => status,
    /** 建小镇会话前调：等预设有结果（最多 ms），返回 status。 */
    async ready(ms = waitMs) {
      if (status !== 'waiting') return status
      let t = null
      await Promise.race([settled, new Promise((r) => { t = setTimeout(r, ms); t.unref?.() })])
      if (t) clearTimeout(t)
      return status
    },
    dispose,
  }
}
