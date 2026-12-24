// 0.9.33（用户 WANG 12-12 来信：DSH 桌面版每次重启就把插件整套卸掉）。
//
// 原因不在插件里：DSH Tauri 桌面版启动时把 profile package.json 里「file: / link: 开头、而且指向的不是一个目录」的依赖
// 当成「悬空的本地链接」卸掉（日志 Uninstalling orphaned internal preset plugins: [...]，见交付.md 的源码出处）。
// 用本地 .tgz 装插件（dsh plugin add D:\xx\dsh-fishbowl-town-x.tgz），pnpm 记下的正是 file:D:/xx/dsh-fishbowl-town-x.tgz——
// 一个文件，不是目录，于是每次重启都被判成孤儿。
//
// 插件这边能做的：插件跑起来时看一眼自己那一行，是「file:/link: + 不是目录」就改成同一版本的固定下载地址（跟 README 推荐的
// 装法一样是 https 地址；桌面版不会把 https 依赖当孤儿）。只改自己那一行，别的依赖、锁文件、补丁层一概不碰；
// 地址先确认下得到（HEAD 200）才改，下不到就不改、只在日志里说怎么重装。
import { readFileSync, writeFileSync, renameSync, statSync, realpathSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

export const PKG = 'dsh-fishbowl-town'

/** 这一版的固定下载地址（国内镜像在前，GitHub Releases 备用）；两处的文件是同一个。 */
export function pinnedUrls(version, env = process.env) {
  const v = String(version || '').trim()
  if (!/^\d+(\.\d+){1,3}$/.test(v)) return []
  // 只给本机真 DSH 测试用（版本还没发布时，地址指向本机起的文件服务）；只认 http://127.0.0.1:端口/
  const local = String(env?.FISHBOWL_TOWN_PKG_BASE || '')
  if (/^http:\/\/127\.0\.0\.1:\d{2,5}\/$/.test(local)) return [`${local}${PKG}-${v}.tgz`]
  return [
    `https://fishbowltown.com/dsh/pkg/${PKG}-${v}.tgz`,
    `https://github.com/Ornn8/${PKG}/releases/download/v${v}/${PKG}-${v}.tgz`,
  ]
}

/** file:/link: 依赖指向的路径（相对路径按 profile 目录解析）；不是本地依赖返回 null。 */
export function localSpecTarget(spec, profile) {
  const m = /^(file|link):(.*)$/s.exec(String(spec || '').trim())
  if (!m) return null
  let raw = m[2].trim()
  if (/^\/+[A-Za-z]:[\\/]/.test(raw)) raw = raw.replace(/^\/+/, '') // file:///D:/x
  raw = raw.replace(/^\\\\\?\\/, '').replace(/^\/\/\?\//, '') // Windows verbatim 前缀
  raw = raw.replace(/[\\/]+$/, '')
  if (!raw) return ''
  return isAbsolute(raw) ? raw : resolve(profile || '.', raw)
}

function isDir(p) {
  try { return statSync(p).isDirectory() } catch { return false }
}

/** 桌面版会当孤儿卸掉的写法：file:/link: 而且目标不是目录。返回那一行的值，没事返回 null。 */
export function strandedSpec(pkgJson, profile) {
  const spec = pkgJson?.dependencies?.[PKG]
  if (typeof spec !== 'string') return null
  const target = localSpecTarget(spec, profile)
  if (target === null) return null
  return isDir(target) ? null : spec
}

/** 从插件自己的位置往上找装它的 profile（package.json 的 dependencies 里有它）。找不到返回 ''（开发目录、测试）。 */
export function findProfileDir(file) {
  let dir = dirname(file)
  for (let i = 0; i < 8; i++) {
    const up = dirname(dir)
    if (up === dir) break
    dir = up
    try {
      const pj = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
      if (pj && pj.dependencies && typeof pj.dependencies[PKG] === 'string' && pj.name !== PKG) return dir
    } catch { /* 往上一层 */ }
  }
  return ''
}

async function reachable(url, fetchImpl) {
  try {
    const r = await fetchImpl(url, { method: 'HEAD', redirect: 'follow', ...(AbortSignal.timeout ? { signal: AbortSignal.timeout(8000) } : {}) })
    return Boolean(r && r.ok)
  } catch {
    return false
  }
}

/**
 * 看一眼装插件的那一行；是本地 .tgz 写法就改成固定下载地址。
 * @returns {Promise<{action: 'none'|'fixed'|'kept', profile?: string, from?: string, to?: string, why?: string}>}
 */
export async function healInstallSpec({ version, file, profile, fetchImpl = globalThis.fetch, log = null } = {}) {
  let me = file || fileURLToPath(import.meta.url)
  try { me = realpathSync.native(me) } catch { /* 用原路径 */ }
  const dir = profile || findProfileDir(me)
  if (!dir) return { action: 'none', why: 'no-profile' }
  const pjPath = join(dir, 'package.json')
  let raw
  let pj
  try { raw = readFileSync(pjPath, 'utf8'); pj = JSON.parse(raw) } catch { return { action: 'none', why: 'unreadable', profile: dir } }
  const from = strandedSpec(pj, dir)
  if (!from) return { action: 'none', profile: dir }
  let to = ''
  if (typeof fetchImpl === 'function') {
    for (const u of pinnedUrls(version)) if (await reachable(u, fetchImpl)) { to = u; break }
  }
  if (!to) {
    log?.warn?.(`插件是从本地文件装的（${from}）。DSH 桌面版重启时会把这种装法当成「悬空的本地链接」卸掉；这次没连上下载地址，没改。` +
      `请用地址重装一次：dsh plugin --profile <你的 profile> add https://fishbowltown.com/dsh/pkg/${PKG}-latest.tgz`)
    return { action: 'kept', profile: dir, from, why: 'unreachable' }
  }
  // 重新读一遍再改（中间 pnpm 可能动过它），只换自己那一行
  try {
    raw = readFileSync(pjPath, 'utf8')
    pj = JSON.parse(raw)
    if (pj?.dependencies?.[PKG] !== from) return { action: 'none', profile: dir, why: 'changed' }
    pj.dependencies[PKG] = to
    const indent = /^\{\s*\n(\s+)"/.exec(raw)?.[1] || '  '
    const out = JSON.stringify(pj, null, indent) + (raw.endsWith('\n') ? '\n' : '')
    const tmp = `${pjPath}.fishbowl-${process.pid}.tmp`
    writeFileSync(tmp, out, 'utf8')
    renameSync(tmp, pjPath)
  } catch (error) {
    log?.warn?.(`改装插件的那一行失败（${error?.message || error}）：DSH 桌面版重启时可能会卸掉插件，请用地址重装一次。`)
    return { action: 'kept', profile: dir, from, why: 'write-failed' }
  }
  log?.info?.(`插件原来是从本地文件装的（${from}），DSH 桌面版重启时会把它当孤儿卸掉；已改成同一版本的下载地址 ${to}（内容一样，只改了 package.json 里这一行）`)
  return { action: 'fixed', profile: dir, from, to }
}
