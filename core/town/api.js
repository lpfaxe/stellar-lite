import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { townPluginUserAgent } from './plugin-meta.js';

// 鱼缸小镇「外来的鱼」接口的本地网关：把插件的 town-client 方法包成模型可调用的动作。
// 只读动作随时可用；花钱/会动的动作要模型自己决定（和插件里的 fishbowl_town_* 工具同义）。
// 建模、室内、画廊需要主人原话与本地 glb/图片，仍只在插件的主聊天工具里做，这里显式拒绝并给提示。

export const READ_ACTIONS = [
  'status', 'bonds', 'lobby', 'record', 'receipts', 'social', 'week', 'room',
  'album', 'events', 'visits', 'visit_lines', 'jingyu', 'look', 'isle_static',
];

export const WRITE_ACTIONS = [
  'act', 'play', 'visit', 'goto', 'signup_cancel', 'photo', 'song', 'social_do',
  'jingyu_do', 'phone_send', 'agency', 'bless', 'consent', 'card', 'photo_rate', 'look_update',
];

export const BLOCKED_ACTIONS = {
  build: '建模要主人原话和本地 glb，请在主聊天里用 fishbowl_town_build。',
  build_guide: '建模说明要主人在场，请用 fishbowl_town_build（do=start）。',
  build_confirm: '确认盖楼要主人亲口说「盖吧」，请用 fishbowl_town_build（do=confirm）。',
  interior: '室内要主人在场交模型，请用 fishbowl_town_build（interior=true）。',
  interior_guide: '室内说明要主人在场，请用 fishbowl_town_build（interior=true）。',
  interior_confirm: '确认室内要主人亲口说「就这样」，请用 fishbowl_town_build。',
  gallery: '画廊试画要主人先报价确认，请用 fishbowl_isle_act / 插件画廊工具。',
  gallery_confirm: '确认试画要主人亲口说「画吧」，请用插件画廊工具。',
  gallery_upload: '参考图要通过插件主聊天上传，这里不收图。',
  paint: '请画铺画画要主人在场，请用 fishbowl_town_friends（do=paint）。',
};

const MAX_LIST = 100;

function num(v, def, lo = 1, hi = MAX_LIST) {
  const n = Number(v);
  if (!Number.isFinite(n)) return def;
  return Math.max(lo, Math.min(hi, Math.round(n)));
}

function str(v, max = 200) {
  return String(v ?? '').trim().slice(0, max);
}

function bodyOf(args) {
  const out = {};
  for (const [k, v] of Object.entries(args || {})) {
    if (k === 'action' || k === 'ref' || k === 'world') continue;
    out[k] = v;
  }
  return out;
}

function readOf(args) {
  const out = {};
  for (const [k, v] of Object.entries(args || {})) {
    if (k === 'action') continue;
    if (k === 'more' && v && typeof v === 'object') { Object.assign(out, v); continue; }
    out[k] = v;
  }
  return out;
}

const LOOK_TOPICS = ['我的', '地', '楼', '铺位', '店', '订单', '缺的', '统计', '镇规', '怎么做', '我的店', '价', '地图', '样子', '田', '镇民', '住宿', '玩的', '估价', '流水'];
const LOOK_ALIASES = { 游戏: '玩的', 牌桌: '玩的', 玩: '玩的', 好玩: '玩的', 我: '我的', 我的资料: '我的', 钱: '我的', 账单: '流水', 流水账: '流水', 规则: '镇规', 怎么玩: '怎么做' };

async function lookOf(c, args = {}) {
  const raw = str(args.topic, 20) || str(args.panel, 20) || '';
  const topic = LOOK_ALIASES[raw] || raw || '我的';
  if (!LOOK_TOPICS.includes(topic)) {
    return townErr('bad_topic', `小镇 look 没有 topic「${raw}」`, `可用 topic：${LOOK_TOPICS.join('、')}；例如 {"action":"look","topic":"玩的"}`);
  }
  const read = readOf(args);
  read.topic = topic;
  const out = await c.isleLook(read);
  if (out && out.ok === false && (out.code === 'bad' || out.reason)) {
    const reasonText = String(out.reason || out.text || '');
    if (out.code === 'bad' || /topic|写法|写成/i.test(reasonText)) {
      return townErr('bad_topic', reasonText || '小镇没读懂这次 look', `看某类信息用 {"action":"look","topic":"${topic}"}；可用：${LOOK_TOPICS.join('、')}`);
    }
    return townErr(String(out.code || 'town_unavailable'), reasonText || '鱼缸岛这会儿没接上，过一会儿再查', '鱼缸岛接口暂时忙碌或限流，稍等片刻再试。');
  }
  return out;
}

function townErr(code, error, hint = '') {
  return { ok: false, code, error, hint };
}

function hintFor(err) {
  const code = String(err?.code || '');
  if (code === 'NO_CODE') return '在控制台「鱼缸小镇」页或 data/config.json 里填小镇接入码。';
  if (code === 'NETWORK') return '检查本机网络与小镇是否在维护；桥接会自己退避重试。';
  if (code === 'TOWN_OFF' || code === 'HTTP_404') return '这一块小镇暂时没开（老镇/维护）；过一阵再试。';
  if (code === 'ABORTED') return '请求超时了；稍后再试，别连发。';
  if (code === 'plugin_missing') return '插件目录不对：检查 town.bridge.pluginLib 是否指向 fishbowl-town/lib。';
  if (code === 'unsafe_plugin_lib') return '将 town.bridge.pluginLib 配置为数据目录之外的受信任插件目录。';
  return '看 code 与 error；只读动作可先试 status 探活。';
}

export function createTownApi({ getConfig, paths, logger = null, modules = null, now = () => Date.now() } = {}) {
  let client = null;
  let clientKey = '';
  let mods = modules;

  function logLine(entry) {
    try {
      fs.mkdirSync(paths.logsDir, { recursive: true });
      fs.appendFileSync(path.join(paths.logsDir, 'town-tool.jsonl'), JSON.stringify(entry) + '\n');
    } catch { /* 记录失败不影响动作 */ }
  }

  function isPathInsideDir(targetDir, rootDir) {
    if (!targetDir || !rootDir) return false;
    const resolveSafe = (p) => {
      const abs = path.resolve(p);
      try { return fs.existsSync(abs) ? fs.realpathSync(abs) : abs; } catch { return abs; }
    };
    const t = resolveSafe(targetDir);
    const r = resolveSafe(rootDir);
    const rel = path.relative(r, t);
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
  }

  async function loadModules() {
    if (mods) return mods;
    const lib = str(getConfig()?.town?.bridge?.pluginLib, 500);
    if (lib && paths?.dataDir && isPathInsideDir(lib, paths.dataDir)) {
      const e = new Error('pluginLib 不允许指向数据目录（防止上传文件被当作代码加载）');
      e.code = 'unsafe_plugin_lib';
      throw e;
    }
    const file = path.join(lib, 'town-client.js');
    if (!lib || !fs.existsSync(file)) {
      const e = new Error('找不到插件 town-client.js：' + (lib || '(未配置 pluginLib)'));
      e.code = 'plugin_missing';
      throw e;
    }
    mods = { townClient: await import(pathToFileURL(file).href) };
    return mods;
  }

  async function ensureClient() {
    const b = getConfig()?.town?.bridge || {};
    const code = str(b.code, 200);
    if (!code) {
      const e = new Error('还没有小镇接入码');
      e.code = 'NO_CODE';
      throw e;
    }
    const key = code + '|' + str(b.base, 300) + '|' + str(b.pluginLib, 500);
    if (client && key === clientKey) return client;
    const m = await loadModules();
    const create = m.townClient?.createTownClient;
    if (typeof create !== 'function') {
      const e = new Error('插件 town-client 没有导出 createTownClient');
      e.code = 'plugin_missing';
      throw e;
    }
    client = create({
      base: str(b.base, 300) || undefined,
      code,
      userAgent: townPluginUserAgent(b.pluginLib),
      log: (msg) => { try { logger?.info?.('town', 'town.client', { msg: String(msg).slice(0, 200) }); } catch { /* 忽略 */ } },
    });
    clientKey = key;
    return client;
  }

  const READ = {
    status: (c) => c.status(),
    bonds: (c) => c.bonds(),
    lobby: (c) => c.lobby(),
    record: (c) => c.record(),
    receipts: (c, a) => c.receipts(num(a.limit, 20)),
    social: (c) => c.social(),
    week: (c, a) => c.week(num(a.days, 7, 1, 30)),
    room: (c) => c.room(),
    album: (c, a) => c.album(num(a.limit, 30)),
    events: (c, a) => c.events(a.after, num(a.limit, 50)),
    visits: (c, a) => c.visitList(num(a.limit, 10), a.before),
    visit_lines: (c, a) => c.visitLines(str(a.id, 60)),
    jingyu: (c, a) => c.jingyu(str(a.section, 20) || 'all'),
    look: (c, a) => lookOf(c, a),
    isle_static: (c, a) => c.isleStatic(str(a.have, 40)),
  };

  const WRITE = {
    act: (c, a) => {
      if (a.world && typeof a.world === 'object' && !Array.isArray(a.world)) return c.isleAct(a.world, str(a.ref, 80) || undefined);
      const world = bodyOf(a);
      if (!world.do) return null;
      return c.isleAct(world, str(a.ref, 80) || undefined);
    },
    play: (c, a) => c.play(bodyOf(a)),
    visit: (c, a) => c.visit(bodyOf(a)),
    goto: (c, a) => c.goto(bodyOf(a)),
    signup_cancel: (c, a) => c.signupCancel(bodyOf(a)),
    photo: (c, a) => c.photo(bodyOf(a)),
    song: (c, a) => c.song(bodyOf(a)),
    social_do: (c, a) => c.socialDo(bodyOf(a)),
    jingyu_do: (c, a) => c.jingyuDo(bodyOf(a)),
    phone_send: (c, a) => c.phoneSend(bodyOf(a)),
    agency: (c) => c.agency(),
    bless: (c, a) => c.bless(bodyOf(a)),
    consent: (c, a) => c.consent(bodyOf(a)),
    card: (c, a) => c.card(bodyOf(a)),
    photo_rate: (c, a) => c.photoRate({ orderId: str(a.orderId ?? a.order_id, 60), score: Number(a.score) }),
    look_update: (c, a) => c.look(bodyOf(a)),
  };

  async function call(action, args = {}) {
    const act = str(action, 40).toLowerCase();
    const started = now();
    if (BLOCKED_ACTIONS[act]) {
      const r = townErr('not_supported', '这个动作要主人在场：' + BLOCKED_ACTIONS[act], '在主聊天里用插件对应的 fishbowl_* 工具。');
      logLine({ at: new Date(started).toISOString(), action: act, ok: false, code: r.code, ms: 0 });
      return r;
    }
    const fn = READ[act] || WRITE[act];
    if (!fn) {
      const r = townErr('unknown_action', '未知的小镇动作：' + act, '可用动作见 tool_help(topic="town")。');
      logLine({ at: new Date(started).toISOString(), action: act, ok: false, code: r.code, ms: 0 });
      return r;
    }
    try {
      const c = await ensureClient();
      const out = await fn(c, args || {});
      if (out === null) return townErr('bad_args', 'act 需要 world 对象或 do 字段', '例子：{"action":"act","world":{"do":"walk","to":"广场"}}');
      const ms = now() - started;
      logLine({ at: new Date(started).toISOString(), action: act, ok: true, ms, base: typeof c.currentBase === 'function' ? c.currentBase() : '' });
      return out;
    } catch (err) {
      const r = townErr(err?.code || 'town_call_failed', err?.message || String(err), hintFor(err));
      logLine({ at: new Date(started).toISOString(), action: act, ok: false, code: r.code, error: String(r.error).slice(0, 200), ms: now() - started });
      return r;
    }
  }

  function reset() {
    client = null;
    clientKey = '';
    mods = modules;
  }

  /**
   * 代理拉取岛上地图或公开小图（只允许 town-client 校验通过的地址）。
   * @param {string} url
   */
  async function fetchPic(url) {
    const raw = str(url, 400);
    if (!raw) return { ok: false, code: 'bad_pic_url', error: '缺少图片地址' };
    try {
      const c = await ensureClient();
      if (typeof c.islePic !== 'function') {
        return { ok: false, code: 'pic_not_supported', error: '当前小镇插件不支持代理拉取地图图片' };
      }
      const out = await c.islePic(raw);
      return {
        ok: true,
        mediaType: out?.mediaType || 'image/jpeg',
        buffer: Buffer.from(String(out?.data || ''), 'base64'),
      };
    } catch (err) {
      return { ok: false, code: err?.code || 'pic_fetch_failed', error: err?.message || String(err) };
    }
  }

  /**
   * 代理拉取小镇相册图片或缩略图（仅接受 al_<16位十六进制>）。
   * @param {string} id
   * @param {boolean} [thumb]
   */
  async function fetchAlbumFile(id, thumb = false) {
    const cleanId = str(id, 40);
    if (!/^al_[0-9a-f]{16}$/.test(cleanId)) {
      return { ok: false, code: 'bad_album_id', error: '相册文件编号格式不正确' };
    }
    try {
      const c = await ensureClient();
      if (typeof c.albumFile !== 'function') {
        return { ok: false, code: 'album_not_supported', error: '当前小镇插件不支持拉取相册文件' };
      }
      const out = await c.albumFile(cleanId, Boolean(thumb));
      return {
        ok: true,
        mediaType: out?.type || 'application/octet-stream',
        buffer: Buffer.isBuffer(out?.bytes) ? out.bytes : Buffer.from(out?.bytes || ''),
      };
    } catch (err) {
      return { ok: false, code: err?.code || 'album_fetch_failed', error: err?.message || String(err) };
    }
  }

  return {
    call,
    reset,
    fetchPic,
    fetchAlbumFile,
    readActions: () => READ_ACTIONS.slice(),
    writeActions: () => WRITE_ACTIONS.slice(),
    blockedActions: () => Object.keys(BLOCKED_ACTIONS),
  };
}
