// 鱼缸小镇插件身份：版本只读 vendored 插件包自己的 package.json，不能再拿宿主版本或固定别名字符串。
// 官方 0.9.35 的 lib/index.js 用 `dsh-fishbowl-town/${VERSION}` 作为 User-Agent；小镇据此判断客户端能力。
import fs from 'node:fs';
import path from 'node:path';

const PLUGIN_NAME = 'dsh-fishbowl-town';
const SEMVER = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;

/** 读 pluginLib 对应的鱼缸小镇插件版本；元数据缺失/不匹配返回空串（不冒充最新版）。 */
export function readTownPluginVersion(pluginLib) {
  const lib = String(pluginLib || '').trim();
  if (!lib) return '';
  const libDir = path.resolve(lib);
  for (const file of [path.join(libDir, '..', 'package.json'), path.join(libDir, 'package.json')]) {
    try {
      const pkg = JSON.parse(fs.readFileSync(file, 'utf8'));
      const version = String(pkg?.version || '').trim();
      if (pkg?.name === PLUGIN_NAME && SEMVER.test(version)) return version;
    } catch { /* 缺失、不可读或不是 JSON：继续找下一个位置 */ }
  }
  return '';
}

/** 与官方插件相同的版本化 UA；版本未知时保持无版本默认值，让服务端继续提示，不伪报新版。 */
export function townPluginUserAgent(pluginLib) {
  const version = readTownPluginVersion(pluginLib);
  return version ? `${PLUGIN_NAME}/${version}` : PLUGIN_NAME;
}
