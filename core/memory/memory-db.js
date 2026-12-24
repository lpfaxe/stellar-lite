import {reviewInference,usableFacts} from './truth.js';
import {hotTopic,hotScene,hotTopicSql,hotSceneSql,topicVisible,sceneVisible,pageVisible,cutoff} from './memory-access.js';
/**
 * 记忆库（SQLite）：新记忆机制的存储层。
 *
 * 设计：docs/designs/2026-11-13-memory-refactor-design.md（§3 表结构 / §4 模块一 / §5 模块二）
 *
 * 边界（别越界）：
 *  · 只装「启用之后的新对话」。旧档案（memory-card*.jsonl / memory-inbox.jsonl /
 *    vector-memory.jsonl）一个字节都不读、不改、不迁 —— 用户 2026-11-12 23:39 原话：
 *    「不对旧的记忆修改，直接建立新机制，存新记忆」。
 *  · 库文件跟着角色走：characters/<id>/memory/memory.db（与 activeMemoryPaths().dir 同目录）。
 *  · 每进程一个连接（bridge 与 worker 各一个），WAL + busy_timeout，多进程并发安全。
 *  · 写库失败**绝不抛出到消息链路上**：消息发不出去比少记一条严重得多 → 调用方用 safeAppend。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { ensureClaimRows, isInvalidatedClaimText, listInvalidatedClaimTexts, normalizeClaimText, saveClaim, purgeClaimHistory, suppressInvalidatedRecall } from './memory-claims.js';
import {
  SCHEMA_VERSION,
  DB_FILE_NAME,
  REGIONS,
  REGION_CODES,
  REGION_NAMES,
  SUBJECT_KINDS,
  FRAGMENT_STATUS,
  resolveDbFile,
  openDb,
  runInTransaction,
  migrateColumns,
  closeDb,
  ensureRegions,
  dayKey,
  ownerIdForKey,
  bigramsOf,
  nowMs,
  clampNum,
  upsertSearchDoc,
  SEARCH_SYNONYM_INDEX,
  expandSearchTokens,
  analyzeQueryText,
  isPureGreetingQuery,
  extractHitSnippet,
  tokenizeSearchQuery,
} from './memory-db-conn.js';
import {
  regionForKey,
  regionForZone,
  subjectDescriptorForOwner,
  ensureSubject,
  subjectForOwner,
  ensureSubjectForOwner,
  listRegions,
  regionStats,
  formatRegionLine,
  listSubjects,
  getSubject,
  listPages,
  getPage,
  pageHistory,
  upsertPage,
  updateTopicTitle,
  formatPageForModel,
  backfillMemoryRegions,
} from './memory-db-regions.js';
import {
  SCENE_KINDS,
  SCENE_STATUSES,
  SCENE_EDGE_KINDS,
  SCENE_FORGET_LEVELS,
  upsertScene,
  getScene,
  listSceneQuotes,
  refreshSceneQuotes,
  updateSceneManual,
  creditSceneRetrieval,
  collectSceneTombstones,
  deleteSceneCascade,
  listScenes,
  listScenesForOwner,
  rankScenesForQuery,
  formatSceneRecallForModel,
  linkTopicToMatchingScenes,
  scenesForTopics,
  linkTopicScene,
  unlinkTopicScene,
  upsertSceneEdge,
  listSceneEdges,
  sceneStats,
  formatSceneForModel,
  touchSceneHit,
  logSceneRetrieval,
  applySceneCredit,
  setSceneForgetLevel,
} from './memory-db-scenes.js';
const AUTO_SOURCES_FOR_CLAIMS = new Set(['auto', 'dream', 'consolidate', 'review', 'friends']);

export {
  SCHEMA_VERSION,
  DB_FILE_NAME,
  REGIONS,
  REGION_CODES,
  REGION_NAMES,
  SUBJECT_KINDS,
  FRAGMENT_STATUS,
  resolveDbFile,
  openDb,
  closeDb,
  ensureRegions,
  dayKey,
  ownerIdForKey,
  bigramsOf,
  upsertSearchDoc,
  expandSearchTokens,
  analyzeQueryText,
  isPureGreetingQuery,
  extractHitSnippet,
  tokenizeSearchQuery,
  regionForKey,
  regionForZone,
  subjectDescriptorForOwner,
  ensureSubject,
  subjectForOwner,
  ensureSubjectForOwner,
  listRegions,
  regionStats,
  formatRegionLine,
  listSubjects,
  getSubject,
  listPages,
  getPage,
  pageHistory,
  upsertPage,
  updateTopicTitle,
  formatPageForModel,
  backfillMemoryRegions,
  SCENE_KINDS,
  SCENE_STATUSES,
  SCENE_EDGE_KINDS,
  SCENE_FORGET_LEVELS,
  upsertScene,
  getScene,
  listSceneQuotes,
  refreshSceneQuotes,
  updateSceneManual,
  creditSceneRetrieval,
  collectSceneTombstones,
  deleteSceneCascade,
  listScenes,
  listScenesForOwner,
  rankScenesForQuery,
  formatSceneRecallForModel,
  linkTopicToMatchingScenes,
  scenesForTopics,
  linkTopicScene,
  unlinkTopicScene,
  upsertSceneEdge,
  listSceneEdges,
  sceneStats,
  formatSceneForModel,
  touchSceneHit,
  logSceneRetrieval,
  applySceneCredit,
  setSceneForgetLevel,
};

/**
 * 回填参与人索引（v4 升级用）：老话题建的时候还没有 topic_participant 表，
 * 新表建好后它们在里面是空的 —— 不补的话「按人查群话题」对历史数据全失效。
 * 只跑一次（meta 里记标记），重复调用直接返回 already。
 */
export function backfillParticipants({ db: conn } = {}) {
  const db = conn || openDb();
  const done = db.prepare("SELECT v FROM meta WHERE k = 'participants_backfilled'").get();
  if (done && String(done.v) === '1') return { ok: true, already: true, topics: 0 };
  const topics = db.prepare('SELECT id FROM topic').all();
  let touched = 0;
  db.exec('BEGIN');
  try {
    for (const t of topics) {
      const rows = db.prepare('SELECT role, speaker_id, speaker_name FROM topic_msg WHERE topic_id = ?').all(String(t.id));
      const people = participantsOf(rows);
      for (const one of people) {
        db.prepare('INSERT INTO topic_participant (topic_id, qq, name, role, msgs) VALUES (?, ?, ?, ?, ?) ON CONFLICT(topic_id, qq) DO UPDATE SET msgs = excluded.msgs')
          .run(String(t.id), one.qq, one.name, one.role, one.msgs);
      }
      if (people.length) touched += 1;
    }
    db.prepare("INSERT INTO meta (k, v) VALUES ('participants_backfilled', '1') ON CONFLICT(k) DO UPDATE SET v = excluded.v").run();
    db.exec('COMMIT');
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch {}
    return { ok: false, error: String(error?.message ?? error) };
  }
  return { ok: true, already: false, topics: touched };
}

const INSERT_CACHE = "INSERT INTO cache_msg (conversation_key,owner_id,speaker_id,speaker_name,role,kind,text,quote_id,at,day_key,process_state,keep,source_message_id,source_role,fact_text,attachment_ids) VALUES (?,?,?,?,?,?,?,?,?,?,'new',?,?,?,?,?)";
export function append(entry = {}) {
  const db = entry.db?.prepare ? entry.db : openDb(entry.db ? {file:entry.db} : {});
  const at=nowMs(entry.at);
  const ck=String(entry.conversationKey||''),role=String(entry.role||'user');
  const messageId=String(entry.messageId||entry.sourceMessageId||'').trim().slice(0,160);
  const sourceRole=String(entry.roleKey||entry.sourceRole||'').trim().slice(0,80);
  return runInTransaction(db,()=>{
    if(messageId){
      const prior=db.prepare("SELECT id,at,text FROM cache_msg WHERE conversation_key=? AND role=? AND source_role=? AND speaker_id=? AND source_message_id=?").get(ck,role,sourceRole,String(entry.speakerId||''),messageId);
      if(prior)return {id:prior.id,at:prior.at,replayed:true,conflict:prior.text!==String(entry.text||'')};
    }
    const info=db.prepare(INSERT_CACHE).run(ck,String(entry.ownerId||ownerIdForKey(ck)),String(entry.speakerId||''),String(entry.speakerName||''),role,String(entry.kind||'text'),String(entry.text||''),entry.quoteId==null?null:Number(entry.quoteId),at,String(entry.dayKey||dayKey(at)),entry.keep?1:0,messageId,sourceRole,
      messageId&&sourceRole&&role==='user'&&typeof entry.factText==='string'?entry.factText:'',
      JSON.stringify(Array.isArray(entry.attachmentIds)?entry.attachmentIds.map(String).filter(Boolean):[]));
    return {id:Number(info.lastInsertRowid),at};
  });
}
/** 出站消息落缓冲。没有这条，切出来的话题就全是「对方一个人在说话」。 */
export function appendSelf(entry = {}) {
  return append({ ...entry, role: 'self' });
}

/** 写库失败只记日志，绝不抛到消息链路。 */
export function safeAppend(entry, log) {
  try { return append(entry); } catch (error) {
    try { if (log) log('记忆库写入失败：' + (error && error.message ? error.message : error)); } catch {}
    return null;
  }
}

export function safeAppendSelf(entry, log) {
  return safeAppend({ ...entry, role: 'self' }, log);
}

/** 待切分的行（给 worker 用）。 */
export function pendingRows({ limit = 400, db } = {}) {
  const conn = db || openDb();
  return conn.prepare(
    "SELECT id, conversation_key AS ck, owner_id AS oid, speaker_id, speaker_name, role, kind, text, at, day_key, source_message_id,source_role,fact_text,attachment_ids,media_caption "
    + "FROM cache_msg WHERE process_state = 'new' ORDER BY conversation_key, at LIMIT ?",
  ).all(Number(limit) || 400);
}

/** 纯代码切段：同会话内间隔 <= gapMs、条数 <= maxMsgs、字符 <= maxChars 算一段。 */
export function segmentRows(rows = [], { gapMs = 20 * 60 * 1000, maxMsgs = 60, maxChars = 6000 } = {}) {
  const segments = [];
  let cur = null;
  for (const row of rows) {
    const chars = String(row.text || '').length;
    const breaks = !cur
      || cur.ck !== row.ck
      || (row.at - cur.endedAt) > gapMs
      || cur.rows.length >= maxMsgs
      || (cur.chars + chars) > maxChars;
    if (breaks) {
      if (cur) segments.push(cur);
      cur = { ck: row.ck, oid: row.oid, startedAt: row.at, endedAt: row.at, chars: 0, rows: [] };
    }
    cur.rows.push(row);
    cur.chars += chars;
    if (row.at > cur.endedAt) cur.endedAt = row.at;
  }
  if (cur) segments.push(cur);
  return segments;
}

/** 话题 id：tp_20261113_0007（短、模型可读可写）。 */
export function makeTopicId(day, seq) {
  const compact = String(day || dayKey()).replace(/-/g, '');
  return 'tp_' + compact + '_' + String(seq).padStart(4, '0');
}

/**
 * 当天该 owner 的下一个话题序号。
 * 注意：话题 id 是 tp_<YYYYMMDD>_<seq>，**seq 在一天里全局唯一**（不含 owner），
 * 所以序号必须按「当天全部话题」算，不能只数同一个 owner 的；
 * 否则同一天第二个 owner 会拿到同样的 0001 撞 PRIMARY KEY（2026-11-13 实测踩到）。
 */
export function nextTopicSeq(db, ownerId, day) {
  const row = db.prepare('SELECT COUNT(*) AS n FROM topic WHERE day_key = ?').get(String(day));
  return Number(row && row.n ? row.n : 0) + 1;
}

/**
 * 从一段消息里聚合出参与者：谁说的、说了几条、叫什么名字。
 *
 * 群的坑（2026-11-15）：群里同名很常见（两个「小号」），光靠 speaker_name 分不清人，
 * 所以以 speaker_id 为准聚合，名字只作显示。她自己的行 role='self'，speaker_id 是她的号。
 */
export function participantsOf(rows = []) {
  const map = new Map();
  for (const row of rows) {
    const qq = String(row.speaker_id || '').trim();
    if (!qq) continue;
    const hit = map.get(qq) || { qq, name: '', role: 'user', msgs: 0 };
    hit.msgs += 1;
    if (row.role === 'self') hit.role = 'self';
    const name = String(row.speaker_name || '').trim();
    // 私聊的 speaker_name 是「私聊」这种占位，不能当人名存。
    if (name && name !== '私聊' && !hit.name) hit.name = name;
    map.set(qq, hit);
  }
  return [...map.values()].sort((a, b) => b.msgs - a.msgs);
}

/** 某个话题的参与者（按发言条数降序）。 */
export function listTopicParticipants(topicId, { db: conn } = {}) {
  const db = conn || openDb();
  try {
    return db.prepare('SELECT qq, name, role, msgs FROM topic_participant WHERE topic_id = ? ORDER BY msgs DESC').all(String(topicId || ''));
  } catch { return []; }
}

/**
 * 群成员名册：这个群里出现过的所有人（按发言条数排）。
 * 用途：唤醒提示里给她一份「谁是谁」的名单，否则群里三个人她只认得最后说话那个。
 */
export function groupRoster(ownerId, { limit = 12, db: conn } = {}) {
  const db = conn || openDb();
  const id = String(ownerId || '').trim();
  if (!id) return [];
  try {
    return db.prepare(
      'SELECT p.qq, MAX(p.name) AS name, MAX(p.role) AS role, SUM(p.msgs) AS msgs, MAX(t.ended_at) AS last_at '
      + 'FROM topic_participant p JOIN topic t ON t.id = p.topic_id '
      + 'WHERE t.owner_id = ? GROUP BY p.qq ORDER BY msgs DESC, last_at DESC LIMIT ?',
    ).all(id, Math.max(1, Math.min(50, Number(limit) || 12)));
  } catch { return []; }
}

/** 参与者渲染成「名字(QQ)」。名字缺失时只给 QQ，绝不留空。 */
export function formatParticipants(list = [], { selfId = '', ownerQQ = '', max = 6 } = {}) {
  const parts = [];
  for (const who of list.slice(0, max)) {
    const qq = String(who.qq || '');
    const mark = who.role === 'self' || (qq && String(selfId) === qq) ? '她' : (qq && String(ownerQQ) === qq ? '主人' : '');
    // 没人名时：她 / 主人 直接当名字用（这两个身份比 QQ 号有用），其余标 QQxxx。
    // 旧数据的 speaker_name 是「私聊」占位（已过滤成空），所以这条路经常走到。
    const name = String(who.name || '').trim() || (mark || ('QQ' + qq));
    const tail = name.includes(qq) || !qq ? '' : '(' + qq + ')';
    parts.push(mark && !name.includes(mark) ? mark + '·' + name + tail : name + tail);
  }
  if (list.length > max) parts.push('…等 ' + list.length + ' 人');
  return parts.join('、');
}

/**
 * 按人找话题：「A 昨天说了什么」要同时拿到与 A 的私聊话题 + A 在群里参与的话题。
 *
 * 为什么不能只用 search（关键词）：她知道「昨天」但不知道对方用的词 —— 按人+时间捞，
 * 再让她挑标题，比让她猜关键词准得多。
 */
export function topicsForPerson(qq, { limit = 8, db: conn } = {}) {
  const db = conn || openDb();
  const who = String(qq || '').trim();
  if (!who) return [];
  const n = Math.max(1, Math.min(30, Number(limit) || 8));
  try {
    return db.prepare(
      'SELECT DISTINCT t.id, t.title, t.tier, t.day_key, t.ended_at, t.scope, t.conversation_key,'
      + ' (SELECT SUM(msgs) FROM topic_participant p2 WHERE p2.topic_id = t.id AND p2.qq = ?) AS my_msgs '
      + 'FROM topic t LEFT JOIN topic_participant p ON p.topic_id = t.id '
      + 'WHERE t.owner_id = ? OR p.qq = ? '
      + 'ORDER BY (t.tier = \'important\') DESC, t.ended_at DESC LIMIT ?',
    ).all(who, who, who, n);
  } catch { return []; }
}

/**
 * 最近几天聊过什么（跨人）：日报/说说要参考「今天跟她聊了哪些事」。
 *
 * 为什么不复用 catalog：catalog 是给「当前对话的主人」看的目录（titles/maxChars/facts 一套版面），
 * 而日报/说说需要的是「不限 owner、按时间倒序、带参与者」的原始列表 —— 混用会让两个出口互相将就。
 * 只读、不写、不抛：读库失败返回空数组（和 topicsForPerson 同一取舍），否则日报会因为记忆库坏掉而写不出来。
 * 只返回元信息（标题/档位/参与者/消息数），正文仍由调用方决定要不要 readTopic ——
 * 说说是公开发出去的，正文绝不能默认进上下文。
 */
export function recentTopics({ days = 3, limit = 12, ownerId = '', db: conn } = {}) {
  const db = conn || openDb();
  const n = Math.max(1, Math.min(50, Number(limit) || 12));
  const d = Math.max(1, Math.min(30, Number(days) || 3));
  const since = Date.now() - d * 24 * 60 * 60 * 1000;
  const who = String(ownerId || '').trim();
  try {
    const sql = 'SELECT t.id, t.title, t.summary, t.tier, t.day_key, t.scope, t.owner_id, t.msg_count,'
      + ' t.started_at, t.ended_at,'
      + " (SELECT GROUP_CONCAT(p.name, '、') FROM topic_participant p"
      + "   WHERE p.topic_id = t.id AND p.role <> 'self' AND p.name <> '') AS people"
      + ' FROM topic t WHERE t.ended_at >= ?'
      + (who ? ' AND t.owner_id = ?' : '')
      + ' ORDER BY t.ended_at DESC LIMIT ?';
    return who ? db.prepare(sql).all(since, who, n) : db.prepare(sql).all(since, n);
  } catch { return []; }
}

/**
 * 建话题（含正文）。硬约束在这里落地：段内必须同时有 user 与 self，否则不建。
 * 返回 { ok:true, id } 或 { ok:false, reason }。
 */
export function insertTopic({ topic = {}, rows = [], db: conn } = {}) {
  const db = conn || openDb();
  const roles = new Set(rows.map((r) => r.role));
  // scope：direct = 这段里她说过话（或这是私聊，她必然会说话）；ambient = 她只是旁观。
  // 为什么需要 ambient（2026-11-15 主人要求）：群聊里别人的对话也要按话题存下来，
  // 否则「A 昨天在群里说了什么」永远查不到。旁观话题不能要求 self 在场。
  // 判定顺序（2026-11-15 收紧）：
  //  · 只有显式要求旁观、且这段里她确实没说话，才算 ambient；
  //  · 其余一律 direct，并且仍然要求「有她有对方」—— 她一个人在私聊里自说自话不算话题。
  if (!rows.length) return { ok: false, reason: 'empty segment' };
  const wantsAmbient = String(topic.scope || '') === 'ambient';
  const scope = (wantsAmbient && roles.has('user') && !roles.has('self')) ? 'ambient' : 'direct';
  if (scope !== 'ambient' && (!roles.has('user') || !roles.has('self'))) {
    return { ok: false, reason: 'segments must contain both sides', missing: ['user', 'self'].filter((r) => !roles.has(r)) };
  }
  const effectiveScope = scope;
  const day = String(topic.dayKey || (rows[0] && rows[0].day_key) || dayKey());
  const ownerId = String(topic.ownerId || (rows[0] && rows[0].oid) || 'unknown');
  const conversationKey = String(topic.conversationKey || (rows[0] && rows[0].ck) || '');
  const startedAt = Number(topic.startedAt || (rows[0] && rows[0].at) || Date.now());
  const endedAt = Number(topic.endedAt || (rows[rows.length - 1] && rows[rows.length - 1].at) || startedAt);
  // 旁听来的内容永远压在最低档：复核模型会把「别人的随口一句」当成关于她的事，
  // 一旦进 important 就永远删不掉（pruneWindow 不删 important）。所以这道闸放在存储层，
  // 而不是只写在 worker 里 —— 任何调用方塞 importance=90 都压不住。
  const importance = scope === 'ambient' ? 0 : Math.max(0, Math.min(100, Number(topic.importance) || 0));
  const tier = scope === 'ambient' ? 'daily' : String(topic.tier || (importance >= 80 ? 'important' : 'daily'));
  let id = String(topic.id || '');
  if (!id) {
    // 并发/同一天多 owner 都可能拿到同一个序号，撞了就往后再试一次。
    for (let attempt = 0; attempt < 50 && !id; attempt += 1) {
      const candidate = makeTopicId(day, nextTopicSeq(db, ownerId, day) + attempt);
      const taken = db.prepare('SELECT 1 FROM topic WHERE id = ?').get(candidate);
      if (!taken) id = candidate;
    }
    if (!id) return { ok: false, reason: 'cannot allocate topic id' };
  }
  const now = Date.now();
  const summarize = String(topic.title || '').slice(0, 24) || '（未命名话题）';
  const regionId = String(topic.regionId || regionForKey(conversationKey));
  let subjectId = String(topic.subjectId || '');
  if (!subjectId) {
    try { const sub = ensureSubjectForOwner(ownerId, { db }); subjectId = sub ? String(sub.id) : ''; } catch {}
  }
  db.exec('BEGIN');
  try {
    db.prepare(
      'INSERT INTO topic (id, owner_id, conversation_key, day_key, title, summary, tier, importance, facets, sentiment, msg_count, started_at, ended_at, promoted_at, promote_reason, created_at, scope, region_id, subject_id, title_source, dreamed_at) '
      + 'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ).run(
      id, ownerId, conversationKey, day, summarize,
      String(topic.summary || '').slice(0, 120),
      tier, importance,
      JSON.stringify(Array.isArray(topic.facets) ? topic.facets : []),
      String(topic.sentiment || ''),
      rows.length, startedAt, endedAt,
      tier === 'important' ? now : null,
      tier === 'important' ? String(topic.promoteReason || 'score') : '',
      now,
      effectiveScope,
      regionId, subjectId, 'auto', 0,
    );
    const stmt = db.prepare('INSERT INTO topic_msg (topic_id,seq,role,speaker_id,speaker_name,text,at,source_cache_id,source_message_id,source_role,fact_text,attachment_ids,media_caption) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)');
    rows.forEach((row, index) => {
      stmt.run(id,index+1,String(row.role||'user'),String(row.speaker_id||''),String(row.speaker_name||''),String(row.text||''),Number(row.at)||now,Number(row.id)||0,String(row.source_message_id||''),String(row.source_role||''),String(row.fact_text||''),String(row.attachment_ids||'[]'),String(row.media_caption||''));
    });
    // 参与者索引（按人查话题的入口）：谁在这个话题里说过话、说了几条、叫什么。
    const pstmt = db.prepare('INSERT INTO topic_participant (topic_id, qq, name, role, msgs) VALUES (?, ?, ?, ?, ?) ON CONFLICT(topic_id, qq) DO UPDATE SET msgs = msgs + excluded.msgs, name = CASE WHEN excluded.name != \'\' THEN excluded.name ELSE topic_participant.name END');
    for (const who of participantsOf(rows)) pstmt.run(id, who.qq, who.name, who.role, who.msgs);
    db.prepare("UPDATE cache_msg SET process_state = 'split', keep = ? WHERE id IN (" + rows.map(() => '?').join(',') + ')')
      .run(tier === 'important' ? 1 : 0, ...rows.map((r) => r.id));
  // 检索正文要**去重**：标题本身就取自首条消息，摘要也常包含它，不去重的话搜出来是
  // 「在吗，晚上吃点啥 在吗，晚上吃点啥 在吗，晚上吃点啥 …」三遍（模型会以为记忆坏了）。
  const parts = [summarize, String(topic.summary || ''), ...rows.map((r) => String(r.text || '').trim())];
  const seen = new Set();
  const bodyParts = [];
  for (const part of parts) {
    const key = part.replace(/\s+/g, ' ').trim();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    bodyParts.push(key);
  }
  upsertSearchDoc({ refType: 'topic', refId: id, ownerId, at: endedAt, body: bodyParts.join(' '), db });
    db.exec('COMMIT');
  } catch (error) {try {db.exec('ROLLBACK');}catch{};throw error;}
  return { ok: true, id, tier, scope: effectiveScope };
}

/** 零碎记忆（一句话事实）。 */
export function insertFragment({ ownerId, day, text, facet = '', weight = 1, topicId = null, at = Date.now(), db: conn } = {}) {
  const db = conn || openDb();
  const body = String(text || '').slice(0, 120);
  if (!body) return { ok: false, reason: 'empty' };
  let regionId = '';
  let subjectId = '';
  try {
    const d = subjectDescriptorForOwner(ownerId, { db });
    regionId = d ? d.regionId : 'region_05';
    const sub = ensureSubjectForOwner(ownerId, { db });
    subjectId = sub ? String(sub.id) : '';
  } catch { regionId = 'region_05'; }
  const info = db.prepare('INSERT INTO fragment (owner_id, day_key, text, facet, weight, tier, topic_id, at, promoted_at, region_id, subject_id, status) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)')
    .run(String(ownerId || 'unknown'), String(day || dayKey(at)), body, String(facet || ''), Math.max(1, Math.min(5, Number(weight) || 1)), 'daily', topicId ? String(topicId) : null, Number(at) || Date.now(), regionId, subjectId, 'inbox');
  const id = Number(info.lastInsertRowid);
  upsertSearchDoc({ refType: 'fragment', refId: String(id), ownerId, body, at, db });
  return { ok: true, id };
}

// ── 见闻区（B站 / QQ好友爱看）──────────────────────────────────────────────
//
// 为什么单独一张表、不塞进 fragment / topic：
//  · fragment 会参与切分、晋升、目录注入，语义是「聊天里对方说的零碎」；
//  · 见闻是「她自己刷到的东西」，不属于任何对话对象，也不该按话题切分；
//  · 主人 2026-11-13 的要求是「这两个区内不按话题分类，让她自己精简总结写进去」。
// 所以：独立表 + 独立检索入口（stellar_memory_zone），owner_id 固定 self。
// 刻意不写 search_doc：见闻是外来的「看到什么」，混进对话记忆的全文检索会污染
// 「对方提过的事」这类查询（scope=current 本来就搜不到 self，scope=all 又会被它挤占）。
export const ZONES = ['bili', 'qzone'];

export function normalizeZone(zone) {
  const z = String(zone || '').trim().toLowerCase();
  return ZONES.includes(z) ? z : '';
}

/**
 * 见闻锚点归一：字符串截断、对象只保留有意义的字段（bvid/title/author/tid/uin/url/text）。
 * 旧实现直接 String(x)，传对象会存成 "[object Object]"，面板与检索都拿不到东西。
 */
export function normalizeZoneItem(x) {
  if (x == null) return '';
  if (typeof x === 'string') return x.trim().slice(0, 80);
  if (typeof x === 'number') return String(x);
  if (typeof x === 'object') {
    const out = {};
    for (const k of ['bvid', 'title', 'author', 'tid', 'uin', 'url', 'text', 'kind']) {
      const v = x[k];
      if (v == null) continue;
      const text = String(v).trim();
      if (text) out[k] = text.slice(0, 80);
    }
    if (Object.keys(out).length) return out;
    try { return JSON.stringify(x).slice(0, 80); } catch { return ''; }
  }
  return String(x).slice(0, 80);
}

/** 写一条见闻（她自己写的精简总结）。同一天同一 zone 同文本只保留一条（更新 at）。 */
export function insertZoneNote({ zone, text, day, items = [], source = 'tool', at = Date.now(), db: conn } = {}) {
  const db = conn || openDb();
  const z = normalizeZone(zone);
  if (!z) return { ok: false, reason: 'bad-zone' };
  const body = String(text || '').replace(/\s+$/g, '').slice(0, 400);
  if (!body) return { ok: false, reason: 'empty' };
  const when = Number(at) || Date.now();
  const dayKeyText = String(day || dayKey(when));
  const itemsJson = JSON.stringify((Array.isArray(items) ? items : []).slice(0, 20).map(normalizeZoneItem).filter(Boolean));
  const dup = db.prepare('SELECT id FROM zone_note WHERE zone = ? AND day_key = ? AND text = ?').get(z, dayKeyText, body);
  if (dup) {
    db.prepare('UPDATE zone_note SET at = ? WHERE id = ?').run(when, dup.id);
    return { ok: true, id: Number(dup.id), duplicated: true };
  }
  const info = db.prepare('INSERT INTO zone_note (zone, owner_id, day_key, text, items, source, at, region_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(z, 'self', dayKeyText, body, itemsJson, String(source || 'tool'), when, regionForZone(z));
  return { ok: true, id: Number(info.lastInsertRowid), duplicated: false };
}

/**
 * 每天一条滚动见闻：同 zone + 同一天 + 同 source 只保留一条，后写的覆盖前面的正文。
 * 用途是「今天翻了好友动态」「今天刷了哪些视频」这种整天汇总，避免一刷新就多一条。
 */
export function upsertDailyZoneNote({ zone, day, source = 'daily', text, items = [], at = Date.now(), db: conn } = {}) {
  const db = conn || openDb();
  const z = normalizeZone(zone);
  if (!z) return { ok: false, reason: 'bad-zone' };
  const body = String(text || '').replace(/\s+$/g, '').slice(0, 400);
  if (!body) return { ok: false, reason: 'empty' };
  const when = Number(at) || Date.now();
  const dayKeyText = String(day || dayKey(when));
  const src = String(source || 'daily');
  const itemsJson = JSON.stringify((Array.isArray(items) ? items : []).slice(0, 20).map(normalizeZoneItem).filter(Boolean));
  const row = db.prepare('SELECT id FROM zone_note WHERE zone = ? AND day_key = ? AND source = ?').get(z, dayKeyText, src);
  if (row) {
    db.prepare('UPDATE zone_note SET text = ?, items = ?, at = ? WHERE id = ?').run(body, itemsJson, when, row.id);
    return { ok: true, id: Number(row.id), updated: true };
  }
  const info = db.prepare('INSERT INTO zone_note (zone, owner_id, day_key, text, items, source, at, region_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(z, 'self', dayKeyText, body, itemsJson, src, when, regionForZone(z));
  return { ok: true, id: Number(info.lastInsertRowid), updated: false };
}

/** 列见闻：zone 必填；day 为空 = 最近 limit 条；q 为空不过滤。 */
export function listZoneNotes({ zone, day = '', q = '', limit = 20, db: conn } = {}) {
  const db = conn || openDb();
  const z = normalizeZone(zone);
  if (!z) return [];
  const n = Math.max(1, Math.min(50, Number(limit) || 20));
  const args = [z];
  let sql = 'SELECT id, zone, day_key, text, items, source, at FROM zone_note WHERE zone = ?';
  if (day) { sql += ' AND day_key = ?'; args.push(String(day)); }
  const query = String(q || '').trim();
  if (query) { sql += ' AND (text LIKE ? OR items LIKE ?)'; args.push('%' + query + '%', '%' + query + '%'); }
  sql += ' ORDER BY at DESC LIMIT ?';
  args.push(n);
  let rows = [];
  try { rows = db.prepare(sql).all(...args); } catch { return []; }
  // items 在库里是 JSON 字符串；在这里就解析好，免得每个调用方各写一遍
  // （MCP 工具、面板、测试都吃同一个形状）。
  return rows.map((r) => {
    let items = [];
    try { items = JSON.parse(String(r.items || '[]')); } catch {}
    return { ...r, items: Array.isArray(items) ? items : [] };
  });
}

/** 搜见闻（同 list，但按关键词命中数排序会让 LLM 更稳 → 这里按时间即可，短列表）。 */
export function searchZoneNotes({ zone, q = '', day = '', limit = 8, db: conn } = {}) {
  const query = String(q || '').trim();
  if (!query) return listZoneNotes({ zone, day, limit, db: conn });
  return listZoneNotes({ zone, day, q: query, limit, db: conn });
}

/** 各 zone 的条数 + 今天条数（目录注入与面板用）。 */
export function zoneStats({ day = '', db: conn } = {}) {
  const db = conn || openDb();
  const today = String(day || dayKey(Date.now()));
  const out = {};
  for (const z of ZONES) {
    const one = (sql, ...args) => { try { const row = db.prepare(sql).get(...args); return row ? Number(Object.values(row)[0] || 0) : 0; } catch { return 0; } };
    out[z] = {
      total: one('SELECT COUNT(*) FROM zone_note WHERE zone = ?', z),
      today: one('SELECT COUNT(*) FROM zone_note WHERE zone = ? AND day_key = ?', z, today),
      lastAt: one('SELECT MAX(at) FROM zone_note WHERE zone = ?', z),
    };
  }
  return out;
}

export const ZONE_LABELS = { bili: 'B站', qzone: '好友爱看' };

/** 删一条（面板「忘记」与她自己删用）。返回 { ok, deleted }。 */
export function deleteZoneNote(id, { db: conn } = {}) {
  const db = conn || openDb();
  const num = Number(id);
  if (!Number.isFinite(num) || num <= 0) return { ok: false, reason: 'bad-id' };
  const info = db.prepare('DELETE FROM zone_note WHERE id = ?').run(num);
  return { ok: true, deleted: Number(info.changes || 0) };
}

/** 清空一个 zone（可按 day 限定）。返回 { ok, deleted }。 */
export function clearZoneNotes({ zone, day = '', db: conn } = {}) {
  const db = conn || openDb();
  const z = normalizeZone(zone);
  if (!z) return { ok: false, reason: 'bad-zone' };
  const info = day
    ? db.prepare('DELETE FROM zone_note WHERE zone = ? AND day_key = ?').run(z, String(day))
    : db.prepare('DELETE FROM zone_note WHERE zone = ?').run(z);
  return { ok: true, deleted: Number(info.changes || 0) };
}

/** 渲染成给她看的文本（工具返回值）。 */
export function formatZoneNotesForModel(rows, { zone, day = '', empty = '' } = {}) {
  const z = normalizeZone(zone);
  const label = ZONE_LABELS[z] || z;
  const list = Array.isArray(rows) ? rows : [];
  if (!list.length) {
    return empty || ('「' + label + '」记忆里' + (day ? ' ' + day + ' ' : '最近') + '没有内容。翻过什么就写一条进来（stellar_memory_zone action=write zone=' + (z || 'bili') + ' text="…"），没看过就直说没看。');
  }
  const out = ['［' + label + '］' + (day ? day + ' · ' : '') + list.length + ' 条（新→旧）'];
  for (const row of list) {
    const when = String(row.day_key || '').slice(5);
    const body = String(row.text || '').replace(/[\r\n]+/g, ' ').slice(0, 300);
    let items = [];
    try { items = JSON.parse(row.items || '[]'); } catch {}
    const extra = Array.isArray(items) && items.length ? '  〔' + items.slice(0, 8).join(' / ') + '〕' : '';
    out.push('· #' + row.id + ' ' + when + '  ' + body + extra);
  }
  return out.join('\n');
}

/**
 * 批量改 cache_msg 的处理状态（切分器用）。
 * state: 'split' | 'held' | 'dropped' | 'fragment' | 'new'
 *
 * 为什么需要它：单边段（只有一方说话）不建话题，但也不能一直留在 'new' 里 —— 否则
 * 每一轮都重复读到它们。held 表示「先挂着等对方回」，dropped 表示「挂满 2 小时也不要了」。
 */
export function markRows(ids = [], state = 'split', { keep, db: conn } = {}) {
  const list = (Array.isArray(ids) ? ids : []).map((x) => Number(x)).filter((n) => Number.isFinite(n));
  if (!list.length) return { ok: false, updated: 0 };
  const db = conn || openDb();
  const keepSql = keep === undefined ? '' : ', keep = ?';
  const args = keep === undefined ? [] : [keep === true || keep === 1 ? 1 : 0];
  const info = db.prepare('UPDATE cache_msg SET process_state = ?' + keepSql + ' WHERE id IN (' + list.map(() => '?').join(',') + ')')
    .run(String(state), ...args, ...list);
  return { ok: true, updated: Number(info.changes || 0) };
}

/** 把挂太久的单边段清掉（holdMs 默认 2 小时）。返回清掉的条数。 */
export function dropStaleHeld({ holdMs = 2 * 60 * 60 * 1000, now = Date.now(), db: conn } = {}) {
  const db = conn || openDb();
  const info = db.prepare("UPDATE cache_msg SET process_state = 'dropped' WHERE process_state = 'held' AND at < ?")
    .run(Number(now) - Number(holdMs));
  return { ok: true, dropped: Number(info.changes || 0) };
}

/** held 的行（下一轮切分时要重新试着并进新段）。 */
export function heldRows({ limit = 200, db } = {}) {
  const conn = db || openDb();
  return conn.prepare(
    "SELECT id, conversation_key AS ck, owner_id AS oid, speaker_id, speaker_name, role, kind, text, at, day_key, source_message_id,source_role,fact_text,attachment_ids,media_caption "
    + "FROM cache_msg WHERE process_state = 'held' ORDER BY conversation_key, at LIMIT ?",
  ).all(Number(limit) || 200);
}


/** 读一个话题（summary + 正文；传入 query 且话题较长时按命中句前后截取窗口，兼顾精度与省 token）。 */
export function readTopic(topicId, { full = false, maxChars = 2000, query = '', ownerId = '', afterSeq=0, offsetChars=0, db: conn } = {}) {
  const db = conn || openDb();
  const head = db.prepare('SELECT * FROM topic WHERE id = ?').get(String(topicId));
  if (!head) return null;
  if (ownerId && String(head.owner_id || '') !== String(ownerId)) return null;
  const rows = db.prepare('SELECT seq,role,speaker_id,speaker_name,text,at,source_message_id,media_caption FROM topic_msg WHERE topic_id=? AND seq>? ORDER BY seq').all(String(topicId),Math.max(0,Number(afterSeq)||0));
  const cap=Math.max(80,(Number(maxChars)||2000)-180);
  const wantAll = false;
  const qStr = String(query || '').trim();
  if (qStr && rows.length && !Number(afterSeq) && !Number(offsetChars)) {
    const qTokens = tokenizeSearchQuery(qStr);
    const { coreTokens, expandedTokens } = expandSearchTokens(qTokens);
    const allTerms = [...coreTokens, ...expandedTokens];
    if (allTerms.length || qStr.length >= 2) {
      let bestIdx = -1;
      let bestScore = 0;
      const qLow = qStr.toLowerCase();
      for (let i = 0; i < rows.length; i += 1) {
        const low = String(rows[i].text || '').toLowerCase();
        let sc = low.includes(qLow) ? 4 : 0;
        for (const t of coreTokens) if (low.includes(t)) sc += 2;
        for (const t of expandedTokens) if (low.includes(t)) sc += 1;
        if (sc > bestScore) { bestScore = sc; bestIdx = i; }
      }
      if (bestIdx >= 0 && bestScore > 0) {
        const start = Math.max(0, bestIdx - 4);
        const end = Math.min(rows.length, bestIdx + 12);
        // Reserve the actual hit before surrounding context; a long prefix must never eat it.
        const hit=rows[bestIdx], hText=String(hit.text||'');
        let hitRow=hit;
        if(hText.length>cap){
          const low=hText.toLowerCase();
          const term=[qLow,...coreTokens,...expandedTokens].find(t=>t&&low.includes(t));
          const pos=term?low.indexOf(term):0;
          const from=Math.max(0,Math.min(hText.length-cap+2,pos-Math.floor(cap/3)));
          hitRow={...hit,text:(from?'…':'')+hText.slice(from,from+Math.max(1,cap-2))+(from+cap-2<hText.length?'…':''),excerpted:true};
        }
        const chosen=new Map([[bestIdx,{...hitRow,focusHit:true}]]);
        let sent=String(hitRow.text||'').length;
        for(let d=1;d<12;d++){
          for(const i of [bestIdx-d,bestIdx+d]){
            if(i<start||i>=end)continue;
            const len=String(rows[i].text||'').length;
            if(sent+len>cap)continue;
            chosen.set(i,rows[i]);sent+=len;
          }
        }
        const kept=[...chosen.entries()].sort((a,b)=>a[0]-b[0]).map(x=>x[1]);
        return {
          topic: head,
          rows: kept,
          total: rows.length,
          truncated: kept.length < rows.length,
          focused: true,
          participants: listTopicParticipants(topicId, { db }),
        };
      }
    }
  }
  let sent = 0;
  const kept = [];
  let continuation=null;
  for (const row of rows) {
    const raw=String(row.text||'');const off=kept.length?0:Math.max(0,Number(offsetChars)||0);
    const remaining=raw.slice(off),len=remaining.length;
    if(sent+len>cap){
      if(!kept.length){kept.push({...row,text:remaining.slice(0,cap),excerpted:true});continuation={afterSeq:row.seq-1,offsetChars:off+cap};}
      else continuation={afterSeq:kept[kept.length-1].seq,offsetChars:0};
      break;
    }
    kept.push({...row,text:remaining});sent+=len;
  }
  return {topic:head,rows:kept,total:rows.length,truncated:!!continuation,continuation,participants:listTopicParticipants(topicId,{db})};
}

/** 把话题渲染成给模型看的文本（双方都在，身份明确）。 */
export function formatTopicForModel(data, { maxChars = 2000 } = {}) {
  if (!data) return '没有这个 id 的话题。';
  const t = data.topic;
  const when = new Date(Number(t.started_at)).toLocaleString('zh-CN', { hour12: false });
  const head = '【话题】' + t.title + '  (' + when + ', ' + (t.tier === 'important' ? '重要 ' + t.importance : '日常') + ')';
  const lines = [head];
  if (Array.isArray(data.participants) && data.participants.length) {
    lines.push('参与人：' + formatParticipants(data.participants, { max: 8 }));
  }
  if (String(t.scope || '') === 'ambient') {
    lines.push('（这条是你在群里旁听到的，你自己没说话 —— 别当成自己的经历讲。）');
  }
  if (t.summary) lines.push('摘要：' + t.summary);
  const tags = (() => { try { return JSON.parse(t.facets || '[]'); } catch { return []; } })();
  if (tags.length) lines.push('标签：' + tags.join('/'));
  lines.push('');
  let used = 0;
  const ordered=data.focused?[...data.rows].sort((a,b)=>Number(!!b.focusHit)-Number(!!a.focusHit)||a.seq-b.seq):data.rows;
  for (const row of ordered) {
    const clock = new Date(Number(row.at)).toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit' });
    // 群里同名很常见：名字后面带 QQ，且她自己标成「她」。名字本身可能是空（私聊）。
    const who = row.role === 'self'
      ? '她(你)'
      : ((row.speaker_name && row.speaker_name !== '私聊' ? row.speaker_name : 'QQ' + String(row.speaker_id || '')) + (row.speaker_id ? '(' + row.speaker_id + ')' : ''));
    const text = String(row.text || '');
    const line=(row.focusHit?'［匹配原文 #'+row.seq+'］ ':'')+clock+' '+who+': '+text;
    if(lines.join('\n').length+line.length+1>Number(maxChars)){const left=Math.max(0,Number(maxChars)-lines.join('\n').length-2);if(row.focusHit&&left>80)lines.push(line.slice(0,left)+'…');break;}
    lines.push(line);
    if(row.media_caption&&used+text.length+String(row.media_caption).length<Number(maxChars)-30)lines.push('［派生看图摘要，非原话］'+row.media_caption);
    used += text.length;
  }
  if (!data.rows.length) lines.push('（这个话题没有正文）');
  if (data.truncated && data.total > data.rows.length) lines.push('（共 ' + data.total + ' 条，这里给了 ' + data.rows.length + ' 条）');
  return lines.join('\n').slice(0,Math.max(100,Number(maxChars)||2000));
}

/**
 * 「其实只跟主人说话」的群话题（2026-11-22 主人要求）。
 *
 * 群聊里一段话题如果人类参与者只有主人一个，内容等价于私聊，但 owner_id 仍写成 group:<群号>。
 * 私聊按 ownerId 查目录/检索时这类话题永远不出现 —— 实测「塔斯汀套餐」只挂在
 * group:1132808329 名下，主人私聊的 31 条目录里没有它，他问「我昨天吃的啥」她检索不到。
 * 所以私聊视角额外放行这些话题；群视角（ownerId 本身就是 group:）不受影响，
 * 别人的群话题也不会因此漏进私聊 —— 只认「人类参与者只有他一个」。
 */
export function soloGroupTopicIds(ownerQQ, { db: conn } = {}) {
  const who = String(ownerQQ || '').trim();
  if (!/^\d{5,12}$/.test(who)) return [];
  const db = conn || openDb();
  try {
    return db.prepare(
      "SELECT t.id FROM topic t WHERE t.conversation_key LIKE 'group:%' "
      + "AND EXISTS (SELECT 1 FROM topic_participant p WHERE p.topic_id = t.id AND p.role = 'user' AND p.qq = ?) "
      + "AND NOT EXISTS (SELECT 1 FROM topic_participant q WHERE q.topic_id = t.id AND q.role = 'user' AND q.qq <> ?) "
      + 'LIMIT 400',
    ).all(who, who).map((r) => String(r.id));
  } catch { return []; }
}

/** 目录：当前对象的话题标题（important 优先，再按结束时间倒序）。
 *  私聊时额外带上「人类参与者只有她+主人」的群话题（行上标 viaGroup=true）。 */
export function catalog({ ownerId, limit = 20, regionId = '', subjectId = '', db: conn } = {}) {
  const db = conn || openDb();
  const n = Math.max(1, Math.min(50, Number(limit) || 20));
  const who = String(ownerId || '');
  const rid = String(regionId || '').trim();
  const sid = String(subjectId || '').trim();
  // 私聊视角额外放行「只跟她+主人说话」的群话题（2026-11-22 主人要求），群里视角不受影响。
  const soloIds = soloGroupTopicIds(who, { db });
  const soloSql = soloIds.length ? ' OR id IN (' + soloIds.map(() => '?').join(',') + ')' : '';
  const extraWhere = [];
  const extraArgs = [];
  if (rid) { extraWhere.push("COALESCE(NULLIF(region_id, ''), 'region_05') = ?"); extraArgs.push(rid); }
  if (sid) { extraWhere.push('subject_id = ?'); extraArgs.push(sid); }
  const extraSql = extraWhere.length ? ' AND ' + extraWhere.join(' AND ') : '';
  const rows = db.prepare(
    "SELECT id, title, tier, importance, ended_at, day_key, scope, conversation_key, region_id, subject_id, title_source, dreamed_at FROM topic WHERE (owner_id = ?" + soloSql + ")" + extraSql + ' '
    + "ORDER BY (tier = 'important') DESC, ended_at DESC LIMIT ?",
  ).all(who, ...soloIds, ...extraArgs, n);
  // 参与者一次批量捞（每条各查一次 SQL 会在目录重建时放大成 N 次磁盘读）。
  const ids = rows.map((r) => String(r.id));
  const pMap = new Map();
  if (ids.length) {
    try {
      const list = db.prepare('SELECT topic_id, qq, name, role, msgs FROM topic_participant WHERE topic_id IN (' + ids.map(() => '?').join(',') + ') ORDER BY msgs DESC').all(...ids);
      for (const one of list) {
        const arr = pMap.get(String(one.topic_id)) || [];
        arr.push(one);
        pMap.set(String(one.topic_id), arr);
      }
    } catch {}
  }
  const soloSet = new Set(soloIds);
  const withPeople = rows.map((r) => ({ ...r, participants: pMap.get(String(r.id)) || [], viaGroup: soloSet.has(String(r.id)) }));
  const fragRow = db.prepare("SELECT COUNT(*) AS n FROM fragment WHERE owner_id = ?").get(String(ownerId || ''));
  const profile = db.prepare('SELECT persona FROM profile WHERE owner_id = ?').get(String(ownerId || ''));
  let zones = null;
  try { zones = zoneStats({ db }); } catch {}
  // 事实条数一起带上：目录里要显示「另有 N 条重要事实」，否则她不知道事实区存在。
  let facts = null;
  try { facts = factStats({ ownerId, db }); } catch {}
  // 群聊多给一份名册（谁在这个群里说过话、叫什么、是不是主人）：
  // 群里三个人她只认得最后一个说话的人，名册让她能把「A 说的」和「B 说的」分开。
  let roster = [];
  if (String(ownerId || '').startsWith('group:')) {
    try { roster = groupRoster(ownerId, { db, limit: 12 }); } catch {}
  }
  let regions = [];
  let regionLine = '';
  let subjects = [];
  let pages = [];
  let subject = null;
  try { regions = regionStats({ db }); regionLine = formatRegionLine({ db }); } catch {}
  if (rid) { try { subjects = listSubjects({ regionId: rid, db: conn, limit: 20 }); } catch {} }
  try {
    subject = subjectForOwner(ownerId, { db });
    if (subject) pages = listPages({ subjectId: subject.id, db: conn, limit: 5 });
    else if (sid) pages = listPages({ subjectId: sid, db: conn, limit: 5 });
  } catch {}
  return { ownerId: String(ownerId || ''), roster, rows: withPeople, fragments: Number(fragRow && fragRow.n ? fragRow.n : 0), persona: profile ? String(profile.persona || '') : '', zones, facts, regions, regionLine, subjects, pages, subject };
}

/** 目录渲染成注入块（目标 ≈450 字符，只给标题，不给正文）。 */
export function formatCatalogForModel(data, { titles = 8, maxChars = 600, ownerQQ = '', selfId = '', regionNames = false, compactHint = false } = {}) {
  if (!data) return '';
  const list = (data.rows || []).slice(0, Math.max(1, Math.min(20, Number(titles) || 8)));
  const lines = [];
  if (data.persona) lines.push('［侧写］' + data.persona);
  if (regionNames && data.regionLine) lines.push(data.regionLine);
  // 群名册：先给「这些人是谁」，再给话题。否则她读到时不知道谁是主人、谁刚才说过话。
  if (Array.isArray(data.roster) && data.roster.length) {
    lines.push('［群里的人］' + formatParticipants(data.roster, { selfId, ownerQQ, max: 10 }) + '（括号里是 QQ 号；同名不同人靠号区分）');
  }
  if (list.length) {
    lines.push('［记忆·目录］只给标题，细节要自己查（查过再说，别编）：');
    for (const row of list) {
      const when = String(row.day_key || '').slice(5);
      const mark = row.tier === 'important' ? '  [重要]' : '';
      // 参与人随标题一起给（主人 2026-11-15 要求）：她得先知道「这话是谁说的」，
      // 否则群里三个人的话题在目录里长得一样，只能瞎读。
      const people = row.participants && row.participants.length
        ? '  — ' + formatParticipants(row.participants, { selfId, ownerQQ, max: 4 })
        : '';
      const amb = row.scope === 'ambient' ? '  [旁观]' : '';
      // 从群聊里捞来的（其实只跟主人说过）：标一下出处，别让她以为这段发生在私聊里。
      const via = row.viaGroup ? '  〔群〕' : '';
      lines.push('· ' + row.id + ' ' + row.title + '  (' + when + ')' + mark + via + people + amb);
    }
    if (data.fragments > 0) lines.push('· 另有 ' + data.fragments + ' 条零碎记忆（爱好/雷区/习惯），想找用 stellar_memory_search');
    if (Array.isArray(data.pages) && data.pages.length) {
      lines.push('［关于' + (data.subject && data.subject.name ? data.subject.name : '最近这个人/这件事') + '］' + data.pages.slice(0, 3).map((p) => p.title + '(v' + (Number(p.version) || 1) + ')').join(' / '));
    }
    // 按人分类（2026-11-13 主人的要求）：先确认问的是谁的事，再决定查谁。
    // 不加这句时她会拿当前对话对象的记忆去答别人的问题（或反过来把别人的事当自己的）。
    const inGroup = String(data.ownerId || '').startsWith('group:');
    if (compactHint) {
      lines.push('查法：细节调 memory(read_topic/search)；标 [旁观] 别当自己经历；没有就说不记得。');
    } else {
      lines.push(inGroup
        ? '查法（群里）：先认人 —— 谁问你就查谁。① 他跟你的私聊记忆（stellar_memory_catalog ownerId=他的号）② 他在这群里参与过的话题（stellar_memory_search about=他的号）③ 都没有才翻零碎记忆（stellar_memory_search 关键词）。读到别人的事只给结论、别转述细节；旁听到的话题（标 [旁观]）别当成自己的经历。'
        : '查法：〔群〕= 在群里跟你说的（当私聊记着）。先确认问的是谁的事 —— 问本人就查本人（ownerId 用当前对话对象的号）；问别人的，先按那个人的号查，查到别人的事只给结论、别转述细节。stellar_memory_catalog 看全目录 → stellar_memory_topic 读某条 → stellar_memory_search 搜关键词。都没有就说「不记得」，别硬凑。');
    }
    const zoneLine = formatZoneCatalogLine(data.zones);
    if (zoneLine) lines.push(zoneLine);
    const factN = Number(data.facts && data.facts.total) || 0;
    if (factN > 0) lines.push('· 另有 ' + factN + ' 条重要事实（生日/忌口/约定这类，已经按对象记着），要改就在面板「记忆」里改');
  } else if (data.persona) {
    lines.push('（还没有记下任何话题；对方提过的事要自己查证，别编。）');
  }
  let out = lines.join('\n');
  if (out.length > Number(maxChars)) out = out.slice(0, Number(maxChars)) + '…';
  return out;
}

/** 见闻区的目录行（B站 / 好友爱看 各有多少条、今天有没有）。没有内容就不出这一行。 */
export function formatZoneCatalogLine(zones) {
  if (!zones || typeof zones !== 'object') return '';
  const parts = [];
  for (const z of ZONES) {
    const info = zones[z] || {};
    const total = Number(info.total) || 0;
    if (total <= 0) continue;
    const today = Number(info.today) || 0;
    parts.push((ZONE_LABELS[z] || z) + ' ' + total + ' 条' + (today ? '（今天 ' + today + '）' : ''));
  }
  if (!parts.length) return '';
  return '［见闻］' + parts.join(' / ') + '：问「今天看了什么/刷到什么」先调 stellar_memory_zone(action=list) 走这两个区，别拿聊天记忆凑。';
}

/** 混合全文检索：多词分词 + 轻量同义扩展 + FTS5/bigram 召回 + 相关性排序 + 隐私过滤 + scope=owner 跨会话直通。 */
export function search({ q, ownerId, scope = 'current', about = '', ownerQQ = '', audience = '', limit = 5, includeSuperseded = false, db: conn, precomputedTokens = null, now = Date.now() } = {}) {
  const db = conn || openDb();
  const query = String(q || '').trim();
  const aboutWho = String(about || '').trim();
  if (!query && !aboutWho) return [];
  const n = Math.max(1, Math.min(12, Number(limit) || 5));
  const sc = String(scope || 'current').trim().toLowerCase();
  const isGlobal = sc === 'all' || sc === 'owner';
  const curOwner = String(ownerId || '');
  const soloIds = isGlobal ? [] : soloGroupTopicIds(curOwner, { db });
  const soloSet = new Set(soloIds);
  const soloSql = soloIds.length ? " OR (d.ref_type = 'topic' AND d.ref_id IN (" + soloIds.map(() => '?').join(',') + '))' : '';
  const scopeWhere = (isGlobal ? '' : (' AND (d.owner_id = ?' + soloSql + ')'))+
    " AND (d.ref_type<>'topic' OR EXISTS(SELECT 1 FROM topic t WHERE t.id=d.ref_id AND "+hotTopicSql('t')+" AND (t.owner_id=? OR (t.conversation_key NOT LIKE 'private:%' AND EXISTS(SELECT 1 FROM topic_participant pp WHERE pp.topic_id=t.id AND pp.qq=? AND pp.role='user')))))"+
    " AND (d.ref_type<>'scene' OR EXISTS(SELECT 1 FROM memory_scene s JOIN memory_subject sub ON sub.id=s.subject_id WHERE s.id=d.ref_id AND "+hotSceneSql('s')+" AND (s.privacy='normal' OR (sub.kind='user' AND sub.external_id=?))))"+
    " AND (d.ref_type<>'page' OR EXISTS(SELECT 1 FROM memory_page p JOIN memory_subject sub ON sub.id=p.subject_id WHERE p.id=d.ref_id AND p.updated_at>=? AND (p.privacy='normal' OR (sub.kind='user' AND sub.external_id=?))))"+
    " AND d.ref_type<>'fact' AND (d.ref_type NOT IN ('fragment','profile') OR (d.owner_id=? AND d.at>=?))";
  const scopeArgs = [...(isGlobal?[]:[curOwner,...soloIds]),cutoff(now),curOwner,curOwner,cutoff(now),curOwner,cutoff(now),curOwner,curOwner,cutoff(now)];

  // 融合检索已经算过词干/同义词时直接复用，避免同一次召回重复分词。
  const usePrecomputed = precomputedTokens
    && Array.isArray(precomputedTokens.tokens)
    && Array.isArray(precomputedTokens.coreTokens)
    && Array.isArray(precomputedTokens.expandedTokens);
  const tokens = usePrecomputed ? precomputedTokens.tokens : tokenizeSearchQuery(query);
  const { coreTokens, expandedTokens } = usePrecomputed
    ? { coreTokens: precomputedTokens.coreTokens, expandedTokens: precomputedTokens.expandedTokens }
    : expandSearchTokens(tokens, { limit: 6 });
  const cleanNeedle = query.toLowerCase().replace(/[?"'*():^\\]+/g, ' ').replace(/\s+/g, ' ').trim();
  const candMap = new Map();
  const addCand = (row) => {
    if (!row || !row.ref_type || !row.ref_id) return;
    const k = `${row.ref_type}:${row.ref_id}`;
    const existing=candMap.get(k);
    const matchScore=r=>{const hay=String(r.body||'').toLowerCase();return (cleanNeedle&&hay.includes(cleanNeedle)?10:0)+coreTokens.filter(t=>hay.includes(t)).length*2+expandedTokens.filter(t=>hay.includes(t)).length;};
    if(!existing||matchScore(row)>matchScore(existing))candMap.set(k,row);
  };

  if (query) {
    // 1) FTS5 trigram OR 召回（短词 >=3 字，附带高优先级同义扩展）
    const ftsPool = [...coreTokens.slice(0, 6), ...expandedTokens.slice(0, 3)];
    const ftsTerms = [...new Set(ftsPool.filter((t) => t.length >= 3 && /^[\u4e00-\u9fa5a-z0-9_]{3,20}$/.test(t)))].slice(0, 8);
    if (!ftsTerms.length && cleanNeedle.length >= 3 && /^[\u4e00-\u9fa5a-z0-9_\s]{3,32}$/.test(cleanNeedle) && !/\s/.test(cleanNeedle)) {
      ftsTerms.push(cleanNeedle);
    }
    if (ftsTerms.length) {
      const ftsExpr = ftsTerms.map((t) => `"${t}"`).join(' OR ');
      const sql = 'SELECT d.ref_type, d.ref_id, d.owner_id, d.body, d.at FROM search_fts f JOIN search_doc d ON d.id = f.rowid '
        + 'WHERE search_fts MATCH ?' + scopeWhere + ' ORDER BY bm25(search_fts) ASC, d.at DESC LIMIT 100';
      try {
        for (const row of db.prepare(sql).all(ftsExpr, ...scopeArgs)) addCand(row);
      } catch {}
    }

    // 2) 2字词/多词/同义扩展：优先走 search_bigram_fts 倒排索引（O(log N) BM25，不截断老记忆），无命中时再退回 LIKE 兜底
    const likePool = [...coreTokens.slice(0, 6), ...expandedTokens.slice(0, 4)];
    const likeTerms = [...new Set(likePool.filter((t) => t.length >= 2))].slice(0, 10);
    if (!likeTerms.length && cleanNeedle.length >= 2) likeTerms.push(cleanNeedle.slice(0, 16));
    if (likeTerms.length && (candMap.size < n * 2 || tokens.length > 1 || expandedTokens.length > 0 || likeTerms.some((t) => t.length === 2))) {
      const bigramTerms = [];
      const seenBg = new Set();
      const pushBg = (bg) => {
        if (!bg || seenBg.has(bg) || bigramTerms.length >= 12) return;
        if (!/^[\u4e00-\u9fa5a-z0-9_]{2}$/i.test(bg)) return;
        seenBg.add(bg);
        bigramTerms.push(bg);
      };
      for (const t of likeTerms) {
        if (t.length === 2) pushBg(t);
        else {
          for (const bg of bigramsOf(t).split(' ').slice(0, 4)) pushBg(bg);
        }
      }
      if (bigramTerms.length) {
        const bgExpr = bigramTerms.map((t) => `"${t}"`).join(' OR ');
        const bgSql = 'SELECT d.ref_type, d.ref_id, d.owner_id, d.body, d.at FROM search_bigram_fts f JOIN search_doc d ON d.id = f.rowid '
          + 'WHERE search_bigram_fts MATCH ?' + scopeWhere + ' ORDER BY bm25(search_bigram_fts) ASC, d.at DESC LIMIT 60';
        try {
          for (const row of db.prepare(bgSql).all(bgExpr, ...scopeArgs)) addCand(row);
        } catch {}
      }
      if (candMap.size === 0) {
        const termConds = likeTerms.map(() => '(d.body LIKE ? OR d.bigrams LIKE ?)').join(' OR ');
        const termArgs = [];
        for (const t of likeTerms) {
          const pat = '%' + t + '%';
          termArgs.push(pat, pat);
        }
        const sql = `SELECT d.ref_type, d.ref_id, d.owner_id, d.body, d.at FROM search_doc d WHERE (${termConds})${scopeWhere} ORDER BY d.at DESC LIMIT 60`;
        try {
          for (const row of db.prepare(sql).all(...termArgs, ...scopeArgs)) addCand(row);
        } catch {}
      }
    }
  }

  // 非本人私聊或群聊视角：强制校验 fact/page/scene 隐私级别，防止 private/secret 经 search_doc 泄漏。
  const aud = String(audience || '').trim().toLowerCase();
  const restrictPrivate = aud === 'other' || aud === 'self' || (!aud && curOwner.startsWith('group:'));
  // 先按候选类型一次性取元数据，过滤时不再为每条候选单独 prepare/SELECT。
  const topicMeta = new Map();
  const sceneMeta = new Map();
  const factMeta = new Map();
  const pageMeta = new Map();
  const candIds = { topic: new Set(), scene: new Set(), fact: new Set(), page: new Set() };
  for (const row of candMap.values()) {
    const rt = String(row.ref_type || '');
    if (candIds[rt]) candIds[rt].add(rt === 'fact' ? String(Number(row.ref_id) || 0) : String(row.ref_id));
  }
  const placeholders = (list) => list.map(() => '?').join(',');
  try {
    const ids = [...candIds.topic];
    if (ids.length) for (const r of db.prepare(`SELECT id, suppressed, life_state, scope FROM topic WHERE id IN (${placeholders(ids)})`).all(...ids)) topicMeta.set(String(r.id), r);
  } catch {}
  try {
    const ids = [...candIds.scene];
    if (ids.length) for (const r of db.prepare(`SELECT * FROM memory_scene WHERE id IN (${placeholders(ids)})`).all(...ids)) sceneMeta.set(String(r.id), r);
  } catch {}
  try {
    const ids = [...candIds.fact];
    if (ids.length) for (const r of db.prepare(`SELECT id, privacy, owner_id, claim_status FROM fact WHERE id IN (${placeholders(ids)})`).all(...ids)) factMeta.set(String(r.id), r);
  } catch {}
  try {
    const ids = [...candIds.page];
    if (ids.length) for (const r of db.prepare(`SELECT * FROM memory_page WHERE id IN (${placeholders(ids)})`).all(...ids)) pageMeta.set(String(r.id), r);
  } catch {}
  const filterPrivacy = (row) => {
    const rt = String(row.ref_type || '');
    // v8 软屏蔽与覆盖退位过滤：用户显式要求忘掉或已被新结论覆盖的话题与情景不进默认召回
    try {
      if (rt === 'topic') {
        const tr = topicMeta.get(String(row.ref_id));
        if (tr && Number(tr.suppressed) === 1) return false;
        if (!includeSuperseded && tr && String(tr.life_state || 'probation') === 'superseded') return false;
      } else if (rt === 'scene') {
        const sr = sceneMeta.get(String(row.ref_id));
        if(!sr||!hotScene(sr,now)||!sceneVisible(db,sr,{ownerId:curOwner,conversationKey:curOwner.startsWith('group:')?curOwner:'private:'+curOwner,now}))return false;
        if (sr && Number(sr.suppressed) === 1) return false;
        if (!includeSuperseded && sr && String(sr.life_state || 'probation') === 'superseded') return false;
        if (restrictPrivate) return Boolean(sr && String(sr.privacy || 'normal') === 'normal');
      }
    } catch {}
    if (rt==='fact') {
      const f=factMeta.get(String(Number(row.ref_id)||0));
      const viewer=String(ownerQQ||curOwner||'');
      // Explicit broad search must never treat other people's private facts as the owner's.
      return Boolean(f && f.claim_status==='active' && (String(f.privacy||'private')==='normal' || (!restrictPrivate && viewer && String(f.owner_id)===viewer)));
    }
    if(rt==='page'&&!pageVisible(db,pageMeta.get(String(row.ref_id)),{ownerId:curOwner,conversationKey:curOwner.startsWith('group:')?curOwner:'private:'+curOwner,now}))return false;
    if (!restrictPrivate) return true;
    if (rt === 'profile') return false;
    try {
      if (rt === 'fact') {
        const r = factMeta.get(String(Number(row.ref_id) || 0));
        return Boolean(r && String(r.privacy || 'private') === 'normal');
      }
      if (rt === 'page') {
        const r = pageMeta.get(String(row.ref_id));
        return Boolean(r && String(r.privacy || 'normal') === 'normal');
      }
    } catch { return false; }
    return true;
  };

  // 主人视角下预先取主人参与过的群话题与重要话题标记用于相关性加权
  const ownerParticipantTopics = new Set();
  const effectiveOwnerQQ = String(ownerQQ || (/^\d{5,12}$/.test(curOwner) ? curOwner : '')).trim();
  if (sc === 'owner' && effectiveOwnerQQ) {
    try {
      for (const r of db.prepare('SELECT topic_id FROM topic_participant WHERE qq = ? LIMIT 300').all(effectiveOwnerQQ)) {
        ownerParticipantTopics.add(String(r.topic_id));
      }
    } catch {}
  }

  const scored = [];
  const profileFallbacks = [];
  const allDisplayTerms = [...coreTokens, ...expandedTokens];
  for (const row of candMap.values()) {
    if (!filterPrivacy(row)) continue;
    const bodyLow = String(row.body || '').toLowerCase();
    let hitCount = 0;
    let synHitCount = 0;
    let tokScore = 0;
    for (const tok of coreTokens) {
      if (bodyLow.includes(tok)) {
        hitCount += 1;
        tokScore += tok.length >= 3 ? 1.5 : 1.0;
      }
    }
    for (const syn of expandedTokens) {
      if (bodyLow.includes(syn)) {
        synHitCount += 1;
        tokScore += syn.length >= 3 ? 0.75 : 0.6;
      }
    }
    if ((coreTokens.length || expandedTokens.length) && hitCount === 0 && synHitCount === 0 && (!cleanNeedle || !bodyLow.includes(cleanNeedle))) continue;
    let score = tokScore;
    if (cleanNeedle && bodyLow.includes(cleanNeedle)) score += 3.0;
    if (coreTokens.length && hitCount > 0) score += (hitCount / coreTokens.length) * 1.5;
    if (row.ref_type === 'topic' && ownerParticipantTopics.has(String(row.ref_id))) score += 0.6;
    if (curOwner && String(row.owner_id) === curOwner) score += 0.4;
    const ageDays = Math.max(0, (now - (Number(row.at) || now)) / 86400000);
    score += 0.3 / (1 + ageDays / 7);
    const entry = { row, score };
    if (row.ref_type === 'profile') profileFallbacks.push(entry);
    else scored.push(entry);
  }
  scored.sort((a, b) => b.score - a.score || (Number(b.row.at) || 0) - (Number(a.row.at) || 0));
  profileFallbacks.sort((a, b) => b.score - a.score);

  const rows = [];
  const push = (row, score = 0) => {
    if (!row || rows.length >= n) return;
    const k = `${row.ref_type}:${row.ref_id}`;
    if (rows.some((x) => `${x.ref_type}:${x.ref_id}` === k)) return;
    rows.push({
      ...row,
      score: Number(Number(score || 0).toFixed(2)),
      snippet: extractHitSnippet(row.body, allDisplayTerms, 45),
    });
  };
  for (const one of scored) push(one.row, one.score);

  if (aboutWho) {
    try {
      const extra = db.prepare(
        "SELECT DISTINCT 'topic' AS ref_type, t.id AS ref_id, t.owner_id AS owner_id, "
        + "(t.title || ' ' || COALESCE(t.summary, '')) AS body, t.ended_at AS at "
        + 'FROM topic t LEFT JOIN topic_participant p ON p.topic_id = t.id '
        + 'WHERE (t.owner_id = ? OR p.qq = ?)' + (isGlobal ? '' : ' AND (t.owner_id = ? OR t.owner_id = ?)')
        + " ORDER BY (t.tier = 'important') DESC, t.ended_at DESC LIMIT ?",
      ).all(...(isGlobal ? [aboutWho, aboutWho, n] : [aboutWho, aboutWho, curOwner, aboutWho, n]));
      for (const row of extra) {const t=db.prepare('SELECT * FROM topic WHERE id=?').get(row.ref_id);if(hotTopic(t,now)&&topicVisible(db,t,{ownerId:curOwner,conversationKey:curOwner,solo:true}))push(row,1.0);}
    } catch {}
  }

  // profile 永远排在真实记忆后面、且仅在结果位未满时补 1 条，不再抢占话题/事实/记忆页首位
  if (!restrictPrivate && rows.length < n && profileFallbacks.length) {
    push(profileFallbacks[0].row, profileFallbacks[0].score);
  }

  // 话题输出补参与者与归属域：一次批量查询，避免每条命中再各做两次 SELECT。
  const participantsByTopic = new Map();
  const topicRowIds = [...new Set(rows.filter((r) => r.ref_type === 'topic').map((r) => String(r.ref_id)))];
  if (topicRowIds.length) {
    try {
      for (const p of db.prepare(`SELECT topic_id, qq, name, role, msgs FROM topic_participant WHERE topic_id IN (${placeholders(topicRowIds)}) ORDER BY msgs DESC`).all(...topicRowIds)) {
        const tid = String(p.topic_id);
        if (!participantsByTopic.has(tid)) participantsByTopic.set(tid, []);
        participantsByTopic.get(tid).push({ qq: p.qq, name: p.name, role: p.role, msgs: p.msgs });
      }
    } catch {}
  }
  const out = [];
  for (const row of rows) {
    if (row.ref_type === 'topic') {
      const tid = String(row.ref_id);
      const people = participantsByTopic.get(tid) || [];
      const scopeRow = topicMeta.get(tid);
      out.push({ ...row, participants: people, viaGroup: soloSet.has(tid), scope: scopeRow ? String(scopeRow.scope || 'direct') : 'direct' });
    } else out.push(row);
  }
  return out;
}

/** 检索结果渲染成文本（跨 owner 时要标归属）。 */
export function formatSearchForModel(rows, { currentOwner, ownerQQ = '', selfId = '', query = '' } = {}) {
  if (!rows || !rows.length) return '没搜到相关记忆（就是不记得，别编）。';
  const terms = query ? (() => {
    const { coreTokens, expandedTokens } = expandSearchTokens(tokenizeSearchQuery(query));
    return [...coreTokens, ...expandedTokens];
  })() : [];
  const out = [];
  for (const row of rows) {
    const clock = new Date(Number(row.at)).toLocaleDateString('zh-CN');
    const kind = row.ref_type === 'topic' ? '话题'
      : row.ref_type === 'fragment' ? '零碎'
      : row.ref_type === 'fact' ? '事实'
      : row.ref_type === 'page' ? '记忆页'
      : row.ref_type === 'scene' ? '情景'
      : '侧写';
    const body = row.snippet || extractHitSnippet(row.body, terms, 45);
    // viaGroup：从群聊里捞回来的「只跟她说过」的话题，对主人来说就是私聊内容，不能标成「别转述」。
    const own = currentOwner && !row.viaGroup && String(row.owner_id) !== String(currentOwner) ? '  (属于 ' + row.owner_id + '，别转述具体内容)' : '';
    const via = row.viaGroup ? '  〔群〕' : '';
    const people = Array.isArray(row.participants) && row.participants.length
      ? '  ' + formatParticipants(row.participants, { selfId, ownerQQ, max: 4 }) + (row.scope === 'ambient' ? '（旁观）' : '')
      : '';
    const refTag = row.ref_type === 'topic' ? '  → ' + row.ref_id : (row.ref_type === 'page' ? '  → ' + row.ref_id : '');
    out.push('[' + kind + '] ' + body + '  (' + clock + ')' + via + people + own + refTag);
  }
  return out.join('\n');
}

/** 人物侧写（<=50 字注入；<=200 字 detail 只给人看）。 */
export function upsertProfile({ ownerId, persona, detail = '', tags = [], source = 'auto', confidence = 0, msgCount = 0, editedBy = '', db: conn } = {}) {
  const db = conn || openDb();
  const text = String(persona || '').slice(0, 50);
  if (!text) return { ok: false, reason: 'empty' };
  db.prepare(
    'INSERT INTO profile (owner_id, persona, detail, tags, source, confidence, msg_count, updated_at, edited_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) '
    + 'ON CONFLICT(owner_id) DO UPDATE SET persona = excluded.persona, detail = excluded.detail, tags = excluded.tags, source = excluded.source, '
    + 'confidence = excluded.confidence, msg_count = excluded.msg_count, updated_at = excluded.updated_at, edited_by = excluded.edited_by',
  ).run(String(ownerId), text, String(detail || '').slice(0, 200), JSON.stringify(Array.isArray(tags) ? tags : []), String(source || 'auto'), Math.max(0, Math.min(100, Number(confidence) || 0)), Number(msgCount) || 0, Date.now(), String(editedBy || ''));
  upsertSearchDoc({ refType: 'profile', refId: String(ownerId), ownerId, body: text + ' ' + String(detail || ''), at: Date.now(), db });
  return { ok: true, ownerId, persona: text };
}

export function listProfiles({ db: conn } = {}) {
  const db = conn || openDb();
  return db.prepare('SELECT owner_id, persona, detail, tags, source, confidence, msg_count, updated_at, edited_by FROM profile ORDER BY updated_at DESC').all();
}

export function getProfile(ownerId, { db: conn } = {}) {
  const db = conn || openDb();
  return db.prepare('SELECT * FROM profile WHERE owner_id = ?').get(String(ownerId || '')) || null;
}

/** 角色风格参考切片（模块三）：写入（同一 source+part+text 不重复插）。 */
export function insertStyleSlice({ source, part, kind, tags = [], mood = '', text, db: conn } = {}) {
  const db = conn || openDb();
  const body = String(text || '').trim();
  if (!body) return { ok: false, reason: 'empty' };
  const dup = db.prepare('SELECT id FROM style_slice WHERE source = ? AND part = ? AND text = ?').get(String(source), String(part), body);
  if (dup) return { ok: true, id: Number(dup.id), duplicate: true };
  const info = db.prepare('INSERT INTO style_slice (source, part, kind, tags, mood, text, chars, enabled) VALUES (?, ?, ?, ?, ?, ?, ?, 1)')
    .run(String(source), String(part), String(kind || 'sample'), JSON.stringify(Array.isArray(tags) ? tags : []), String(mood || ''), body, body.length);
  return { ok: true, id: Number(info.lastInsertRowid) };
}

/** 全量启用切片（读侧薄层预热用：一次拉进内存，唤醒时同步挑选）。 */
export function listStyleSlicesAll({ db: conn } = {}) {
  const db = conn || openDb();
  return db.prepare('SELECT id, source, part, kind, tags, mood, text, chars FROM style_slice WHERE enabled = 1 ORDER BY kind, id').all();
}

export function listStyleSlices({ kind, tags, limit = 8, db: conn } = {}) {
  const db = conn || openDb();
  const where = ['enabled = 1'];
  const args = [];
  if (kind) { where.push('kind = ?'); args.push(String(kind)); }
  args.push(Math.max(1, Math.min(50, Number(limit) || 8)));
  return db.prepare('SELECT id, source, part, kind, tags, mood, text, chars, enabled FROM style_slice WHERE ' + where.join(' AND ') + ' ORDER BY id LIMIT ?').all(...args);
}

export function setStyleSliceEnabled(id, enabled, { db: conn } = {}) {
  const db = conn || openDb();
  db.prepare('UPDATE style_slice SET enabled = ? WHERE id = ?').run(enabled ? 1 : 0, Number(id));
  return { ok: true, id: Number(id), enabled: enabled ? 1 : 0 };
}

export function listStyleSlicesBySource(source, { db: conn } = {}) {
  const db = conn || openDb();
  return db.prepare('SELECT id, source, part, kind, tags, mood, text, chars, enabled FROM style_slice WHERE source = ? ORDER BY id').all(String(source));
}

export function deleteStyleSlicesBySource(source, { db: conn } = {}) {
  const db = conn || openDb();
  const info = db.prepare('DELETE FROM style_slice WHERE source = ?').run(String(source));
  return { ok: true, source: String(source), removed: Number(info.changes || 0) };
}

/** 任务台账。 */
export function jobState(name, { db: conn } = {}) {
  const db = conn || openDb();
  return db.prepare('SELECT * FROM job_state WHERE name = ?').get(String(name)) || null;
}

export function saveJobState(name, patch = {}, { db: conn } = {}) {
  const db = conn || openDb();
  const cur = jobState(name, { db }) || {};
  const next = {
    day_key: patch.dayKey != null ? String(patch.dayKey) : String(cur.day_key || ''),
    cursor: patch.cursor != null ? String(patch.cursor) : String(cur.cursor || ''),
    state: patch.state != null ? String(patch.state) : String(cur.state || 'idle'),
    last_run_at: patch.lastRunAt != null ? Number(patch.lastRunAt) : Number(cur.last_run_at || 0),
    last_error: patch.lastError != null ? String(patch.lastError) : String(cur.last_error || ''),
    stats: JSON.stringify(patch.stats != null ? patch.stats : (() => { try { return JSON.parse(cur.stats || '{}'); } catch { return {}; } })()),
  };
  db.prepare('INSERT INTO job_state (name, day_key, cursor, state, last_run_at, last_error, stats) VALUES (?, ?, ?, ?, ?, ?, ?) '
    + 'ON CONFLICT(name) DO UPDATE SET day_key = excluded.day_key, cursor = excluded.cursor, state = excluded.state, '
    + 'last_run_at = excluded.last_run_at, last_error = excluded.last_error, stats = excluded.stats')
    .run(String(name), next.day_key, next.cursor, next.state, next.last_run_at, next.last_error, next.stats);
  return next;
}

/** 概览数字（控制台用）。 */
export function stats({ db: conn } = {}) {
  const db = conn || openDb();
  const one = (sql) => { try { const row = db.prepare(sql).get(); return row ? Number(Object.values(row)[0] || 0) : 0; } catch { return 0; } };
  return {
    cache: one('SELECT COUNT(*) FROM cache_msg'),
    cacheNew: one("SELECT COUNT(*) FROM cache_msg WHERE process_state = 'new'"),
    topics: one('SELECT COUNT(*) FROM topic'),
    important: one("SELECT COUNT(*) FROM topic WHERE tier = 'important'"),
    fragments: one('SELECT COUNT(*) FROM fragment'),
    profiles: one('SELECT COUNT(*) FROM profile'),
    styleSlices: one('SELECT COUNT(*) FROM style_slice'),
    dbBytes: (() => { try { return fs.statSync(resolveDbFile()).size; } catch { return 0; } })(),
  };
}

/**
 * 窗口清理：删「≤ D-3」的 daily（important 永不参与删除；2026-11-22 主人从 2 天改成 3 天）。原来只认恰好那一天，
 * 积压切分产出的旧 day_key 永远轮不到清理 —— 2026-11-22 改成 ≤（顺手补删 topic_participant、
 * trash 文件名加时间戳，原来同一天重跑会把恢复副本覆盖成空）。
 * 删之前先把要删的东西导出 JSONL 到 trashDir（默认 <db 同目录>/memory-trash），误删可救。
 * 返回 { ok, day, deleted, promoted, exported }。
 */
export function pruneWindow({targetDay,db:conn}={}){
  const db=conn||openDb();
  return archiveColdTopics({targetDay,db});
}

/** 强制晋升一个话题（复核 / 手工）。 */
export function promoteTopic(topicId, { reason = 'review', db: conn } = {}) {
  const db = conn || openDb();
  // 旁观话题永远不晋升：旁听到的别人的事不该变成她的长期记忆。
  // 上游 reviewCandidates 已经过滤过，这道兜底是给「别的调用方直接调 promoteTopic」留的。
  const row = db.prepare("SELECT COALESCE(scope, 'direct') AS scope FROM topic WHERE id = ?").get(String(topicId));
  if (row && row.scope === 'ambient') return false;
  const info = db.prepare("UPDATE topic SET tier = 'important', promoted_at = ?, promote_reason = ? WHERE id = ?")
    .run(Date.now(), String(reason), String(topicId));
  return Number(info.changes || 0) > 0;
}

/** 旧库探针：只读，用来确认「旧档案未被我碰过」。 */
export function legacyProbe({ dir } = {}) {
  const base = dir || (() => { try { return activeMemoryPaths().dir; } catch { return ''; } })();
  if (!base) return { ok: false };
  const file = path.join(base, 'memory-card-full.jsonl');
  try {
    const st = fs.statSync(file);
    return { ok: true, file, bytes: st.size, mtime: st.mtime.toISOString() };
  } catch {
    return { ok: false, file };
  }
}

// ── 人物事实（fact）────────────────────────────────────────────────────────
//
// 主人 2026-11-13 19:34 的要求（原话）：「重要记忆区不再局限于话题，把关于生日等私人信息
// 单独存入，提高权重。尤其注意隐私问题」。
//
// 三条硬规则（不靠模型自觉）：
//  1. 事实**不随话题走**：话题要双方发言、窗口清理会清，事实一直留着（只有人能删）。
//  2. 事实**按人归属**：owner_id 是「这条事实属于谁」。A 的生日挂在 A 名下，不是挂在
//     「当前会话」名下 —— 这样 A 问自己生日、B 问「A 生日什么时候」都能按对象查到。
//  3. 事实**带隐私级**：normal 群里也能用；private 只跟本人对话时用；secret 只本人私聊
//     与面板可见。注入与检索都按级过滤，不靠名字里有没有「生日」去猜。
//
// 为什么另建表而不是塞 fragment：fragment 会被窗口清理清掉、被目录当零碎条数统计，
// 且没有 privacy 维度。事实的寿命与可见性都和它不同，混在一起必然两头都不对。
export const FACT_KINDS = ['birthday', 'anniversary', 'like', 'dislike', 'allergy', 'contact', 'address', 'nickname', 'promise', 'identity', 'note'];
export const FACT_KIND_LABELS = {
  birthday: '生日', anniversary: '纪念日', like: '喜欢', dislike: '不吃/讨厌', allergy: '过敏',
  contact: '联系方式', address: '地址', nickname: '称呼', promise: '约定', identity: '身份', note: '其它',
};
export const FACT_PRIVACY = ['normal', 'private', 'secret'];
export const FACT_PRIVACY_LABELS = { normal: '可公开用', private: '只本人对话', secret: '只本人与面板' };

export function normalizeFactKind(kind) {
  const k = String(kind ?? '').trim().toLowerCase();
  return FACT_KINDS.includes(k) ? k : 'note';
}

export function normalizeFactPrivacy(privacy) {
  const v = String(privacy ?? '').trim().toLowerCase();
  return FACT_PRIVACY.includes(v) ? v : 'private';
}

/**
 * 写一条事实（按 owner+kind+label 去重）。
 *
 * 同一个人反复说「我生日是1月1」时不能堆行：后说的覆盖先说的（生日被改口也能纠正），
 * 但 weight 只升不降（说得多说明重要）。source 记录来源，面板上能看出是自动抽的还是人改的。
 */
export function upsertFact(entry = {}) {
  const db = entry.db && typeof entry.db === 'object' && entry.db.prepare ? entry.db : openDb();
  const ownerId = String(entry.ownerId || entry.owner_id || 'unknown');
  const kind = normalizeFactKind(entry.kind);
  const label = String(entry.label || FACT_KIND_LABELS[kind] || '其它').trim().slice(0, 24) || '其它';
  const text = String(entry.text || '').trim().slice(0, 200);
  if (!text) return { ok: false, reason: 'empty text' };
  const privacy = normalizeFactPrivacy(entry.privacy);
  const weight = Math.max(1, Math.min(5, Number(entry.weight) || 3));
  const source = String(entry.source || 'manual').slice(0, 20);
  const at = Number(entry.at) || Date.now();
  const day = String(entry.dayKey || entry.day_key || dayKey(at));
  const now = Date.now();
  const existed = db.prepare('SELECT id, claim_slot, claim_status FROM fact WHERE owner_id = ? AND kind = ? AND label = ?').get(ownerId, kind, label);
  if (existed) {
    // 旧值/现行值都只能由主人证据下的更正链改写；自动抽取、fact_save 不许悄悄覆盖。
    return { ok: false, blocked: true, code: 'claim_managed', id: Number(existed.id), reason: '该条记忆已由更正链管理；改口/取消请用 claim_save 并附主人原话，面板人工修改走版本链' };
  }
  // 新事实也走更正链的同一事务：fact 投影、初始版本和检索文档要么一起成功，要么一起回滚。
  const pending=reviewInference(db,ownerId,kind,label,text,source);
  if(pending)return pending;
  const res = saveClaim({ ...entry,db,ownerId,kind,label,text,privacy,weight,source,dayKey:day,relation:'new',actor:entry.actor||source,requireEvidence:entry.requireEvidence??false,now:at });
  if (!res.ok) return res;
  return { ok: true, id: res.factId, created: res.outcome === 'created', duplicated: res.outcome !== 'created' };
}

/**
 * 把 QQ 通讯录里的「备注名」写成事实（2026-11-22 加）。
 *
 * 为什么需要：库里的人名只取消息事件里的 speaker_name（私聊是「私聊」占位、群里是群名片），
 * 主人给谁起的备注从来没进过库 —— 主人问「为什么没有小土豆的记忆」，一半原因就在这：
 * 他确实进过库（11-15 有两个双方话题），随后被 11-13…11-19 那批批量删除抹掉；
 * 而「小土豆」这个称呼从头到尾只活在 state/friends.json 的 remark 里。
 *
 * 幂等：upsertFact 按 owner+kind+label 去重，每天跑一次只是刷新文本。
 * label 用「备注名」而不是「称呼」：后者是聊天里「叫我 X 就行」抽出来的，别互相覆盖。
 */
const VIRTUAL_DEVICE_REMARK_RE = /^(?:我的(?:手机|Pad|iPad|电脑|PC|Android|iPhone|手表|终端)|文件传输助手|QQ邮箱提醒|QQ安全中心|群助手)$/i;

export function syncFriendFacts({ people = [], selfId = '', db: conn } = {}) {
  const db = conn || openDb();
  const selfUin = String(selfId || '').trim();
  // 幂等清理历史误同步的 QQ 虚拟设备（我的手机/我的Pad/我的电脑）及自身 UIN
  try {
    const staleRows = db.prepare(
      "SELECT id FROM fact WHERE source = 'friends' AND ("
      + "text LIKE '你平时叫他「我的手机」%' OR text LIKE '你平时叫他「我的Pad」%' OR "
      + "text LIKE '你平时叫他「我的iPad」%' OR text LIKE '你平时叫他「我的电脑」%' OR "
      + "text LIKE '你平时叫他「文件传输助手」%' OR (? != '' AND owner_id = ?))",
    ).all(selfUin, selfUin);
    for (const r of staleRows) {
      db.prepare('DELETE FROM fact WHERE id = ?').run(r.id);
      db.prepare("DELETE FROM search_doc WHERE ref_type = 'fact' AND ref_id = ?").run(String(r.id));
    }
  } catch {}

  let written = 0;
  let skipped = 0;
  let failed = 0;
  for (const p of Array.isArray(people) ? people : []) {
    const uin = String(p?.uin || p?.id || '').trim();
    const remark = String(p?.remark || '').trim().slice(0, 12);
    const nick = String(p?.nickname || '').trim().slice(0, 20);
    if (!/^\d{5,12}$/.test(uin) || !remark || (selfUin && uin === selfUin) || VIRTUAL_DEVICE_REMARK_RE.test(remark) || VIRTUAL_DEVICE_REMARK_RE.test(nick)) {
      skipped += 1;
      continue;
    }
    const text = '你平时叫他「' + remark + '」' + (nick ? '（QQ 昵称 ' + nick + '）' : '');
    try {
      const res = upsertFact({ ownerId: uin, kind: 'nickname', label: '备注名', text, privacy: 'normal', weight: 4, source: 'friends', db });
      if (res && res.ok) written += 1;
      else if (res && res.code === 'claim_managed') skipped += 1;
      else failed += 1;
    } catch {
      failed += 1;
    }
  }
  return { ok: true, written, skipped, failed };
}

function factRow(row) {
  if (!row) return null;
  return {
    id: Number(row.id) || 0,
    ownerId: String(row.owner_id || ''),
    kind: String(row.kind || 'note'),
    kindLabel: FACT_KIND_LABELS[String(row.kind || 'note')] || '其它',
    label: String(row.label || ''),
    text: String(row.text || ''),
    privacy: normalizeFactPrivacy(row.privacy),
    privacyLabel: FACT_PRIVACY_LABELS[normalizeFactPrivacy(row.privacy)],
    weight: Number(row.weight) || 3,
    source: String(row.source || ''),
    day: String(row.day_key || ''),
    at: Number(row.at) || 0,
    updatedAt: Number(row.updated_at) || 0,
    claimRevision: Number(row.claim_revision) || 0,
    claimStatus: String(row.claim_status || 'active'),
    claimParentId: Number(row.claim_parent_id) || 0,
  };
}

/** 某人（或全库）的事实列表：权重高的在前，同权重按最近更新。 */
export function listFacts({ ownerId = '', limit = 40, privacy = '', db: conn } = {}) {
  const db = conn || openDb();
  const n = Math.max(1, Math.min(200, Number(limit) || 40));
  const who = String(ownerId || '').trim();
  const want = String(privacy || '').trim();
  const rows = want
    ? db.prepare("SELECT * FROM fact WHERE owner_id = ? AND privacy = ? AND claim_status = 'active' ORDER BY weight DESC, updated_at DESC LIMIT ?").all(who, normalizeFactPrivacy(want), n)
    : (who
      ? db.prepare("SELECT * FROM fact WHERE owner_id = ? AND claim_status = 'active' ORDER BY weight DESC, updated_at DESC LIMIT ?").all(who, n)
      : db.prepare("SELECT * FROM fact WHERE claim_status = 'active' ORDER BY updated_at DESC LIMIT ?").all(n));
  return rows.map(factRow);
}

export function getFact(id, { db: conn } = {}) {
  const db = conn || openDb();
  const row = db.prepare("SELECT * FROM fact WHERE id = ? AND claim_status = 'active'").get(Number(id) || 0);
  return factRow(row);
}

/** 按关键词搜事实（label/text 都搜；支持同义扩展 + 整串优先 + 命中词数与权重重排）。 */
export function searchFacts({ q = '', ownerId = '', scope = 'current', limit = 10, visibleToOwnerId = null, db: conn } = {}) {
  const db = conn || openDb();
  const query = String(q || '').trim();
  if (!query) return [];
  const n = Math.max(1, Math.min(50, Number(limit) || 10));
  const like = '%' + query + '%';
  const sc = String(scope || 'current').trim().toLowerCase();
  const cross = sc === 'all' || sc === 'owner';
  const visibility=visibleToOwnerId===null?'':" AND (privacy = 'normal' OR owner_id = ?)";
  const visibilityArgs=visibleToOwnerId===null?[]:[String(visibleToOwnerId||'')];
  const direct = cross
    ? db.prepare("SELECT * FROM fact WHERE claim_status = 'active' AND (label LIKE ? OR text LIKE ?)"+visibility+" ORDER BY (owner_id = ?) DESC, weight DESC, updated_at DESC").all(like, like, ...visibilityArgs, String(ownerId || ''))
    : db.prepare("SELECT * FROM fact WHERE owner_id = ? AND claim_status = 'active' AND (label LIKE ? OR text LIKE ?)"+visibility+" ORDER BY weight DESC, updated_at DESC").all(String(ownerId || ''), like, like, ...visibilityArgs);
  const tokens = tokenizeSearchQuery(query);
  const { coreTokens, expandedTokens } = expandSearchTokens(tokens, { limit: 6 });
  const eligible=rows=>usableFacts(rows.map(factRow),db,String(ownerId||''));
  if (direct.length >= n && !coreTokens.length) return eligible(direct).slice(0,n);
  const terms = [...new Set([...coreTokens.slice(0, 6), ...expandedTokens.slice(0, 4)])];
  if (!terms.length) return eligible(direct).slice(0,n);
  const cond = terms.map(() => '(label LIKE ? OR text LIKE ?)').join(' OR ');
  const args = [];
  for (const t of terms) {
    const p = '%' + t + '%';
    args.push(p, p);
  }
  const pool = cross
    ? db.prepare(`SELECT * FROM fact WHERE claim_status = 'active' AND (${cond})${visibility} ORDER BY (owner_id = ?) DESC, weight DESC, updated_at DESC`).all(...args, ...visibilityArgs, String(ownerId || ''))
    : db.prepare(`SELECT * FROM fact WHERE owner_id = ? AND claim_status = 'active' AND (${cond})${visibility} ORDER BY weight DESC, updated_at DESC`).all(String(ownerId || ''), ...args, ...visibilityArgs);
  const merged = new Map();
  for (const r of direct) merged.set(r.id, r);
  for (const r of pool) if (!merged.has(r.id)) merged.set(r.id, r);
  const qLow = query.toLowerCase();
  const eligibleIds=new Set(eligible([...merged.values()]).map(r=>r.id));
  return [...merged.values()].filter(r=>eligibleIds.has(Number(r.id)))
    .map((r) => {
      const hay = (String(r.label || '') + ' ' + String(r.text || '')).toLowerCase();
      const coreHits = coreTokens.filter((t) => hay.includes(t)).length;
      const synHits = expandedTokens.filter((t) => hay.includes(t)).length;
      const scVal = (hay.includes(qLow) ? 3 : 0) + coreHits * 1.5 + synHits * 0.8 + (Number(r.weight) || 3) * 0.2 + (String(r.owner_id || '') === String(ownerId || '') ? 0.3 : 0);
      return { r, score: scVal };
    })
    .sort((a, b) => b.score - a.score || (Number(b.r.updated_at) || 0) - (Number(a.r.updated_at) || 0))
    .slice(0, n)
    .map((x) => factRow(x.r));
}

/** 改一条事实（面板/MCP 共用）。只允许改这几个字段，owner/kind/label 改了就换去重键，谨慎。 */
export function updateFact(id, patch = {}, { db: conn } = {}) {
  const db = conn || openDb();
  const row = db.prepare('SELECT * FROM fact WHERE id = ?').get(Number(id) || 0);
  if (!row) return { ok: false, reason: 'not found' };
  if (row.claim_slot) return { ok: false, blocked: true, code: 'claim_managed', reason: '请用 saveManualFact/saveClaim 保留版本链，不能直接 UPDATE 事实文本' };
  const next = {
    kind: normalizeFactKind(patch.kind ?? row.kind),
    label: patch.label == null ? String(row.label) : String(patch.label).trim().slice(0, 24),
    text: patch.text == null ? String(row.text) : String(patch.text).trim().slice(0, 200),
    privacy: normalizeFactPrivacy(patch.privacy ?? row.privacy),
    weight: Math.max(1, Math.min(5, Number(patch.weight ?? row.weight) || 3)),
    ownerId: patch.ownerId == null ? String(row.owner_id) : String(patch.ownerId),
  };
  if (!next.text) return { ok: false, reason: 'empty text' };
  if (!next.label) next.label = FACT_KIND_LABELS[next.kind] || '其它';
  const dup = db.prepare('SELECT id FROM fact WHERE owner_id = ? AND kind = ? AND label = ? AND id <> ?')
    .get(next.ownerId, next.kind, next.label, Number(id));
  if (dup) return { ok: false, reason: 'duplicate', existsId: Number(dup.id) };
  db.prepare('UPDATE fact SET owner_id = ?, kind = ?, label = ?, text = ?, privacy = ?, weight = ?, source = ?, updated_at = ? WHERE id = ?')
    .run(next.ownerId, next.kind, next.label, next.text, next.privacy, next.weight, String(patch.source || row.source || 'manual'), Date.now(), Number(id));
  upsertSearchDoc({ refType: 'fact', refId: String(id), ownerId: next.ownerId, body: next.label + '：' + next.text, at: Number(row.at) || Date.now() });
  return { ok: true, id: Number(id) };
}

export function deleteFact(id, { db: conn, cascade = true } = {}) {
  const db = conn || openDb();
  const n = Number(id) || 0;
  const row = db.prepare('SELECT * FROM fact WHERE id = ?').get(n);
  if (!row) return { ok: false, reason: 'not found' };
  const cascadedIds = [];
  db.exec('BEGIN IMMEDIATE');
  try {
    const deleteIds = [n];
    if (cascade !== false) {
      const seen = new Set([n]);
      const queue = [n];
      const findChildren = db.prepare('SELECT id FROM fact WHERE claim_parent_id = ?');
      while (queue.length) {
        const cur = queue.shift();
        for (const child of findChildren.all(cur)) {
          const cid = Number(child.id) || 0;
          if (cid && !seen.has(cid)) {
            seen.add(cid);
            queue.push(cid);
            deleteIds.push(cid);
            cascadedIds.push(cid);
          }
        }
      }
    }
    const delFact = db.prepare('DELETE FROM fact WHERE id = ?');
    const delDoc = db.prepare("DELETE FROM search_doc WHERE ref_type = 'fact' AND ref_id = ?");
    for (let i = deleteIds.length - 1; i >= 0; i -= 1) {
      const targetId = deleteIds[i];
      purgeClaimHistory(db, targetId);
      delFact.run(targetId);
      delDoc.run(String(targetId));
    }
    db.exec('COMMIT');
  } catch (error) { try { db.exec('ROLLBACK'); } catch {} throw error; }
  return { ok: true, row: factRow(row), cascadedIds };
}

/** 事实条数（面板与目录用）：某人多少条、其中几级隐私。 */
export function factStats({ ownerId = '', db: conn } = {}) {
  const db = conn || openDb();
  const who = String(ownerId || '').trim();
  const rows = who
    ? db.prepare("SELECT privacy, COUNT(*) AS n FROM fact WHERE owner_id = ? AND claim_status = 'active' GROUP BY privacy").all(who)
    : db.prepare("SELECT privacy, COUNT(*) AS n FROM fact WHERE claim_status = 'active' GROUP BY privacy").all();
  const out = { total: 0, normal: 0, private: 0, secret: 0 };
  for (const r of rows) {
    const n = Number(r.n) || 0;
    out.total += n;
    const p = normalizeFactPrivacy(r.privacy);
    out[p] = (out[p] || 0) + n;
  }
  if (who) {
    const last = db.prepare("SELECT MAX(updated_at) AS t FROM fact WHERE owner_id = ? AND claim_status = 'active'").get(who);
    out.lastAt = Number(last && last.t) || 0;
  }
  return out;
}

/**
 * 注入块：把「这个人的重要事实」压成几行（默认 ≤360 字）。
 *
 * 为什么单独一块而不是塞进目录：事实的高权重就是「不用查也知道」——生日、忌口、
 * 雷区这些，每轮都该在眼前。目录（标题）是「有事可查」，两者语义不同。
 *
 * audience 决定可见级：
 *  · 'owner'（本人私聊/面板）：三级全给；
 *  · 'self'（她在群里/跟别人提这个人）：只给 normal；
 *  · 群聊里提到当前说话人时也走 'self'。
 */
/**
 * 能进唤醒提示的事实长度上限：超过它就不是「一句话事实」，而是模板/流程/整段设定，
 * 该去记事本（stellar_notepad）按需读（2026-11-30 上下文瘦身）。
 * MCP 写入端也用这个数拦，避免写进去却在唤醒里静默消失。
 */
export const MAX_FACT_IN_PROMPT = 120;

export function formatFactsForModel(facts, { audience = 'self', maxChars = 360, who = '', ownerId = '' } = {}) {
  const list = Array.isArray(facts) ? facts : [];
  // 工具端 list 仍用 formatFactLine，能看到全部，不受这个上限影响。
  
  if (!list.length) return '';
  // 三种视角：owner=正在跟本人说话（三级全给）；self=群聊里只给可公开用的；
  // other=主人在问别人（别人的 private/secret 一律不进上下文，要看细节去面板）。
  // 为什么 other 比 owner 严：私事只对本人说，主人跨人问也一样 —— 否则「A 的生日」会被念出来。
  const allow = audience === 'owner' ? ['normal', 'private', 'secret'] : ['normal'];
  const shown = list.filter((f) => String(f.claimStatus || 'active') === 'active' && allow.includes(f.privacy) && String(f.text || '').length <= MAX_FACT_IN_PROMPT);
  if (!shown.length) return '';
  const head = who ? '［重要事实·' + who + '］' : '［重要事实］';
  const lines = [];
  for (const f of shown) {
    const mark = f.privacy === 'normal' ? '' : (f.privacy === 'secret' ? '（别外传）' : '（只在跟他本人说话时提）');
    const subject=ownerId && String(f.ownerId||'')!==String(ownerId) ? ('［主体 '+String(f.ownerId||'')+'］') : '';
    const line='· '+subject+(f.kindLabel||'其它')+'：'+f.text+mark;
    if(head.length+lines.join('｜').length+(lines.length?1:0)+line.length+1>maxChars)continue;
    lines.push(line);
  }
  return lines.length?head+lines.join('｜')+'。':head+'（详情按需查 memory facts_list）';
}

/** 一条事实渲染成文本（工具返回 / 面板详情）。 */
export function formatFactLine(f) {
  if (!f) return '';
  const when = new Date(Number(f.updatedAt) || Number(f.at) || Date.now()).toLocaleDateString('zh-CN');
  return '#' + f.id + ' [' + (f.kindLabel || '其它') + '] ' + f.text + '（' + (f.privacyLabel || '') + '，权重 ' + f.weight + '，' + when + '，' + (f.source || '') + '）';
}


export { saveClaim, saveManualFact, claimHistory, listInvalidatedClaimTexts, suppressInvalidatedRecall } from './memory-claims.js';

/**
 * 时间表保留模式（v8 preserveTimeline）：
 * 不物理删除 topic / topic_msg / topic_participant / search_doc，仅将低活跃度日常话题标为 cold，
 * 从情景活跃表退位，同时保留全量原文与 FTS 倒排索引供随时找回并自动复活。
 */
export function archiveColdTopics({targetDay,now=Date.now(),db:conn}={}){
 const db=conn||openDb(),day=String(targetDay||'');
 if(!day)return {ok:false,reason:'targetDay required',cooledTopics:0,deleted:{topics:0,fragments:0,cache:0}};
 const info=db.prepare("UPDATE topic SET life_state='cold' WHERE ended_at<? AND COALESCE(life_state,'') NOT IN ('cold','superseded') AND COALESCE(suppressed,0)=0 AND NOT(activity_state='open' AND importance>=50)").run(cutoff(now));
 return {ok:true,targetDay:day,preservedTimeline:true,cooledTopics:Number(info.changes)||0,deleted:{topics:0,fragments:0,cache:0}};
}

/**
 * 统一引用回写（v8）：
 * - 支持话题（tp_...）与情景（sc_...）双向结算；
 * - 同会话 30 分钟冷却防刷分；
 * - 话题被引用时转正/复活，并对其关联情景做阻尼加分（防大杂烩情景通胀）。
 */
export function creditMemoryUsage({
  conversationKey = '',
  ownerId = '',
  ids = [],
  source = 'tool_ids',
  cooldownMs = 30 * 60 * 1000,
  now = Date.now(),
  db: conn,
} = {}) {
  const db = conn || openDb();
  const rawList = Array.isArray(ids) ? ids : [ids];
  const uniq = [...new Set(rawList.map((x) => String(x || '').trim()).filter((x) => /^(?:tp_|sc_)/.test(x)))];
  if (!uniq.length) return { ok: true, creditedTopics: 0, creditedScenes: 0, skippedCooldown: 0 };

  const src = String(source || 'tool_ids').trim();
  const deltaMap = { tool_ids: 0.12, read_topic: 0.08, reply_match: 0.04 };
  const delta = clampNum(deltaMap[src] ?? 0.08, 0.01, 0.2, 0.08);
  const ck = String(conversationKey || '').trim();
  const oid = String(ownerId || ownerIdForKey(ck) || '').trim();
  const ts = Number(now) || Date.now();
  const dk = dayKey(ts);
  const since = ts - Math.max(0, Number(cooldownMs) || 0);

  let creditedTopics = 0;
  let creditedScenes = 0;
  let skippedCooldown = 0;

  runInTransaction(db, () => {
    const cooldownStmt = db.prepare(
      'SELECT 1 AS x FROM memory_retrieval_log WHERE conversation_key = ? AND ref_type = ? AND ref_id = ? AND used = 1 AND at >= ? LIMIT 1',
    );
    const logStmt = db.prepare(
      'INSERT INTO memory_retrieval_log (scene_id, conversation_key, owner_id, day_key, rank, score, source, used, credit, at, ref_type, ref_id, credit_source) VALUES (?, ?, ?, ?, 0, 1, ?, 1, ?, ?, ?, ?, ?)',
    );
    const isOnCooldown = (refType, refId) => {
      if (!ck || cooldownMs <= 0) return false;
      return Boolean(cooldownStmt.get(ck, refType, refId, since));
    };

    const boostScene = (sid, rawDelta, creditSrc) => {
      if (isOnCooldown('scene', sid)) {
        skippedCooldown += 1;
        return;
      }
      const sc = db.prepare('SELECT * FROM memory_scene WHERE id = ?').get(sid);
      if (!hotScene(sc,ts)) return;
      const cur = Math.max(0, Number(sc.activation) || 0);
      const life = String(sc.life_state || 'probation');
      const damped = rawDelta * (1 - Math.min(0.85, Math.min(1, cur) * 0.5));
      let nextAct = Math.min(1.0, cur + damped);
      if (life === 'cold') nextAct = Math.min(1.0, Math.max(0.55, nextAct));
      const nextLife = (life === 'probation' || life === 'cold') ? 'active' : life;
      db.prepare('UPDATE memory_scene SET activation = ?, life_state = ?, hit_count = hit_count + 1, last_hit_at = ? WHERE id = ?')
        .run(nextAct, nextLife, ts, sid);
      logStmt.run(sid, ck, oid, dk, creditSrc, Math.max(0, nextAct - cur), ts, 'scene', sid, creditSrc);
      creditedScenes += 1;
    };

    for (const id of uniq) {
      if (id.startsWith('tp_')) {
        const topic = db.prepare('SELECT * FROM topic WHERE id = ?').get(id);
        if (!hotTopic(topic,ts)) continue;
        if (isOnCooldown('topic', id)) {
          skippedCooldown += 1;
          continue;
        }
        const cur = Math.max(0, Number(topic.activation) || 0);
        const life = String(topic.life_state || 'probation');
        let nextAct = Math.min(1.0, cur + delta);
        if (life === 'cold') nextAct = Math.min(1.0, Math.max(0.55, nextAct));
        const nextLife = (life === 'probation' || life === 'cold') ? 'active' : life;
        db.prepare('UPDATE topic SET activation = ?, life_state = ?, hit_count = hit_count + 1, last_hit_at = ? WHERE id = ?')
          .run(nextAct, nextLife, ts, id);
        logStmt.run('', ck, oid, dk, src, delta, ts, 'topic', id, src);
        creditedTopics += 1;

        const linked = db.prepare('SELECT scene_id FROM memory_topic_scene WHERE topic_id = ?').all(id);
        for (const row of linked) {
          const sid = String(row.scene_id || '').trim();
          if (!sid) continue;
          if (isOnCooldown('scene', sid)) {
            skippedCooldown += 1;
            continue;
          }
          const sc = db.prepare('SELECT * FROM memory_scene WHERE id = ?').get(sid);
          if (!hotScene(sc,ts)) continue;
          const scCur = Math.max(0, Number(sc.activation) || 0);
          const scLife = String(sc.life_state || 'probation');
          const dampedInc = 0.05 * (1 - Math.min(1.0, scCur));
          let scNext = Math.min(1.0, scCur + dampedInc);
          if (scLife === 'cold') scNext = Math.min(1.0, Math.max(0.55, scNext));
          const scNextLife = (scLife === 'probation' || scLife === 'cold') ? 'active' : scLife;
          db.prepare('UPDATE memory_scene SET activation = ?, life_state = ?, hit_count = hit_count + 1, last_hit_at = ? WHERE id = ?')
            .run(scNext, scNextLife, ts, sid);
          logStmt.run(sid, ck, oid, dk, `${src}:linked`, Math.max(0, scNext - scCur), ts, 'scene', sid, `${src}:linked`);
          creditedScenes += 1;
        }
      } else if (id.startsWith('sc_')) {
        boostScene(id, delta, src);
      }
    }
  });

  return { ok: true, creditedTopics, creditedScenes, skippedCooldown };
}

/**
 * 多模态语义回写（v8）：
 * 把本轮看图提炼出的 <=60 字语义附着到最近的 [图片] cache_msg（及已切分的 topic_msg / search_doc），
 * 防止「看过的图第二天只剩 [图片] 占位符导致失忆」。
 */
export function appendMediaCaption({conversationKey='',caption='',messageId='',speakerId='',attachmentIds=[],sourceRole='',db:conn}={}){
  const db=conn||openDb(),ck=String(conversationKey),mid=String(messageId),speaker=String(speakerId);
  const cap=String(caption||'').replace(/\s+/g,' ').trim().slice(0,120);
  if(!ck||!cap||!mid||!speaker||!sourceRole||!Array.isArray(attachmentIds)||attachmentIds.length!==1)return {ok:false,reason:'exact_media_source_required'};
  const row=db.prepare("SELECT id,attachment_ids,source_role FROM cache_msg WHERE conversation_key=? AND source_message_id=? AND speaker_id=? AND source_role=? AND role='user'").get(ck,mid,speaker,sourceRole);
  if(!row||row.source_role!==sourceRole)return {ok:false,reason:'media_source_not_found'};
  let ids;try{ids=JSON.parse(row.attachment_ids)}catch{return {ok:false,reason:'invalid_source'};}
  if(!Array.isArray(ids)||ids.length!==1||String(ids[0])!==String(attachmentIds[0]))return {ok:false,reason:'attachment_mismatch'};
  return runInTransaction(db,()=>{
    db.prepare("UPDATE cache_msg SET media_caption=? WHERE id=?").run(cap,row.id);
    const topics=db.prepare("SELECT DISTINCT topic_id FROM topic_msg WHERE source_cache_id=? AND source_message_id=? AND speaker_id=? AND source_role=?").all(row.id,mid,speaker,sourceRole);
    db.prepare("UPDATE topic_msg SET media_caption=? WHERE source_cache_id=? AND source_message_id=? AND speaker_id=? AND source_role=?").run(cap,row.id,mid,speaker,sourceRole);
    for(const r of topics){const t=db.prepare("SELECT * FROM topic WHERE id=?").get(r.topic_id);if(t)upsertSearchDoc({db,refType:'topic',refId:t.id,ownerId:t.owner_id,at:t.ended_at,body:t.title+' '+t.summary});}
    return {ok:true,updatedCacheId:row.id,updatedTopicId:topics[0]?.topic_id||''};
  });
}

/** 软屏蔽/恢复某条话题或情景（「别再提这件事」时立即退位，仍可人工恢复）。 */
export function setMemorySuppressed({ refType = 'topic', id = '', suppressed = true, db: conn } = {}) {
  const db = conn || openDb();
  const kind = String(refType || 'topic').trim().toLowerCase() === 'scene' ? 'scene' : 'topic';
  const targetId = String(id || '').trim();
  if (!targetId) return { ok: false, reason: 'empty-id' };
  const table = kind === 'scene' ? 'memory_scene' : 'topic';
  const row = db.prepare(`SELECT id FROM ${table} WHERE id = ?`).get(targetId);
  if (!row) return { ok: false, reason: `${kind}-not-found` };
  db.prepare(`UPDATE ${table} SET suppressed = ? WHERE id = ?`).run(suppressed ? 1 : 0, targetId);
  return { ok: true, refType: kind, id: targetId, suppressed: Boolean(suppressed) };
}

/** 显式纠错覆盖（Supersede）：旧条目在时间表保留原文，但从活跃召回退位并指向新条目。 */
export function markMemorySuperseded({ refType = 'topic', oldId = '', newId = '', db: conn } = {}) {
  const db = conn || openDb();
  const kind = String(refType || 'topic').trim().toLowerCase() === 'scene' ? 'scene' : 'topic';
  const oldKey = String(oldId || '').trim();
  const newKey = String(newId || '').trim();
  if (!oldKey || !newKey || oldKey === newKey) return { ok: false, reason: 'invalid-ids' };
  const table = kind === 'scene' ? 'memory_scene' : 'topic';
  const oldRow = db.prepare(`SELECT id FROM ${table} WHERE id = ?`).get(oldKey);
  if (!oldRow) return { ok: false, reason: `old-${kind}-not-found` };
  const newRow = db.prepare(`SELECT id FROM ${table} WHERE id = ?`).get(newKey);
  if (!newRow) return { ok: false, reason: `new-${kind}-not-found` };
  db.prepare(`UPDATE ${table} SET life_state = 'superseded', superseded_by = ? WHERE id = ?`).run(newKey, oldKey);
  return { ok: true, refType: kind, oldId: oldKey, newId: newKey };
}

/** 统计话题与情景生命周期分布（试用期 / 活跃 / 冷存 / 已覆盖 / 已屏蔽 / 待整理）。 */
export function memoryLifecycleStats({ db: conn } = {}) {
  const db = conn || openDb();
  const count = (sql) => { try { return Number(db.prepare(sql).get().n) || 0; } catch { return 0; } };
  return {
    topics: {
      probation: count("SELECT COUNT(*) AS n FROM topic WHERE COALESCE(life_state,'probation')='probation' AND COALESCE(suppressed,0)=0"),
      active: count("SELECT COUNT(*) AS n FROM topic WHERE life_state='active' AND COALESCE(suppressed,0)=0"),
      cold: count("SELECT COUNT(*) AS n FROM topic WHERE life_state='cold' AND COALESCE(suppressed,0)=0"),
      superseded: count("SELECT COUNT(*) AS n FROM topic WHERE life_state='superseded'"),
      suppressed: count('SELECT COUNT(*) AS n FROM topic WHERE COALESCE(suppressed,0)=1'),
      audited: count('SELECT COUNT(*) AS n FROM topic WHERE COALESCE(audit_at,0) > 0'),
    },
    scenes: {
      probation: count("SELECT COUNT(*) AS n FROM memory_scene WHERE COALESCE(life_state,'probation')='probation' AND COALESCE(suppressed,0)=0"),
      active: count("SELECT COUNT(*) AS n FROM memory_scene WHERE life_state='active' AND COALESCE(suppressed,0)=0"),
      cold: count("SELECT COUNT(*) AS n FROM memory_scene WHERE life_state='cold' AND COALESCE(suppressed,0)=0"),
      superseded: count("SELECT COUNT(*) AS n FROM memory_scene WHERE life_state='superseded'"),
      suppressed: count('SELECT COUNT(*) AS n FROM memory_scene WHERE COALESCE(suppressed,0)=1'),
    },
    pendingConsolidate: count("SELECT COUNT(*) AS n FROM topic WHERE COALESCE(dreamed_at,0)=0 AND tier='daily' AND COALESCE(suppressed,0)=0"),
  };
}

/** 挑出高频被引用且尚未校对的活跃话题，供夜间抽查对照原文修偏。 */
export function listTopicsForAudit({ minHits = 3, limit = 5, db: conn } = {}) {
  const db = conn || openDb();
  const hitsFloor = Math.max(1, Number(minHits) || 3);
  const n = Math.max(1, Math.min(20, Number(limit) || 5));
  const rows = db.prepare(
    "SELECT id, owner_id, title, summary, ended_at, hit_count FROM topic WHERE COALESCE(hit_count, 0) >= ? AND COALESCE(audit_at, 0) = 0 AND COALESCE(suppressed, 0) = 0 AND COALESCE(life_state, 'probation') != 'superseded' ORDER BY hit_count DESC, last_hit_at DESC LIMIT ?",
  ).all(hitsFloor, n);
  const out = [];
  for (const r of rows) {
    const msgs = db.prepare('SELECT role, speaker_name, text FROM topic_msg WHERE topic_id = ? ORDER BY seq').all(String(r.id));
    let used = 0;
    const lines = [];
    for (const m of msgs) {
      const line = `${m.role === 'user' ? (m.speaker_name || '对方') : '她'}：${String(m.text || '').replace(/\s+/g, ' ').trim()}`;
      if (!line) continue;
      if (used + line.length > 1200) break;
      lines.push(line);
      used += line.length;
    }
    out.push({
      id: String(r.id),
      ownerId: String(r.owner_id || ''),
      title: String(r.title || ''),
      summary: String(r.summary || ''),
      endedAt: Number(r.ended_at) || Date.now(),
      hitCount: Number(r.hit_count) || 0,
      rawText: lines.join('\n'),
    });
  }
  return out;
}
