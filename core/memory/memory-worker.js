/**
 * 记忆库的后台作业（worker）。
 *
 * 职责（P0 只有前两件，都是纯代码、不调模型）：
 *  1) split   —— 把 cache_msg 里 process_state='new' 的行按「同一会话 + 间隔 ≤20 分钟 + ≤60 条 + ≤6000 字」
 *                切段；段内**双方都说过话**才建话题（topic），单边段先 held，挂满 2 小时丢 dropped，
 *                够长（≥40 字）的单边独白降级成 fragment（零碎记忆），不当话题。
 *  2) window  —— 每天 00:05 把 D-3 的 cache/topic/fragment 复核后清空（先导出到 trash，再删）。
 *                important 的不参与删除（keep=1）。
 *  3) profile / style 留接口不实现 —— 它们要调模型，放在插件侧（有 ctx.llm），见 P1。
 *
 * 为什么切分放这里而不是 prompt：模型每分钟被叫醒一次的成本太高，而「哪几句是一个话题」
 * 本质上可以用时间间隔与说话人判断。标题/摘要先用「首条用户消息 + 前两条拼起来」的机械做法，
 * 复核阶段（P1）再让模型改写成更好读的标题。
 *
 * 这个文件**不 import 任何桥接/插件模块**，只依赖 memory-db.js，方便插件侧与脚本侧都用。
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  openDb, pendingRows, heldRows, segmentRows, insertTopic, insertFragment,
  markRows, dropStaleHeld, pruneWindow, archiveColdTopics, saveJobState, jobState, dayKey, stats,
  promoteTopic, getProfile, upsertProfile, upsertFact, ensureSubjectForOwner, upsertPage, updateTopicTitle, REGIONS,
  listScenes, upsertScene, upsertSceneEdge, setSceneForgetLevel, linkTopicToMatchingScenes, SCENE_EDGE_KINDS,
  resolveDbFile, refreshSceneQuotes, collectSceneTombstones, deleteSceneCascade,
  markMemorySuperseded, listTopicsForAudit,
} from './memory-db.js';
import { extractFacts, looksFactful } from './memory-facts.js';
import { cleanForMemoryTitle, cleanInboundText, isNoiseOnlyText, normalizeRelativeDatesInText, checkSummaryQuality } from './text-cleaner.js';

const HOLD_MS = 2 * 60 * 60 * 1000;      // 单边段最多挂 2 小时
const MONOLOGUE_MIN_CHARS = 40;          // 单边独白够长才降级成零碎记忆
// 复核时间（本地）：默认 06:30 —— 这台机器 0 点后断电断网、早上 6 点恢复供电，
// 排在 00:05 的作业等于永远不跑。实际值由 config.json 的 memory.window 覆盖。
const WINDOW_HOUR = 6;
const WINDOW_MINUTE = 30;
const WINDOW_DAYS = 3;                    // D-3（2026-11-22 主人：daily 话题留 3 天再清）

// 群聊「旁观话题」门槛（2026-11-15 主人要求：群里跟她无关的内容也按话题存）。
// 为什么不用「有 self 就建」那一套：群里她常常整段不插话，但那段对话对别人是记忆。
// 门槛定得太低会把「哈哈哈」「在吗」也切成话题，太高又会漏掉真事。
// 实测校准：群里一句话普遍 10~20 字，「周末去爬山吗」这类四五个来回只凑到 60 多字 ——
// 最初定的 80 字会把真实对话全挡在外面。改成 4 条 / 40 字：4 条 × 平均 10 字才算数，
// 「哈哈哈」「在吗」那种四连发只有十几个字，仍然留在零碎里。
const AMBIENT_MIN_MSGS = 4;
const AMBIENT_MIN_CHARS = 40;

function ymd(at) {
  const d = new Date(at);
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return d.getFullYear() + '-' + m + '-' + day;
}

const PURE_GREETING_RE = /^(?:在吗|在不在|你好|哈喽|嗨|早|早安|晚安|忙完啦|周末忙完啦|刚忙完|嗯+|哈哈+|嘿嘿+|好的|哦+|啊+)[？?！!。.~～\s]*$/;

/** 机械标题：清洗 CQ 码与引用壳后，优先挑段内第一句非寒暄、信息密度较高的用户消息（24 字内）。 */
function autoTitle(rows) {
  const userTexts = rows
    .filter((r) => r.role === 'user')
    .map((r) => cleanForMemoryTitle(r.text, { maxChars: 60 }))
    .filter(Boolean);
  const informative = userTexts.find((t) => t.length >= 6 && !PURE_GREETING_RE.test(t) && !isNoiseOnlyText(t));
  const pick = informative
    || (userTexts.length ? userTexts.slice().sort((a, b) => b.length - a.length)[0] : '')
    || cleanForMemoryTitle((rows.find((r) => String(r.text || '').trim()) || {}).text || '', { maxChars: 60 });
  return pick ? pick.slice(0, 24) : '（未命名话题）';
}

/** 机械摘要：清洗 CQ 码与引用壳后，用户那边前两段拼起来（120 字内）。后续整理阶段会改写成更好的。 */
function autoSummary(rows) {
  const parts = rows
    .filter((r) => r.role === 'user')
    .map((r) => cleanForMemoryTitle(r.text, { maxChars: 80 }) || cleanInboundText(r.text))
    .filter(Boolean);
  return parts.slice(0, 2).join(' / ').slice(0, 120);
}

/**
 * 切一段（已确认可建话题）。
 * 返回 { ok, id } 或 { ok:false, reason }。
 */
function buildTopic(seg, db, { importance = 0, tier, scope = 'direct' } = {}) {
  const rows = seg.rows;
  const topic = {
    ownerId: seg.oid,
    conversationKey: seg.ck,
    dayKey: rows[0]?.day_key || dayKey(seg.startedAt),
    title: autoTitle(rows),
    summary: autoSummary(rows),
    startedAt: seg.startedAt,
    endedAt: seg.endedAt,
    importance,
    tier,
    scope,
  };
  const res = insertTopic({ topic, rows, db });
  // 实时挂载：按已有情景的 cue 命中就挂上（不新建）。失败不影响切分。
  if (res && res.ok && res.id) {
    try { linkTopicToMatchingScenes({ topicId: res.id, db }); } catch {}
  }
  return res;
}

/**
 * 这段群聊她没参与，但内容够一段话 → 建一个 ambient 话题（只存不注入）。
 *
 * 注意：ambient 永远 importance=0、tier='daily'，不进 important 晋升链 ——
 * 否则三天后的复核会把「群里别人随口说的话」捧成长期记忆，污染她自己的判断。
 */
function buildAmbientTopic(seg, db) {
  return buildTopic(seg, db, { scope: 'ambient', importance: 0, tier: 'daily' });
}

/**
 * 跑一次切分。
 * opts: { limit=400, minCharsForTopic=0, dryRun=false, db, log }
 * 返回 { ok, segments, topics:[id], held, dropped, fragments, errors }
 */
/**
 * 从一批 user 行里抽事实写进 fact 表（纯代码，不花钱）。
 *
 * 为什么不放在复核（模型）里：生日是「一句话就能定」的事实，等一天后的复核等于当天用不上；
 * 而复核那一步是给「这段话值不值得记」用的，两件事混在一起会让复核 prompt 变长变慢。
 * 归属只用行自己的 owner_id —— 群聊里谁说的就算谁的，绝不按当前会话 owner 猜。
 *
 * 返回 { scanned, written, rows }：写进 job_state 的 stats 里，出问题时能看出来是「没抽到」
 * 还是「没扫描」。
 */
export function extractFactsFromRows(rows = [], { db: conn, log } = {}) {
  const db = conn || openDb();
  const out = { scanned: 0, written: 0, ids: [] };
  for (const row of rows) {
    if (String(row.role || '') !== 'user') continue;
    const text = String(row.text || '');
    if (!looksFactful(text)) continue;
    out.scanned += 1;
    let list = [];
    try { list = extractFacts(text); } catch { list = []; }
    const ck = String(row.ck || row.conversation_key || '');
    const sid = String(row.speaker_id || '').trim();
    const factOwnerId = (ck.startsWith('group:') && sid) ? sid : (row.oid || row.owner_id || 'unknown');
    for (const f of list) {
      try {
        const res = upsertFact({
          ownerId: factOwnerId,
          kind: f.kind,
          label: f.label,
          text: f.text,
          privacy: f.privacy,
          weight: f.weight,
          source: 'auto',
          at: Number(row.at) || Date.now(),
          db,
        });
        if (res && res.ok) { out.written += 1; out.ids.push(res.id); }
      } catch (error) {
        try { if (log) log('[记忆] 事实写入失败：' + (error?.message ?? error)); } catch {}
      }
    }
  }
  return out;
}

/**
 * 一次性回填：把库里已有的 user 行重新抽一遍事实。
 *
 * 为什么需要它：事实抽取是后加的能力，而「生日是6月29日」那条消息早就被切分标成
 * fragment/dropped 了 —— 等新消息重新提到生日，可能是一年后。只写 fact 表，
 * 不动 cache_msg 的 process_state、不建话题，跑几次都幂等（upsertFact 按 owner+kind+label 去重）。
 */
export function backfillFacts({ db: conn, limit = 5000, log } = {}) {
  const db = conn || openDb();
  const rows = db.prepare(
    "SELECT id, conversation_key AS ck, owner_id AS oid, speaker_id, role, text, at, day_key FROM cache_msg "
    + "WHERE role = 'user' ORDER BY at DESC LIMIT ?",
  ).all(Number(limit) || 5000);
  const res = extractFactsFromRows(rows, { db, log });
  let facts = 0;
  try { facts = Number(db.prepare('SELECT COUNT(*) AS n FROM fact').get().n) || 0; } catch {}
  return { ok: true, rows: rows.length, ...res, facts };
}

export function runSplit(opts = {}) {
  const db = opts.db || openDb();
  const log = typeof opts.log === 'function' ? opts.log : () => {};
  const out = { ok: true, segments: 0, topics: [], held: 0, dropped: 0, fragments: 0, errors: [] };

  // 1) 先处理挂太久的单边段（now 可注入，测试里要能把时钟推到未来）
  try {
    const stale = dropStaleHeld({ holdMs: HOLD_MS, now: Number(opts.now) || Date.now(), db });
    out.dropped += stale.dropped || 0;
  } catch (error) {
    out.errors.push('dropStaleHeld: ' + (error?.message ?? error));
  }

  // 2) 新行 + 之前 held 的行一起切（held 可能这次能配上对方的话）
  let rows = [];
  try {
    const fresh = pendingRows({ limit: opts.limit || 400, db });
    const held = heldRows({ limit: 200, db });
    rows = fresh.concat(held).sort((a, b) => (a.ck === b.ck ? a.at - b.at : String(a.ck).localeCompare(String(b.ck))));
  } catch (error) {
    return { ...out, ok: false, errors: out.errors.concat('read: ' + (error?.message ?? error)) };
  }
  if (!rows.length) return out;

  // 2.5) 先把事实抽出来（纯代码、不花钱）：切分要双方发言，事实不用等对方回话。
  try {
    const facts = extractFactsFromRows(rows.map((r) => ({ ...r, owner_id: r.oid })), { db, log });
    out.facts = facts.written;
    if (facts.written) log('[记忆] 抽到 ' + facts.written + ' 条人物事实');
  } catch (error) {
    out.errors.push('facts: ' + (error?.message ?? error));
  }

  // 3) 切段
  const segments = segmentRows(rows, { gapMs: 20 * 60 * 1000, maxMsgs: 60, maxChars: 6000 });
  out.segments = segments.length;

  for (const seg of segments) {
    const roles = new Set(seg.rows.map((r) => r.role));
    const both = roles.has('user') && roles.has('self');
    const ids = seg.rows.map((r) => r.id);
    if (opts.dryRun) {
      out.topics.push({ dryRun: true, ck: seg.ck, n: seg.rows.length, both, title: autoTitle(seg.rows) });
      continue;
    }
    if (!both) {
      const isGroup = String(seg.ck || '').startsWith('group:');
      const hasUser = roles.has('user');
      const text = seg.rows.map((r) => String(r.text || '').trim()).filter(Boolean).join(' ');
      // 群聊里她没插话的一段（2026-11-15）：按话题存下来，标题也要，方便日后「A 昨天说了啥」。
      // 只认 user 发言（她一句没说才叫旁观）；她自己独白仍走下面的 fragment 逻辑。
      if (isGroup && hasUser && !roles.has('self') && seg.rows.length >= AMBIENT_MIN_MSGS && text.length >= AMBIENT_MIN_CHARS) {
        try {
          const res = buildAmbientTopic(seg, db);
          if (res.ok) { out.topics.push(res.id); out.ambient = (out.ambient || 0) + 1; continue; }
          out.errors.push('ambient ' + seg.ck + ': ' + (res.reason || 'unknown'));
        } catch (error) {
          out.errors.push('ambient ' + seg.ck + ': ' + (error?.message ?? error));
        }
      }
      try {
        if (text.length >= MONOLOGUE_MIN_CHARS) {
          const facet = roles.has('self') ? 'self-monologue' : 'user-monologue';
          insertFragment({ ownerId: seg.oid, day: seg.rows[0]?.day_key || dayKey(seg.startedAt), text, facet, weight: 1, at: seg.endedAt, db });
          markRows(ids, 'fragment', { db });
          out.fragments += 1;
        } else {
          markRows(ids, 'held', { db });
          out.held += ids.length;
        }
      } catch (error) {
        out.errors.push('single-side ' + seg.ck + ': ' + (error?.message ?? error));
      }
      continue;
    }
    try {
      const res = buildTopic(seg, db, opts.topic || {});
      if (res.ok) out.topics.push(res.id);
      else {
        out.errors.push('topic ' + seg.ck + ': ' + (res.reason || 'unknown'));
        markRows(ids, 'held', { db });
        out.held += ids.length;
      }
    } catch (error) {
      out.errors.push('topic ' + seg.ck + ': ' + (error?.message ?? error));
    }
  }

  try {
    saveJobState('split', { lastRunAt: Date.now(), lastError: out.errors[0] || '', stats: { segments: out.segments, topics: out.topics.length, held: out.held, fragments: out.fragments, facts: Number(out.facts) || 0 } }, { db });
  } catch {}
  if (out.errors.length) log('[memory] 切分告警：' + out.errors.slice(0, 3).join(' | '));
  return out;
}

/**
 * 取 D-3 的候选（复核输入）：只给标题 + 摘要 + 零碎文本，不含全文。
 * 折中：全文可能几千字，这里每人最多 12 条、每条 80 字，够判断又不烧钱。
 */
export function reviewCandidates({ targetDay, db: conn, perOwner = 12, maxChars = 80 } = {}) {
  const db = conn || openDb();
  const day = String(targetDay || '');
  if (!day) return { day: '', topics: [], fragments: [] };
  const clip = (v) => {
    const s = String(v || '').replace(/\s+/g, ' ').trim();
    return s.length > maxChars ? s.slice(0, maxChars) + '…' : s;
  };
  // 只把「她参与过的」话题交给复核模型。旁观话题（scope='ambient'）不进来：
  // 复核的目标是「哪些关于她的事值得长期留着」，而旁听到的别人对话一晋升成 important 就永远删不掉
  // （pruneWindow 不删 important），三天后整个库会被群友的闲聊塞满。
  const topics = db.prepare(
    "SELECT id, owner_id, title, summary, importance FROM topic WHERE day_key = ? AND tier = 'daily' AND COALESCE(scope, 'direct') = 'direct' ORDER BY owner_id, ended_at",
  ).all(day).slice(0, perOwner * 6).map((r) => ({
    id: r.id, ownerId: r.owner_id, title: clip(r.title), summary: clip(r.summary), importance: Number(r.importance) || 0,
  }));
  const fragments = db.prepare(
    "SELECT id, owner_id, text, facet FROM fragment WHERE day_key = ? AND tier = 'daily' ORDER BY owner_id, at",
  ).all(day).slice(0, perOwner * 6).map((r) => ({ id: Number(r.id), ownerId: r.owner_id, text: clip(r.text), facet: r.facet || '' }));
  return { day, topics, fragments };
}

/** 复核用的 prompt（模型只回 JSON）。 */
export function buildReviewPrompt(cand, days = WINDOW_DAYS) {
  const lines = [];
  lines.push('下面是 ' + cand.day + '（' + days + ' 天前）留下的记忆条目。判断哪些「以后还值得记住」，只回 JSON，不要解释。');
  lines.push('');
  lines.push('## 话题');
  if (!cand.topics.length) lines.push('（无）');
  for (const item of cand.topics) {
    lines.push('- ' + item.id + ' | ' + item.title + (item.summary && item.summary !== item.title ? ' | ' + item.summary : ''));
  }
  lines.push('');
  lines.push('## 零碎');
  if (!cand.fragments.length) lines.push('（无）');
  for (const frag of cand.fragments) {
    lines.push('- #' + frag.id + ' [' + (frag.facet || 'note') + '] ' + frag.text);
  }
  lines.push('');
  lines.push('判断标准：称呼、约定、雷区、身份事实、长期偏好、未完成的事 → 值得；');
  lines.push('一次性的寒暄、当天的心情、已经被后来的话推翻的内容 → 不值得。');
  lines.push('');
  lines.push('要求：');
  lines.push('1) 只输出一个 JSON 对象：{"promote":["话题id或#零碎id"],"rewrite":[{"id":"话题id","title":"不超过20字","summary":"不超过60字"}],"reason":"一句话"}');
  lines.push('2) promote 里只能出现上面列出的 id；宁少不多，没有就空数组。');
  lines.push('3) rewrite 只对话题用，改的是给人看的标题与摘要，不要编造原文没有的事实。');
  return lines.join('\n');
}

/** 从模型输出里抠出 JSON（容忍围栏与前后废话）。围栏字符用 charCode 拼，避免本文件出现三反引号。 */
export function parseReviewJson(text) {
  const FENCE = String.fromCharCode(96, 96, 96);
  let raw = String(text || '').trim();
  raw = raw.split(FENCE + 'json').join('').split(FENCE).join('').trim();
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try { return JSON.parse(raw.slice(start, end + 1)); } catch { return null; }
}

/**
 * 复核 + 晋升 + 清理（P1 主体）。
 *
 * 硬规则（不靠模型）：
 *  · ask 不可用 / 返回解析失败 → **这一次整体不删**，job_state 记 failed，等下一次 tick；
 *  · 只晋升，不删 important；删除交给 pruneWindow（它只动 tier='daily' 与 keep=0）；
 *  · 晋升写 promote_reason='review'，面板上能看出是机器判的。
 */
export async function runReview(opts = {}) {
  const db = opts.db || openDb();
  const log = typeof opts.log === 'function' ? opts.log : () => {};
  const now = Number(opts.now) || Date.now();
  const check = windowDue({ now, db, window: opts.window });
  const targetDay = opts.targetDay || check.targetDay;
  const ask = typeof opts.ask === 'function' ? opts.ask : null;
  if (!opts.force && !check.due) return { ok: true, skipped: check.reason, targetDay };
  if (!targetDay) return { ok: true, skipped: 'no-target', targetDay: '' };

  const preserveTimeline = opts.preserveTimeline !== false;
  const cand = reviewCandidates({ targetDay, db });
  const reviewed = cand.topics.length + cand.fragments.length;
  if (!reviewed) {
    // 没东西可复核：preserveTimeline=true 时仅冷存低分话题不删原文，不花钱调模型
    const res = opts.dryRun
      ? { ok: true, dryRun: true, deleted: {} }
      : (preserveTimeline ? archiveColdTopics({ targetDay, db }) : pruneWindow({ targetDay, trashDir: opts.trashDir, db }));
    try {
      saveJobState('window', { dayKey: check.today || ymd(now), cursor: targetDay, state: 'done', lastRunAt: now, lastError: '', stats: { reviewed: 0, promoted: 0, preservedTimeline: preserveTimeline, cooledTopics: res.cooledTopics || 0, deleted: res.deleted || {} } }, { db });
    } catch {}
    return { ok: true, targetDay, empty: true, reviewed: 0, promoted: 0, promotedIds: [], preservedTimeline: preserveTimeline, cooledTopics: res.cooledTopics || 0, deleted: res.deleted || {}, reason: 'nothing-to-review' };
  }
  if (!ask) {
    try { saveJobState('window', { dayKey: check.today || ymd(now), cursor: targetDay, state: 'pending', lastRunAt: now, lastError: 'model-unavailable', stats: { reviewed } }, { db }); } catch {}
    log('[memory] 复核跳过：模型通道不可用，' + targetDay + ' 的数据先留着');
    return { ok: false, skipped: 'model-unavailable', targetDay, reviewed };
  }

  let decision = null;
  let askError = '';
  try {
    const text = await ask({
      system: '你是 Stellar 的记忆复核器。只输出 JSON。',
      user: buildReviewPrompt(cand, windowDays(opts.window)),
      maxTokens: 1200,
      reasoningEffort: 'low',
    });
    decision = parseReviewJson(text);
    if (!decision) askError = 'model-returned-non-json';
  } catch (error) {
    askError = error && error.message ? error.message : String(error);
  }
  if (!decision) {
    try { saveJobState('window', { dayKey: check.today || ymd(now), cursor: targetDay, state: 'failed', lastRunAt: now, lastError: askError, stats: { reviewed } }, { db }); } catch {}
    log('[memory] 复核失败（不删除，等下一轮）：' + askError);
    return { ok: false, error: askError, targetDay, reviewed };
  }

  const topicIds = new Set(cand.topics.map((item) => item.id));
  const fragIds = new Set(cand.fragments.map((item) => Number(item.id)));
  const promoteRaw = Array.isArray(decision.promote) ? decision.promote : [];
  const promotedIds = [];
  const errors = [];
  for (const raw of promoteRaw) {
    const key = String(raw || '').trim();
    if (topicIds.has(key)) {
      try { if (promoteTopic(key, { reason: 'review', db })) promotedIds.push(key); } catch (e) { errors.push('promote ' + key + ': ' + (e && e.message ? e.message : e)); }
      continue;
    }
    const fid = Number(key.replace(/^#/, ''));
    if (Number.isFinite(fid) && fragIds.has(fid)) {
      try {
        const info = db.prepare("UPDATE fragment SET tier = 'important', promoted_at = ? WHERE id = ? AND tier = 'daily'").run(now, fid);
        if (Number(info.changes || 0) > 0) promotedIds.push('#' + fid);
      } catch (e) { errors.push('promote #' + fid + ': ' + (e && e.message ? e.message : e)); }
    }
  }

  const rewrites = Array.isArray(decision.rewrite) ? decision.rewrite : [];
  let rewritten = 0;
  for (const item of rewrites.slice(0, 40)) {
    const id = String((item && item.id) || '').trim();
    if (!topicIds.has(id)) continue;
    const title = String((item && item.title) || '').replace(/\s+/g, ' ').trim().slice(0, 24);
    const summary = String((item && item.summary) || '').replace(/\s+/g, ' ').trim().slice(0, 80);
    if (!title && !summary) continue;
    try {
      const up = updateTopicTitle({ topicId: id, title, summary, source: 'auto', reason: 'review', db });
      if (up.ok) rewritten += 1;
      else if (up.reason && up.reason !== 'empty') errors.push('rewrite ' + id + ': ' + up.reason);
    } catch (e) { errors.push('rewrite ' + id + ': ' + (e && e.message ? e.message : e)); }
  }

  let deleted = {};
  let cooledTopics = 0;
  if (!opts.dryRun) {
    if (preserveTimeline) {
      const res = archiveColdTopics({ targetDay, db });
      if (res.ok) {
        deleted = res.deleted || {};
        cooledTopics = Number(res.cooledTopics) || 0;
      } else {
        errors.push('archiveCold: ' + (res.reason || 'failed'));
      }
    } else {
      // 3B：还有没做完梦的 daily 话题就不 prune（最多拖 7 天，pruneWindow 自己也有 7 天兜底）。
      const backlog = dreamBacklog({ targetDay, db });
      if (backlog > 0) {
        errors.push('prune-deferred: dream-backlog ' + backlog);
      } else {
        const res = pruneWindow({ targetDay, trashDir: opts.trashDir, db });
        if (res.ok) deleted = res.deleted || {};
        else errors.push('prune: ' + (res.reason || 'failed'));
      }
    }
  }
  try {
    saveJobState('window', {
      dayKey: check.today || ymd(now), cursor: targetDay, state: errors.length ? 'failed' : 'done', lastRunAt: now, lastError: errors[0] || '',
      stats: { reviewed, promoted: promotedIds.length, rewritten, preservedTimeline: preserveTimeline, cooledTopics, deleted, reason: String(decision.reason || '').slice(0, 80) },
    }, { db });
  } catch {}
  log('[memory] 复核 ' + targetDay + '：看过 ' + reviewed + ' 条 / 晋升 ' + promotedIds.length + ' / 改写 ' + rewritten + (preserveTimeline ? (' / 冷存 ' + cooledTopics) : (' / 删除 话题' + (deleted.topics || 0) + ' 零碎' + (deleted.fragments || 0) + ' 缓存' + (deleted.cache || 0))));
  return { ok: errors.length === 0, targetDay, reviewed, promoted: promotedIds.length, promotedIds, rewritten, preservedTimeline: preserveTimeline, cooledTopics, deleted, errors, reason: String(decision.reason || '') };
}

/**
 * 到点了吗：本地 memory.window（默认 06:30）之后、且今天还没跑过 window。
 * 用 job_state 记 dayKey，避免进程重启后重复跑。
 */
/** 复核窗口留几天：以 memory.window.days 为准（1–14），没配才回落到 WINDOW_DAYS。 */
export function windowDays(win) {
  const n = Math.floor(Number(win && win.days));
  return Number.isFinite(n) && n >= 1 && n <= 14 ? n : WINDOW_DAYS;
}

export function windowDue({ now = Date.now(), db: conn, window: win } = {}) {
  const db = conn || openDb();
  const d = new Date(now);
  const hour = Number.isFinite(Number(win && win.hour)) ? Number(win.hour) : WINDOW_HOUR;
  const minute = Number.isFinite(Number(win && win.minute)) ? Number(win.minute) : WINDOW_MINUTE;
  if (d.getHours() < hour) return { due: false, reason: 'too-early' };
  if (d.getHours() === hour && d.getMinutes() < minute) return { due: false, reason: 'too-early' };
  const today = ymd(now);
  const st = jobState('window', { db });
  if (st && st.dayKey === today && st.state === 'done') return { due: false, reason: 'done-today', targetDay: st.cursor || '' };
  const target = ymd(now - windowDays(win) * 24 * 60 * 60 * 1000);
  return { due: true, targetDay: target, today };
}

/**
 * 跑一次窗口清理（只清 ≤ D-3，且不碰 important）。
 * opts: { now, targetDay, trashDir, dryRun, db, log }
 */
export function runWindow(opts = {}) {
  const db = opts.db || openDb();
  const log = typeof opts.log === 'function' ? opts.log : () => {};
  const now = Number(opts.now) || Date.now();
  const check = windowDue({ now, db, window: opts.window });
  const targetDay = opts.targetDay || check.targetDay;
  if (!opts.force) {
    if (!check.due) return { ok: true, skipped: check.reason, targetDay };
    if (!targetDay) return { ok: true, skipped: 'no-target', targetDay: '' };
  }
  if (opts.dryRun) {
    const s = stats({ db });
    return { ok: true, dryRun: true, targetDay, before: s };
  }
  const preserveTimeline = opts.preserveTimeline !== false;
  try {
    const res = preserveTimeline
      ? archiveColdTopics({ targetDay, db })
      : pruneWindow({ targetDay, trashDir: opts.trashDir, db });
    saveJobState('window', { dayKey: check.today || ymd(now), cursor: targetDay, state: 'done', lastRunAt: now, lastError: '', stats: { preservedTimeline: preserveTimeline, cooledTopics: res.cooledTopics || 0, deleted: res.deleted || {} } }, { db });
    log(preserveTimeline
      ? ('[memory] 时间表保留冷存 ' + targetDay + '：转冷话题 ' + (res.cooledTopics || 0))
      : ('[memory] 窗口清理 ' + targetDay + '：话题 ' + (res.deleted?.topics || 0) + ' / 零碎 ' + (res.deleted?.fragments || 0) + ' / 缓存 ' + (res.deleted?.cache || 0)));
    return res;
  } catch (error) {
    const message = error?.message ?? String(error);
    try { saveJobState('window', { dayKey: check.today || ymd(now), cursor: targetDay, state: 'failed', lastRunAt: now, lastError: message }, { db }); } catch {}
    log('[memory] 窗口清理失败：' + message);
    return { ok: false, error: message, targetDay };
  }
}



/**
 * 做梦（2026-11-27）：读最近 days 天还没整理过的原始话题，改写标题/摘要、写主体页、路由零碎。
 * 硬规则：没有模型通道 / JSON 坏 → 整轮不写、不标记 dreamed_at（prune 会因 dreamed_at=0 保留原文）。
 */
export function dreamBacklog({ targetDay = '', db: conn, days = WINDOW_DAYS } = {}) {
  const db = conn || openDb();
  const since = targetDay || ymd(Date.now() - days * 86400000);
  try {
    const row = db.prepare("SELECT COUNT(*) AS n FROM topic WHERE day_key >= ? AND COALESCE(dreamed_at, 0) = 0 AND tier = 'daily'").get(since);
    return Number(row && row.n ? row.n : 0);
  } catch { return 0; }
}

export function dreamCandidates({ now = Date.now(), db: conn, days = WINDOW_DAYS, maxTopics = 12, maxChars = 1200 } = {}) {
  const db = conn || openDb();
  const since = ymd(now - days * 86400000);
  const topics = db.prepare(
    "SELECT id, owner_id, title, summary, subject_id, day_key, scope FROM topic WHERE day_key >= ? AND COALESCE(dreamed_at, 0) = 0 AND tier = 'daily' ORDER BY day_key DESC, ended_at DESC LIMIT ?",
  ).all(since, Math.max(1, Math.min(40, Number(maxTopics) || 12)));
  const out = [];
  for (const t of topics) {
    const msgs = db.prepare('SELECT role, speaker_name, text FROM topic_msg WHERE topic_id = ? ORDER BY seq').all(t.id);
    let used = 0;
    const lines = [];
    for (const m of msgs) {
      const text = String(m.text || '').replace(/\s+/g, ' ').trim();
      if (!text) continue;
      const line = (m.role === 'user' ? String(m.speaker_name || '对方') : '她') + '：' + text;
      if (used + line.length > maxChars) break;
      lines.push(line);
      used += line.length;
    }
    out.push({ id: String(t.id), ownerId: String(t.owner_id || ''), title: String(t.title || ''), summary: String(t.summary || ''), subjectId: String(t.subject_id || ''), dayKey: String(t.day_key || ''), scope: String(t.scope || 'direct'), text: lines.join('\n') });
  }
  const fragments = db.prepare(
    "SELECT id, owner_id, text, facet, status FROM fragment WHERE COALESCE(status, 'inbox') IN ('inbox', 'deferred') ORDER BY at DESC LIMIT 30",
  ).all().map((r) => ({ id: Number(r.id), ownerId: String(r.owner_id || ''), text: String(r.text || '').slice(0, 200), facet: String(r.facet || ''), status: String(r.status || 'inbox') }));
  return { since, topics: out, fragments };
}

export function buildDreamPrompt(cand) {
  const lines = [];
  lines.push('下面是最近几天她还没整理过的原始记录（只给原文，不含已有结论）。像人睡前回想一样：把记错的改掉、把同一个人/同一件事接起来，最后只回 JSON。');
  lines.push('');
  lines.push('## 话题原文');
  if (!cand.topics.length) lines.push('（无）');
  for (const t of cand.topics) {
    lines.push('### ' + t.id + ' [' + t.dayKey + '] 现标题：' + t.title);
    lines.push(t.text || '（无原文）');
    lines.push('');
  }
  lines.push('## 零碎收件箱');
  if (!cand.fragments.length) lines.push('（无）');
  for (const f of cand.fragments) lines.push('- #' + f.id + ' [' + (f.facet || 'note') + '] ' + f.text);
  lines.push('');
  lines.push('## 要求');
  lines.push('1) 标题要一眼看出「跟谁、说了什么」，≤20 字，不要「聊天记录」「日常」这种空话；摘要 ≤60 字，只写原文有的事。可选附带 keywords（3~5 个同义/上位检索词，如提到大闸蟹/虾标 ["海鲜","甲壳类"]，便于换词召回）。');
  lines.push('2) pages 是「对这个人/这件事，现在怎么看」的结论页：一页只写一个主体，≤300 字，必须带 topic 来源 id；证据不足就少写，不要编。');
  lines.push('3) 零碎必须路由：长期偏好 → status=promoted 并在 note 写 fact:标签；一次性但还有用 → deferred；没用/已过时 → archived。');
  lines.push('4) 只输出 JSON：{"topics":[{"id":"tp_...","title":"...","summary":"...","keywords":["..."]}],"pages":[{"topic":"tp_...","title":"...","body":"...","links":["..."],"keywords":["..."]}],"fragments":[{"id":123,"status":"promoted|deferred|archived","note":"..."}],"reason":"一句话"}');
  return lines.join('\n');
}

/**
 * 做梦后的情景阶段（P2）：把这一批话题聚成「一次经历 / 一类模式」，并给情景连边。
 * 输入只给 id/标题/摘要，不把原文再喂一遍；输出按主体校验，绝不把两个人的事拼进一个情景。
 */
export function dreamSceneCandidates(cand, { db: conn } = {}) {
  const db = conn || openDb();
  const topics = [];
  for (const one of (Array.isArray(cand && cand.topics) ? cand.topics : [])) {
    const row = db.prepare('SELECT id, region_id, subject_id, owner_id, day_key, title, summary FROM topic WHERE id = ?').get(String(one.id || ''));
    if (!row) continue;
    topics.push({
      id: String(row.id), regionId: String(row.region_id || 'region_05'), subjectId: String(row.subject_id || ''),
      ownerId: String(row.owner_id || ''), dayKey: String(row.day_key || ''), title: String(row.title || '').slice(0, 40),
      summary: String(row.summary || '').slice(0, 80),
    });
  }
  const subjectIds = [...new Set(topics.map((x) => x.subjectId).filter(Boolean))];
  const existing = [];
  const seen = new Set();
  for (const sid of subjectIds) {
    for (const s of listScenes({ subjectId: sid, limit: 60, db })) {
      if (!['active', 'candidate'].includes(String(s.status))) continue;
      if (Number(s.forget_level) >= 2) continue;
      if (seen.has(String(s.id))) continue;
      seen.add(String(s.id));
      existing.push({ id: String(s.id), title: String(s.title || ''), kind: String(s.kind || 'episode'), cues: Array.isArray(s.cues) ? s.cues : [] });
    }
  }
  return { topics, existing };
}

export function buildSceneDreamPrompt(cand) {
  const lines = [];
  lines.push('下面是刚整理过的话题（只有标题和摘要，不含原文），以及已经存在的情景。像人回想一样把它们归成情景：同一次经历归一簇，反复出现的相处方式归成规律；不要只因为同属一个大类就硬并。');
  lines.push('');
  const topics = Array.isArray(cand && cand.topics) ? cand.topics : [];
  lines.push('## 新话题（按主体分开，不能跨主体合并）');
  if (!topics.length) lines.push('（无）');
  let cur = '';
  for (const t of topics) {
    if (t.subjectId !== cur) { cur = t.subjectId; lines.push('### 主体 ' + (cur || '（未定）')); }
    lines.push('- ' + t.id + '｜' + t.title + (t.summary ? '｜' + t.summary : ''));
  }
  lines.push('');
  lines.push('## 已有情景（能对上就沿用完全相同的标题，不要造第二个同义情景）');
  const existing = Array.isArray(cand && cand.existing) ? cand.existing : [];
  if (!existing.length) lines.push('（无）');
  for (const s of existing.slice(0, 40)) lines.push('- ' + s.id + '｜' + s.title + '｜' + s.kind + (s.cues && s.cues.length ? '｜线索：' + s.cues.slice(0, 5).join('/') : ''));
  lines.push('');
  lines.push('## 要求');
  lines.push('1) scenes 最多 8 个；每个必须带 1–6 个真实 topic id，只能来自同一个主体；title ≤20 字，一眼看出是什么事/什么模式。');
  lines.push('2) kind 只能是 episode（一次经历）或 schema（反复出现的规律）；cues 2–6 个短词（≤8 字），是以后能勾出这件事的线索；summary ≤120 字，pattern ≤100 字，responseHint ≤80 字，只写话题里有的事。');
  lines.push('3) 已有情景能对上就沿用相同标题（会更新，不会堆重复）；对不上才新建。');
  lines.push('4) edges 只连这次 output 里的情景或已有情景 id；kind 只能是 same_cue/contrast/cause/sequence/same_entity/part_of；weight 0–1；没有可靠关系就少连。');
  lines.push('5) 只输出 JSON：{"scenes":[{"title":"...","kind":"episode","cues":["..."],"summary":"...","pattern":"...","responseHint":"...","topicIds":["tp_..."],"confidence":0.6,"importance":30}],"edges":[{"from":"tp 标题或 sc_id","to":"...","kind":"same_cue","weight":0.6,"note":"..."}],"reason":"一句话"}');
  return lines.join('\n');
}

export async function runDreamScenes({ cand, ask, db: conn, log = () => {}, now = Date.now() } = {}) {
  const db = conn || openDb();
  const cand2 = dreamSceneCandidates(cand, { db });
  if (!cand2.topics.length) return { ok: true, scenes: 0, links: 0, edges: 0, empty: true };
  if (typeof ask !== 'function') return { ok: false, skipped: 'model-unavailable', scenes: 0, links: 0, edges: 0 };
  let decision = null;
  try {
    const text = await ask({
      system: '你是 Stellar 的记忆整理器。只输出 JSON，不写解释，不编造原文没有的事。',
      user: buildSceneDreamPrompt(cand2),
      maxTokens: 1400,
      reasoningEffort: 'low',
    });
    decision = parseReviewJson(text);
  } catch (error) {
    return { ok: false, error: String(error?.message ?? error), scenes: 0, links: 0, edges: 0 };
  }
  if (!decision || typeof decision !== 'object') return { ok: false, error: 'model-returned-non-json', scenes: 0, links: 0, edges: 0 };
  const byId = new Map(cand2.topics.map((x) => [x.id, x]));
  const existingIds = new Set(cand2.existing.map((x) => x.id));
  const titleToId = new Map();
  let scenes = 0;
  let links = 0;
  const errors = [];
  for (const item of (Array.isArray(decision.scenes) ? decision.scenes : []).slice(0, 8)) {
    const topicIds = [...new Set((Array.isArray(item && item.topicIds) ? item.topicIds : []).map((x) => String(x || '')))].filter((id) => byId.has(id)).slice(0, 6);
    if (!topicIds.length) continue;
    const subjects = new Set(topicIds.map((id) => byId.get(id).subjectId).filter(Boolean));
    if (subjects.size !== 1) { errors.push('scene cross-subject: ' + (item && item.title)); continue; }
    const subjectId = [...subjects][0];
    const first = byId.get(topicIds[0]);
    const title = String((item && item.title) || '').replace(/\s+/g, ' ').trim().slice(0, 20);
    if (!title) continue;
    const kind = String((item && item.kind) || 'episode') === 'schema' ? 'schema' : 'episode';
    const cues = (Array.isArray(item && item.cues) ? item.cues : []).map((x) => String(x || '').replace(/\s+/g, ' ').trim().slice(0, 12)).filter(Boolean).slice(0, 6);
    const res = upsertScene({
      regionId: first.regionId, subjectId, title, kind, cues,
      summary: String((item && item.summary) || '').slice(0, 120),
      pattern: String((item && item.pattern) || '').slice(0, 100),
      responseHint: String((item && (item.responseHint || item.response_hint)) || '').slice(0, 80),
      status: 'active', confidence: Math.max(0, Math.min(1, Number(item && item.confidence) || 0.6)),
      importance: Math.max(0, Math.min(100, Math.round(Number(item && item.importance) || 30))),
      source: 'dream', updatedBy: 'dream', sources: topicIds, replaceSources: true, db,
    });
    if (!res.ok) { if (res.reason !== 'manual-locked') errors.push('scene ' + title + ': ' + res.reason); if (res.id) titleToId.set(title, res.id); continue; }
    scenes += 1;
    links += Number(res.linked) || 0;
    titleToId.set(title, res.id);
  }
  const resolve = (raw) => {
    const key = String(raw || '').trim();
    if (!key) return '';
    if (existingIds.has(key) || titleToId.has(key)) return existingIds.has(key) ? key : titleToId.get(key);
    return titleToId.get(key) || '';
  };
  let edges = 0;
  for (const e of (Array.isArray(decision.edges) ? decision.edges : []).slice(0, 20)) {
    const from = resolve(e && (e.from || e.fromTitle));
    const to = resolve(e && (e.to || e.toTitle));
    const kind = String((e && e.kind) || 'same_cue');
    if (!from || !to || from === to) continue;
    if (!SCENE_EDGE_KINDS.includes(kind)) continue;
    const ev = (Array.isArray(e && e.evidenceTopicIds) ? e.evidenceTopicIds : []).map((x) => String(x || '')).filter((id) => byId.has(id));
    const res = upsertSceneEdge({ fromSceneId: from, toSceneId: to, kind, weight: Math.max(0, Math.min(1, Number(e && e.weight) || 0.5)), evidenceTopicIds: ev, note: String((e && e.note) || '').slice(0, 120), db });
    if (res.ok) edges += 1;
  }
  log('[memory] 做梦情景：新建/更新 ' + scenes + ' / 关联 ' + links + ' / 连边 ' + edges + (errors.length ? ' / 跳过 ' + errors.slice(0, 3).join('；') : ''));
  return { ok: errors.length === 0, scenes, links, edges, errors, sceneIds: [...titleToId.values()], at: now };
}

export function dreamDue({ now = Date.now(), db: conn, window: win } = {}) {
  const db = conn || openDb();
  const d = new Date(now);
  const hour = Number.isFinite(Number(win && win.hour)) ? Number(win.hour) : WINDOW_HOUR;
  const minute = Number.isFinite(Number(win && win.minute)) ? Number(win.minute) : WINDOW_MINUTE;
  const today = ymd(now);
  const prev = jobState('dream', { db });
  // 已经做过就先说 done-today，再说时辰：凌晨手工/强制跑过一轮时，
  // 回 too-early 会让人误以为还能再做一次（2026-11-30 审计在 00:20 抓到）。
  if (prev && String(prev.state) === 'done' && String(prev.day_key || '') === today) {
    return { due: false, reason: 'done-today', today };
  }
  if (d.getHours() < hour) return { due: false, reason: 'too-early' };
  if (d.getHours() === hour && d.getMinutes() < minute) return { due: false, reason: 'too-early' };
  const backlog = dreamBacklog({ db, days: windowDays(win) });
  if (!backlog) return { due: false, reason: 'no-backlog' };
  // 每天只做一次：06:30 之后当天的梦做完就停，白天新产生的话题留到明天（仍在 3 天窗口内）。
  // 失败/未完成不留这个门禁：20 分钟后重试，避免模型临时不可用就整天不再整理。
  if (prev && String(prev.state) === 'done' && String(prev.day_key || '') === today) {
    return { due: false, reason: 'done-today', today, backlog };
  }
  if (prev && Number(prev.last_run_at || 0) > now - 20 * 60 * 1000) return { due: false, reason: 'recent', today, backlog };
  return { due: true, today, backlog };
}

export async function runDream(opts = {}) {
  const db = opts.db || openDb();
  const log = typeof opts.log === 'function' ? opts.log : () => {};
  const now = Number(opts.now) || Date.now();
  const ask = typeof opts.ask === 'function' ? opts.ask : null;
  const due = dreamDue({ now, db, window: opts.window });
  if (!opts.force && !due.due) return { ok: true, skipped: due.reason, topics: 0 };
  const cand = dreamCandidates({ now, db, days: windowDays(opts.window) });
  if (!cand.topics.length) {
    try { saveJobState('dream', { dayKey: due.today || ymd(now), cursor: cand.since, state: 'done', lastRunAt: now, lastError: '', stats: { topics: 0, pages: 0, fragments: 0 } }, { db }); } catch {}
    return { ok: true, topics: 0, pages: 0, fragments: 0, empty: true };
  }
  if (!ask) {
    try { saveJobState('dream', { dayKey: due.today || ymd(now), cursor: cand.since, state: 'pending', lastRunAt: now, lastError: 'model-unavailable', stats: { topics: cand.topics.length } }, { db }); } catch {}
    log('[memory] 做梦跳过：模型通道不可用，' + cand.topics.length + ' 个话题保留原文');
    return { ok: false, skipped: 'model-unavailable', topics: cand.topics.length };
  }
  let decision = null;
  let askError = '';
  try {
    const text = await ask({
      system: '你是 Stellar 的记忆整理器。只输出 JSON，不写解释，不编造原文没有的事。',
      user: buildDreamPrompt(cand),
      maxTokens: 2000,
      reasoningEffort: 'low',
    });
    decision = parseReviewJson(text);
    if (!decision) askError = 'model-returned-non-json';
  } catch (error) {
    askError = error && error.message ? error.message : String(error);
  }
  if (!decision || typeof decision !== 'object') {
    try { saveJobState('dream', { dayKey: due.today || ymd(now), cursor: cand.since, state: 'failed', lastRunAt: now, lastError: askError, stats: { topics: cand.topics.length } }, { db }); } catch {}
    log('[memory] 做梦失败（不写、不标记，等下一轮）：' + askError);
    return { ok: false, error: askError, topics: cand.topics.length };
  }
  const byId = new Map(cand.topics.map((t) => [t.id, t]));
  const errors = [];
  let renamed = 0;
  for (const item of Array.isArray(decision.topics) ? decision.topics.slice(0, 40) : []) {
    const id = String((item && item.id) || '');
    if (!byId.has(id)) continue;
    try {
      const r = updateTopicTitle({
        topicId: id,
        title: item.title,
        summary: item.summary,
        keywords: Array.isArray(item.keywords) ? item.keywords : [],
        source: 'dream',
        reason: 'dream',
        db,
      });
      if (r.ok) renamed += 1;
    } catch (e) { errors.push('title ' + id + ': ' + (e && e.message ? e.message : e)); }
  }
  let pages = 0;
  for (const item of Array.isArray(decision.pages) ? decision.pages.slice(0, 20) : []) {
    const tid = String((item && (item.topic || item.topicId)) || '');
    const t = byId.get(tid);
    if (!t) continue;
    try {
      let subjectId = t.subjectId;
      if (!subjectId) {
        const sub = ensureSubjectForOwner(t.ownerId, { db });
        subjectId = sub ? sub.id : '';
      }
      if (!subjectId) continue;
      const r = upsertPage({
        subjectId,
        title: item.title,
        body: item.body,
        links: item.links,
        sources: [tid],
        keywords: Array.isArray(item.keywords) ? item.keywords : [],
        updatedBy: 'dream',
        reason: 'dream',
        db,
      });
      if (r.ok) pages += 1;
    } catch (e) { errors.push('page ' + tid + ': ' + (e && e.message ? e.message : e)); }
  }
  let fragments = 0;
  const fragIds = new Set(cand.fragments.map((x) => Number(x.id)));
  for (const item of Array.isArray(decision.fragments) ? decision.fragments.slice(0, 60) : []) {
    const id = Number(item && item.id);
    if (!Number.isFinite(id) || !fragIds.has(id)) continue;
    const raw = String((item && item.status) || '').toLowerCase();
    const status = raw === 'promoted' ? 'promoted' : raw === 'archived' ? 'archived' : raw === 'deferred' ? 'deferred' : 'deferred';
    try {
      const note = String((item && item.note) || '').slice(0, 120);
      if (status === 'promoted') {
        db.prepare("UPDATE fragment SET status = 'promoted', tier = 'important', routed_to = ?, promoted_at = ?, resolved_at = ? WHERE id = ?").run(note, now, now, id);
        const fragRow = db.prepare('SELECT owner_id, text, at, day_key FROM fragment WHERE id = ?').get(id);
        if (fragRow && fragRow.text) {
          const mLabel = /^fact\s*[:：]\s*([^\s；;，,]+)/i.exec(note);
          const label = (mLabel ? mLabel[1] : '记忆整理').slice(0, 24);
          upsertFact({
            ownerId: String(fragRow.owner_id || 'unknown'),
            kind: 'note',
            label,
            text: String(fragRow.text).slice(0, 120),
            privacy: 'private',
            weight: 3,
            source: 'dream',
            at: Number(fragRow.at) || now,
            dayKey: fragRow.day_key || undefined,
            db,
          });
        }
      } else {
        db.prepare('UPDATE fragment SET status = ?, routed_to = ?, resolved_at = ? WHERE id = ?').run(status, note, now, id);
      }
      fragments += 1;
    } catch (e) { errors.push('fragment ' + id + ': ' + (e && e.message ? e.message : e)); }
  }
  // P2 情景阶段：同一批话题再聚一次（独立调用，失败不影响标题/页/零碎的落盘）。
  let scene = null;
  try {
    scene = await runDreamScenes({ cand, ask, db, log, now });
  } catch (e) {
    scene = { ok: false, error: String(e && e.message ? e.message : e) };
  }
  // P3 高亮原话：情景刚写完就把 2–3 句原话快照下来；失败不影响主流程，下一轮做梦再补。
  if (scene && Array.isArray(scene.sceneIds)) {
    for (const sid of scene.sceneIds) {
      try { refreshSceneQuotes({ sceneId: sid, max: 3, db }); } catch (e) { errors.push('quote ' + sid); }
    }
  }
  // 只有模型给出了可解析结果才标记，标记后 prune 才允许删这些原文。
  const mark = db.prepare('UPDATE topic SET dreamed_at = ? WHERE id = ?');
  for (const t of cand.topics) { try { mark.run(now, t.id); } catch (e) { errors.push('mark ' + t.id); } }
  try {
    saveJobState('dream', {
      dayKey: due.today || ymd(now), cursor: cand.since, state: errors.length ? 'failed' : 'done', lastRunAt: now,
      lastError: errors[0] || '', stats: { topics: cand.topics.length, renamed, pages, fragments, scenes: scene && scene.scenes || 0, sceneEdges: scene && scene.edges || 0, sceneError: scene && !scene.ok ? String(scene.error || scene.skipped || '') : '', reason: String(decision.reason || '').slice(0, 80) },
    }, { db });
  } catch {}
  log('[memory] 做梦 ' + cand.since + '：话题 ' + cand.topics.length + ' / 改名 ' + renamed + ' / 页 ' + pages + ' / 零碎 ' + fragments + ' / 情景 ' + (scene && scene.scenes || 0));
  return { ok: errors.length === 0, topics: cand.topics.length, renamed, pages, fragments, scene, errors };
}

/**
 * 墓碑真删（P3）：4 级且冻结满 90 天才删；删前一定先写 memory-trash/scene-purge-*.jsonl。
 * 只删墓碑，不碰 active/candidate；单次有上限，避免一次维护卡太久。
 */
export function purgeSceneTombstones({ now = Date.now(), olderThanDays = 90, dryRun = false, limit = 20, db: conn, log = () => {} } = {}) {
  const db = conn || openDb();
  const rows = collectSceneTombstones({ olderThanDays, now, limit, db });
  const plan = rows.map((r) => ({ id: String(r.id), title: String(r.title || ''), forgottenAt: Number(r.forgotten_at) || 0 }));
  if (dryRun || !rows.length) return { ok: true, dryRun, candidates: plan.length, purged: 0, plan };
  const dir = path.join(path.dirname(resolveDbFile()), 'memory-trash');
  let out = '';
  const purged = [];
  try {
    fs.mkdirSync(dir, { recursive: true });
    const stamp = new Date(now).toISOString().replace(/[:.]/g, '-');
    out = path.join(dir, 'scene-purge-' + stamp + '.jsonl');
  } catch (e) {
    return { ok: false, dryRun, candidates: plan.length, purged: 0, error: 'trash-dir: ' + String(e?.message ?? e) };
  }
  for (const row of rows) {
    try {
      fs.appendFileSync(out, JSON.stringify({ kind: 'scene', at: now, row }) + '\n', 'utf8');
      const res = deleteSceneCascade({ sceneId: row.id, db });
      if (res.ok) purged.push({ id: String(row.id), title: String(row.title || '') });
    } catch (e) {
      log('[memory] 墓碑删除失败（' + row.id + '）：' + String(e?.message ?? e));
    }
  }
  if (purged.length) log('[memory] 墓碑真删：' + purged.length + ' 个（备份 ' + path.basename(out) + '）');
  return { ok: true, dryRun, candidates: plan.length, purged: purged.length, trash: out, items: purged };
}

/**
 * 情景维护（P2/P3，纯代码）：每天一次的激活衰减 + 遗忘阶梯 + 90 天墓碑真删。
 * 阶梯只降级、不真删；4 级先当墓碑留 90 天，再由 purgeSceneTombstones 导出后删除。
 * 判据是「最后一次活动」，包括被检索注入（retrieval_log）—— 否则天天用的情景会因为没手点而变墓碑。
 */
export function runSceneMaintenance({ now = Date.now(), db: conn, dryRun = false, force = false, purgeLimit = 20, decay = null, elapsedDays = 1, log = () => {} } = {}) {
  const db = conn || openDb();
  const today = ymd(now);
  const prev = jobState('scene-forget', { db });
  if (!force && prev && String(prev.state) === 'done' && String(prev.day_key || '') === today) {
    return { ok: true, skipped: 'done-today', today, decayed: 0, raised: 0 };
  }
  const decayCfg = decay && typeof decay === 'object' ? decay : {};
  const probationDays = Math.max(1, Number(decayCfg.probationDays) || 7);
  const probationHalf = Math.max(1, Number(decayCfg.probationHalfLifeDays) || 5);
  const topicHalf = Math.max(1, Number(decayCfg.topicHalfLifeDays) || 21);
  const sceneHalf = Math.max(1, Number(decayCfg.sceneHalfLifeDays) || 45);
  const coldThreshold = Math.max(0.02, Math.min(0.6, Number(decayCfg.coldThreshold) || 0.15));
  const stepDays = Math.max(0.1, Number(elapsedDays) || 1);
  const importanceFloor = (imp) => (imp >= 70 ? 0.45 : (imp >= 50 ? 0.25 : 0));

  const rows = db.prepare("SELECT id, title, kind, importance, activation, life_state, hit_count, forget_level, created_at, updated_at, updated_by, last_hit_at, suppressed FROM memory_scene WHERE status != 'merged' AND forget_level < 4").all();
  const ret = new Map();
  try {
    for (const r of db.prepare('SELECT scene_id, MAX(at) AS at FROM memory_retrieval_log GROUP BY scene_id').all()) ret.set(String(r.scene_id), Number(r.at) || 0);
  } catch {}
  const plan = [];
  for (const s of rows) {
    const lv = Number(s.forget_level) || 0;
    const contentAt = String(s.updated_by || '') === 'forget' ? Number(s.created_at) || 0 : Math.max(Number(s.created_at) || 0, Number(s.updated_at) || 0);
    const lastAt = Math.max(contentAt, Number(s.last_hit_at) || 0, ret.get(String(s.id)) || 0);
    const ageDays = Math.max(0, (now - lastAt) / 86400000);
    const schema = String(s.kind) === 'schema';
    const important = Number(s.importance) >= 70;
    let target = 0;
    const mul = schema ? 2 : 1;
    if (ageDays >= 180 * mul) target = 4;
    else if (ageDays >= 90 * mul) target = 3;
    else if (ageDays >= 45 * mul) target = 2;
    else if (ageDays >= 21 * mul) target = 1;
    if (important) target = Math.min(target, 2);
    if (target <= lv) continue;
    plan.push({ id: String(s.id), title: String(s.title || ''), from: lv, to: target, ageDays: Math.round(ageDays), important, kind: schema ? 'schema' : 'episode' });
  }
  let purge = { ok: true, dryRun, candidates: 0, purged: 0, plan: [] };
  let topicsDecayed = 0;
  let topicsCooled = 0;
  let scenesCooled = 0;
  if (!dryRun) {
    // 1) 话题双速指数连续衰减 + 试用期退位 + importance 地板保护
    const topicRows = db.prepare("SELECT id, activation, life_state, importance, hit_count, created_at FROM topic WHERE COALESCE(suppressed, 0) = 0 AND COALESCE(life_state, 'probation') != 'superseded'").all();
    const updTopic = db.prepare('UPDATE topic SET activation = ?, life_state = ? WHERE id = ?');
    for (const t of topicRows) {
      const life = String(t.life_state || 'probation');
      const imp = Number(t.importance) || 0;
      const floor = importanceFloor(imp);
      const tHalf = life === 'probation' ? probationHalf : topicHalf;
      const curAct = Number.isFinite(Number(t.activation)) ? Number(t.activation) : 0.70;
      const nextAct = Math.max(floor, curAct * Math.pow(0.5, stepDays / tHalf));
      const ageDays = Math.max(0, (now - (Number(t.created_at) || now)) / 86400000);
      let nextLife = life;
      if (life === 'probation' && (Number(t.hit_count) || 0) === 0 && (ageDays >= probationDays || nextAct < 0.35)) {
        nextLife = 'active';
      }
      if (nextAct < coldThreshold && imp < 50) {
        if (nextLife !== 'cold') topicsCooled += 1;
        nextLife = 'cold';
      }
      updTopic.run(nextAct, nextLife, String(t.id));
      topicsDecayed += 1;
    }

    // 2) 情景双速指数连续衰减 + importance 地板保护
    const updScene = db.prepare('UPDATE memory_scene SET activation = ?, life_state = ? WHERE id = ?');
    for (const s of rows) {
      if (Number(s.suppressed) === 1) continue;
      const life = String(s.life_state || 'probation');
      if (life === 'superseded') continue;
      const imp = Number(s.importance) || 0;
      const floor = importanceFloor(imp);
      const baseHalf = String(s.kind) === 'schema' ? sceneHalf * 2 : sceneHalf;
      const tHalf = life === 'probation' ? probationHalf : baseHalf;
      const curAct = Number.isFinite(Number(s.activation)) ? Number(s.activation) : 0.70;
      const nextAct = Math.max(floor, curAct * Math.pow(0.5, stepDays / tHalf));
      const ageDays = Math.max(0, (now - (Number(s.created_at) || now)) / 86400000);
      let nextLife = life;
      if (life === 'probation' && (Number(s.hit_count) || 0) === 0 && (ageDays >= probationDays || nextAct < 0.35)) {
        nextLife = 'active';
      }
      if (nextAct < coldThreshold && imp < 50) {
        if (nextLife !== 'cold') scenesCooled += 1;
        nextLife = 'cold';
      }
      updScene.run(nextAct, nextLife, String(s.id));
    }

    for (const one of plan) {
      try { setSceneForgetLevel({ sceneId: one.id, level: one.to, reason: 'maintenance age=' + one.ageDays + 'd', db }); } catch {}
    }
    try { purge = purgeSceneTombstones({ now, db, limit: purgeLimit, dryRun: false, log }); } catch (e) { purge = { ok: false, error: String(e?.message ?? e), purged: 0 }; }
    try { saveJobState('scene-forget', { dayKey: today, state: 'done', lastRunAt: now, lastError: '', stats: { decayed: rows.length, topicsDecayed, topicsCooled, scenesCooled, raised: plan.length, purged: purge.purged || 0, levels: plan.map((x) => x.id + ':' + x.to).slice(0, 20) } }, { db }); } catch {}
    if (plan.length || topicsCooled || scenesCooled) {
      log('[memory] 连续衰减维护：话题 ' + topicsDecayed + '（转冷 ' + topicsCooled + '） / 情景 ' + rows.length + '（转冷 ' + scenesCooled + '，遗忘降级 ' + plan.length + '）');
    }
  } else {
    try { purge = purgeSceneTombstones({ now, db, limit: purgeLimit, dryRun: true, log }); } catch (e) { purge = { ok: false, error: String(e?.message ?? e), purged: 0 }; }
  }
  return { ok: true, dryRun, today, decayed: dryRun ? 0 : rows.length, topicsDecayed, topicsCooled, scenesCooled, raised: plan.length, plan: plan.slice(0, 40), purge };
}

/**
 * 三合一离线整理（v2）：单次 LLM 调用完成「标题/带绝对日期概要 + 多对多聚情景 + 识别覆盖旧事 + 补充硬事实 + 零碎路由」，
 * 替代过去 runDream → runDreamScenes → runReview 的三趟调用，离线 token 砍半以上。
 */
export async function runConsolidate({ now = Date.now(), db: conn, ask = null, log = () => {}, force = false, maxTopics = 12, window: win = null, realtime = false } = {}) {
  const db = conn || openDb();
  const today = ymd(now);
  const days = windowDays(win);
  if (!force && !realtime) {
    const prev = jobState('consolidate', { db });
    if (prev && String(prev.state) === 'done' && String(prev.day_key || '') === today) {
      return { ok: true, skipped: 'done-today', topics: 0 };
    }
  }
  const cand = dreamCandidates({ now, db, days, maxTopics });
  if (!cand.topics.length && !cand.fragments.length) {
    if (!realtime) {
      try { saveJobState('consolidate', { dayKey: today, cursor: cand.since, state: 'done', lastRunAt: now, lastError: '', stats: { topics: 0 } }, { db }); } catch {}
      try { saveJobState('dream', { dayKey: today, cursor: cand.since, state: 'done', lastRunAt: now, lastError: '', stats: { topics: 0, via: 'consolidate' } }, { db }); } catch {}
    }
    return { ok: true, realtime, topics: 0, renamed: 0, scenes: 0, links: 0, facts: 0, fragments: 0, superseded: 0, qualityFlags: 0, empty: true };
  }
  if (typeof ask !== 'function') {
    return { ok: false, skipped: 'model-unavailable', topics: cand.topics.length };
  }

  const subjectIds = [...new Set(cand.topics.map((t) => t.subjectId).filter(Boolean))];
  const existingScenes = [];
  const seenScenes = new Set();
  for (const sid of subjectIds) {
    for (const s of listScenes({ subjectId: sid, limit: 40, db })) {
      if (!['active', 'candidate'].includes(String(s.status)) || Number(s.suppressed) === 1 || String(s.life_state || '') === 'superseded') continue;
      if (seenScenes.has(String(s.id))) continue;
      seenScenes.add(String(s.id));
      existingScenes.push({ id: String(s.id), title: String(s.title || ''), kind: String(s.kind || 'episode'), cues: Array.isArray(s.cues) ? s.cues : [] });
    }
  }
  const ownerIds = [...new Set(cand.topics.map((t) => t.ownerId).filter(Boolean))];
  const existingTopics = [];
  for (const oid of ownerIds.slice(0, 6)) {
    for (const oldT of db.prepare("SELECT id, owner_id, day_key, title, summary FROM topic WHERE owner_id = ? AND COALESCE(dreamed_at, 0) > 0 AND COALESCE(life_state, 'probation') != 'superseded' ORDER BY ended_at DESC LIMIT 8").all(oid)) {
      existingTopics.push({ id: String(oldT.id), ownerId: String(oldT.owner_id), dayKey: String(oldT.day_key), title: String(oldT.title || '').slice(0, 20) });
    }
  }

  const promptLines = [
    '你是 Stellar 的记忆三合一整理器。一次性输出干净标题/摘要、情景聚类、旧事覆盖关系、硬事实与零碎路由，只回 JSON，不编造原文没有的事。',
    '',
    '## 新话题原文（按 id）',
    ...(cand.topics.length ? cand.topics.map((t) => `### ${t.id} [${t.dayKey}] owner=${t.ownerId} subject=${t.subjectId || '-'}\n${t.text || t.summary || t.title}`) : ['（无）']),
    '',
    '## 已有近期话题（如新话题明确推翻/更新了旧事，请在 supersedesId 填旧 id）',
    ...(existingTopics.length ? existingTopics.map((t) => `- ${t.id} [${t.dayKey}] owner=${t.ownerId}｜${t.title}`) : ['（无）']),
    '',
    '## 已有情景（能对上就沿用相同标题，不要跨主体合并）',
    ...(existingScenes.length ? existingScenes.slice(0, 30).map((s) => `- ${s.id}｜${s.title}｜${s.kind}｜线索:${s.cues.slice(0, 5).join('/')}`) : ['（无）']),
    '',
    '## 零碎收件箱',
    ...(cand.fragments.length ? cand.fragments.map((f) => `- #${f.id} [${f.facet || 'note'}] ${f.text}`) : ['（无）']),
    '',
    '只输出一个 JSON 对象：{"topics":[{"id":"tp_...","title":"≤20字","summary":"≤60字","keywords":["..."],"importance":0,"supersedesId":""}],"scenes":[{"title":"≤20字","kind":"episode|schema","cues":["..."],"summary":"≤120字","pattern":"","responseHint":"","topicIds":["tp_..."],"confidence":0.6,"importance":30,"supersedesSceneId":""}],"facts":[{"ownerId":"...","kind":"note|like|dislike|birthday","label":"...","text":"...","privacy":"private"}],"fragments":[{"id":1,"status":"promoted|deferred|archived","note":"..."}],"reason":"一句话"}',
  ];

  let decision = null;
  let askError = '';
  try {
    const text = await ask({
      system: '你是 Stellar 的记忆整理器。只输出合法 JSON，不写解释，不编造原文没有的事实。',
      user: promptLines.join('\n'),
      maxTokens: 2200,
      reasoningEffort: 'low',
    });
    decision = parseReviewJson(text);
    if (!decision) askError = 'model-returned-non-json';
  } catch (error) {
    askError = error?.message ?? String(error);
  }
  if (!decision || typeof decision !== 'object') {
    if (!realtime) {
      try { saveJobState('consolidate', { dayKey: today, cursor: cand.since, state: 'failed', lastRunAt: now, lastError: askError, stats: { topics: cand.topics.length } }, { db }); } catch {}
    }
    return { ok: false, realtime, error: askError, topics: cand.topics.length };
  }

  const byId = new Map(cand.topics.map((t) => [t.id, t]));
  const topicAnchorMap = new Map();
  for (const t of cand.topics) {
    const row = db.prepare('SELECT ended_at FROM topic WHERE id = ?').get(t.id);
    topicAnchorMap.set(t.id, Number(row?.ended_at) || now);
  }
  const errors = [];
  let renamed = 0;
  let superseded = 0;
  let qualityFlags = 0;

  for (const item of (Array.isArray(decision.topics) ? decision.topics.slice(0, 40) : [])) {
    const id = String(item?.id || '').trim();
    const meta = byId.get(id);
    if (!meta) continue;
    try {
      const anchoredSummary = normalizeRelativeDatesInText(String(item.summary || ''), topicAnchorMap.get(id) || now);
      const qCheck = checkSummaryQuality({ summary: anchoredSummary, rawText: meta.text || '' });
      if (!qCheck.ok) qualityFlags += 1;
      const r = updateTopicTitle({
        topicId: id,
        title: String(item.title || '').slice(0, 24),
        summary: anchoredSummary.slice(0, 120),
        keywords: Array.isArray(item.keywords) ? item.keywords : [],
        source: 'dream',
        reason: realtime ? 'consolidate-rt' : 'consolidate',
        db,
      });
      if (r.ok) renamed += 1;
      const imp = Number(item.importance);
      if (Number.isFinite(imp) && imp > 0) {
        db.prepare('UPDATE topic SET importance = MAX(importance, ?) WHERE id = ?').run(Math.min(100, Math.round(imp)), id);
      }
      const oldId = String(item.supersedesId || '').trim();
      if (oldId && oldId !== id) {
        const oldRow = db.prepare('SELECT owner_id FROM topic WHERE id = ?').get(oldId);
        if (oldRow && String(oldRow.owner_id) === String(meta.ownerId)) {
          const supRes = markMemorySuperseded({ refType: 'topic', oldId, newId: id, db });
          if (supRes.ok) superseded += 1;
        }
      }
    } catch (e) {
      errors.push('topic ' + id + ': ' + (e?.message ?? e));
    }
  }

  let scenes = 0;
  let links = 0;
  const createdSceneIds = [];
  for (const item of (Array.isArray(decision.scenes) ? decision.scenes.slice(0, 8) : [])) {
    const topicIds = [...new Set((Array.isArray(item?.topicIds) ? item.topicIds : []).map((x) => String(x || '')))].filter((id) => byId.has(id)).slice(0, 6);
    if (!topicIds.length) continue;
    const subjects = new Set(topicIds.map((id) => byId.get(id).subjectId).filter(Boolean));
    if (subjects.size !== 1) { errors.push('scene cross-subject: ' + (item?.title || '')); continue; }
    const subjectId = [...subjects][0];
    const first = byId.get(topicIds[0]);
    const title = String(item?.title || '').replace(/\s+/g, ' ').trim().slice(0, 20);
    if (!title) continue;
    const kind = String(item?.kind || 'episode') === 'schema' ? 'schema' : 'episode';
    const cues = (Array.isArray(item?.cues) ? item.cues : []).map((x) => String(x || '').replace(/\s+/g, ' ').trim().slice(0, 12)).filter(Boolean).slice(0, 6);
    const res = upsertScene({
      regionId: 'region_01',
      subjectId,
      title,
      kind,
      cues,
      summary: normalizeRelativeDatesInText(String(item?.summary || ''), now).slice(0, 120),
      pattern: String(item?.pattern || '').slice(0, 100),
      responseHint: String(item?.responseHint || item?.response_hint || '').slice(0, 80),
      status: 'active',
      confidence: Math.max(0, Math.min(1, Number(item?.confidence) || 0.6)),
      importance: Math.max(0, Math.min(100, Math.round(Number(item?.importance) || 30))),
      source: 'dream',
      updatedBy: 'dream',
      sources: topicIds,
      replaceSources: true,
      db,
    });
    if (!res.ok) continue;
    scenes += 1;
    links += Number(res.linked) || 0;
    createdSceneIds.push(res.id);
    const oldSc = String(item?.supersedesSceneId || '').trim();
    if (oldSc && oldSc !== res.id) {
      const supSc = markMemorySuperseded({ refType: 'scene', oldId: oldSc, newId: res.id, db });
      if (supSc.ok) superseded += 1;
    }
  }
  for (const sid of createdSceneIds) {
    try { refreshSceneQuotes({ sceneId: sid, max: 3, db }); } catch {}
  }

  let facts = 0;
  for (const f of (Array.isArray(decision.facts) ? decision.facts.slice(0, 10) : [])) {
    const oid = String(f?.ownerId || '').trim();
    const text = normalizeRelativeDatesInText(String(f?.text || '').trim(), now).slice(0, 120);
    if (!oid || !text) continue;
    try {
      upsertFact({
        ownerId: oid,
        kind: String(f?.kind || 'note'),
        label: String(f?.label || '记录').slice(0, 24),
        text,
        privacy: ['normal', 'private', 'secret'].includes(f?.privacy) ? f.privacy : 'private',
        weight: 3,
        source: 'consolidate',
        at: now,
        db,
      });
      facts += 1;
    } catch {}
  }

  let fragments = 0;
  const fragIds = new Set(cand.fragments.map((x) => Number(x.id)));
  for (const item of (Array.isArray(decision.fragments) ? decision.fragments.slice(0, 60) : [])) {
    const id = Number(item?.id);
    if (!Number.isFinite(id) || !fragIds.has(id)) continue;
    const raw = String(item?.status || '').toLowerCase();
    const status = raw === 'promoted' ? 'promoted' : raw === 'archived' ? 'archived' : 'deferred';
    const note = String(item?.note || '').slice(0, 120);
    try {
      if (status === 'promoted') {
        db.prepare("UPDATE fragment SET status = 'promoted', tier = 'important', routed_to = ?, promoted_at = ?, resolved_at = ? WHERE id = ?").run(note, now, now, id);
      } else {
        db.prepare('UPDATE fragment SET status = ?, routed_to = ?, resolved_at = ? WHERE id = ?').run(status, note, now, id);
      }
      fragments += 1;
    } catch {}
  }

  const mark = db.prepare('UPDATE topic SET dreamed_at = ? WHERE id = ?');
  for (const t of cand.topics) { try { mark.run(now, t.id); } catch {} }
  if (!realtime) {
    const statsObj = { topics: cand.topics.length, renamed, scenes, links, facts, fragments, superseded, qualityFlags };
    try { saveJobState('consolidate', { dayKey: today, cursor: cand.since, state: errors.length ? 'failed' : 'done', lastRunAt: now, lastError: errors[0] || '', stats: statsObj }, { db }); } catch {}
    try { saveJobState('dream', { dayKey: today, cursor: cand.since, state: errors.length ? 'failed' : 'done', lastRunAt: now, lastError: errors[0] || '', stats: { ...statsObj, via: 'consolidate' } }, { db }); } catch {}
  }
  log(`[memory] 三合一整理${realtime ? '(准实时)' : ''}：话题 ${cand.topics.length} / 改名 ${renamed} / 情景 ${scenes} / 事实 ${facts} / 覆盖旧事 ${superseded}`);
  return { ok: errors.length === 0, realtime, topics: cand.topics.length, renamed, scenes, links, facts, fragments, superseded, qualityFlags, errors };
}

/**
 * 概要抽查第 3 层（仅针对 hit_count >= minHits 的高频记忆）：
 * 夜间批量拉取原文比对一次，有偏差则静默重写并记 audit_at，避免错误概要长期误导。
 */
export async function runSummaryAudit({ now = Date.now(), db: conn, ask = null, log = () => {}, minHits = 3, limit = 5 } = {}) {
  const db = conn || openDb();
  const cands = listTopicsForAudit({ minHits, limit, db });
  if (!cands.length || typeof ask !== 'function') return { ok: true, checked: 0, fixed: 0 };

  const lines = [
    '下面是被高频引用过的话题「当前概要」与「原始对话」，请核对概要有没有遗漏关键数字/日期/否定反转或写偏。只输出 JSON。',
    '',
  ];
  for (const c of cands) {
    lines.push(`### ${c.id}（引用 ${c.hitCount} 次）\n现概要：${c.summary}\n原文：\n${c.rawText}\n`);
  }
  lines.push('只输出 JSON：{"audits":[{"id":"tp_...","accurate":true,"fixedSummary":"若不准确给≤60字修正版，否则空串"}]}');

  let decision = null;
  try {
    const text = await ask({
      system: '你是记忆质检员，只输出合法 JSON。',
      user: lines.join('\n'),
      maxTokens: 900,
      reasoningEffort: 'low',
    });
    decision = parseReviewJson(text);
  } catch (error) {
    return { ok: false, checked: 0, fixed: 0, error: error?.message ?? String(error) };
  }
  if (!decision || !Array.isArray(decision.audits)) return { ok: false, checked: 0, fixed: 0, error: 'invalid-audit-json' };

  const byId = new Map(cands.map((c) => [c.id, c]));
  const markAudit = db.prepare('UPDATE topic SET audit_at = ? WHERE id = ?');
  let checked = 0;
  let fixed = 0;
  for (const a of decision.audits) {
    const id = String(a?.id || '').trim();
    const meta = byId.get(id);
    if (!meta) continue;
    checked += 1;
    if (a.accurate === false && String(a.fixedSummary || '').trim()) {
      const anchored = normalizeRelativeDatesInText(String(a.fixedSummary).trim(), meta.endedAt).slice(0, 120);
      const r = updateTopicTitle({ topicId: id, summary: anchored, source: 'audit', reason: 'audit', db });
      if (r.ok) fixed += 1;
    }
    try { markAudit.run(now, id); } catch {}
  }
  if (checked) log(`[memory] 高频概要抽查：核对 ${checked} 条，修正 ${fixed} 条`);
  return { ok: true, checked, fixed };
}

/**
 * 定时器一次心跳：切分 → 复核（有模型通道时复核+晋升后清理；没有通道时才退化成纯清理）。
 * 插件侧每 10 分钟调一次。返回结构里 window 与 review 是同一个作业的两条路，只会有其一非空。
 */
export function runTick(opts = {}) {
  const split = runSplit(opts);
  const hasAsk = typeof opts.ask === 'function';
  const withMaint = (out) => {
    let sceneMaint = null;
    try { sceneMaint = runSceneMaintenance({ now: opts.now, db: opts.db, log: opts.log }); }
    catch (error) { sceneMaint = { ok: false, error: error && error.message ? error.message : String(error) }; }
    return { ...out, sceneMaint };
  };
  let window = null;
  let review = null;
  // 面板的「立即做梦」只该做梦，不能顺手把前天的复核也跑掉；反过来「复核前天」也不该
  // 强制改写记忆页。force 保留为两者的总开关（旧的脚本/测试仍然这么传）。
  const forceDream = opts.forceDream === undefined ? opts.force : opts.forceDream;
  const forceReview = opts.forceReview === undefined ? opts.force : opts.forceReview;
  if (hasAsk) {
    // 先做梦、再复核：复核的 prune 依赖 dreamed_at 标记。做梦失败时复核仍可晋升，但 prune 会被
    // dreamBacklog 拦住（原文留着，下一轮再试）。情景维护放在最后（纯代码，不依赖模型）。
    return Promise.resolve(runDream({ ...opts, force: forceDream }))
      .then((dream) => Promise.resolve(runReview({ ...opts, force: forceReview })).then((res) => ({ split, window: null, dream, review: res })))
      .then(withMaint)
      .catch((error) => withMaint({ split, window: null, dream: null, review: { ok: false, error: error && error.message ? error.message : String(error) } }));
  }
  window = runWindow(opts);
  return withMaint({ split, window, review: null });
}

/**
 * 人物侧写（模块四，P1）：把「近 7 天话题标题 + important 标题 + 零碎」压成一句 ≤50 字的人设。
 * 输入只给标题与零碎，不给全文 —— 每人一次调用约 1.5K in / 100 out。
 */
const FRAGMENT_PROMPT_CHARS = 160;

export function profileCandidates({ db: conn, perOwner = 20, maxChars = 60, fragChars = FRAGMENT_PROMPT_CHARS } = {}) {
  const db = conn || openDb();
  const since = Date.now() - 7 * 24 * 60 * 60 * 1000;
  const owners = db.prepare('SELECT DISTINCT owner_id FROM topic WHERE ended_at >= ? UNION SELECT DISTINCT owner_id FROM fragment WHERE at >= ?').all(since, since);
  const out = [];
  for (const row of owners) {
    const ownerId = String(row.owner_id || '');
    if (!ownerId) continue;
    const prof = getProfile(ownerId, { db });
    if (prof && String(prof.source) === 'manual') continue; // 手改过的不再自动覆盖
    const topics = db.prepare(
      "SELECT title, tier, importance FROM topic WHERE owner_id = ? AND (ended_at >= ? OR tier = 'important') ORDER BY ended_at DESC LIMIT ?",
    ).all(ownerId, since, perOwner).map((item) => String(item.title || '').slice(0, maxChars)).filter(Boolean);
    // 2026-11-16 修：零碎原来也按 maxChars(60) 截，于是「生日是6月29日」被截成
    // 「生日是6月2」，模型照着写出「6月2日生日」并落进 detail。标题需要短，零碎需要完整，
    // 两者用同一个上限是错的。
    const fragMax = Math.max(maxChars, Number(fragChars) || FRAGMENT_PROMPT_CHARS);
    const frags = db.prepare('SELECT text FROM fragment WHERE owner_id = ? ORDER BY at DESC LIMIT ?')
      .all(ownerId, perOwner).map((item) => String(item.text || '').slice(0, fragMax)).filter(Boolean);
    if (!topics.length) continue;
    const msgCount = Number(db.prepare('SELECT COUNT(*) AS n FROM cache_msg WHERE owner_id = ?').get(ownerId)?.n || 0);
    out.push({
      ownerId, topics, frags, msgCount,
      persona: prof ? String(prof.persona || '') : '',
      detail: prof ? String(prof.detail || '') : '',
      // profile.tags 在库里是 JSON 字符串，直接 Array.isArray 会永远拿不到旧标签。
      tags: (() => {
        if (!prof) return [];
        if (Array.isArray(prof.tags)) return prof.tags.map((x) => String(x || '')).filter(Boolean).slice(0, 4);
        try { const arr = JSON.parse(String(prof.tags || '[]')); return Array.isArray(arr) ? arr.map((x) => String(x || '')).filter(Boolean).slice(0, 4) : []; } catch { return []; }
      })(),
    });
  }
  return out;
}

/**
 * 从模型输出里抠出侧写 JSON。
 *
 * 2026-11-16 修：原来只做「去掉围栏 → 找第一个 { 和最后一个 }」，任何截断都直接抛
 * 「模型没有返回 JSON」。deepseek-flash 的思考 token 计入输出预算，主人那条提示词最长
 * （800 字符，含 4 条零碎 + 上一版 detail），maxTokens=500 时 JSON 被腰斩成
 * {"persona":"…","detail":"…（没收尾），于是每轮都失败、侧写永远停在旧内容。
 * 现在保留宽松兜底（能抠出 persona 就用），但只当兜底，正文仍然优先整段解析。
 */
export function parseProfileJson(text) {
  const FENCE = String.fromCharCode(96, 96, 96);
  const raw = String(text || '').trim().split(FENCE + 'json').join('').split(FENCE).join('').trim();
  const s = raw.indexOf('{');
  const e = raw.lastIndexOf('}');
  // ① 完整对象优先：最后一个 } 在第一个 { 之后才算有闭合。
  if (s >= 0 && e > s) {
    try {
      const obj = JSON.parse(raw.slice(s, e + 1));
      if (obj && typeof obj === 'object') return { obj, partial: false };
    } catch {}
  }
  // ② 截断兜底：persona 在最前面，通常已经写完。**不能写在 ① 里面**
  //    （没有闭合的 } 时 e < s，走不进 ①，兜底就永远摸不到）。
  if (s >= 0) {
    const m = raw.slice(s).match(/"persona"\s*:\s*"((?:[^"\\]|\\.)*)"/);
    if (m) {
      try { return { obj: { persona: JSON.parse('"' + m[1] + '"') }, partial: true }; } catch {}
    }
  }
  return { obj: null, partial: false };
}
export function buildProfilePrompt(cand) {
  const lines = [];
  lines.push('下面是这个人和她聊过的内容的标题与零碎（不是全文）。用一句话写出这个人：他是谁、怎么相处、要注意什么。');
  lines.push('');
  if (cand.topics.length) {
    lines.push('## 聊过的事');
    for (const item of cand.topics) lines.push('- ' + item);
  }
  if (cand.frags.length) {
    lines.push('');
    lines.push('## 零碎');
    for (const item of cand.frags) lines.push('- ' + item);
  }
  if (cand.persona || cand.detail) {
    lines.push('');
    lines.push('## 现在的侧写（在上面修订，不要从头重写）');
    if (cand.persona) lines.push('persona：' + cand.persona);
    if (cand.detail) lines.push('detail：' + cand.detail);
    if (cand.tags && cand.tags.length) lines.push('tags：' + cand.tags.join('、'));
    lines.push('');
    lines.push('上一版里仍然成立的细节要留着（称呼、口味、作息、答应过的事）；新看到的事加进去；');
    lines.push('只有明显过时或矛盾的才删。detail 如果没什么可加，就把上一版原样抄回来。');
  }
  lines.push('');
  lines.push('只输出 JSON：{"persona":"不超过50字的一句话","detail":"不超过150字的补充","tags":["最多4个词"]}');
  lines.push('写「习惯与相处方式」，不要写「关系称谓」，不要编原文没有的事。');
  // 2026-11-16：零碎是长文本截出来的，末尾可能断在半句话上（「生日是6月2」）。
  // 不提醒的话模型会把断口当事实补全，写出错误日期。
  lines.push('零碎是从长消息里截出来的，末尾可能断在半句上；没说完的不要补全、不要猜数字和日期。');
  return lines.join('\n');
}

/** 每日侧写：有模型通道才跑；每人一次调用，失败不影响别人。 */
export async function runProfiles(opts = {}) {
  const db = opts.db || openDb();
  const log = typeof opts.log === 'function' ? opts.log : () => {};
  const now = Number(opts.now) || Date.now();
  const ask = typeof opts.ask === 'function' ? opts.ask : null;
  const cands = profileCandidates({ db });
  if (!ask) return { ok: false, skipped: 'model-unavailable', candidates: cands.length };
  if (!cands.length) return { ok: true, skipped: 'no-candidates', candidates: 0 };
  const done = [];
  const errors = [];
  for (const cand of cands.slice(0, 6)) {
    try {
      const user = buildProfilePrompt(cand);
      // 第一遍：留足预算（思考 token 也算在这个额度里）。
      // 第二遍：关掉思考 + 更大额度，只在第一遍拿不到可用 persona 时走，避免多花钱。
      const attempts = [
        { maxTokens: 1200, reasoningEffort: 'low' },
        { maxTokens: 2000, reasoningEffort: 'off', note: '只输出一行 JSON，不要写解释。' },
      ];
      let obj = null;
      let persona = '';
      let lastText = '';
      for (const attempt of attempts) {
        const text = await ask({
          system: '你是 Stellar 的侧写器。只输出 JSON。',
          user: attempt.note ? user + '\n\n' + attempt.note : user,
          maxTokens: attempt.maxTokens,
          reasoningEffort: attempt.reasoningEffort,
        });
        lastText = String(text || '');
        const parsed = parseProfileJson(lastText);
        const got = String((parsed.obj && parsed.obj.persona) || '').replace(/\s+/g, ' ').trim().slice(0, 50);
        // 抠到 persona 才算这遍成立；只有 detail 的 JSON 也要再试一次。
        if (parsed.obj && got) { obj = parsed.obj; persona = got; break; }
      }
      if (!obj) throw new Error('模型没有返回 JSON（原文：' + lastText.replace(/\s+/g, ' ').slice(0, 80) + '）');
      // 模型有时把 detail 留空：那就保留上一版，别把好不容易攒的细节洗掉。
      const nextDetail = String(obj.detail || '').replace(/\s+/g, ' ').trim().slice(0, 200) || String(cand.detail || '').slice(0, 200);
      const nextTags = (Array.isArray(obj.tags) ? obj.tags.slice(0, 4).map((x) => String(x).slice(0, 12)) : []).filter(Boolean);
      const res = upsertProfile({
        ownerId: cand.ownerId, persona,
        detail: nextDetail,
        tags: nextTags.length ? nextTags : (cand.tags || []),
        source: 'auto', confidence: 70, msgCount: cand.msgCount, editedBy: 'worker', db,
      });
      if (res && res.ok) done.push(cand.ownerId);
      else errors.push(cand.ownerId + ': ' + ((res && res.reason) || 'upsert failed'));
    } catch (error) {
      errors.push(cand.ownerId + ': ' + (error && error.message ? error.message : String(error)));
    }
  }
  try {
    saveJobState('profile', { lastRunAt: now, lastError: errors[0] || '', stats: { candidates: cands.length, written: done.length } }, { db });
  } catch {}
  if (done.length) log('[memory] 侧写更新 ' + done.length + ' 人');
  if (errors.length) log('[memory] 侧写失败：' + errors.slice(0, 2).join(' | '));
  return { ok: errors.length === 0, candidates: cands.length, written: done.length, owners: done, errors };
}
