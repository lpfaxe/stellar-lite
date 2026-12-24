// 鱼缸小镇桥接连接状态：纯函数 + HTML 渲染。不轮询、不请求、不改后端状态。
import { esc, fmtTime } from './ui.js';

// 五态是有限的展示分类，不把「回答成功」当成「在线」。
export const TOWN_BRIDGE_STATES = Object.freeze({
  connected: Object.freeze({ label: '已连接', tone: 'ok', hint: '桥接已连通小镇，可正常接收并回答回合' }),
  reconnecting: Object.freeze({ label: '重连中', tone: 'warn', hint: '上次连接因网络失败中断，桥接正在自动重试' }),
  disconnected: Object.freeze({ label: '已断开', tone: 'err', hint: '桥接当前未连接小镇；历史业务失败不代表断线' }),
  disabled: Object.freeze({ label: '未启用', tone: 'muted', hint: '小镇自动答回合桥接开关关闭' }),
  unknown: Object.freeze({ label: '未知', tone: 'muted', hint: '尚无足够的连接观测，无法判断当前连接状态' }),
});

const CONNECTION_KEYS = [
  'connectionState', 'lastConnectedAt', 'lastDisconnectedAt', 'lastDisconnectReason',
  'lastRecoveredAt', 'reconnectCount', 'consecutiveConnectionFailures',
  'connectionFailures', 'businessFailures', 'lastConnectionError', 'lastConnectionErrorAt',
  'lastBusinessError', 'lastBusinessErrorAt', 'lastContactAt', 'observedMs',
];

const DISCONNECT_REASONS = Object.freeze({
  network: '网络失败',
  error: '服务/业务异常',
  stopped: '主动停机',
  disabled: '桥接已关闭',
});

function isObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function stateKey(raw) {
  const key = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  return Object.prototype.hasOwnProperty.call(TOWN_BRIDGE_STATES, key) ? key : '';
}

/**
 * 将新/旧桥接状态归一成五态之一。
 * - enabled:false 或显式 connectionState=disabled 优先显示「未启用」。
 * - 新接口的 connectionState 优先；旧接口缺字段时只按可证实的 connected/running/enabled 回退，
 *   旧 running:true 且 connected:false 分不清首连/重连，保守显示「未知」。
 */
export function resolveTownBridgeState(bridge, options = {}) {
  const b = isObject(bridge) ? bridge : null;
  const hasEnabledOption = isObject(options) && options.enabled !== undefined && options.enabled !== null;
  const enabledNow = hasEnabledOption ? Boolean(options.enabled) : (b && typeof b.enabled === 'boolean' ? b.enabled : null);
  if (enabledNow === false) return 'disabled';
  if (!b) return 'unknown';
  const explicit = stateKey(b.connectionState);
  if (explicit) {
    if (explicit === 'disabled') return 'disabled';
    if (explicit === 'connected' && (b.running === false || b.connected === false)) return 'disconnected';
    if (explicit === 'reconnecting' && b.running === false) return 'disconnected';
    return explicit;
  }
  if (b.connected === true) return 'connected';
  if (b.running === false) return 'disconnected';
  return 'unknown';
}

export function bridgeStateLabel(state) {
  const key = stateKey(state) || 'unknown';
  return TOWN_BRIDGE_STATES[key].label;
}

export function renderTownBridgePill(state) {
  const key = stateKey(state) || 'unknown';
  const meta = TOWN_BRIDGE_STATES[key];
  return '<span class="pill ' + meta.tone + ' town-bridge-pill" data-bridge-state="' + esc(key) + '" role="status" aria-label="自动答回合桥接：' + esc(meta.label) + '" title="' + esc(meta.hint) + '"><i></i>' + esc(meta.label) + '</span>';
}

function clip(v, max = 240) {
  if (v === null || v === undefined) return '';
  return String(v).slice(0, max).trim();
}

function stamp(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? fmtTime(n) : '—';
}

function counter(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  if (!Number.isFinite(n)) return null;
  return Math.max(0, Math.trunc(n));
}

function timesText(v, unit) {
  const n = counter(v);
  return n === null ? '—' : String(n) + ' ' + unit;
}

export function fmtObservedMs(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n < 0) return '—';
  const totalSec = Math.floor(n / 1000);
  if (totalSec === 0) return '不足 1 秒';
  const d = Math.floor(totalSec / 86400);
  const h = Math.floor((totalSec % 86400) / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  const parts = [];
  if (d > 0) parts.push(d + ' 天');
  if (h > 0) parts.push(h + ' 小时');
  if (m > 0) parts.push(m + ' 分');
  if (s > 0 || parts.length === 0) parts.push(s + ' 秒');
  return parts.join(' ');
}

function errorText(message, at) {
  const text = clip(message, 240);
  if (!text) return '—';
  return '<span class="town-bridge-error">' + esc(text) + '</span> <small class="muted">· ' + esc(stamp(at)) + '</small>';
}

export function renderTownBridgeDetails(bridge, options = {}) {
  const b = isObject(bridge) ? bridge : {};
  const state = resolveTownBridgeState(bridge, options);
  const meta = TOWN_BRIDGE_STATES[state];
  const hasMeta = CONNECTION_KEYS.some((key) => Object.prototype.hasOwnProperty.call(b, key));
  const reasonKey = typeof b.lastDisconnectReason === 'string' ? b.lastDisconnectReason.trim() : '';
  let interrupt = stamp(b.lastDisconnectedAt);
  if (interrupt !== '—' && reasonKey) interrupt += ' <small class="muted">· ' + esc(DISCONNECT_REASONS[reasonKey] || clip(reasonKey, 40)) + '</small>';
  const rows = [
    ['最近连接', esc(stamp(b.lastConnectedAt))],
    ['最近中断', interrupt],
    ['最近恢复', esc(stamp(b.lastRecoveredAt))],
    ['重连次数', esc(timesText(b.reconnectCount, '次'))],
    ['连续连接失败', esc(timesText(b.consecutiveConnectionFailures, '次'))],
    ['累计连接失败', esc(timesText(b.connectionFailures, '次'))],
    ['业务失败次数', esc(timesText(b.businessFailures, '次'))],
    ['最近连接错误', hasMeta ? errorText(b.lastConnectionError, b.lastConnectionErrorAt) : '—'],
    ['最近业务错误', hasMeta ? errorText(b.lastBusinessError, b.lastBusinessErrorAt) : '—'],
    ['最近成功回合', esc(stamp(b.lastAnswerAt))],
    ['最近收到回合', esc(stamp(b.lastTurnAt))],
  ];
  if (!hasMeta) {
    rows.push(['旧字段 failures（混合）', esc(timesText(b.failures, '次'))]);
    rows.push(['旧字段 lastError（未分类）', clip(b.lastError, 240) ? esc(clip(b.lastError, 240)) : '—']);
  }
  const grid = rows.map(([label, value]) => '<div class="town-bridge-item"><dt>' + esc(label) + '</dt><dd>' + value + '</dd></div>').join('');
  let scope;
  if (hasMeta) {
    scope = '统计范围：本进程内存累计（最近一次启动于 ' + esc(stamp(b.startedAt)) + '；已观测 ' + esc(fmtObservedMs(b.observedMs)) + '，不含停机时段；进程重启清零）。未启用、未知的时段不折算为在线；未计算 24 小时可用率，也不用回答成功率代替在线率。最近恢复只在网络失败后真实请求成功时记录。';
  } else {
    scope = '统计范围：此实例只返回旧版桥接字段（running / connected / failures 等），无法区分连接失败与业务错误，也没有观测时长。当前仅按旧字段保守显示「' + esc(meta.label) + '」，不计算在线率或 24 小时可用率。';
  }
  return '<section class="town-bridge-details" id="townBridgeDetail" data-bridge-state="' + esc(state) + '" aria-label="自动答回合桥接连接详情">'
    + '<div class="town-bridge-head"><b>桥接连接 · ' + esc(meta.label) + '</b><span class="muted">' + esc(meta.hint) + '</span></div>'
    + '<dl class="town-bridge-grid">' + grid + '</dl>'
    + '<p class="town-bridge-scope">' + scope + '</p>'
    + '</section>';
}
