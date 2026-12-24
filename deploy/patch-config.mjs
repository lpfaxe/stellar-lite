// 把 Windows 上拷来的 config.json 改成 Linux 云端形态。
// 只改与平台相关的键，不打印任何密钥；写回权限 0600。
import fs from 'node:fs';
import path from 'node:path';

const home = process.env.STELLAR_LITE_HOME || '/var/lib/stellar-lite';
const file = path.join(home, 'config.json');
// 兼容历史上被写成「反斜杠+n」的尾巴：先去掉再解析
const text = fs.readFileSync(file, 'utf8').replace(/\\n\s*$/, '');
const cfg = JSON.parse(text);
const changed = [];

const set = (obj, key, val) => {
  if (!obj || typeof obj !== 'object') return;
  if (obj[key] !== val) { obj[key] = val; changed.push(key); }
};

cfg.console = cfg.console || {};
set(cfg.console, 'host', '127.0.0.1');

cfg.snowluma = cfg.snowluma || {};
set(cfg.snowluma, 'homeDir', '');
set(cfg.snowluma, 'qqExePath', '');

cfg.town = cfg.town || {};
cfg.town.bridge = cfg.town.bridge || {};
set(cfg.town.bridge, 'enabled', false);
set(cfg.town.bridge, 'pluginLib', '');

const tmp = file + '.tmp';
fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2) + '\n', { mode: 0o600 });
fs.renameSync(tmp, file);
fs.chmodSync(file, 0o600);

console.log('changed:', changed.length ? changed.join(', ') : '(none)');
console.log('console.host =', cfg.console.host);
console.log('snowluma.httpUrl =', cfg.snowluma.httpUrl);
console.log('snowluma.wsUrl =', cfg.snowluma.wsUrl);
console.log('town.bridge.enabled =', cfg.town.bridge.enabled);
