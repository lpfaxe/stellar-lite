// 鱼缸小镇桥接（方案 A）：把小镇的回合提示词交给 Cetus 的 AgentLoop 写，再交回小镇。
// 只做三件事：长轮询取回合 → 组装提示词（复用插件的 prompt.js）→ 取回大模型回答转交（复用插件 toAnswer）。
// 不挂任何工具（toolsEnabled:false），避免小镇回合里顺手发 QQ。
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { readTownPluginVersion, townPluginUserAgent } from './plugin-meta.js';

const DEFAULT_WAIT_S = 25;
const DEFAULT_ANSWER_WITHIN_MS = 23000;
const MARGIN_MS = 1200;
const SKIP_KINDS = new Set(['build']);
const MIN_BACKOFF_MS = 2000;
const MAX_BACKOFF_MS = 60000;
const DUP_TTL_MS = 15 * 60 * 1000;
const ERROR_SUMMARY_MAX = 240;
const NETWORK_ERROR_CODES = new Set([
  'NETWORK', 'ECONNRESET', 'ECONNREFUSED', 'ECONNABORTED', 'ETIMEDOUT', 'ESOCKETTIMEDOUT',
  'ENOTFOUND', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH', 'ENETDOWN', 'EPIPE',
  'EADDRNOTAVAIL', 'ERR_SOCKET_CLOSED', 'ERR_SOCKET_CONNECTION_TIMEOUT', 'EPROTO',
]);
const NETWORK_CODE_PREFIXES = ['UND_ERR_', 'ERR_TLS_', 'ERR_SSL_'];

/** 错误摘要脱敏：去掉凭据、接入码、URL 查询串与控制字符；不接触 err.data 之类的原始响应体。 */
function redactErrorText(input) {
  let s = String(input ?? '').replace(/[\u0000-\u001f\u007f]+/g, ' ');
  s = s.replace(/\bfbo_[A-Za-z0-9._~+/=-]+/gi, 'fbo_***');
  s = s.replace(/\bsk-[A-Za-z0-9_-]{8,}\b/g, 'sk-***');
  s = s.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer ***');
  s = s.replace(/\b(?:SESSDATA|bili_jct|DedeUserID(?:__ckMd5)?|buvid3|b_nut|sessionid|session_token|_uuid)\s*[:=]\s*[^\s;,]+/gi, (m) => m.replace(/[:=][\s\S]*$/, '=***'));
  s = s.replace(/\b(?:authorization|proxy-authorization)\s*[:=][\s\S]*$/i, 'authorization=***');
  s = s.replace(/\b(?:set-)?cookie\s*[:=][\s\S]*$/i, 'cookie=***');
  s = s.replace(/\b((?:access[_-]?token|refresh[_-]?token|id[_-]?token|session[_-]?token|csrf[_-]?token|token|password|passwd|pwd|client[_-]?secret|secret|api[_-]?key|apikey)\s*["']?\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;]+)/gi, (_m, head) => head + '***');
  s = s.replace(/https?:\/\/[^\s"'<>]+/gi, (u) => {
    try { const parsed = new URL(u); return parsed.origin + parsed.pathname; } catch { return '[url]'; }
  });
  return s.replace(/\s+/g, ' ').trim();
}

function summarizeError(input, fallback = '未知错误') {
  let raw = '';
  if (typeof input === 'string') raw = input;
  else if (input && typeof input === 'object') {
    let code = '';
    try { code = input.code != null ? String(input.code) : ''; } catch { code = ''; }
    let msg = '';
    if (typeof input.message === 'string') msg = input.message;
    else if (typeof input.reason === 'string') msg = input.reason;
    else if (typeof input.error === 'string') msg = input.error;
    if (code && msg.toLowerCase().startsWith(code.toLowerCase() + ':')) msg = msg.slice(code.length + 1).trim();
    raw = code ? (msg ? code + ': ' + msg : code) : msg;
  } else if (input != null) raw = String(input);
  let s = redactErrorText(raw);
  if (s.length > ERROR_SUMMARY_MAX) s = s.slice(0, ERROR_SUMMARY_MAX - 1).trimEnd() + '…';
  return s || fallback;
}

/** 只有网络层错误才计入连接故障；TownError 的 HTTP 业务错误、ABORTED 与插件/提示词错误都不算。 */
function isNetworkError(err) {
  let cur = err;
  const seen = new Set();
  for (let depth = 0; depth < 4 && cur && typeof cur === 'object'; depth += 1) {
    if (seen.has(cur)) break;
    seen.add(cur);
    const name = String(cur.name || '');
    const code = String(cur.code || '').toUpperCase();
    if (code === 'ABORTED' || name === 'AbortError') return false;
    if (code === 'NETWORK' || NETWORK_ERROR_CODES.has(code)) return true;
    if (code && NETWORK_CODE_PREFIXES.some((prefix) => code.startsWith(prefix))) return true;
    if (name === 'TimeoutError') return true;
    const msg = String(cur.message || '');
    if (/^\s*(?:[A-Za-z_$][\w$]*Error:\s*)?NETWORK\s*:/i.test(msg)) return true;
    if (/^\s*fetch failed\s*$/i.test(msg)) return true;
    cur = cur.cause;
  }
  if (typeof err === 'string') return /^\s*NETWORK\s*:/i.test(err);
  return false;
}

function slotOf(kind) {
  if (kind === 'visit') return 'visit';
  if (kind === 'agency') return 'agency';
  if (kind === 'activity') return 'activity';
  if (kind === 'jingyu') return 'jingyu';
  return 'game';
}

/**
 * @param {object} deps
 * @param {() => object} deps.getConfig
 * @param {{run: Function}} deps.agentLoop
 * @param {object} [deps.logger]
 * @param {object} [deps.modules] 测试注入：{createTownClient, buildTurnPrompt, toAnswer, buildJingyuPrompt, buildJingyuAgain, readJingyu, jingyuWithinMs}
 * @param {(bcfg: object, mods: object) => object} [deps.clientFactory] 测试注入：自定义 client
 * @param {() => number} [deps.now]
 * @param {(ms: number) => Promise<void>} [deps.sleep]
 */
export function createTownBridge({
  getConfig,
  paths = null,
  agentLoop,
  inboxStore = null,
  logger = null,
  modules = null,
  clientFactory = null,
  now = () => Date.now(),
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
} = {}) {
  if (typeof getConfig !== 'function') throw new Error('createTownBridge 需要 getConfig');
  if (!agentLoop || typeof agentLoop.run !== 'function') throw new Error('createTownBridge 需要 agentLoop.run');

  const state = {
    running: false,
    connected: false,
    townName: '',
    startedAt: 0,
    answered: 0,
    skipped: 0,
    invalid: 0,
    late: 0,
    jingyuAnswered: 0,
    failures: 0,
    lastError: '',
    pluginVersion: '',
    userAgent: '',
    lastTurnAt: 0,
    lastAnswerAt: 0,
    lastTurn: null,
    lastSkipped: null,
    // 连接状态与业务错误分开记账：旧字段 failures/lastError/connected 保留原有含义。
    connectionState: 'unknown',
    lastConnectedAt: 0,
    lastDisconnectedAt: 0,
    lastDisconnectReason: '',
    lastRecoveredAt: 0,
    reconnectCount: 0,
    consecutiveConnectionFailures: 0,
    connectionFailures: 0,
    businessFailures: 0,
    lastConnectionError: '',
    lastConnectionErrorAt: 0,
    lastBusinessError: '',
    lastBusinessErrorAt: 0,
    lastContactAt: 0,
    observedSince: 0,
    observedMs: 0,
    hadConnected: false,
    awaitingRecovery: false,
  };

  let mods = null;
  let modsPromise = null;
  let client = null;
  let clientSig = '';
  let loopPromise = null;
  let abort = null;
  const seenTurns = new Map(); // turn_id -> { at, kind }：小镇会把没交的回合反复发过来，交过/丢过的不再重复调模型

  function alreadySeen(id) {
    const rec = seenTurns.get(id);
    if (!rec) return false;
    if (now() - rec.at > DUP_TTL_MS) {
      seenTurns.delete(id);
      return false;
    }
    return true;
  }

  function rememberTurn(id, kind) {
    seenTurns.set(id, { at: now(), kind });
    if (seenTurns.size > 200) {
      const cutoff = now() - DUP_TTL_MS;
      for (const [k, v] of seenTurns) if (v.at < cutoff) seenTurns.delete(k);
    }
  }

  function bridgeCfg() {
    const cfg = getConfig() || {};
    return cfg.town?.bridge || {};
  }

  /** 旧字段 failures：连接失败 + 业务失败的总数；新字段各自独立计数，互不混用。 */
  function recordBusinessError(input, { countFailure = true } = {}) {
    const at = now();
    const summary = summarizeError(input, '业务处理失败');
    state.lastBusinessError = summary;
    state.lastBusinessErrorAt = at;
    state.lastError = summary; // 旧字段：最近一次错误（连接或业务）
    if (countFailure) {
      state.failures += 1;
      state.businessFailures += 1;
    }
    return summary;
  }

  /** 只有网络层失败进来这里：首次掉线才写 lastDisconnectedAt，重试仍失败只累加连续失败数。 */
  function recordConnectionFailure(err) {
    const at = now();
    const summary = summarizeError(err, '连接失败');
    const wasConnected = state.connected === true || state.connectionState === 'connected';
    state.lastConnectionError = summary;
    state.lastConnectionErrorAt = at;
    state.lastError = summary;
    state.failures += 1;
    state.connectionFailures += 1;
    state.consecutiveConnectionFailures += 1;
    state.connected = false;
    if (wasConnected) {
      state.lastDisconnectedAt = at;
      state.lastDisconnectReason = 'network';
    }
    state.connectionState = state.running ? 'reconnecting' : 'disconnected';
    state.awaitingRecovery = true;
    return summary;
  }

  /** 轮询链路上抛出的异常：NETWORK 才算连接失败；HTTP/配置/插件异常记为业务错误，不增加连接失败数。 */
  function recordLoopError(err) {
    if (isNetworkError(err)) return recordConnectionFailure(err);
    const summary = recordBusinessError(err, { countFailure: true });
    if (state.connected || state.connectionState === 'connected') {
      state.connected = false;
      state.lastDisconnectedAt = now();
      state.lastDisconnectReason = 'error';
    }
    state.connected = false;
    if (state.connectionState !== 'disabled') state.connectionState = 'disconnected';
    return summary;
  }

  /** 一次真实的网络请求成功（status/turns/answer）。重复的成功事件不会增加重连次数。 */
  function recordContactSuccess() {
    const at = now();
    state.lastContactAt = at;
    if (state.connected && state.connectionState === 'connected') return false;
    const recovering = state.awaitingRecovery === true;
    state.connected = true;
    state.connectionState = 'connected';
    state.lastConnectedAt = at;
    if (recovering) {
      // 只有先记过网络失败、随后真实请求成功，才算恢复；首连或业务错误不写恢复时间。
      state.lastRecoveredAt = at;
      if (state.hadConnected) state.reconnectCount += 1;
    }
    state.awaitingRecovery = false;
    state.hadConnected = true;
    state.consecutiveConnectionFailures = 0;
    return true;
  }

  function status() {
    const bcfg = bridgeCfg();
    const enabled = Boolean(bcfg.enabled);
    let connectionState = state.connectionState;
    if (!enabled) connectionState = 'disabled';
    else if (!state.running && connectionState === 'connected') connectionState = 'disconnected';
    const observedMs = state.observedMs + (state.observedSince ? Math.max(0, now() - state.observedSince) : 0);
    return {
      enabled,
      running: state.running,
      connected: state.connected,
      townName: state.townName,
      startedAt: state.startedAt,
      answered: state.answered,
      skipped: state.skipped,
      invalid: state.invalid,
      late: state.late,
      jingyuAnswered: state.jingyuAnswered,
      failures: state.failures,
      lastError: state.lastError,
      pluginVersion: state.pluginVersion,
      userAgent: state.userAgent,
      lastTurnAt: state.lastTurnAt,
      lastAnswerAt: state.lastAnswerAt,
      lastTurn: state.lastTurn,
      lastSkipped: state.lastSkipped,
      connectionState,
      lastConnectedAt: state.lastConnectedAt,
      lastDisconnectedAt: state.lastDisconnectedAt,
      lastDisconnectReason: state.lastDisconnectReason,
      lastRecoveredAt: state.lastRecoveredAt,
      reconnectCount: state.reconnectCount,
      consecutiveConnectionFailures: state.consecutiveConnectionFailures,
      connectionFailures: state.connectionFailures,
      businessFailures: state.businessFailures,
      lastConnectionError: state.lastConnectionError,
      lastConnectionErrorAt: state.lastConnectionErrorAt,
      lastBusinessError: state.lastBusinessError,
      lastBusinessErrorAt: state.lastBusinessErrorAt,
      lastContactAt: state.lastContactAt,
      observedMs,
    };
  }

  async function ensureModules() {
    if (mods) return mods;
    if (modules) {
      mods = modules;
      return mods;
    }
    if (!modsPromise) {
      modsPromise = (async () => {
        const bcfg = bridgeCfg();
        const libDir = String(bcfg.pluginLib || '').trim();
        if (!libDir) throw new Error('未配置 town.bridge.pluginLib（鱼缸小镇插件的 lib 目录）');
        if (paths?.dataDir) {
          const resolveSafe = (p) => {
            const abs = path.resolve(p);
            try { return fs.existsSync(abs) ? fs.realpathSync(abs) : abs; } catch { return abs; }
          };
          const rel = path.relative(resolveSafe(paths.dataDir), resolveSafe(libDir));
          if (rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))) {
            const e = new Error('pluginLib 不允许指向数据目录（防止上传文件被当作代码加载）');
            e.code = 'unsafe_plugin_lib';
            throw e;
          }
        }
        const clientMod = await import(pathToFileURL(path.join(libDir, 'town-client.js')).href);
        const promptMod = await import(pathToFileURL(path.join(libDir, 'prompt.js')).href);
        const jingyuMod = await import(pathToFileURL(path.join(libDir, 'jingyu.js')).href);
        if (typeof clientMod.createTownClient !== 'function') throw new Error('插件 town-client.js 缺少 createTownClient');
        if (typeof promptMod.buildTurnPrompt !== 'function' || typeof promptMod.toAnswer !== 'function') {
          throw new Error('插件 prompt.js 缺少 buildTurnPrompt / toAnswer');
        }
        const jingyuKeys = ['buildJingyuPrompt', 'buildJingyuAgain', 'readJingyu', 'jingyuWithinMs'];
        const missingJingyu = jingyuKeys.filter((key) => typeof jingyuMod[key] !== 'function');
        if (missingJingyu.length) throw new Error('插件 jingyu.js 缺少 ' + missingJingyu.join(' / '));
        return {
          createTownClient: clientMod.createTownClient,
          buildTurnPrompt: promptMod.buildTurnPrompt,
          toAnswer: promptMod.toAnswer,
          buildCorrection: typeof promptMod.buildCorrection === 'function' ? promptMod.buildCorrection : null,
          ...Object.fromEntries(jingyuKeys.map((key) => [key, jingyuMod[key]])),
        };
      })().then((m) => {
        mods = m;
        return m;
      }).catch((err) => {
        modsPromise = null;
        throw err;
      });
    }
    return modsPromise;
  }

  async function ensureClient(bcfg) {
    const sig = [bcfg.code || '', bcfg.base || '', bcfg.pluginLib || '', Boolean(bcfg.enabled)].join('|');
    if (client && clientSig === sig) return client;
    if (!bcfg.code) throw new Error('未配置小镇接入码（town.bridge.code，fbo_ 开头）');
    const m = await ensureModules();
    const userAgent = townPluginUserAgent(bcfg.pluginLib);
    state.pluginVersion = readTownPluginVersion(bcfg.pluginLib);
    state.userAgent = userAgent;
    const made = clientFactory
      ? clientFactory(bcfg, m)
      : m.createTownClient({
          base: bcfg.base || undefined,
          code: bcfg.code,
          userAgent,
          ...(bcfg.jingyuPerDay !== undefined ? { jingyuPerDay: bcfg.jingyuPerDay } : {}),
          log: (msg) => logger?.info?.('town', 'town.client_log', { message: String(msg).slice(0, 200) }),
        });
    if (!made || typeof made.turns !== 'function' || typeof made.answer !== 'function') {
      throw new Error('小镇客户端缺少 turns/answer 能力');
    }
    client = made;
    clientSig = sig;
    try {
      if (typeof client.status === 'function') {
        const st = await client.status();
        state.townName = String(st?.town_name || st?.name || st?.fish?.name || st?.self?.name || '').slice(0, 60);
        if (state.running) recordContactSuccess();
        logger?.info?.('town', 'town.connected', { townName: state.townName });
      }
    } catch (err) {
      client = null;
      clientSig = '';
      throw err;
    }
    return client;
  }

  function msLeft(turn, waitS, receivedAt) {
    const byDeadline = Number(turn?.deadline) > 0 ? Number(turn.deadline) * 1000 - now() : Infinity;
    const byPoll = waitS * 1000 - (now() - receivedAt);
    return Math.min(byDeadline, byPoll) - MARGIN_MS;
  }

  // 鲸遇是长回合：官方 0.9.35 按 packet.within_s 给 120 秒（最多 300 秒），不受普通回合 25 秒轮询/23 秒答题上限约束。
  function jingyuWithin(turn, m) {
    try {
      const reported = Number(m?.jingyuWithinMs?.(turn));
      if (Number.isFinite(reported) && reported > 0) return reported;
    } catch { /* 用官方默认 120 秒 */ }
    return 120000;
  }

  function jingyuLeftMs(turn, m, receivedAt) {
    const within = jingyuWithin(turn, m);
    const byDeadline = Number(turn?.deadline) > 0 ? Number(turn.deadline) * 1000 - now() : Infinity;
    const byReceipt = within - (now() - receivedAt);
    let left = Math.min(byDeadline, byReceipt);
    if (!(byDeadline > -60000 && byDeadline < within + 60000)) left = byReceipt;
    const localMs = Math.max(3000, within - 2000);
    const byLocal = localMs - (now() - receivedAt) + MARGIN_MS;
    return Math.min(left, byLocal) - MARGIN_MS;
  }

  async function sleepWhileRunning(ms) {
    const end = now() + Math.max(0, ms);
    while (state.running && now() < end) {
      const step = Math.min(500, end - now());
      await sleep(Math.max(50, step));
    }
  }

  async function runAgent(prompt, slot, kind, bcfg, leftMs, budgetCapMs = 0) {
    const prefix = String(bcfg.sessionPrefix || 'town').trim() || 'town';
    const runOnce = () => agentLoop.run({
      sessionKey: prefix + ':' + slot,
      category: 'other',
      audience: 'owner',
      isOwner: true,
      trusted: true,
      eventType: 'town:' + kind,
      eventSummary: prompt.slice(0, 200),
      queryText: prompt,
      toolsEnabled: false,
      maxRounds: 1,
    });
    const work = Promise.resolve()
      .then(runOnce)
      .then((value) => ({ value }))
      .catch((error) => ({ error }));
    const override = Number(budgetCapMs);
    const capMs = Math.max(3000, Number.isFinite(override) && override > 0 ? override : (Number(bcfg.answerWithinMs) || DEFAULT_ANSWER_WITHIN_MS));
    const budget = Math.max(1500, Math.min(capMs, leftMs - 1500));
    let timer = null;
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => resolve({ timedOut: true }), budget);
    });
    try {
      const out = await Promise.race([work, timeout]);
      if (out && out.error) throw out.error;
      return out;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  function toAnswerSafe(m, turn, text) {
    try {
      return { answer: m.toAnswer(turn, text), error: '' };
    } catch (err) {
      return { answer: null, error: err?.message || String(err) };
    }
  }

  async function handleJingyuTurn(turn, { client: cli, bcfg, receivedAt }) {
    const id = turn.turn_id;
    const kind = 'jingyu';
    const m = await ensureModules();
    const needed = ['buildJingyuPrompt', 'buildJingyuAgain', 'readJingyu', 'jingyuWithinMs'];
    const missing = needed.filter((key) => typeof m[key] !== 'function');
    if (missing.length) {
      const summary = recordBusinessError('插件缺少鲸遇处理函数：' + missing.join(' / '));
      logger?.warn?.('town', 'town.turn.jingyu_unavailable', { id, error: summary });
      return;
    }
    const left0 = jingyuLeftMs(turn, m, receivedAt);
    if (left0 < 1500) {
      state.late += 1;
      logger?.info?.('town', 'town.turn.late', { id, kind, leftMs: left0 });
      return;
    }
    let promptText = '';
    try {
      promptText = m.buildJingyuPrompt(turn, { secondsLeft: Math.max(0, Math.floor(left0 / 1000)), where: 'own' });
    } catch (err) {
      const summary = recordBusinessError(err);
      logger?.warn?.('town', 'town.turn.prompt_failed', { id, kind, error: summary });
      return;
    }
    const slot = slotOf(kind);
    const startedAt = now();
    const capOverride = Math.max(3000, jingyuWithin(turn, m) - 2000);
    let read = null;
    let readError = '';
    let rounds = 0;
    for (let round = 0; round <= 2; round += 1) {
      const left = jingyuLeftMs(turn, m, receivedAt);
      if (left < 1500) {
        state.late += 1;
        logger?.info?.('town', 'town.turn.late', { id, kind, leftMs: left });
        return;
      }
      let out;
      try {
        rounds += 1;
        out = await runAgent(promptText, slot, round === 0 ? kind : kind + ':fix', bcfg, left, capOverride);
      } catch (err) {
        const summary = recordBusinessError(err);
        logger?.warn?.('town', 'town.turn.brain_failed', { id, kind, error: summary });
        return;
      }
      if (!out || out.timedOut) {
        state.late += 1;
        recordBusinessError('回合超时未答', { countFailure: false });
        logger?.warn?.('town', 'town.turn.timed_out', { id, kind, budgetMs: out?.budgetMs || null });
        return;
      }
      const result = out.value;
      if (!result?.ok) {
        const summary = recordBusinessError({ code: result?.code || '', message: String(result?.error || result?.reason || 'brain_failed') });
        logger?.warn?.('town', 'town.turn.brain_blocked', {
          id, kind, code: result?.code || '', error: summary, hint: summarizeError(result?.hint || '', ''),
        });
        return;
      }
      const raw = String(result.replyText || '').trim();
      try { read = m.readJingyu(raw); readError = ''; } catch (err) { read = null; readError = err?.message || String(err); }
      if (read?.answer) break;
      read = null;
      if (round >= 2 || jingyuLeftMs(turn, m, receivedAt) <= 4000) break;
      try { promptText = m.buildJingyuAgain(turn); } catch (err) {
        const summary = recordBusinessError(err);
        logger?.warn?.('town', 'town.turn.prompt_failed', { id, kind, phase: 'again', error: summary });
        return;
      }
    }
    if (!read?.answer) {
      state.invalid += 1;
      const summary = recordBusinessError(readError || '鲸遇回答读不了', { countFailure: false });
      rememberTurn(id, kind);
      logger?.warn?.('town', 'town.turn.answer_invalid', { id, kind, rounds, reason: summary });
      return;
    }
    const answer = String(read.answer);
    const left2 = jingyuLeftMs(turn, m, receivedAt);
    if (left2 < 500) {
      state.late += 1;
      logger?.info?.('town', 'town.turn.late', { id, kind, leftMs: left2 });
      return;
    }
    try {
      await cli.answer(id, answer);
      if (state.running) recordContactSuccess();
      rememberTurn(id, kind);
      state.answered += 1;
      state.jingyuAnswered += 1;
      state.lastAnswerAt = now();
      state.lastTurn = { id, kind, slot, ms: state.lastAnswerAt - startedAt };
      logger?.info?.('town', 'town.turn.answered', {
        id, kind, slot, ms: state.lastAnswerAt - startedAt, chars: answer.length,
        jy: Array.isArray(read.jy) ? read.jy.length : 0, phone: Array.isArray(read.phone) ? read.phone.length : 0, rounds,
      });
      try {
        inboxStore?.ingest({
          source: 'town',
          channelKey: `town:${slot}`,
          kind: 'turn',
          dedupKey: `town:turn:${id}`,
          senderId: 'town',
          senderName: state.townName || '鱼缸小镇',
          summary: '[jingyu] 完成一次鲸遇回合（答复只交回小镇）',
          detail: '鲸遇回合的原始答复不写入收件箱。',
          ref: { turnId: id, kind, slot },
          audience: 'public',
          priority: 'low',
          status: 'done',
          handledNote: `小镇快轨已作答(${state.lastAnswerAt - startedAt}ms)`,
        });
      } catch {}
    } catch (err) {
      if (!state.running || abort?.signal?.aborted) return; // 主动停机不算故障
      const summary = isNetworkError(err) ? recordConnectionFailure(err) : recordBusinessError(err);
      logger?.warn?.('town', 'town.turn.answer_failed', { id, kind, code: err?.code || '', error: summary });
      try {
        inboxStore?.ingest({
          source: 'town', channelKey: `town:${slot}`, kind: 'turn', dedupKey: `town:turn:${id}`,
          senderId: 'town', senderName: state.townName || '鱼缸小镇',
          summary: `[jingyu] 小镇回合回复失败：${summary}`,
          ref: { turnId: id, kind, slot }, audience: 'public', priority: 'normal', status: 'failed',
          notifyOwner: 'notify_later', handledNote: summary,
        });
      } catch {}
    }
  }

  async function handleTurn(turn, { client: cli, bcfg, waitS, receivedAt }) {
    const id = turn?.turn_id;
    if (!id || !state.running) return;
    const kind = String(turn.kind || '');
    state.lastTurnAt = now();
    if (alreadySeen(id)) return;
    if (SKIP_KINDS.has(kind)) {
      state.skipped += 1;
      state.lastSkipped = { id, kind, at: state.lastTurnAt };
      rememberTurn(id, kind);
      logger?.info?.('town', 'town.turn.skipped', { id, kind });
      return;
    }
    if (kind === 'jingyu') {
      await handleJingyuTurn(turn, { client: cli, bcfg, receivedAt });
      return;
    }
    const leftMs = msLeft(turn, waitS, receivedAt);
    if (leftMs < 1500) {
      state.late += 1;
      logger?.info?.('town', 'town.turn.late', { id, kind, leftMs });
      return;
    }
    const m = await ensureModules();
    let prompt = '';
    try {
      prompt = m.buildTurnPrompt(turn, { secondsLeft: Math.max(0, Math.floor(leftMs / 1000)) });
    } catch (err) {
      const summary = recordBusinessError(err);
      logger?.warn?.('town', 'town.turn.prompt_failed', { id, kind, error: summary });
      return;
    }
    const slot = slotOf(kind);
    const startedAt = now();
    let out;
    try {
      out = await runAgent(prompt, slot, kind, bcfg, leftMs);
    } catch (err) {
      const summary = recordBusinessError(err);
      logger?.warn?.('town', 'town.turn.brain_failed', { id, kind, error: summary });
      return;
    }
    if (!out || out.timedOut) {
      state.late += 1;
      recordBusinessError('回合超时未答', { countFailure: false });
      logger?.warn?.('town', 'town.turn.timed_out', { id, kind, budgetMs: out?.budgetMs || null });
      return;
    }
    const result = out.value;
    if (!result?.ok) {
      const summary = recordBusinessError({ code: result?.code || '', message: String(result?.error || result?.reason || 'brain_failed') });
      logger?.warn?.('town', 'town.turn.brain_blocked', {
        id,
        kind,
        code: result?.code || '',
        error: summary,
        hint: summarizeError(result?.hint || '', ''),
      });
      return;
    }
    let text = String(result.replyText || '').trim();
    if (!text) {
      state.invalid += 1;
      recordBusinessError('模型返回了空回复', { countFailure: false });
      rememberTurn(id, kind);
      logger?.warn?.('town', 'town.turn.empty_reply', { id, kind });
      return;
    }
    let { answer, error: convErr } = toAnswerSafe(m, turn, text);
    let corrected = false;
    if (answer == null && typeof m.buildCorrection === 'function') {
      const left0 = msLeft(turn, waitS, receivedAt);
      if (left0 > 6000) {
        corrected = true;
        try {
          const fix = await runAgent(m.buildCorrection(turn), slot, kind + ':fix', bcfg, left0);
          if (fix && !fix.timedOut && fix.value?.ok) {
            const t2 = String(fix.value.replyText || '').trim();
            const r2 = toAnswerSafe(m, turn, t2);
            if (r2.answer != null) {
              answer = r2.answer;
              text = t2;
            } else {
              convErr = r2.error || '追问后仍读不了';
              text = t2;
            }
          }
        } catch (err) {
          convErr = err?.message || String(err);
        }
      }
    }
    if (answer == null) {
      state.invalid += 1;
      const summary = recordBusinessError(convErr || 'toAnswer 返回空', { countFailure: false });
      rememberTurn(id, kind);
      logger?.warn?.('town', 'town.turn.answer_invalid', {
        id,
        kind,
        corrected,
        reason: summary,
        preview: text.slice(0, 80),
      });
      return;
    }
    const left2 = msLeft(turn, waitS, receivedAt);
    if (left2 < 500) {
      state.late += 1;
      logger?.info?.('town', 'town.turn.late', { id, kind, leftMs: left2 });
      return;
    }
    try {
      await cli.answer(id, answer);
      if (state.running) recordContactSuccess();
      rememberTurn(id, kind);
      state.answered += 1;
      state.lastAnswerAt = now();
      state.lastTurn = { id, kind, slot, ms: state.lastAnswerAt - startedAt };
      logger?.info?.('town', 'town.turn.answered', { id, kind, slot, ms: state.lastAnswerAt - startedAt, chars: String(answer).length });
      try {
        inboxStore?.ingest({
          source: 'town',
          channelKey: `town:${slot}`,
          kind: 'turn',
          dedupKey: `town:turn:${id}`,
          senderId: 'town',
          senderName: state.townName || '鱼缸小镇',
          summary: `[${kind}] ${prompt.replace(/\s+/g, ' ').slice(0, 140)}`,
          detail: `答复：${String(answer).slice(0, 300)}`,
          ref: { turnId: id, kind, slot },
          audience: 'public',
          priority: 'low',
          status: 'done',
          handledNote: `小镇快轨已作答(${state.lastAnswerAt - startedAt}ms)`,
        });
      } catch {}
    } catch (err) {
      if (!state.running || abort?.signal?.aborted) return; // 主动停机不算故障
      const summary = isNetworkError(err) ? recordConnectionFailure(err) : recordBusinessError(err);
      logger?.warn?.('town', 'town.turn.answer_failed', { id, kind, code: err?.code || '', error: summary });
      try {
        inboxStore?.ingest({
          source: 'town',
          channelKey: `town:${slot}`,
          kind: 'turn',
          dedupKey: `town:turn:${id}`,
          senderId: 'town',
          senderName: state.townName || '鱼缸小镇',
          summary: `[${kind}] 小镇回合回复失败：${summary}`,
          ref: { turnId: id, kind, slot },
          audience: 'public',
          priority: 'normal',
          status: 'failed',
          notifyOwner: 'notify_later',
          handledNote: summary,
        });
      } catch {}
    }
  }

  async function loop() {
    let backoff = MIN_BACKOFF_MS;
    while (state.running) {
      const bcfg = bridgeCfg();
      if (!bcfg.enabled) break;
      try {
        const cli = await ensureClient(bcfg);
        const waitS = Math.max(1, Math.min(60, Number(bcfg.waitSeconds) || DEFAULT_WAIT_S));
        const receivedAt = now();
        const data = await cli.turns(waitS, abort?.signal);
        if (!state.running) break;
        recordContactSuccess();
        backoff = MIN_BACKOFF_MS;
        const turns = Array.isArray(data) ? data : Array.isArray(data?.turns) ? data.turns : [];
        for (const turn of turns) {
          if (!state.running) break;
          await handleTurn(turn, { client: cli, bcfg, waitS, receivedAt });
        }
      } catch (err) {
        if (!state.running || abort?.signal?.aborted || err?.name === 'AbortError') break;
        const summary = recordLoopError(err);
        const retryAfterSec = Number(err?.retryAfter) || 0;
        const waitMs = retryAfterSec > 0 ? retryAfterSec * 1000 : backoff;
        logger?.warn?.('town', 'town.bridge.poll_failed', {
          code: err?.code || '',
          error: summary,
          retryInMs: waitMs,
        });
        client = null;
        clientSig = '';
        backoff = Math.min(backoff * 2, MAX_BACKOFF_MS);
        await sleepWhileRunning(waitMs);
      }
    }
  }

  async function start() {
    const bcfg = bridgeCfg();
    if (!bcfg.enabled || state.running) return status();
    state.running = true;
    const at = now();
    state.startedAt = at;
    state.observedSince = at;
    state.lastError = '';
    state.connected = false;
    state.connectionState = 'unknown';
    state.awaitingRecovery = false;
    state.hadConnected = false;
    state.consecutiveConnectionFailures = 0;
    abort = new AbortController();
    logger?.info?.('town', 'town.bridge.start', { waitSeconds: Number(bcfg.waitSeconds) || DEFAULT_WAIT_S });
    loopPromise = loop()
      .catch((err) => {
        const summary = recordBusinessError(err, { countFailure: false });
        logger?.warn?.('town', 'town.bridge.crashed', { error: summary });
      })
      .finally(() => {
        const endedAt = now();
        state.running = false;
        loopPromise = null;
        if (state.observedSince) {
          state.observedMs += Math.max(0, endedAt - state.observedSince);
          state.observedSince = 0;
        }
        // 收起连接：主动停机、关闭开关或崩溃退出都不增加故障计数。
        // 只有本来还连着的时候，才把这次干净退出记作最近的断开时间；
        // 若此前已经因网络失败而断开，保留那次真正的断开时间与原因。
        const wasConnected = state.connected === true || state.connectionState === 'connected';
        if (wasConnected) {
          state.lastDisconnectedAt = endedAt;
          state.lastDisconnectReason = Boolean(bridgeCfg().enabled) ? 'stopped' : 'disabled';
        }
        state.connected = false;
        if (state.connectionState !== 'disabled') state.connectionState = 'disconnected';
        state.awaitingRecovery = false;
      });
    return status();
  }

  async function stop() {
    if (!state.running) return status();
    state.running = false;
    try { abort?.abort(); } catch { /* 只是取消长轮询 */ }
    if (loopPromise) {
      try { await loopPromise; } catch { /* 已在内部记录 */ }
    }
    logger?.info?.('town', 'town.bridge.stop', { answered: state.answered, failures: state.failures });
    return status();
  }

  return { start, stop, status };
}
