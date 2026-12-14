/**
 * 情景检索台账（写入侧薄队列）。
 *
 * 唤醒提示词是同步路径：不能为了记一行台账 await 开库。这里只收「这轮注入了哪些情景」，
 * 放进队列后 setTimeout 异步刷盘；失败静默丢掉 —— 台账是调参用的，不该挡住消息。
 *
 * P3 逐句 credit：同一条回复发出后，用「这轮注入的情景」和回复正文做一次本地命中判断。
 * 命中才小幅抬 activation；没命中只记 used=0，不惩罚 —— 回复没提不等于记忆错了。
 *
 * 为什么不并进 memory-read.js：读侧必须保持只读（见该文件头注释），否则一次库损坏会把
 * 「读失败」变成「写失败」，唤醒路径更难诊断。
 */
let pending = [];
let creditQueue = [];
let timer = null;
let writing = false;

const MAX_PENDING = 200;
const MAX_CREDIT = 50;
const RECALL_TTL_MS = 30 * 60 * 1000;
const MAX_RECALL_KEYS = 20;
const lastRecall = new Map();

// 两字虚词会把「今天」「那个」误当成线索；真正的 cue（化学/杭州/心形）不受影响。
const REPLY_STOP = new Set([
  '今天', '昨天', '明天', '现在', '刚才', '一下', '这个', '那个', '这些', '那些', '什么', '怎么',
  '可以', '能不', '不能', '我要', '我想', '我们', '你们', '他们', '你好', '帮我', '你还', '记得',
  '是不', '不是', '就是', '还是', '没有', '已经', '一个', '一次', '上次', '之前', '以后', '时候',
  '的话', '了吗', '了吧', '着吗', '自己', '有点', '真的', '好像', '知道', '告诉', '看看', '嗯嗯',
]);

function schedule() {
  if (timer || writing) return;
  timer = setTimeout(() => {
    timer = null;
    flushSceneLog().catch(() => {});
  }, 0);
  if (typeof timer.unref === 'function') timer.unref();
}

export function rememberRecall(key, ownerId, hits, at) {
  const k = String(key || '');
  if (!k) return;
  lastRecall.set(k, {
    at,
    ownerId: String(ownerId || ''),
    scenes: hits.map((one) => ({
      id: String(one && one.id ? one.id : one),
      title: String((one && one.title) || ''),
      cues: Array.isArray(one && one.cues) ? one.cues.map((c) => String(c || '')).filter(Boolean).slice(0, 10) : [],
      score: Number(one && one.score) || 0,
    })),
  });
  if (lastRecall.size > MAX_RECALL_KEYS) {
    const oldest = [...lastRecall.entries()].sort((a, b) => a[1].at - b[1].at).slice(0, lastRecall.size - MAX_RECALL_KEYS);
    for (const [k2] of oldest) lastRecall.delete(k2);
  }
}

/** 记一轮注入：hits 是 rankScenesForQuery 的结果（按分数排序，带 title/cues）。 */
export function logSceneRecall({ ownerId = '', conversationKey = '', hits = [], source = 'wake' } = {}) {
  const list = (Array.isArray(hits) ? hits : []).slice(0, 5);
  if (!list.length) return { queued: 0 };
  const scenes = list.map((one, i) => ({ id: String(one && one.id ? one.id : one), rank: i + 1, score: Number(one && one.score) || 0 }));
  pending.push({ ownerId: String(ownerId || ''), conversationKey: String(conversationKey || ''), scenes, source: String(source || 'wake') });
  if (pending.length > MAX_PENDING) pending = pending.slice(-MAX_PENDING);
  rememberRecall(conversationKey, ownerId, list, Date.now());
  schedule();
  return { queued: scenes.length };
}

/** 纯函数：回复正文和这轮注入的情景比，返回每个情景是否用上。不发请求、不写库，方便测试。 */
export function matchRecallForReply({ conversationKey = '', text = '', at = Date.now() } = {}) {
  const rec = lastRecall.get(String(conversationKey || ''));
  if (!rec || at - rec.at > RECALL_TTL_MS) return { items: [], matched: 0 };
  const body = String(text || '').replace(/\s+/g, ' ').trim();
  const items = [];
  let matched = 0;
  for (const scene of rec.scenes) {
    let hits = 0;
    const title = String(scene.title || '').trim();
    if (title.length >= 4 && body.includes(title)) hits += 2;
    for (const cue of scene.cues) {
      const c = String(cue || '').trim();
      if (c.length < 2 || REPLY_STOP.has(c)) continue;
      if (body.includes(c)) hits += 1;
    }
    const used = hits > 0;
    if (used) matched += 1;
    items.push({ id: scene.id, used, credit: used ? Math.min(0.06, 0.03 + 0.01 * Math.min(3, hits - 1)) : 0, hits });
  }
  return { items, matched, at: rec.at };
}

/** 回复发出后调用：只入队，不阻塞发送链路。 */
export function queueSceneCredit({ conversationKey = '', text = '' } = {}) {
  const one = matchRecallForReply({ conversationKey, text });
  if (!one.items.length) return { queued: 0 };
  creditQueue.push({ conversationKey: String(conversationKey || ''), items: one.items });
  if (creditQueue.length > MAX_CREDIT) creditQueue = creditQueue.slice(-MAX_CREDIT);
  schedule();
  return { queued: one.items.length, matched: one.matched };
}

/** 立即刷盘（测试与进程退出前用）。先落台账，再结算 credit，保证 credit 能找到刚写的那一行。 */
export async function flushSceneLog({ db } = {}) {
  if (writing) return { ok: true, logged: 0, credited: 0 };
  if (!pending.length && !creditQueue.length) return { ok: true, logged: 0, credited: 0 };
  writing = true;
  const batch = pending.splice(0, pending.length);
  const credits = creditQueue.splice(0, creditQueue.length);
  let logged = 0;
  let credited = 0;
  try {
    const mod = await import('./memory-db.js');
    const conn = db || mod.openDb({});
    for (const item of batch) {
      try {
        mod.logSceneRetrieval({ scenes: item.scenes, conversationKey: item.conversationKey, ownerId: item.ownerId, source: item.source, db: conn });
        logged += item.scenes.length;
      } catch {}
    }
    for (const one of credits) {
      try {
        const r = mod.creditSceneRetrieval({ conversationKey: one.conversationKey, items: one.items, db: conn });
        credited += Number(r.credited) || 0;
      } catch {}
    }
    return { ok: true, logged, credited };
  } catch (error) {
    // 开库失败：别把这一批吞掉，放回队首等下一次（限长，避免无限膨胀）。
    pending = batch.concat(pending).slice(-MAX_PENDING);
    creditQueue = credits.concat(creditQueue).slice(-MAX_CREDIT);
    return { ok: false, logged, credited, error: String(error?.message ?? error) };
  } finally {
    writing = false;
    if (pending.length || creditQueue.length) schedule();
  }
}

/** 测试用：丢掉队列与最近召回，不写库。 */
export function resetSceneLog() {
  pending = [];
  creditQueue = [];
  lastRecall.clear();
  if (timer) { clearTimeout(timer); timer = null; }
}
