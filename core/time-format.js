// 统一的时间表达（移植自原版 Stellar src/time-format.js，2026-12-12）
// 为什么要这个文件：Cetus 原来只有自主循环里一行【当前时间】用 toLocaleString，
// 模型看不到星期、看不出「昨天是几号」，消息时间只有毫秒戳（未读行完全没时间）。
// 这里把「现在 / 某时刻」的表达收成一套纯函数，供上下文装配、自主提示、qq.now 共用。
// 约定：一律按北京时间（Asia/Shanghai）显示，不依赖运行机器的本地时区；
// 入参是毫秒时间戳或 Date，其他东西一律当无效，回退到当前时刻。
// 重要：带时间的行只能放进「动态 user 块」，绝不能进 buildStaticSystemPrompt，
// 否则 system prompt 每次字节都变，KV-Cache 命中率直接崩掉。

export const TIME_ZONE = 'Asia/Shanghai';
export const TIME_ZONE_LABEL = '北京时间 UTC+08:00';

const WEEKDAYS = ['星期日', '星期一', '星期二', '星期三', '星期四', '星期五', '星期六'];
const DAY_MS = 86400000;

function toMs(value) {
  if (value === undefined || value === null || value === '') return Date.now();
  const n = value instanceof Date ? value.getTime() : Number(value);
  return Number.isFinite(n) ? n : Date.now();
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

// 把毫秒拆成北京时间的年月日时分秒 + 星期。用 formatToParts，避开本机 locale。
export function partsOf(value) {
  const ms = toMs(value);
  const fmt = new Intl.DateTimeFormat('en-GB', {
    timeZone: TIME_ZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23'
  });
  const out = {};
  for (const part of fmt.formatToParts(new Date(ms))) {
    if (part.type !== 'literal') out[part.type] = part.value;
  }
  const y = Number(out.year);
  const mo = Number(out.month);
  const da = Number(out.day);
  const H = Number(out.hour);
  const Mi = Number(out.minute);
  const S = Number(out.second);
  const weekday = WEEKDAYS[new Date(Date.UTC(y, mo - 1, da)).getUTCDay()];
  return { ms, y, mo, da, H, Mi, S, weekday };
}

function ymd(p) {
  return p.y + '-' + pad2(p.mo) + '-' + pad2(p.da);
}

function md(p) {
  return pad2(p.mo) + '-' + pad2(p.da);
}

function hm(p) {
  return pad2(p.H) + ':' + pad2(p.Mi);
}

function hms(p) {
  return hm(p) + ':' + pad2(p.S);
}

function dayDiff(ms, nowMs) {
  const a = partsOf(ms);
  const b = partsOf(nowMs);
  const da = Date.UTC(a.y, a.mo - 1, a.da);
  const db = Date.UTC(b.y, b.mo - 1, b.da);
  return Math.round((db - da) / DAY_MS);
}

export function dayLabel(value, nowValue) {
  const diff = dayDiff(toMs(value), toMs(nowValue));
  if (diff === 0) return '今天';
  if (diff === 1) return '昨天';
  if (diff === 2) return '前天';
  if (diff > 2) return diff + ' 天前';
  if (diff === -1) return '明天';
  if (diff === -2) return '后天';
  return Math.abs(diff) + ' 天后';
}

function relativeText(ms, nowMs) {
  const diff = nowMs - ms;
  if (diff < 60000) return '刚刚';
  const minutes = Math.floor(diff / 60000);
  if (minutes < 60) return minutes + ' 分钟前';
  const hours = Math.floor(diff / 3600000);
  if (hours < 24) return hours + ' 小时前';
  const days = Math.floor(diff / DAY_MS);
  return days + ' 天前';
}

// 「现在」整行：每轮用户消息顶部用。带星期、昨天/前天锚点，跨天时不用自己算。
export function nowLine(value) {
  const p = partsOf(value);
  const y = partsOf(p.ms - DAY_MS);
  const b = partsOf(p.ms - 2 * DAY_MS);
  return '【现在】' + ymd(p) + ' ' + p.weekday + ' ' + hms(p) + '（' + TIME_ZONE_LABEL + '）'
    + '｜昨天=' + md(y) + ' ' + y.weekday + '，前天=' + md(b) + ' ' + b.weekday;
}

// 快照文件头部用：本地时间 + 星期，别再用 UTC ISO。
export function snapshotStamp(value) {
  const p = partsOf(value);
  return ymd(p) + ' ' + hms(p) + '（' + p.weekday + '，' + TIME_ZONE_LABEL + '）';
}

// 某条消息的完整时间：今天/昨天/N 天前 + 钟点 + 相对时长。
export function stamp(value, nowValue) {
  const ms = toMs(value);
  const nowMs = toMs(nowValue);
  const p = partsOf(ms);
  const diff = dayDiff(ms, nowMs);
  const rel = relativeText(ms, nowMs);
  if (diff === 0) return '今天 ' + hm(p) + '（' + rel + '）';
  if (diff === 1) return '昨天 ' + hm(p) + '（' + rel + '）';
  if (diff >= 2 && diff <= 7) return md(p) + ' ' + hm(p) + '（' + diff + ' 天前）';
  if (p.y === partsOf(nowMs).y) return md(p) + ' ' + hm(p);
  return ymd(p) + ' ' + hm(p);
}

// 记忆/状态行里用：不带外层括号，方便写成「（12-07 23:10，9 小时前）」。
export function memoryTime(value, nowValue) {
  const ms = toMs(value);
  const nowMs = toMs(nowValue);
  const p = partsOf(ms);
  const diff = dayDiff(ms, nowMs);
  const rel = relativeText(ms, nowMs);
  if (diff === 0) return '今天 ' + hm(p) + '，' + rel;
  if (diff === 1) return '昨天 ' + hm(p) + '，' + rel;
  if (diff >= 2 && diff <= 30) return md(p) + ' ' + hm(p) + '，' + rel;
  if (p.y === partsOf(nowMs).y) return md(p) + ' ' + hm(p);
  return ymd(p);
}

// 上下文块每行前缀：短，只给钟点，免得十几条消息把 token 撑起来。
export function contextPrefix(value, nowValue) {
  const ms = toMs(value);
  const diff = dayDiff(ms, toMs(nowValue));
  if (diff === 0) return '[今天 ' + hm(partsOf(ms)) + '] ';
  if (diff === 1) return '[昨天 ' + hm(partsOf(ms)) + '] ';
  if (diff > 1 && diff <= 7) return '[' + md(partsOf(ms)) + ' ' + hm(partsOf(ms)) + '] ';
  return '[' + ymd(partsOf(ms)) + ' ' + hm(partsOf(ms)) + '] ';
}

// 只读时钟动作 qq.now 的返回体。
export function nowInfo(value) {
  const p = partsOf(value);
  const y = partsOf(p.ms - DAY_MS);
  const b = partsOf(p.ms - 2 * DAY_MS);
  return {
    now: p.ms,
    iso: new Date(p.ms).toISOString(),
    local: ymd(p) + ' ' + hms(p),
    date: ymd(p),
    time: hms(p),
    weekday: p.weekday,
    timeZone: TIME_ZONE,
    utcOffset: '+08:00',
    yesterday: md(y) + ' ' + y.weekday,
    dayBeforeYesterday: md(b) + ' ' + b.weekday,
    line: nowLine(p.ms)
  };
}
