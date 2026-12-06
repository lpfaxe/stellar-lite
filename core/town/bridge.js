// 鱼缸小镇桥接（方案 A）：把小镇的回合提示词交给 Cetus 的 AgentLoop 写，再交回小镇。
// 只做三件事：长轮询取回合 → 组装提示词（复用插件的 prompt.js）→ 取回大模型回答转交（复用插件 toAnswer）。
// 不挂任何工具（toolsEnabled:false），避免小镇回合里顺手发 QQ。
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const DEFAULT_WAIT_S = 25;
const DEFAULT_ANSWER_WITHIN_MS = 23000;
const MARGIN_MS = 1200;
const SKIP_KINDS = new Set(['build', 'jingyu']);
const MIN_BACKOFF_MS = 2000;
const MAX_BACKOFF_MS = 60000;
const DUP_TTL_MS = 15 * 60 * 1000;

function slotOf(kind) {
  if (kind === 'visit') return 'visit';
  if (kind === 'agency') return 'agency';
  if (kind === 'activity') return 'activity';
  return 'game';
}

/**
 * @param {object} deps
 * @param {() => object} deps.getConfig
 * @param {{run: Function}} deps.agentLoop
 * @param {object} [deps.logger]
 * @param {object} [deps.modules] 测试注入：{createTownClient, buildTurnPrompt, toAnswer}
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
    failures: 0,
    lastError: '',
    lastTurnAt: 0,
    lastAnswerAt: 0,
    lastTurn: null,
    lastSkipped: null,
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

  function status() {
    const bcfg = bridgeCfg();
    return {
      enabled: Boolean(bcfg.enabled),
      running: state.running,
      connected: state.connected,
      townName: state.townName,
      startedAt: state.startedAt,
      answered: state.answered,
      skipped: state.skipped,
      invalid: state.invalid,
      late: state.late,
      failures: state.failures,
      lastError: state.lastError,
      lastTurnAt: state.lastTurnAt,
      lastAnswerAt: state.lastAnswerAt,
      lastTurn: state.lastTurn,
      lastSkipped: state.lastSkipped,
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
        if (typeof clientMod.createTownClient !== 'function') throw new Error('插件 town-client.js 缺少 createTownClient');
        if (typeof promptMod.buildTurnPrompt !== 'function' || typeof promptMod.toAnswer !== 'function') {
          throw new Error('插件 prompt.js 缺少 buildTurnPrompt / toAnswer');
        }
        return {
          createTownClient: clientMod.createTownClient,
          buildTurnPrompt: promptMod.buildTurnPrompt,
          toAnswer: promptMod.toAnswer,
          buildCorrection: typeof promptMod.buildCorrection === 'function' ? promptMod.buildCorrection : null,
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
    const made = clientFactory
      ? clientFactory(bcfg, m)
      : m.createTownClient({
          base: bcfg.base || undefined,
          code: bcfg.code,
          log: (msg) => logger?.info?.('town', 'town.client_log', { message: String(msg).slice(0, 200) }),
        });
    if (!made || typeof made.turns !== 'function' || typeof made.answer !== 'function') {
      throw new Error('小镇客户端缺少 turns/answer 能力');
    }
    client = made;
    clientSig = sig;
    state.connected = false;
    try {
      if (typeof client.status === 'function') {
        const st = await client.status();
        state.townName = String(st?.town_name || st?.name || st?.fish?.name || st?.self?.name || '').slice(0, 60);
        state.connected = true;
        logger?.info?.('town', 'town.connected', { townName: state.townName });
      }
    } catch (err) {
      state.connected = false;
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

  async function sleepWhileRunning(ms) {
    const end = now() + Math.max(0, ms);
    while (state.running && now() < end) {
      const step = Math.min(500, end - now());
      await sleep(Math.max(50, step));
    }
  }

  async function runAgent(prompt, slot, kind, bcfg, leftMs) {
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
    const capMs = Math.max(3000, Number(bcfg.answerWithinMs) || DEFAULT_ANSWER_WITHIN_MS);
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

  async function handleTurn(turn, { client: cli, bcfg, waitS, receivedAt }) {
    const id = turn?.turn_id;
    if (!id) return;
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
      state.failures += 1;
      state.lastError = err?.message || String(err);
      logger?.warn?.('town', 'town.turn.prompt_failed', { id, kind, error: state.lastError });
      return;
    }
    const slot = slotOf(kind);
    const startedAt = now();
    let out;
    try {
      out = await runAgent(prompt, slot, kind, bcfg, leftMs);
    } catch (err) {
      state.failures += 1;
      state.lastError = err?.message || String(err);
      logger?.warn?.('town', 'town.turn.brain_failed', { id, kind, error: state.lastError });
      return;
    }
    if (!out || out.timedOut) {
      state.late += 1;
      state.lastError = '回合超时未答';
      logger?.warn?.('town', 'town.turn.timed_out', { id, kind, budgetMs: out?.budgetMs || null });
      return;
    }
    const result = out.value;
    if (!result?.ok) {
      state.failures += 1;
      state.lastError = String(result?.error || result?.reason || 'brain_failed').slice(0, 300);
      logger?.warn?.('town', 'town.turn.brain_blocked', {
        id,
        kind,
        code: result?.code || '',
        error: state.lastError,
        hint: result?.hint || '',
      });
      return;
    }
    let text = String(result.replyText || '').trim();
    if (!text) {
      state.invalid += 1;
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
      state.lastError = convErr || 'toAnswer 返回空';
      rememberTurn(id, kind);
      logger?.warn?.('town', 'town.turn.answer_invalid', {
        id,
        kind,
        corrected,
        reason: state.lastError,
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
      state.failures += 1;
      state.lastError = err?.message || String(err);
      logger?.warn?.('town', 'town.turn.answer_failed', { id, kind, code: err?.code || '', error: state.lastError });
      try {
        inboxStore?.ingest({
          source: 'town',
          channelKey: `town:${slot}`,
          kind: 'turn',
          dedupKey: `town:turn:${id}`,
          senderId: 'town',
          senderName: state.townName || '鱼缸小镇',
          summary: `[${kind}] 小镇回合回复失败：${state.lastError}`,
          ref: { turnId: id, kind, slot },
          audience: 'public',
          priority: 'normal',
          status: 'failed',
          notifyOwner: 'notify_later',
          handledNote: state.lastError,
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
        backoff = MIN_BACKOFF_MS;
        const turns = Array.isArray(data) ? data : Array.isArray(data?.turns) ? data.turns : [];
        for (const turn of turns) {
          if (!state.running) break;
          await handleTurn(turn, { client: cli, bcfg, waitS, receivedAt });
        }
      } catch (err) {
        if (!state.running || abort?.signal?.aborted || err?.name === 'AbortError') break;
        state.connected = false;
        state.failures += 1;
        state.lastError = err?.message || String(err);
        const retryAfterSec = Number(err?.retryAfter) || 0;
        const waitMs = retryAfterSec > 0 ? retryAfterSec * 1000 : backoff;
        logger?.warn?.('town', 'town.bridge.poll_failed', {
          code: err?.code || '',
          error: state.lastError,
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
    state.startedAt = now();
    state.lastError = '';
    abort = new AbortController();
    logger?.info?.('town', 'town.bridge.start', { waitSeconds: Number(bcfg.waitSeconds) || DEFAULT_WAIT_S });
    loopPromise = loop()
      .catch((err) => {
        state.lastError = err?.message || String(err);
        logger?.warn?.('town', 'town.bridge.crashed', { error: state.lastError });
      })
      .finally(() => {
        state.running = false;
        loopPromise = null;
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
    state.connected = false;
    logger?.info?.('town', 'town.bridge.stop', { answered: state.answered, failures: state.failures });
    return status();
  }

  return { start, stop, status };
}
