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
import { DatabaseSync } from 'node:sqlite';
import { activeMemoryPaths } from './character-persona.js';

export const SCHEMA_VERSION = 8;
export const DB_FILE_NAME = 'memory.db';

const SCHEMA_FILE = new URL('./memory-db-schema.sql', import.meta.url);
const connections = new Map();

/** 库文件路径：优先跟随当前角色目录，取不到再退回全局 memory 目录。 */
export function resolveDbFile({ dir } = {}) {
  let base = dir || '';
  if (!base) {
    try { base = activeMemoryPaths().dir; } catch { base = ''; }
  }
  if (!base) {
    const home = process.env.DSH_HOME || path.join(process.env.USERPROFILE || '', '.dsh');
    base = path.join(home, 'stellar', 'characters', 'deepseek', 'memory');
  }
  return path.join(base, DB_FILE_NAME);
}

/** 打开（或复用）连接；schema 在打开时补齐（全部 IF NOT EXISTS）。 */
export function openDb({ file } = {}) {
  const dbFile = file || resolveDbFile();
  const hit = connections.get(dbFile);
  if (hit) return hit;
  fs.mkdirSync(path.dirname(dbFile), { recursive: true });
  const ddl = fs.readFileSync(SCHEMA_FILE, 'utf8');
  const db = new DatabaseSync(dbFile);
  db.exec('PRAGMA journal_mode=WAL');
  db.exec('PRAGMA synchronous=NORMAL');
  db.exec('PRAGMA busy_timeout=3000');
  db.exec('PRAGMA cache_size=-8000');
  db.exec('PRAGMA wal_autocheckpoint=1000');
  db.exec('PRAGMA foreign_keys=ON');
  db.exec(ddl);
  // 老库补列：CREATE TABLE IF NOT EXISTS 不会给已存在的表加列，schema 里加列必须在这里
  // 显式 ALTER 一次（sqlite 的 ADD COLUMN 不能带非常量默认值，所以默认值给字面量）。
  migrateColumns(db);
  ensureRegions(db);
  try {
    db.prepare('INSERT INTO meta(k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v').run('schema_version', String(SCHEMA_VERSION));
    db.prepare('INSERT OR IGNORE INTO meta(k, v) VALUES (?, ?)').run('engine', 'memorydb-v1');
  } catch {}
  connections.set(dbFile, db);
  return db;
}

/**
 * 单连接写事务：已在事务里就直接加入（由最外层负责提交/回滚），
 * 否则开一个 IMMEDIATE 事务。node:sqlite 的 isTransaction 保证嵌套调用不会重复 BEGIN。
 */
function runInTransaction(conn, fn) {
  if (conn.isTransaction) return fn();
  conn.exec('BEGIN IMMEDIATE');
  try {
    const out = fn();
    conn.exec('COMMIT');
    return out;
  } catch (error) {
    try { conn.exec('ROLLBACK'); } catch {}
    throw error;
  }
}

/** 给老库补上后来新增的列（幂等）。 */
function migrateColumns(db) {
  const want = [
    ['topic', 'scope', "TEXT NOT NULL DEFAULT 'direct'"],
    ['topic', 'region_id', "TEXT NOT NULL DEFAULT ''"],
    ['topic', 'subject_id', "TEXT NOT NULL DEFAULT ''"],
    ['topic', 'title_source', "TEXT NOT NULL DEFAULT 'auto'"],
    ['topic', 'dreamed_at', 'INTEGER NOT NULL DEFAULT 0'],
    ['zone_note', 'region_id', "TEXT NOT NULL DEFAULT ''"],
    ['zone_note', 'subject_id', "TEXT NOT NULL DEFAULT ''"],
    ['fragment', 'region_id', "TEXT NOT NULL DEFAULT ''"],
    ['fragment', 'subject_id', "TEXT NOT NULL DEFAULT ''"],
    ['fragment', 'status', "TEXT NOT NULL DEFAULT 'inbox'"],
    ['fragment', 'routed_to', "TEXT NOT NULL DEFAULT ''"],
    ['fragment', 'resolved_at', 'INTEGER NOT NULL DEFAULT 0'],
    ['fact', 'subject_id', "TEXT NOT NULL DEFAULT ''"],
    ['profile', 'subject_id', "TEXT NOT NULL DEFAULT ''"],
    // v8（Memory v2）
    ['topic', 'activation', 'REAL NOT NULL DEFAULT 0.70'],
    ['topic', 'life_state', "TEXT NOT NULL DEFAULT 'probation'"],
    ['topic', 'superseded_by', "TEXT NOT NULL DEFAULT ''"],
    ['topic', 'suppressed', 'INTEGER NOT NULL DEFAULT 0'],
    ['topic', 'hit_count', 'INTEGER NOT NULL DEFAULT 0'],
    ['topic', 'last_hit_at', 'INTEGER NOT NULL DEFAULT 0'],
    ['topic', 'audit_at', 'INTEGER NOT NULL DEFAULT 0'],
    ['memory_scene', 'life_state', "TEXT NOT NULL DEFAULT 'probation'"],
    ['memory_scene', 'superseded_by', "TEXT NOT NULL DEFAULT ''"],
    ['memory_scene', 'suppressed', 'INTEGER NOT NULL DEFAULT 0'],
    ['memory_retrieval_log', 'ref_type', "TEXT NOT NULL DEFAULT 'scene'"],
    ['memory_retrieval_log', 'ref_id', "TEXT NOT NULL DEFAULT ''"],
    ['memory_retrieval_log', 'credit_source', "TEXT NOT NULL DEFAULT ''"],
  ];
  for (const [table, column, type] of want) {
    try {
      const cols = db.prepare('PRAGMA table_info(' + table + ')').all();
      if (cols.some((c) => String(c.name) === column)) continue;
      db.exec('ALTER TABLE ' + table + ' ADD COLUMN ' + column + ' ' + type);
    } catch {}
  }
  // v8 新增索引必须在补列完成后再建，避免老库 ddl 阶段因列尚不存在而失败
  try { db.exec('CREATE INDEX IF NOT EXISTS idx_topic_life ON topic(owner_id, life_state, activation DESC)'); } catch {}
  try { db.exec('CREATE INDEX IF NOT EXISTS idx_rlog_ref ON memory_retrieval_log(conversation_key, ref_type, ref_id, at DESC)'); } catch {}
  // v8 一次性回填 search_bigram_fts（老库已有 search_doc 需 rebuild 才能被倒排索引命中）
  try {
    const done = db.prepare("SELECT v FROM meta WHERE k = 'bigram_fts_backfilled'").get();
    if (!done || String(done.v) !== '1') {
      db.exec("INSERT INTO search_bigram_fts(search_bigram_fts) VALUES('rebuild')");
      db.prepare("INSERT INTO meta (k, v) VALUES ('bigram_fts_backfilled', '1') ON CONFLICT(k) DO UPDATE SET v = excluded.v").run();
    }
  } catch {}
}

export function closeDb({ file } = {}) {
  const dbFile = file || resolveDbFile();
  const db = connections.get(dbFile);
  if (!db) return false;
  try { db.exec('PRAGMA wal_checkpoint(PASSIVE)'); } catch {}
  try { db.close(); } catch {}
  connections.delete(dbFile);
  return true;
}

/** 本地日 key（YYYY-MM-DD）。切分与窗口清理（D-3）都按它算，不用 UTC。 */
export function dayKey(at = Date.now()) {
  const d = new Date(Number(at) || Date.now());
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}

/** 会话 key → owner 软标签：私聊=对方 QQ，群=group:<群号>。 */
export function ownerIdForKey(conversationKey) {
  const k = String(conversationKey || '');
  if (k.startsWith('private:')) return k.slice(8);
  if (k.startsWith('group:')) return k;
  if (k.startsWith('owner:')) return k;
  return k || 'unknown';
}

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
/** 两字切分（FTS trigram 对 2 字中文返回空，用它做 LIKE 兜底）。 */
export function bigramsOf(text) {
  const clean = String(text || '').replace(/[\r\n\t]+/g, ' ').trim();
  const out = [];
  for (let i = 0; i < clean.length - 1; i += 1) {
    const pair = clean.slice(i, i + 2);
    if (pair.trim().length < 2) continue;
    out.push(pair);
  }
  return (' ' + out.join(' ') + ' ').trim();
}

function nowMs(at) { return Number.isFinite(Number(at)) ? Number(at) : Date.now(); }

const INSERT_CACHE = 'INSERT INTO cache_msg (conversation_key, owner_id, speaker_id, speaker_name, role, kind, text, quote_id, at, day_key, process_state, keep) '
  + "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'new', ?)";

/** 入站消息落缓冲（不判价值、不过滤 —— 过滤是旧 inbox 的语义，不是新 Cache 的）。 */
export function append(entry = {}) {
  const db = openDb(entry.db ? { file: entry.db } : {});
  const at = nowMs(entry.at);
  const conversationKey = String(entry.conversationKey || '');
  const info = db.prepare(INSERT_CACHE).run(
    conversationKey,
    String(entry.ownerId || ownerIdForKey(conversationKey)),
    String(entry.speakerId || ''),
    String(entry.speakerName || ''),
    String(entry.role || 'user'),
    String(entry.kind || 'text'),
    String(entry.text || ''),
    entry.quoteId == null ? null : Number(entry.quoteId),
    at,
    String(entry.dayKey || dayKey(at)),
    entry.keep ? 1 : 0,
  );
  return { id: Number(info.lastInsertRowid), at };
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
    "SELECT id, conversation_key AS ck, owner_id AS oid, speaker_id, speaker_name, role, kind, text, at, day_key "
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
    const stmt = db.prepare('INSERT INTO topic_msg (topic_id, seq, role, speaker_id, speaker_name, text, at) VALUES (?, ?, ?, ?, ?, ?, ?)');
    rows.forEach((row, index) => {
      stmt.run(id, index + 1, String(row.role || 'user'), String(row.speaker_id || ''), String(row.speaker_name || ''), String(row.text || ''), Number(row.at) || now);
    });
    // 参与者索引（按人查话题的入口）：谁在这个话题里说过话、说了几条、叫什么。
    const pstmt = db.prepare('INSERT INTO topic_participant (topic_id, qq, name, role, msgs) VALUES (?, ?, ?, ?, ?) ON CONFLICT(topic_id, qq) DO UPDATE SET msgs = msgs + excluded.msgs, name = CASE WHEN excluded.name != \'\' THEN excluded.name ELSE topic_participant.name END');
    for (const who of participantsOf(rows)) pstmt.run(id, who.qq, who.name, who.role, who.msgs);
    db.prepare("UPDATE cache_msg SET process_state = 'split', keep = ? WHERE id IN (" + rows.map(() => '?').join(',') + ')')
      .run(tier === 'important' ? 1 : 0, ...rows.map((r) => r.id));
    db.exec('COMMIT');
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch {}
    throw error;
  }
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
  return { ok: true, id, tier, scope: effectiveScope };
}

/** 检索文档 upsert（同一 ref 只留一条，靠 (ref_type, ref_id) 删旧插新）。 */
export function upsertSearchDoc({ refType, refId, ownerId, body, at, db: conn } = {}) {
  const db = conn || openDb();
  const text = String(body || '').slice(0, 4000);
  runInTransaction(db, () => {
    db.prepare("DELETE FROM search_doc WHERE ref_type = ? AND ref_id = ?").run(String(refType), String(refId));
    db.prepare('INSERT INTO search_doc (ref_type, ref_id, owner_id, body, bigrams, at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(String(refType), String(refId), String(ownerId || 'unknown'), text, bigramsOf(text), Number(at) || Date.now());
  });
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
    "SELECT id, conversation_key AS ck, owner_id AS oid, speaker_id, speaker_name, role, kind, text, at, day_key "
    + "FROM cache_msg WHERE process_state = 'held' ORDER BY conversation_key, at LIMIT ?",
  ).all(Number(limit) || 200);
}


/** 读一个话题（summary + 正文；传入 query 且话题较长时按命中句前后截取窗口，兼顾精度与省 token）。 */
export function readTopic(topicId, { full = false, maxChars = 2000, query = '', ownerId = '', db: conn } = {}) {
  const db = conn || openDb();
  const head = db.prepare('SELECT * FROM topic WHERE id = ?').get(String(topicId));
  if (!head) return null;
  if (ownerId && String(head.owner_id || '') !== String(ownerId)) return null;
  const rows = db.prepare('SELECT seq, role, speaker_id, speaker_name, text, at FROM topic_msg WHERE topic_id = ? ORDER BY seq').all(String(topicId));
  const cap = Number(maxChars) || 2000;
  const wantAll = full === true || rows.length <= 20;
  const qStr = String(query || '').trim();
  if (!wantAll && qStr && rows.length > 10) {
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
        const kept = [];
        let sent = 0;
        for (let i = start; i < end; i += 1) {
          const len = String(rows[i].text || '').length;
          if (kept.length > 0 && sent + len > cap) break;
          kept.push(rows[i]);
          sent += len;
        }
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
  for (const row of rows) {
    const len = String(row.text || '').length;
    if (!wantAll && sent + len > cap) break;
    kept.push(row);
    sent += len;
  }
  return { topic: head, rows: kept, total: rows.length, truncated: kept.length < rows.length, participants: listTopicParticipants(topicId, { db }) };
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
  for (const row of data.rows) {
    const clock = new Date(Number(row.at)).toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit' });
    // 群里同名很常见：名字后面带 QQ，且她自己标成「她」。名字本身可能是空（私聊）。
    const who = row.role === 'self'
      ? '她(你)'
      : ((row.speaker_name && row.speaker_name !== '私聊' ? row.speaker_name : 'QQ' + String(row.speaker_id || '')) + (row.speaker_id ? '(' + row.speaker_id + ')' : ''));
    const text = String(row.text || '');
    if (used + text.length > Number(maxChars)) { lines.push('…（后面还有 ' + (data.total - data.rows.indexOf(row)) + ' 条没显示，需要就说「继续」）'); break; }
    lines.push(clock + ' ' + who + ': ' + text);
    used += text.length;
  }
  if (!data.rows.length) lines.push('（这个话题没有正文）');
  if (data.truncated && data.total > data.rows.length) lines.push('（共 ' + data.total + ' 条，这里给了 ' + data.rows.length + ' 条）');
  return lines.join('\n');
}

/**
 * 「其实只跟主人说话」的群话题（2026-11-22 主人要求）。
 *
 * 群聊里一段话题如果人类参与者只有主人一个，内容等价于私聊，但 owner_id 仍写成 group:<群号>。
 * 私聊按 ownerId 查目录/检索时这类话题永远不出现 —— 实测「塔斯汀套餐」只挂在
 * group:8888000101 名下，主人私聊的 31 条目录里没有它，他问「我昨天吃的啥」她检索不到。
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

const SEARCH_FILLER_RE = /(?:你还记不记得|还记不记得|记不记得|你还记得|前几天|什么时候|聊了什么|说了什么|干了什么|住哪个|住哪家|在哪里|怎么了|为什么|查一下|请问|帮我|看看|记得|上次|以前|之前|昨天|提过|是什么|叫什么|哪家|哪个|哪里|在哪|几号|的话|地方)/g;
const SEARCH_STOP_TERMS = new Set([
  '今天', '昨天', '明天', '现在', '刚才', '一下', '这个', '那个', '这些', '那些',
  '什么', '怎么', '怎样', '可以', '不能', '我要', '我想', '我们', '你们', '他们', '主人',
  '自己', '这里', '那里', '没有', '已经', '一个', '一次', '上次', '之前', '以后', '后来',
  '时候', '就是', '不是', '还是', '真的', '好像', '知道', '告诉', '如果', '然后',
  '早安', '午安', '晚安', '你好', '在吗', '哈喽', '谢谢',
]);
const PURE_GREETING_QUERY_RE = /^(?:在吗|在不在|你好|哈喽|嗨|早|早安|午安|晚安|收到|好的|好哒|行|嗯+|哈哈+|嘿嘿+|呵呵+|哦+|啊+|ok|hello|hi|hey|谢谢|谢啦|辛苦了|忙吗|睡了吗|醒了吗)(?:啦|啊|呀|哦|嘛|呢|哈|哒)*[？?！!。.~～\s]*$/i;

// 轻量高频生活同义/上位词群（0 额外 LLM/向量成本，只对同义词群做 0.6x 扩展召回）
const SEARCH_SYNONYM_GROUPS = [
  ['海鲜', '甲壳类', '螃蟹', '大闸蟹', '龙虾', '生蚝', '贝类', '海味'],
  ['坚果', '花生', '核桃', '杏仁', '腰果', '榛子', '过敏原'],
  ['香菜', '芫荽'],
  ['牛奶', '奶制品', '乳制品', '乳糖', '酸奶', '奶酪', '芝士', '奶油'],
  ['吃辣', '辣味', '辣椒', '火锅', '麻辣', '重辣', '微辣', '忌口'],
  ['酒精', '喝酒', '啤酒', '白酒', '红酒', '洋酒', '微醺'],
  ['咖啡', '美式', '拿铁', '冷萃', '咖啡因', '提神'],
  ['奶茶', '果茶', '乌龙', '甜饮', '珍珠奶茶'],
  ['蛋糕', '甜品', '甜食', '冰淇淋', '布丁', '巧克力'],
  ['生日', '生辰', '破壳日', '寿星', '庆生', '几岁'],
  ['农历', '阴历', '阳历', '公历'],
  ['熬夜', '通宵', '失眠', '晚睡', '睡不着', '睡眠'],
  ['加班', '工作', '上班', '打工', '开会', '下班', '老板', '同事'],
  ['学习', '考试', '复习', '作业', '论文', '毕业', '成绩'],
  ['猫咪', '小猫', '毛孩子', '猫粮', '喵星人'],
  ['小狗', '狗狗', '宠物', '遛狗', '汪星人'],
  ['感冒', '发烧', '发炎', '头疼', '吃药', '生病', '医院', '看病'],
  ['过敏', '起疹', '瘙痒', '忌口', '不能吃'],
  ['旅行', '旅游', '出差', '机票', '高铁', '火车', '酒店', '民宿'],
  ['动漫', '番剧', '新番', '漫画', '二次元', '手办', '周边'],
  ['游戏', '抽卡', '氪金', '副本', '段位', '排位', '开黑'],
  ['音乐', '听歌', '歌单', '演唱会', '吉他', '钢琴'],
  ['运动', '跑步', '健身', '瑜伽', '散步', '减肥'],
  ['下雨', '雨天', '暴雨', '台风', '雨伞', '天气'],
  ['电话', '手机', '号码', '联系', '微信'],
  ['住址', '老家', '宿舍', '租房', '搬家', '地址'],
];

const SEARCH_SYNONYM_INDEX = (() => {
  const map = new Map();
  for (const grp of SEARCH_SYNONYM_GROUPS) {
    const clean = grp.map((w) => w.toLowerCase());
    for (const w of clean) {
      if (!map.has(w)) map.set(w, new Set());
      for (const peer of clean) {
        if (peer !== w) map.get(w).add(peer);
      }
    }
  }
  return map;
})();

/** 基于轻量词表的同义/上位词扩展（核心词保持 1.0x，扩展词仅作 0.6x 补充，不抢主排名）。 */
export function expandSearchTokens(tokens = [], { limit = 8 } = {}) {
  const coreTokens = [];
  const coreSet = new Set();
  for (const raw of Array.isArray(tokens) ? tokens : []) {
    const t = String(raw || '').trim().toLowerCase();
    if (!t || t.length < 2 || coreSet.has(t)) continue;
    coreSet.add(t);
    coreTokens.push(t);
  }
  const expandedTokens = [];
  const expSet = new Set();
  const cap = Math.max(0, Math.min(16, Number(limit) || 8));
  for (const tok of coreTokens) {
    const peers = SEARCH_SYNONYM_INDEX.get(tok);
    if (peers) {
      for (const p of peers) {
        if (!coreSet.has(p) && !expSet.has(p)) {
          expSet.add(p);
          expandedTokens.push(p);
          if (expandedTokens.length >= cap) return { coreTokens, expandedTokens };
        }
      }
    }
    // 词表里的键都至少两字；两字词不可能真包含另一个不同的键（相等时 tok !== key 已排除）。
    if (tok.length <= 2) continue;
    for (const [key, keyPeers] of SEARCH_SYNONYM_INDEX) {
      if (tok.includes(key) && tok !== key) {
        if (!coreSet.has(key) && !expSet.has(key)) {
          expSet.add(key);
          expandedTokens.push(key);
          if (expandedTokens.length >= cap) return { coreTokens, expandedTokens };
        }
        for (const p of keyPeers) {
          if (!coreSet.has(p) && !expSet.has(p)) {
            expSet.add(p);
            expandedTokens.push(p);
            if (expandedTokens.length >= cap) return { coreTokens, expandedTokens };
          }
        }
      }
    }
  }
  return { coreTokens, expandedTokens };
}

/** 一次得到寒暄判定与分词结果，供轻量索引复用，避免同一句被反复分词。 */
export function analyzeQueryText(raw) {
  const clean = String(raw || '').replace(/\s+/g, ' ').trim();
  if (!clean) return { greeting: true, tokens: [] };
  if (PURE_GREETING_QUERY_RE.test(clean)) return { greeting: true, tokens: [] };
  const plain = clean.replace(/[\s，,。.!！?？~～、；;：:…—（）()【】\[\]“”‘’'"`]+/g, '');
  if (plain.length < 2) return { greeting: true, tokens: [] };
  const toks = tokenizeSearchQuery(clean);
  if (!toks.length && plain.length <= 4) return { greeting: true, tokens: toks };
  return { greeting: false, tokens: toks };
}

/** 判定当前话语是否纯粹寒暄/无实体短语：命中则跳过自动联想检索，省去无意义开销。 */
export function isPureGreetingQuery(raw) {
  return analyzeQueryText(raw).greeting;
}

/** 围绕最早命中词截取干净摘要窗口，避免从开头盲截丢失命中上下文。 */
export function extractHitSnippet(body, terms = [], radius = 45) {
  const raw = String(body || '').replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!raw) return '';
  const display = raw.replace(/\s*【检索词】[^【]*$/, '').trim() || raw;
  const r = Math.max(16, Math.min(80, Number(radius) || 45));
  if (display.length <= r * 2) return display;
  const low = display.toLowerCase();
  let hitPos = -1;
  for (const term of Array.isArray(terms) ? terms : []) {
    const t = String(term || '').trim().toLowerCase();
    if (!t) continue;
    const idx = low.indexOf(t);
    if (idx >= 0 && (hitPos < 0 || idx < hitPos)) hitPos = idx;
  }
  if (hitPos < 0) return display.slice(0, r * 2 - 1) + '…';
  const start = Math.max(0, hitPos - Math.floor(r * 0.7));
  const end = Math.min(display.length, start + r * 2);
  const left = start > 0 ? '…' : '';
  const right = end < display.length ? '…' : '';
  return left + display.slice(start, end).trim() + right;
}

/** 检索分词：去除 FTS 特殊符号与口语停用框，产出多语词与两字切分，保证多词/问句/带标点稳定命中。 */
export function tokenizeSearchQuery(raw) {
  const sanitized = String(raw || '')
    .toLowerCase()
    .replace(/[?"'*():^\\[\]{}<>|~`@#$%&+=！!，,。；;、：…—（）【】《》“”‘’]+/g, ' ')
    .replace(SEARCH_FILLER_RE, ' ')
    .replace(/(?:^|\s+)(?:我|你|他|她|它|咱|这|那)?(?:的|家)?(?:主人|自己|我们|你们|他们)(?:的)?/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!sanitized) return [];

  const tokens = [];
  const seen = new Set();
  const add = (tok) => {
    const t = String(tok || '').trim();
    if (!t || t.length < 2 || SEARCH_STOP_TERMS.has(t) || seen.has(t)) return;
    seen.add(t);
    tokens.push(t);
  };

  for (const part of sanitized.split(/\s+/)) {
    const chunk = part.replace(/^(?:和|跟|与|去|到|在|把|被|给|对|问|找|我)+/, '').replace(/(?:的|了|吗|呢|啊|呀|吧|嘛|啦)+$/, '');
    if (!chunk) continue;
    for (const alnum of chunk.match(/[a-z0-9_-]{2,}/g) || []) {
      add(alnum);
    }
    for (const zh of chunk.match(/[\u4e00-\u9fa5]{2,}/g) || []) {
      if (zh.length > 2) {
        for (const key of SEARCH_SYNONYM_INDEX.keys()) {
          if (key.length >= 2 && /[\u4e00-\u9fa5]/.test(key) && zh.includes(key)) add(key);
        }
      }
      if (zh.length <= 4) add(zh);
      if (zh.length >= 3) {
        for (const bg of bigramsOf(zh).split(/\s+/)) {
          if (bg.length === 2) add(bg);
        }
      }
      if (zh.length > 4) add(zh);
    }
  }
  return tokens.slice(0, 10);
}

/** 混合全文检索：多词分词 + 轻量同义扩展 + FTS5/bigram 召回 + 相关性排序 + 隐私过滤 + scope=owner 跨会话直通。 */
export function search({ q, ownerId, scope = 'current', about = '', ownerQQ = '', audience = '', limit = 5, includeSuperseded = false, db: conn, precomputedTokens = null } = {}) {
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
  const scopeWhere = isGlobal ? '' : (' AND (d.owner_id = ?' + soloSql + ')');
  const scopeArgs = isGlobal ? [] : [curOwner, ...soloIds];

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
    if (!candMap.has(k)) candMap.set(k, row);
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
        + 'WHERE search_fts MATCH ?' + scopeWhere + ' ORDER BY d.at DESC LIMIT 40';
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
    if (ids.length) for (const r of db.prepare(`SELECT id, privacy, suppressed, life_state FROM memory_scene WHERE id IN (${placeholders(ids)})`).all(...ids)) sceneMeta.set(String(r.id), r);
  } catch {}
  try {
    const ids = [...candIds.fact];
    if (ids.length) for (const r of db.prepare(`SELECT id, privacy FROM fact WHERE id IN (${placeholders(ids)})`).all(...ids)) factMeta.set(String(r.id), r);
  } catch {}
  try {
    const ids = [...candIds.page];
    if (ids.length) for (const r of db.prepare(`SELECT id, privacy FROM memory_page WHERE id IN (${placeholders(ids)})`).all(...ids)) pageMeta.set(String(r.id), r);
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
        if (sr && Number(sr.suppressed) === 1) return false;
        if (!includeSuperseded && sr && String(sr.life_state || 'probation') === 'superseded') return false;
        if (restrictPrivate) return Boolean(sr && String(sr.privacy || 'normal') === 'normal');
      }
    } catch {}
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

  const now = Date.now();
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
      for (const row of extra) push(row, 1.0);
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
export function pruneWindow({ targetDay, trashDir, db: conn } = {}) {
  const db = conn || openDb();
  const day = String(targetDay || '');
  if (!day) return { ok: false, reason: 'targetDay required' };
  // 3B：daily 话题只有「已经做过梦」或「超过 7 天没做成梦」才删；没做梦就留着等下一天补，
  // 否则一次模型故障会把原话删掉（做梦必须读得到原文）。零碎只删已归档的（收件箱 7 天→deferred 30 天→archived）。
  const cutoffAt = Date.parse(day + 'T00:00:00');
  const cutoff = dayKey((Number.isFinite(cutoffAt) ? cutoffAt : Date.now()) - 7 * 86400000);
  const topics = db.prepare("SELECT * FROM topic WHERE day_key <= ? AND tier = 'daily' AND (dreamed_at > 0 OR day_key < ?)").all(day, cutoff);
  const frags = db.prepare("SELECT * FROM fragment WHERE day_key <= ? AND COALESCE(status, '') = 'archived'").all(day);
  const cacheSql = 'SELECT * FROM cache_msg c WHERE c.day_key <= ? AND c.keep = 0 AND NOT EXISTS (SELECT 1 FROM topic t WHERE t.day_key = c.day_key AND t.owner_id = c.owner_id AND t.tier = \'daily\' AND COALESCE(t.dreamed_at, 0) = 0)';
  const caches = db.prepare(cacheSql).all(day);
  if (!topics.length && !frags.length && !caches.length) {
    return { ok: true, day, deleted: { topics: 0, fragments: 0, cache: 0 }, promoted: 0, exported: '' };
  }
  const dir = trashDir || path.join(path.dirname(resolveDbFile()), 'memory-trash');
  let exported = '';
  try {
    fs.mkdirSync(dir, { recursive: true });
    // 文件名带时间戳：固定 <day>.jsonl 时同一天重跑会把上一次的恢复副本覆盖成空（实测 9 个 1 字节文件）。
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    exported = path.join(dir, day + '-' + stamp + '.jsonl');
    const lines = [];
    for (const row of topics) lines.push(JSON.stringify({ kind: 'topic', row }));
    for (const row of frags) lines.push(JSON.stringify({ kind: 'fragment', row }));
    for (const row of caches) lines.push(JSON.stringify({ kind: 'cache_msg', row }));
    const tmp = exported + '.tmp';
    fs.writeFileSync(tmp, lines.join('\n') + '\n', 'utf8');
    fs.renameSync(tmp, exported);
  } catch (error) {
    // 恢复副本写不出来时绝不删库：删掉的原话就永远找不回了。
    try { if (exported) fs.rmSync(exported + '.tmp', { force: true }); } catch {}
    return { ok: false, reason: 'export_failed', error: error && error.message ? error.message : String(error), day };
  }
  db.exec('BEGIN');
  try {
    for (const t of topics) {
      db.prepare('DELETE FROM topic_msg WHERE topic_id = ?').run(t.id);
      // 参与者一起删：topic_participant 没有级联，漏掉就留孤儿（实测 41 行 / 19 个话题）。
      try { db.prepare('DELETE FROM topic_participant WHERE topic_id = ?').run(t.id); } catch { /* 老库没这张表 */ }
      db.prepare("DELETE FROM search_doc WHERE ref_type = 'topic' AND ref_id = ?").run(t.id);
      db.prepare('DELETE FROM topic WHERE id = ?').run(t.id);
    }
    for (const f of frags) {
      db.prepare("DELETE FROM search_doc WHERE ref_type = 'fragment' AND ref_id = ?").run(String(f.id));
      db.prepare('DELETE FROM fragment WHERE id = ?').run(f.id);
    }
    const delCache = db.prepare('DELETE FROM cache_msg WHERE day_key <= ? AND keep = 0 AND NOT EXISTS (SELECT 1 FROM topic t WHERE t.day_key = cache_msg.day_key AND t.owner_id = cache_msg.owner_id AND t.tier = \'daily\' AND COALESCE(t.dreamed_at, 0) = 0)').run(day);
    db.exec('COMMIT');
    return { ok: true, day, deleted: { topics: topics.length, fragments: frags.length, cache: Number(delCache.changes || 0) }, promoted: 0, exported };
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch {}
    return { ok: false, reason: error && error.message ? error.message : String(error), day };
  }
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
  const existed = db.prepare('SELECT id FROM fact WHERE owner_id = ? AND kind = ? AND label = ?').get(ownerId, kind, label);
  db.prepare(
    'INSERT INTO fact (owner_id, kind, label, text, privacy, weight, source, day_key, at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) '
    + 'ON CONFLICT(owner_id, kind, label) DO UPDATE SET text = excluded.text, privacy = excluded.privacy, '
    + 'weight = MAX(fact.weight, excluded.weight), source = excluded.source, updated_at = excluded.updated_at',
  ).run(ownerId, kind, label, text, privacy, weight, source, day, at, now);
  const row = db.prepare('SELECT id FROM fact WHERE owner_id = ? AND kind = ? AND label = ?').get(ownerId, kind, label);
  const id = Number(row && row.id) || 0;
  if (id) upsertSearchDoc({ refType: 'fact', refId: String(id), ownerId, body: label + '：' + text, at, db });
  return { ok: true, id, created: !existed, duplicated: Boolean(existed) };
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
  };
}

/** 某人（或全库）的事实列表：权重高的在前，同权重按最近更新。 */
export function listFacts({ ownerId = '', limit = 40, privacy = '', db: conn } = {}) {
  const db = conn || openDb();
  const n = Math.max(1, Math.min(200, Number(limit) || 40));
  const who = String(ownerId || '').trim();
  const want = String(privacy || '').trim();
  const rows = want
    ? db.prepare('SELECT * FROM fact WHERE owner_id = ? AND privacy = ? ORDER BY weight DESC, updated_at DESC LIMIT ?').all(who, normalizeFactPrivacy(want), n)
    : (who
      ? db.prepare('SELECT * FROM fact WHERE owner_id = ? ORDER BY weight DESC, updated_at DESC LIMIT ?').all(who, n)
      : db.prepare('SELECT * FROM fact ORDER BY updated_at DESC LIMIT ?').all(n));
  return rows.map(factRow);
}

export function getFact(id, { db: conn } = {}) {
  const db = conn || openDb();
  const row = db.prepare('SELECT * FROM fact WHERE id = ?').get(Number(id) || 0);
  return factRow(row);
}

/** 按关键词搜事实（label/text 都搜；支持同义扩展 + 整串优先 + 命中词数与权重重排）。 */
export function searchFacts({ q = '', ownerId = '', scope = 'current', limit = 10, db: conn } = {}) {
  const db = conn || openDb();
  const query = String(q || '').trim();
  if (!query) return [];
  const n = Math.max(1, Math.min(50, Number(limit) || 10));
  const like = '%' + query + '%';
  const sc = String(scope || 'current').trim().toLowerCase();
  const cross = sc === 'all' || sc === 'owner';
  const direct = cross
    ? db.prepare('SELECT * FROM fact WHERE (label LIKE ? OR text LIKE ?) ORDER BY (owner_id = ?) DESC, weight DESC, updated_at DESC LIMIT ?').all(like, like, String(ownerId || ''), n)
    : db.prepare('SELECT * FROM fact WHERE owner_id = ? AND (label LIKE ? OR text LIKE ?) ORDER BY weight DESC, updated_at DESC LIMIT ?').all(String(ownerId || ''), like, like, n);
  const tokens = tokenizeSearchQuery(query);
  const { coreTokens, expandedTokens } = expandSearchTokens(tokens, { limit: 6 });
  if (direct.length >= n && !coreTokens.length) return direct.map(factRow);
  const terms = [...new Set([...coreTokens.slice(0, 6), ...expandedTokens.slice(0, 4)])];
  if (!terms.length) return direct.map(factRow);
  const cond = terms.map(() => '(label LIKE ? OR text LIKE ?)').join(' OR ');
  const args = [];
  for (const t of terms) {
    const p = '%' + t + '%';
    args.push(p, p);
  }
  const pool = cross
    ? db.prepare(`SELECT * FROM fact WHERE (${cond}) ORDER BY (owner_id = ?) DESC, weight DESC, updated_at DESC LIMIT 60`).all(...args, String(ownerId || ''))
    : db.prepare(`SELECT * FROM fact WHERE owner_id = ? AND (${cond}) ORDER BY weight DESC, updated_at DESC LIMIT 60`).all(String(ownerId || ''), ...args);
  const merged = new Map();
  for (const r of direct) merged.set(r.id, r);
  for (const r of pool) if (!merged.has(r.id)) merged.set(r.id, r);
  const qLow = query.toLowerCase();
  return [...merged.values()]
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

export function deleteFact(id, { db: conn } = {}) {
  const db = conn || openDb();
  const n = Number(id) || 0;
  const row = db.prepare('SELECT * FROM fact WHERE id = ?').get(n);
  if (!row) return { ok: false, reason: 'not found' };
  db.prepare('DELETE FROM fact WHERE id = ?').run(n);
  db.prepare("DELETE FROM search_doc WHERE ref_type = 'fact' AND ref_id = ?").run(String(n));
  return { ok: true, row: factRow(row) };
}

/** 事实条数（面板与目录用）：某人多少条、其中几级隐私。 */
export function factStats({ ownerId = '', db: conn } = {}) {
  const db = conn || openDb();
  const who = String(ownerId || '').trim();
  const rows = who
    ? db.prepare('SELECT privacy, COUNT(*) AS n FROM fact WHERE owner_id = ? GROUP BY privacy').all(who)
    : db.prepare('SELECT privacy, COUNT(*) AS n FROM fact GROUP BY privacy').all();
  const out = { total: 0, normal: 0, private: 0, secret: 0 };
  for (const r of rows) {
    const n = Number(r.n) || 0;
    out.total += n;
    const p = normalizeFactPrivacy(r.privacy);
    out[p] = (out[p] || 0) + n;
  }
  if (who) {
    const last = db.prepare('SELECT MAX(updated_at) AS t FROM fact WHERE owner_id = ?').get(who);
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

export function formatFactsForModel(facts, { audience = 'self', maxChars = 360, who = '' } = {}) {
  const list = Array.isArray(facts) ? facts : [];
  // 工具端 list 仍用 formatFactLine，能看到全部，不受这个上限影响。
  
  if (!list.length) return '';
  // 三种视角：owner=正在跟本人说话（三级全给）；self=群聊里只给可公开用的；
  // other=主人在问别人（别人的 private/secret 一律不进上下文，要看细节去面板）。
  // 为什么 other 比 owner 严：私事只对本人说，主人跨人问也一样 —— 否则「A 的生日」会被念出来。
  const allow = audience === 'owner' ? ['normal', 'private', 'secret'] : ['normal'];
  const shown = list.filter((f) => allow.includes(f.privacy) && String(f.text || '').length <= MAX_FACT_IN_PROMPT);
  if (!shown.length) return '';
  const head = who ? '［重要事实·' + who + '］' : '［重要事实］';
  const lines = [];
  for (const f of shown) {
    const mark = f.privacy === 'normal' ? '' : (f.privacy === 'secret' ? '（别外传）' : '（只在跟他本人说话时提）');
    lines.push('· ' + (f.kindLabel || '其它') + '：' + f.text + mark);
    if (lines.join(String.fromCharCode(10)).length > maxChars) break;
  }
  let out = head + lines.join('｜') + '。';
  if (out.length > maxChars) out = out.slice(0, maxChars) + '…';
  return out;
}

/** 一条事实渲染成文本（工具返回 / 面板详情）。 */
export function formatFactLine(f) {
  if (!f) return '';
  const when = new Date(Number(f.updatedAt) || Number(f.at) || Date.now()).toLocaleDateString('zh-CN');
  return '#' + f.id + ' [' + (f.kindLabel || '其它') + '] ' + f.text + '（' + (f.privacyLabel || '') + '，权重 ' + f.weight + '，' + when + '，' + (f.source || '') + '）';
}


// ── 记忆分区 / 主体 / 主体页（2026-11-27）──────────────────────────────
// 设计：区域是书架（region_01..05），主体是书（memory_subject），主体页是「关于这个人/这件事
// 我现在怎么看」的结论页（memory_page）。区域页不存正文：listRegions() 实时从 topic/zone_note
// 统计出来即可。旧数据回填走 backfillMemoryRegions({dryRun})，推不出区的落 region_05。

export const REGIONS = Object.freeze([
  { code: 'region_01', name: 'QQ聊天', description: 'QQ 私聊与群聊里发生过的事', sort: 1 },
  { code: 'region_02', name: '好友爱看', description: 'QQ 空间好友爱看里刷到的内容', sort: 2 },
  { code: 'region_03', name: 'B站', description: 'B站视频、评论、动态里看到的内容', sort: 3 },
  { code: 'region_04', name: '小镇', description: '鱼缸小镇里发生的事', sort: 4 },
  { code: 'region_05', name: '未归类', description: '暂时推不出属于哪个区的旧记忆', sort: 5 },
]);
export const REGION_CODES = Object.freeze(REGIONS.map((r) => r.code));
export const REGION_NAMES = Object.freeze(Object.fromEntries(REGIONS.map((r) => [r.code, r.name])));
export const SUBJECT_KINDS = Object.freeze(['user', 'group', 'friend', 'up', 'place', 'self', 'unknown']);
export const FRAGMENT_STATUS = Object.freeze(['inbox', 'deferred', 'routed', 'promoted', 'archived']);

function regionName(code) { return REGION_NAMES[String(code || '')] || String(code || '未归类'); }

/** 建区（幂等）。新库打开即种；老库打开也补。 */
export function ensureRegions(db) {
  const conn = db || openDb();
  const now = Date.now();
  for (const r of REGIONS) {
    conn.prepare('INSERT OR IGNORE INTO memory_region (code, name, description, sort, enabled, created_at) VALUES (?, ?, ?, ?, 1, ?)')
      .run(r.code, r.name, r.description, r.sort, now);
  }
  return REGIONS.length;
}

export function regionForKey(conversationKey) {
  const k = String(conversationKey || '');
  if (k.startsWith('private:') || k.startsWith('group:') || k.startsWith('owner:')) return 'region_01';
  if (k.startsWith('bili:')) return 'region_03';
  if (k.startsWith('qzone:') || k.startsWith('friend:') || k.startsWith('friends:')) return 'region_02';
  if (k.startsWith('town:')) return 'region_04';
  return 'region_05';
}

export function regionForZone(zone) {
  const z = String(zone || '').toLowerCase();
  if (z === 'bili') return 'region_03';
  if (z === 'qzone' || z === 'friends' || z === 'friend') return 'region_02';
  if (z === 'town') return 'region_04';
  return 'region_05';
}

function subjectIdOf(regionId, kind, externalId) {
  const raw = String(regionId || '') + '|' + String(kind || '') + '|' + String(externalId || '');
  return 'su_' + crypto.createHash('sha1').update(raw).digest('hex').slice(0, 16);
}

/** 从 owner_id 推出主体（不写库）。私聊=user:<QQ>，群=group:<群号>，owner: 前缀按 user。 */
export function subjectDescriptorForOwner(ownerId, { db: conn } = {}) {
  const db = conn || openDb();
  const raw = String(ownerId || '').trim();
  if (!raw) return null;
  if (raw.startsWith('group:')) {
    const id = raw.slice(6);
    return { regionId: 'region_01', kind: 'group', externalId: id, name: '群 ' + id, privacy: 'normal' };
  }
  if (raw.startsWith('owner:')) {
    const id = raw.slice(6);
    return { regionId: 'region_01', kind: 'user', externalId: id, name: 'QQ ' + id, privacy: 'private' };
  }
  if (/^\d{5,12}$/.test(raw)) {
    let name = '';
    try {
      const row = db.prepare('SELECT name FROM topic_participant WHERE qq = ? AND name <> ? ORDER BY msgs DESC LIMIT 1').get(raw, '');
      name = String(row && row.name ? row.name : '');
    } catch {}
    return { regionId: 'region_01', kind: 'user', externalId: raw, name: name || ('QQ ' + raw), privacy: 'private' };
  }
  if (raw === 'self') return { regionId: 'region_01', kind: 'self', externalId: 'self', name: '她自己', privacy: 'normal' };
  return { regionId: 'region_05', kind: 'unknown', externalId: raw, name: raw, privacy: 'normal' };
}

/** 建/更新主体（幂等）。返回主体行。 */
export function ensureSubject({ regionId = 'region_05', kind = 'unknown', externalId = '', name = '', aliases = [], privacy = 'normal', db: conn } = {}) {
  const db = conn || openDb();
  const rid = REGION_CODES.includes(String(regionId)) ? String(regionId) : 'region_05';
  const k = SUBJECT_KINDS.includes(String(kind)) ? String(kind) : 'unknown';
  const ext = String(externalId || '');
  const id = subjectIdOf(rid, k, ext);
  const now = Date.now();
  const aliasText = JSON.stringify(Array.isArray(aliases) ? aliases.filter(Boolean).slice(0, 12) : []);
  const priv = ['normal', 'private', 'secret'].includes(String(privacy)) ? String(privacy) : 'normal';
  db.prepare(
    'INSERT INTO memory_subject (id, region_id, kind, external_id, name, aliases, privacy, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) '
    + 'ON CONFLICT(region_id, kind, external_id) DO UPDATE SET name = CASE WHEN excluded.name <> \'\' THEN excluded.name ELSE memory_subject.name END, '
    + 'aliases = CASE WHEN excluded.aliases <> \'[]\' THEN excluded.aliases ELSE memory_subject.aliases END, '
    + 'privacy = excluded.privacy, updated_at = excluded.updated_at',
  ).run(id, rid, k, ext, String(name || ''), aliasText, priv, now, now);
  return db.prepare('SELECT * FROM memory_subject WHERE id = ?').get(id) || null;
}

/** 按 owner 找主体（会读，不会写）；没有就返回 null。 */
export function subjectForOwner(ownerId, { db: conn } = {}) {
  const db = conn || openDb();
  const d = subjectDescriptorForOwner(ownerId, { db });
  if (!d) return null;
  return db.prepare('SELECT * FROM memory_subject WHERE region_id = ? AND kind = ? AND external_id = ?')
    .get(d.regionId, d.kind, d.externalId) || null;
}

/** 按 owner 建主体（回填/写入用）。 */
export function ensureSubjectForOwner(ownerId, { db: conn } = {}) {
  const db = conn || openDb();
  const d = subjectDescriptorForOwner(ownerId, { db });
  if (!d) return null;
  return ensureSubject({ ...d, db });
}

export function listRegions({ db: conn } = {}) {
  const db = conn || openDb();
  return db.prepare('SELECT code, name, description, sort, enabled FROM memory_region ORDER BY sort, code').all();
}

/** 区域统计：给区域页/唤醒一行用，不存正文。 */
export function regionStats({ db: conn } = {}) {
  const db = conn || openDb();
  const out = new Map();
  for (const r of REGIONS) out.set(r.code, { code: r.code, name: r.name, topics: 0, subjects: 0, notes: 0, pages: 0 });
  const bump = (code, key, n) => {
    const hit = out.get(String(code || 'region_05')) || out.get('region_05');
    hit[key] = Number(hit[key] || 0) + Number(n || 0);
  };
  try {
    for (const row of db.prepare("SELECT COALESCE(NULLIF(region_id, ''), 'region_05') AS code, COUNT(*) AS n FROM topic GROUP BY code").all()) bump(row.code, 'topics', row.n);
    for (const row of db.prepare("SELECT COALESCE(NULLIF(region_id, ''), 'region_05') AS code, COUNT(*) AS n FROM memory_subject GROUP BY code").all()) bump(row.code, 'subjects', row.n);
    for (const row of db.prepare("SELECT COALESCE(NULLIF(region_id, ''), 'region_05') AS code, COUNT(*) AS n FROM zone_note GROUP BY code").all()) bump(row.code, 'notes', row.n);
    for (const row of db.prepare("SELECT COALESCE(NULLIF(region_id, ''), 'region_05') AS code, COUNT(*) AS n FROM memory_page GROUP BY code").all()) bump(row.code, 'pages', row.n);
  } catch {}
  return [...out.values()];
}

/** 唤醒用的一行区域摘要（≤90 字）：只给有内容的区，不把未归类空区塞进去。 */
export function formatRegionLine({ db: conn, maxChars = 90 } = {}) {
  const db = conn || openDb();
  const parts = [];
  for (const r of regionStats({ db })) {
    const total = Number(r.topics || 0) + Number(r.notes || 0) + Number(r.pages || 0);
    if (!total) continue;
    if (r.code === 'region_01') parts.push(r.name + ' ' + Number(r.topics || 0) + ' 话题/' + Number(r.subjects || 0) + ' 人');
    else if (r.notes) parts.push(r.name + ' ' + Number(r.notes || 0) + ' 条');
    else parts.push(r.name + ' ' + total + ' 条');
  }
  if (!parts.length) return '';
  let text = '［记忆区］' + parts.join(' · ');
  if (text.length > Number(maxChars)) text = text.slice(0, Number(maxChars) - 1) + '…';
  return text;
}

export function listSubjects({ regionId = '', db: conn, limit = 50 } = {}) {
  const db = conn || openDb();
  const rid = String(regionId || '').trim();
  const n = Math.max(1, Math.min(200, Number(limit) || 50));
  const rows = rid
    ? db.prepare('SELECT s.*, (SELECT COUNT(*) FROM topic t WHERE t.subject_id = s.id) AS topic_count FROM memory_subject s WHERE s.region_id = ? ORDER BY s.updated_at DESC LIMIT ?').all(rid, n)
    : db.prepare('SELECT s.*, (SELECT COUNT(*) FROM topic t WHERE t.subject_id = s.id) AS topic_count FROM memory_subject s ORDER BY s.updated_at DESC LIMIT ?').all(n);
  return rows.map((r) => ({ ...r, aliases: (() => { try { const v = JSON.parse(r.aliases || '[]'); return Array.isArray(v) ? v : []; } catch { return []; } })() }));
}

export function getSubject(subjectId, { db: conn } = {}) {
  const db = conn || openDb();
  return db.prepare('SELECT * FROM memory_subject WHERE id = ?').get(String(subjectId || '')) || null;
}

export function listPages({ regionId = '', subjectId = '', db: conn, limit = 30 } = {}) {
  const db = conn || openDb();
  const n = Math.max(1, Math.min(100, Number(limit) || 30));
  let rows;
  if (subjectId) rows = db.prepare('SELECT * FROM memory_page WHERE subject_id = ? ORDER BY updated_at DESC LIMIT ?').all(String(subjectId), n);
  else if (regionId) rows = db.prepare('SELECT * FROM memory_page WHERE region_id = ? ORDER BY updated_at DESC LIMIT ?').all(String(regionId), n);
  else rows = db.prepare('SELECT * FROM memory_page ORDER BY updated_at DESC LIMIT ?').all(n);
  return rows.map((r) => ({ ...r, links: (() => { try { const v = JSON.parse(r.links || '[]'); return Array.isArray(v) ? v : []; } catch { return []; } })(), sources: (() => { try { const v = JSON.parse(r.sources || '[]'); return Array.isArray(v) ? v : []; } catch { return []; } })() }));
}

export function getPage(pageId, { db: conn } = {}) {
  const db = conn || openDb();
  const row = db.prepare('SELECT * FROM memory_page WHERE id = ?').get(String(pageId || ''));
  if (!row) return null;
  return { ...row, links: (() => { try { const v = JSON.parse(row.links || '[]'); return Array.isArray(v) ? v : []; } catch { return []; } })(), sources: (() => { try { const v = JSON.parse(row.sources || '[]'); return Array.isArray(v) ? v : []; } catch { return []; } })() };
}

export function pageHistory(pageId, { db: conn, limit = 20 } = {}) {
  const db = conn || openDb();
  return db.prepare('SELECT * FROM memory_page_history WHERE page_id = ? ORDER BY version DESC LIMIT ?').all(String(pageId || ''), Math.max(1, Math.min(100, Number(limit) || 20)));
}

/**
 * 写/更新主体页。id 由 subject + title 决定；同标题再写就是新版本。
 * 硬规则：没有 sources（话题 id）不写；privacy 默认继承主体；manual 版不覆盖。
 */
export function upsertPage({ subjectId, title, body, links = [], sources = [], keywords = [], privacy = '', reason = '', updatedBy = 'dream', db: conn } = {}) {
  const db = conn || openDb();
  const subject = getSubject(subjectId, { db });
  if (!subject) return { ok: false, reason: 'subject-not-found' };
  const t = String(title || '').replace(/\s+/g, ' ').trim().slice(0, 40);
  const b = String(body || '').trim().slice(0, 1200);
  if (!t || !b) return { ok: false, reason: 'empty' };
  const src = Array.isArray(sources) ? sources.map((x) => String(x || '').trim()).filter(Boolean).slice(0, 30) : [];
  if (!src.length) return { ok: false, reason: 'no-sources' };
  const priv = ['normal', 'private', 'secret'].includes(String(privacy)) ? String(privacy) : String(subject.privacy || 'normal');
  const now = Date.now();
  const existing = db.prepare('SELECT * FROM memory_page WHERE subject_id = ? AND title = ?').get(String(subject.id), t);
  const id = existing ? String(existing.id) : ('pg_' + crypto.createHash('sha1').update(String(subject.id) + '|' + t).digest('hex').slice(0, 16));
  const version = existing ? Math.max(1, Number(existing.version) || 1) + 1 : 1;
  const linksText = JSON.stringify(Array.isArray(links) ? links.map((x) => String(x || '').trim()).filter(Boolean).slice(0, 20) : []);
  const sourceText = JSON.stringify(src);
  return runInTransaction(db, () => {
    if (existing) {
      db.prepare('INSERT INTO memory_page_history (page_id, version, title, body, links, sources, privacy, reason, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(id, Number(existing.version) || 1, existing.title, existing.body, existing.links, existing.sources, existing.privacy, String(reason || 'update').slice(0, 80), now);
      db.prepare('UPDATE memory_page SET title = ?, body = ?, links = ?, sources = ?, privacy = ?, version = ?, updated_at = ?, updated_by = ? WHERE id = ?')
        .run(t, b, linksText, sourceText, priv, version, now, String(updatedBy || 'dream'), id);
    } else {
      db.prepare('INSERT INTO memory_page (id, region_id, subject_id, title, body, links, sources, privacy, version, created_at, updated_at, updated_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)')
        .run(id, String(subject.region_id), String(subject.id), t, b, linksText, sourceText, priv, now, now, String(updatedBy || 'dream'));
    }
    const kw = Array.isArray(keywords)
      ? [...new Set(keywords.map((x) => String(x || '').replace(/\s+/g, ' ').trim().slice(0, 16)).filter((x) => x.length >= 2))].slice(0, 8)
      : [];
    const docBody = t + ' ' + b + (kw.length ? ' 【检索词】' + kw.join(' ') : '');
    db.prepare('DELETE FROM search_doc WHERE ref_type = ? AND ref_id = ?').run('page', id);
    // 索引失败必须让整页回滚：静默 catch 会留下「页在、搜不到」的暗数据。
    upsertSearchDoc({ refType: 'page', refId: id, ownerId: String(subject.external_id || subject.id), body: docBody, at: now, db });
    return { ok: true, id, version, title: t, privacy: priv };
  });
}

/** 改话题标题：manual > dream > auto。review 仍算 auto 级（不阻止以后做梦再改）；可选写入同义检索词到 search_doc。 */
export function updateTopicTitle({ topicId, title, summary = '', keywords = [], source = 'dream', reason = '', db: conn } = {}) {
  const db = conn || openDb();
  const id = String(topicId || '');
  const row = db.prepare('SELECT id, owner_id, ended_at, title, summary, title_source FROM topic WHERE id = ?').get(id);
  if (!row) return { ok: false, reason: 'topic-not-found' };
  const cur = String(row.title_source || 'auto');
  const next = String(source || 'dream');
  if (cur === 'manual' && next !== 'manual') return { ok: false, reason: 'manual-locked' };
  if (cur === 'dream' && next !== 'manual' && next !== 'audit') return { ok: false, reason: 'dream-newer' };
  const t = String(title || '').replace(/\s+/g, ' ').trim().slice(0, 24);
  const s = String(summary || '').replace(/\s+/g, ' ').trim().slice(0, 80);
  if (!t && !s) return { ok: false, reason: 'empty' };
  db.prepare('INSERT INTO memory_title_history (topic_id, old_title, new_title, source, reason, at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(id, String(row.title || ''), t || String(row.title || ''), next, String(reason || '').slice(0, 80), Date.now());
  db.prepare('UPDATE topic SET title = CASE WHEN ? <> \'\' THEN ? ELSE title END, summary = CASE WHEN ? <> \'\' THEN ? ELSE summary END, title_source = ? WHERE id = ?')
    .run(t, t, s, s, next, id);
  const kw = Array.isArray(keywords)
    ? [...new Set(keywords.map((x) => String(x || '').replace(/\s+/g, ' ').trim().slice(0, 16)).filter((x) => x.length >= 2))].slice(0, 8)
    : [];
  try {
    const oldDoc = db.prepare("SELECT body FROM search_doc WHERE ref_type = 'topic' AND ref_id = ? LIMIT 1").get(id);
    const oldClean = String(oldDoc?.body || '').replace(/\s*【检索词】[^【]*$/, '').trim();
    const headStr = [t || String(row.title || ''), s || String(row.summary || '')].filter(Boolean).join(' ');
    const baseBody = oldClean
      ? (oldClean.startsWith(t || String(row.title || '')) ? oldClean : (headStr + ' ' + oldClean).trim())
      : headStr;
    if (baseBody) {
      upsertSearchDoc({
        refType: 'topic',
        refId: id,
        ownerId: String(row.owner_id || 'unknown'),
        body: baseBody + (kw.length ? ' 【检索词】' + kw.join(' ') : ''),
        at: Number(row.ended_at) || Date.now(),
        db,
      });
    }
  } catch {}
  return { ok: true, id, title: t || String(row.title || ''), source: next };
}

export function formatPageForModel(page, { maxChars = 2400 } = {}) {
  if (!page) return '没有这一页。';
  const lines = [];
  lines.push('［' + regionName(page.region_id) + '·' + String(page.title || '') + '］v' + (Number(page.version) || 1) + '（' + String(page.updated_by || 'dream') + ' 整理）');
  if (page.links && page.links.length) lines.push('相关：' + page.links.join(' / '));
  if (page.sources && page.sources.length) lines.push('来源：' + page.sources.slice(0, 12).join(' / '));
  lines.push('');
  let body = String(page.body || '');
  if (body.length > Number(maxChars)) body = body.slice(0, Number(maxChars)) + '…';
  lines.push(body);
  return lines.join('\n');
}

/**
 * 回填分区/主体/零碎状态。默认 dry-run 只统计；写入时先算再改，幂等。
 * 推不出区的落 region_05；主体推不出就不建（不丢原数据）。
 */
export function backfillMemoryRegions({ db: conn, dryRun = true, force = false } = {}) {
  const db = conn || openDb();
  ensureRegions(db);
  if (!dryRun && !force) {
    const done = db.prepare("SELECT v FROM meta WHERE k = 'regions_backfilled'").get();
    if (done && String(done.v) === '1') return { ok: true, already: true, dryRun: false };
  }
  const topics = db.prepare("SELECT id, owner_id, conversation_key, COALESCE(region_id, '') AS region_id, COALESCE(subject_id, '') AS subject_id FROM topic").all();
  const zones = db.prepare("SELECT id, zone, COALESCE(region_id, '') AS region_id FROM zone_note").all();
  const frags = db.prepare("SELECT id, owner_id, COALESCE(region_id, '') AS region_id, COALESCE(subject_id, '') AS subject_id, COALESCE(status, '') AS status FROM fragment").all();
  const facts = db.prepare("SELECT id, owner_id, COALESCE(subject_id, '') AS subject_id FROM fact").all();
  const profiles = db.prepare("SELECT owner_id, COALESCE(subject_id, '') AS subject_id FROM profile").all();
  const out = { ok: true, dryRun: Boolean(dryRun), topics: 0, zones: 0, fragments: 0, facts: 0, profiles: 0, subjects: 0, unclassified: 0 };
  const subjectCache = new Map();
  const subjectFor = (ownerId) => {
    const key = String(ownerId || '');
    if (subjectCache.has(key)) return subjectCache.get(key);
    const d = subjectDescriptorForOwner(key, { db });
    if (!d) { subjectCache.set(key, null); return null; }
    if (dryRun) { subjectCache.set(key, 'dry-' + d.regionId + '|' + d.kind + '|' + d.externalId); return subjectCache.get(key); }
    const s = ensureSubject({ ...d, db });
    if (s) out.subjects += 1;
    subjectCache.set(key, s ? s.id : null);
    return subjectCache.get(key);
  };
  const plan = [];
  for (const t of topics) {
    const rid = String(t.region_id || '') || regionForKey(t.conversation_key);
    const sid = String(t.subject_id || '') || (subjectFor(t.owner_id) || '');
    if (!t.region_id || !t.subject_id) plan.push({ kind: 'topic', id: t.id, rid, sid });
    if (rid === 'region_05') out.unclassified += 1;
  }
  for (const z of zones) {
    const rid = String(z.region_id || '') || regionForZone(z.zone);
    if (!z.region_id) plan.push({ kind: 'zone_note', id: z.id, rid, sid: '' });
    if (rid === 'region_05') out.unclassified += 1;
  }
  for (const fr of frags) {
    const rid = String(fr.region_id || '') || (subjectDescriptorForOwner(fr.owner_id, { db })?.regionId || 'region_05');
    const sid = String(fr.subject_id || '') || (subjectFor(fr.owner_id) || '');
    const status = String(fr.status || '') || 'inbox';
    if (!fr.region_id || !fr.subject_id || !fr.status) plan.push({ kind: 'fragment', id: fr.id, rid, sid, status });
    if (rid === 'region_05') out.unclassified += 1;
  }
  for (const fa of facts) {
    if (fa.subject_id) continue;
    const sid = subjectFor(fa.owner_id) || '';
    if (sid) plan.push({ kind: 'fact', id: fa.id, sid });
  }
  for (const p of profiles) {
    if (p.subject_id) continue;
    const sid = subjectFor(p.owner_id) || '';
    if (sid) plan.push({ kind: 'profile', id: p.owner_id, sid });
  }
  out.topics = plan.filter((x) => x.kind === 'topic').length;
  out.zones = plan.filter((x) => x.kind === 'zone_note').length;
  out.fragments = plan.filter((x) => x.kind === 'fragment').length;
  out.facts = plan.filter((x) => x.kind === 'fact').length;
  out.profiles = plan.filter((x) => x.kind === 'profile').length;
  if (dryRun) return out;
  db.exec('BEGIN');
  try {
    for (const x of plan) {
      if (x.kind === 'topic') db.prepare('UPDATE topic SET region_id = ?, subject_id = ? WHERE id = ?').run(x.rid, x.sid, x.id);
      else if (x.kind === 'zone_note') db.prepare('UPDATE zone_note SET region_id = ? WHERE id = ?').run(x.rid, x.id);
      else if (x.kind === 'fragment') db.prepare('UPDATE fragment SET region_id = ?, subject_id = ?, status = ? WHERE id = ?').run(x.rid, x.sid, x.status, x.id);
      else if (x.kind === 'fact') db.prepare('UPDATE fact SET subject_id = ? WHERE id = ?').run(x.sid, x.id);
      else if (x.kind === 'profile') db.prepare('UPDATE profile SET subject_id = ? WHERE owner_id = ?').run(x.sid, x.id);
    }
    db.prepare("INSERT INTO meta (k, v) VALUES ('regions_backfilled', '1') ON CONFLICT(k) DO UPDATE SET v = excluded.v").run();
    db.exec('COMMIT');
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch {}
    return { ok: false, error: String(error?.message ?? error), ...out };
  }
  return out;
}
// ───────────────────────── 情景层（schema v6，2026-11-29） ─────────────────────────
// 为什么 episode 与 schema 分开：前者是「发生过什么」，后者是「这类事一般怎么发展」。
// 把两者塞进一张表会让「他今天累了」和「他累的时候需要安静」一样被检索、一样被衰减。
export const SCENE_KINDS = Object.freeze(['episode', 'schema']);
export const SCENE_STATUSES = Object.freeze(['candidate', 'active', 'archived', 'merged']);
export const SCENE_EDGE_KINDS = Object.freeze(['same_cue', 'contrast', 'cause', 'sequence', 'same_entity', 'part_of']);
export const SCENE_FORGET_LEVELS = Object.freeze([0, 1, 2, 3, 4]);

function sceneIdOf(regionId, subjectId, kind, title) {
  const raw = String(regionId || '') + '|' + String(subjectId || '') + '|' + String(kind || '') + '|' + String(title || '');
  return 'sc_' + crypto.createHash('sha1').update(raw).digest('hex').slice(0, 16);
}

function sceneCues(cues) {
  const arr = Array.isArray(cues) ? cues : (typeof cues === 'string' ? String(cues).split(/[，,、\s]+/) : []);
  const out = [];
  for (const one of arr) {
    const t = String(one || '').replace(/\s+/g, ' ').trim().slice(0, 24);
    if (t && !out.includes(t)) out.push(t);
    if (out.length >= 10) break;
  }
  return out;
}

function parseJsonArray(text) {
  try { const v = JSON.parse(String(text || '[]')); return Array.isArray(v) ? v : []; } catch { return []; }
}

function clampNum(v, min, max, fallback) {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function sceneRow(row) {
  if (!row) return null;
  return {
    ...row,
    cues: parseJsonArray(row.cues),
    confidence: Number(row.confidence) || 0,
    activation: Number(row.activation) || 0,
    importance: Number(row.importance) || 0,
    connectivity: Number(row.connectivity) || 0,
    forget_level: Number(row.forget_level) || 0,
  };
}

/**
 * 写/更新情景。id 由 region+subject+kind+title 决定，重复写是更新而不是堆行。
 * 人工改过的（updated_by=manual）不被 dream/live 覆盖；要改先显式用 manual。
 * sources 是话题 id 列表，会同步写 memory_topic_scene（只收真实存在的话题）。
 */
export function upsertScene({
  regionId = 'region_05', subjectId = '', title, kind = 'episode', cues = [], summary = '',
  pattern = '', responseHint = '', privacy = '', status = 'candidate', confidence = 0.5,
  activation = 1, importance = 0, source = 'manual', updatedBy = 'manual', sources = [],
  replaceSources = false, db: conn,
} = {}) {
  const db = conn || openDb();
  const t = String(title || '').replace(/\s+/g, ' ').trim().slice(0, 40);
  if (!t) return { ok: false, reason: 'empty-title' };
  const rid = REGION_CODES.includes(String(regionId)) ? String(regionId) : 'region_05';
  const k = SCENE_KINDS.includes(String(kind)) ? String(kind) : 'episode';
  const sid = String(subjectId || '').trim();
  let subject = null;
  if (sid) {
    subject = getSubject(sid, { db });
    if (!subject) return { ok: false, reason: 'subject-not-found' };
  }
  const st = SCENE_STATUSES.includes(String(status)) ? String(status) : 'candidate';
  const priv = ['normal', 'private', 'secret'].includes(String(privacy))
    ? String(privacy)
    : String(subject && subject.privacy ? subject.privacy : 'normal');
  const id = sceneIdOf(rid, sid, k, t);
  const now = Date.now();
  const existing = db.prepare('SELECT * FROM memory_scene WHERE id = ?').get(id);
  if (existing && String(existing.updated_by || '') === 'manual' && String(updatedBy || '') !== 'manual') {
    return { ok: false, reason: 'manual-locked', id };
  }
  const cueText = JSON.stringify(sceneCues(cues));
  const conf = clampNum(confidence, 0, 1, existing ? Number(existing.confidence) : 0.5);
  const act = clampNum(activation, 0, 5, existing ? Number(existing.activation) : 1);
  const imp = Math.round(clampNum(importance, 0, 100, existing ? Number(existing.importance) : 0));
  const sum = String(summary || '').replace(/\s+/g, ' ').trim().slice(0, 800);
  const pat = String(pattern || '').replace(/\s+/g, ' ').trim().slice(0, 800);
  const hint = String(responseHint || '').replace(/\s+/g, ' ').trim().slice(0, 400);
  return runInTransaction(db, () => {
    if (existing) {
      db.prepare('UPDATE memory_scene SET region_id = ?, subject_id = ?, title = ?, kind = ?, cues = ?, summary = ?, pattern = ?, response_hint = ?, privacy = ?, status = ?, confidence = ?, activation = ?, importance = ?, source = ?, updated_at = ?, updated_by = ? WHERE id = ?')
        .run(rid, sid, t, k, cueText, sum, pat, hint, priv, st, conf, act, imp, String(source || existing.source || 'manual').slice(0, 20), now, String(updatedBy || 'manual').slice(0, 20), id);
    } else {
      db.prepare('INSERT INTO memory_scene (id, region_id, subject_id, title, kind, cues, summary, pattern, response_hint, privacy, status, confidence, activation, importance, connectivity, source, created_at, updated_at, updated_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)')
        .run(id, rid, sid, t, k, cueText, sum, pat, hint, priv, st, conf, act, imp, String(source || 'manual').slice(0, 20), now, now, String(updatedBy || 'manual').slice(0, 20));
    }
    let linked = 0;
    const srcList = (Array.isArray(sources) ? sources : []).map((x) => String(x || '').trim()).filter(Boolean);
    for (const topicId of srcList) {
      const one = linkTopicScene({ topicId, sceneId: id, db });
      if (one.ok) linked += 1;
    }
    // 做梦重算一簇话题时，旧链接要收掉；否则「情景」会越滚越像杂物箱（手工回填不许清）。
    if (replaceSources && srcList.length) {
      try {
        db.prepare('DELETE FROM memory_topic_scene WHERE scene_id = ? AND topic_id NOT IN (' + srcList.map(() => '?').join(',') + ')').run(id, ...srcList);
      } catch {}
    }
    db.prepare('DELETE FROM search_doc WHERE ref_type = ? AND ref_id = ?').run('scene', id);
    // 情景行与检索索引同生共死，避免「有情景、搜不到」。
    upsertSearchDoc({ refType: 'scene', refId: id, ownerId: String(subject && subject.external_id ? subject.external_id : rid), body: [t, cueText, sum, pat, hint].filter(Boolean).join(' '), at: now, db });
    return { ok: true, id, created: !existing, linked, title: t };
  });
}

export function getScene(sceneId, { db: conn } = {}) {
  const db = conn || openDb();
  const row = db.prepare('SELECT * FROM memory_scene WHERE id = ?').get(String(sceneId || ''));
  if (!row) return null;
  const topics = db.prepare('SELECT topic_id, role, weight FROM memory_topic_scene WHERE scene_id = ? ORDER BY weight DESC').all(String(sceneId));
  return { ...sceneRow(row), topics, topic_ids: topics.map((x) => String(x.topic_id)), quotes: listSceneQuotes(String(sceneId), { db, limit: 5 }) };
}

/** 情景的高亮原话（v7）：快照存在 memory_scene_quote，原文清掉以后仍然读得到。 */
export function listSceneQuotes(sceneId, { db: conn, limit = 5 } = {}) {
  const db = conn || openDb();
  const rows = db.prepare('SELECT * FROM memory_scene_quote WHERE scene_id = ? ORDER BY score DESC, seq ASC LIMIT ?')
    .all(String(sceneId || ''), Math.max(1, Math.min(10, Number(limit) || 5)));
  return rows.map((r) => ({
    topicId: String(r.topic_id || ''),
    seq: Number(r.seq) || 0,
    role: String(r.role || ''),
    speaker: String(r.speaker || ''),
    text: String(r.text || ''),
    score: Number(r.score) || 0,
  }));
}

function quoteScoreFor(row, cues) {
  const text = String(row.text || '').replace(/\s+/g, ' ').trim();
  if (text.length < 8) return -99;
  if (/^\[CQ:/.test(text)) return -99;
  if (/^\[(图片|表情|语音|视频|文件)\]$/.test(text)) return -99;
  let score = String(row.role || '') === 'user' ? 1.5 : 0.5;
  for (const cue of cues) {
    const c = String(cue || '').trim();
    if (c.length >= 2 && text.includes(c)) score += 3;
  }
  if (/[?？]|吗|呢|吧/.test(text)) score += 1;
  if (/(答应|说好|以后|决定|不要|必须|记得|喜欢|讨厌|害怕|担心|保证)/.test(text)) score += 1.5;
  if (text.length >= 40) score += 1;
  if (text.length > 220) score -= 1;
  return score;
}

/**
 * 刷情景的高亮原话：从关联话题的原文里选 2–3 条最像「撑住这个情景」的句子。
 * 只读 topic_msg，不改原文；每个情景整组替换，避免旧句子越积越多。
 */
export function refreshSceneQuotes({ sceneId, max = 3, db: conn } = {}) {
  const db = conn || openDb();
  const id = String(sceneId || '');
  const scene = db.prepare('SELECT id, cues, forget_level FROM memory_scene WHERE id = ?').get(id);
  if (!scene) return { ok: false, reason: 'scene-not-found', quotes: [] };
  const cues = parseJsonArray(scene.cues);
  const topicIds = db.prepare('SELECT topic_id FROM memory_topic_scene WHERE scene_id = ?').all(id).map((x) => String(x.topic_id));
  let picked = [];
  if (topicIds.length) {
    const ph = topicIds.map(() => '?').join(',');
    const rows = db.prepare('SELECT topic_id, seq, role, speaker_name, text FROM topic_msg WHERE topic_id IN (' + ph + ') ORDER BY at DESC LIMIT 500').all(...topicIds);
    const scored = [];
    const seen = new Set();
    for (const row of rows) {
      const text = String(row.text || '').replace(/\s+/g, ' ').trim();
      if (seen.has(text)) continue;
      const score = quoteScoreFor(row, cues);
      if (score < 0) continue;
      seen.add(text);
      scored.push({ row, text, score });
    }
    scored.sort((a, b) => b.score - a.score);
    for (const one of scored.slice(0, Math.max(1, Math.min(5, Number(max) || 3)))) {
      picked.push({ topicId: String(one.row.topic_id), seq: Number(one.row.seq) || 0, role: String(one.row.role || ''), speaker: String(one.row.speaker_name || ''), text: one.text.slice(0, 300), score: one.score });
    }
  }
  const now = Date.now();
  db.prepare('DELETE FROM memory_scene_quote WHERE scene_id = ?').run(id);
  const ins = db.prepare('INSERT OR REPLACE INTO memory_scene_quote (scene_id, topic_id, seq, role, speaker, text, score, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
  for (const q of picked) ins.run(id, q.topicId, q.seq, q.role, q.speaker, q.text, q.score, now);
  return { ok: true, quotes: picked };
}

/**
 * 控制台人工编辑（P3）：规则留在库这一层，面板只传字段。
 * 改标题会重算 id（id 由 region+subject+kind+title 决定），所有引用一起搬过去，避免主题目换名后
 * 做梦又按新标题建一条重复情景。
 */
export function updateSceneManual({ sceneId, patch = {}, db: conn } = {}) {
  const db = conn || openDb();
  const id = String(sceneId || '');
  const row = db.prepare('SELECT * FROM memory_scene WHERE id = ?').get(id);
  if (!row) return { ok: false, reason: 'scene-not-found' };
  const p = patch && typeof patch === 'object' ? patch : {};
  const title = (p.title !== undefined ? String(p.title || '') : String(row.title || '')).replace(/\s+/g, ' ').trim().slice(0, 40);
  if (!title) return { ok: false, reason: 'empty-title' };
  const kind = p.kind !== undefined && SCENE_KINDS.includes(String(p.kind)) ? String(p.kind) : String(row.kind || 'episode');
  const status = p.status !== undefined && SCENE_STATUSES.includes(String(p.status)) ? String(p.status) : String(row.status || 'candidate');
  const privacy = p.privacy !== undefined && ['normal', 'private', 'secret'].includes(String(p.privacy)) ? String(p.privacy) : String(row.privacy || 'normal');
  const cues = p.cues !== undefined ? JSON.stringify(sceneCues(p.cues)) : String(row.cues || '[]');
  const summary = p.summary !== undefined ? String(p.summary || '').replace(/\s+/g, ' ').trim().slice(0, 800) : String(row.summary || '');
  const pattern = p.pattern !== undefined ? String(p.pattern || '').replace(/\s+/g, ' ').trim().slice(0, 800) : String(row.pattern || '');
  const hint = p.responseHint !== undefined ? String(p.responseHint || '').replace(/\s+/g, ' ').trim().slice(0, 400) : String(row.response_hint || '');
  const importance = p.importance !== undefined ? Math.round(clampNum(p.importance, 0, 100, Number(row.importance) || 0)) : Number(row.importance) || 0;
  const activation = p.activation !== undefined ? clampNum(p.activation, 0, 5, Number(row.activation) || 1) : Number(row.activation) || 1;
  const confidence = p.confidence !== undefined ? clampNum(p.confidence, 0, 1, Number(row.confidence) || 0.5) : Number(row.confidence) || 0.5;
  let forgetLevel = Number(row.forget_level) || 0;
  if (p.forgetLevel !== undefined) forgetLevel = Math.max(0, Math.min(4, Math.round(Number(p.forgetLevel) || 0)));
  if (status === 'archived' && forgetLevel < 4) forgetLevel = 4;
  if (status !== 'archived' && forgetLevel >= 4) forgetLevel = 3;
  const forgottenAt = forgetLevel >= 4 ? (Number(row.forgotten_at) || Date.now()) : 0;
  const targetId = sceneIdOf(String(row.region_id), String(row.subject_id), kind, title);
  if (targetId !== id) {
    const conflict = db.prepare('SELECT id FROM memory_scene WHERE id = ?').get(targetId);
    if (conflict) return { ok: false, reason: 'duplicate-title', conflictId: targetId };
  }
  const now = Date.now();
  db.exec('BEGIN');
  try {
    if (targetId !== id) {
      db.prepare('UPDATE memory_scene_quote SET scene_id = ? WHERE scene_id = ?').run(targetId, id);
      db.prepare('UPDATE memory_topic_scene SET scene_id = ? WHERE scene_id = ?').run(targetId, id);
      db.prepare('UPDATE memory_scene_edge SET from_scene_id = ? WHERE from_scene_id = ?').run(targetId, id);
      db.prepare('UPDATE memory_scene_edge SET to_scene_id = ? WHERE to_scene_id = ?').run(targetId, id);
      db.prepare('UPDATE memory_retrieval_log SET scene_id = ? WHERE scene_id = ?').run(targetId, id);
      db.prepare('UPDATE memory_scene SET id = ? WHERE id = ?').run(targetId, id);
    }
    db.prepare('UPDATE memory_scene SET title = ?, kind = ?, cues = ?, summary = ?, pattern = ?, response_hint = ?, privacy = ?, status = ?, confidence = ?, activation = ?, importance = ?, forget_level = ?, forgotten_at = ?, source = ?, updated_at = ?, updated_by = ? WHERE id = ?')
      .run(title, kind, cues, summary, pattern, hint, privacy, status, confidence, activation, importance, forgetLevel, forgottenAt, 'manual', now, 'manual', targetId);
    db.prepare('DELETE FROM search_doc WHERE ref_type = ? AND ref_id = ?').run('scene', id);
    upsertSearchDoc({ refType: 'scene', refId: targetId, ownerId: String(row.subject_id || row.region_id || ''), body: [title, cues, summary, pattern, hint].filter(Boolean).join(' '), at: now, db });
    db.exec('COMMIT');
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch {}
    return { ok: false, reason: 'write-failed', error: String(e?.message ?? e) };
  }
  return { ok: true, id: targetId, title, renamed: targetId !== id, previousId: targetId !== id ? id : '' };
}

/** 逐句 credit：回复发出后，按「这轮注入了哪些情景 + 回复里有没有用上」记一行收益。 */
export function creditSceneRetrieval({ conversationKey = '', items = [], db: conn } = {}) {
  const db = conn || openDb();
  const key = String(conversationKey || '');
  const since = Date.now() - 30 * 60 * 1000;
  let credited = 0;
  let usedCount = 0;
  for (const one of (Array.isArray(items) ? items : [])) {
    const id = String(one && (one.id || one.sceneId) || '');
    if (!id) continue;
    const log = db.prepare("SELECT id, used FROM memory_retrieval_log WHERE scene_id = ? AND conversation_key = ? AND source = 'wake' AND at >= ? ORDER BY at DESC, id DESC LIMIT 1").get(id, key, since);
    if (!log) continue;
    // 一轮召回只结算一次：已经记过 used=1 的那行不再被同轮后续消息改写/重复加分；
    // 否则「先命中抬了分，紧接着一句寒暄又把它抹回 0」会留下自相矛盾的台账。
    if (Number(log.used)) continue;
    const used = !!(one && one.used);
    let credit = clampNum(one && one.credit, -0.2, 0.2, used ? 0.04 : 0);
    if (!used) credit = 0;
    if (used) usedCount += 1;
    db.prepare('UPDATE memory_retrieval_log SET used = ?, credit = ?, credit_source = ? WHERE id = ?').run(used ? 1 : 0, credit, used ? 'reply_match' : '', log.id);
    if (credit !== 0) {
      const scene = db.prepare('SELECT activation, life_state FROM memory_scene WHERE id = ?').get(id);
      if (scene) {
        const life = String(scene.life_state || 'probation');
        const nextLife = (life === 'probation' || life === 'cold') ? 'active' : life;
        db.prepare('UPDATE memory_scene SET activation = ?, life_state = ?, hit_count = hit_count + 1, last_hit_at = ? WHERE id = ?')
          .run(Math.max(0, Math.min(3, (Number(scene.activation) || 0) + credit)), nextLife, Date.now(), id);
      }
    }
    credited += 1;
  }
  return { ok: true, credited, used: usedCount };
}

/** 墓碑候选：forget_level=4 且冻结满 N 天。只返回数据，导出/删除由 worker 做。 */
export function collectSceneTombstones({ olderThanDays = 90, now = Date.now(), limit = 50, db: conn } = {}) {
  const db = conn || openDb();
  const cutoff = Number(now) - Math.max(1, Number(olderThanDays) || 90) * 86400000;
  const rows = db.prepare('SELECT * FROM memory_scene WHERE forget_level >= 4 AND forgotten_at > 0 AND forgotten_at <= ? ORDER BY forgotten_at ASC LIMIT ?')
    .all(cutoff, Math.max(1, Math.min(200, Number(limit) || 50)));
  return rows.map((r) => {
    const id = String(r.id);
    return {
      ...sceneRow(r),
      quotes: listSceneQuotes(id, { db, limit: 10 }),
      links: db.prepare('SELECT * FROM memory_topic_scene WHERE scene_id = ?').all(id),
      edges: db.prepare('SELECT * FROM memory_scene_edge WHERE from_scene_id = ? OR to_scene_id = ?').all(id, id),
    };
  });
}

/** 真删一个墓碑（调用方必须先导出）。retrieval_log 也一起清，避免留下指向已删情景的孤儿。 */
export function deleteSceneCascade({ sceneId, db: conn } = {}) {
  const db = conn || openDb();
  const id = String(sceneId || '');
  if (!id) return { ok: false, reason: 'empty' };
  const row = db.prepare('SELECT * FROM memory_scene WHERE id = ?').get(id);
  if (!row) return { ok: false, reason: 'scene-not-found' };
  db.exec('BEGIN');
  try {
    db.prepare('DELETE FROM memory_scene_quote WHERE scene_id = ?').run(id);
    db.prepare('DELETE FROM memory_topic_scene WHERE scene_id = ?').run(id);
    db.prepare('DELETE FROM memory_scene_edge WHERE from_scene_id = ? OR to_scene_id = ?').run(id, id);
    db.prepare('DELETE FROM memory_retrieval_log WHERE scene_id = ?').run(id);
    db.prepare("DELETE FROM search_doc WHERE ref_type = 'scene' AND ref_id = ?").run(id);
    db.prepare('DELETE FROM memory_scene WHERE id = ?').run(id);
    db.exec('COMMIT');
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch {}
    return { ok: false, reason: 'write-failed', error: String(e?.message ?? e) };
  }
  return { ok: true, id, title: String(row.title || '') };
}

export function listScenes({ regionId = '', subjectId = '', status = '', kind = '', q = '', limit = 50, db: conn } = {}) {
  const db = conn || openDb();
  const where = [];
  const args = [];
  if (regionId) { where.push('region_id = ?'); args.push(String(regionId)); }
  if (subjectId) { where.push('subject_id = ?'); args.push(String(subjectId)); }
  if (status) { where.push('status = ?'); args.push(String(status)); }
  if (kind) { where.push('kind = ?'); args.push(String(kind)); }
  if (q) { where.push('(title LIKE ? OR summary LIKE ? OR pattern LIKE ?)'); const like = '%' + String(q) + '%'; args.push(like, like, like); }
  const sql = 'SELECT * FROM memory_scene' + (where.length ? ' WHERE ' + where.join(' AND ') : '') + ' ORDER BY (status = \'active\') DESC, activation DESC, updated_at DESC LIMIT ?';
  const rows = db.prepare(sql).all(...args, Math.max(1, Math.min(200, Number(limit) || 50)));
  const counts = new Map();
  if (rows.length) {
    const ids = rows.map((r) => String(r.id));
    for (const one of db.prepare('SELECT scene_id, COUNT(*) AS n FROM memory_topic_scene WHERE scene_id IN (' + ids.map(() => '?').join(',') + ') GROUP BY scene_id').all(...ids)) {
      counts.set(String(one.scene_id), Number(one.n) || 0);
    }
  }
  return rows.map((r) => ({ ...sceneRow(r), topic_count: counts.get(String(r.id)) || 0 }));
}

// 检索用的两字切分里，虚词/口头语会把「今天」「那个」这类噪声顶上来。
// 只挡最没有信息量的一批；真正的 cue（无机化学/杭州/心形）一个都不挡。
const SCENE_STOP_BIGRAMS = new Set([
  '今天', '昨天', '明天', '现在', '刚才', '一下', '这个', '那个', '这些', '那些', '什么', '怎么',
  '可以', '能不', '不能', '我要', '我想', '我们', '你们', '他们', '你好', '帮我', '你还', '记得',
  '是不', '不是', '就是', '还是', '没有', '已经', '一个', '一次', '上次', '之前', '以后', '时候',
  '的话', '了吗', '了吧', '着吗', '一个', '自己', '有点', '真的', '好像', '知道', '告诉', '看看',
]);

function sceneTokenSet(text) {
  const raw = String(text || '').toLowerCase();
  const out = new Set();
  for (const one of raw.split(/\s+/)) {
    if (!one) continue;
    for (const tok of one.match(/[\u4e00-\u9fa5]{2}|[a-z0-9]{3,}/g) || []) {
      if (SCENE_STOP_BIGRAMS.has(tok)) continue;
      out.add(tok);
    }
    // 中文长词按两字切分；英文/数字整词保留（claude、fes、pdf 不该被切碎）。
    if (/[\u4e00-\u9fa5]{3,}/.test(one)) {
      for (const tok of bigramsOf(one).split(' ')) {
        if (tok.length === 2 && !SCENE_STOP_BIGRAMS.has(tok)) out.add(tok);
      }
    }
  }
  return out;
}

// 情景快照在缓存有效期内会被多次检索复用；按情景对象缓存二元组特征，签名一致才复用。
const SCENE_RANK_FEATURE_CACHE = new WeakMap();
function sceneRankFeatures(scene) {
  const title = String(scene.title || '');
  const cues = Array.isArray(scene.cues) ? scene.cues : [];
  const topics = Array.isArray(scene.topic_titles) ? scene.topic_titles : [];
  const topicTitles = topics.map((x) => x.title);
  const allText = [title, ...cues, String(scene.summary || ''), String(scene.pattern || ''), String(scene.response_hint || ''), ...topicTitles].join(' ');
  const coreText = [...cues, ...topicTitles].join(' ');
  const signature = title + '\u001f' + allText + '\u001f' + coreText;
  const cached = SCENE_RANK_FEATURE_CACHE.get(scene);
  if (cached && cached.signature === signature) return cached;
  const ss = sceneTokenSet(allText);
  const coreCues = sceneTokenSet(coreText);
  const core = coreCues.size ? coreCues : sceneTokenSet(title);
  const titleTokens = sceneTokenSet(title);
  const feature = { signature, ss, core, titleTokens };
  SCENE_RANK_FEATURE_CACHE.set(scene, feature);
  return feature;
}

/**
 * 取某个 owner 名下可参与检索的情景 + 边（只读，一次性给检索缓存预热）。
 * 不跨主体：私聊只取本人，群聊只取群主体 —— 情景里全是原话摘要，不能拿私聊的去群里念。
 */
export function listScenesForOwner({ ownerId = '', limit = 60, db: conn } = {}) {
  const db = conn || openDb();
  const subject = subjectForOwner(ownerId, { db });
  if (!subject) return { subject: null, scenes: [], edges: [] };
  const rows = db.prepare("SELECT * FROM memory_scene WHERE subject_id = ? AND status IN ('active','candidate') AND forget_level < 4 ORDER BY activation DESC, importance DESC, updated_at DESC LIMIT ?")
    .all(String(subject.id), Math.max(1, Math.min(120, Number(limit) || 60)));
  const ids = rows.map((r) => String(r.id));
  const topicTitles = new Map();
  if (ids.length) {
    const ph = ids.map(() => '?').join(',');
    for (const one of db.prepare('SELECT ts.scene_id, ts.topic_id, ts.role, ts.weight, t.title FROM memory_topic_scene ts JOIN topic t ON t.id = ts.topic_id WHERE ts.scene_id IN (' + ph + ')').all(...ids)) {
      const k = String(one.scene_id);
      if (!topicTitles.has(k)) topicTitles.set(k, []);
      topicTitles.get(k).push({ topic_id: String(one.topic_id), title: String(one.title || ''), role: String(one.role || ''), weight: Number(one.weight) || 0 });
    }
  }
  const edges = [];
  if (ids.length) {
    const ph = ids.map(() => '?').join(',');
    for (const e of db.prepare('SELECT * FROM memory_scene_edge WHERE from_scene_id IN (' + ph + ') OR to_scene_id IN (' + ph + ')').all(...ids, ...ids)) {
      edges.push({ ...e, weight: Number(e.weight) || 0, evidence_topic_ids: parseJsonArray(e.evidence_topic_ids) });
    }
  }
  return {
    subject: { id: subject.id, name: subject.name, kind: subject.kind, privacy: subject.privacy },
    scenes: rows.map((r) => degradeSceneForRecall({ ...sceneRow(r), topic_titles: topicTitles.get(String(r.id)) || [] })),
    edges,
  };
}

/** 遗忘等级决定「还记得多少」：2 只剩一句，3 只剩标题+线索，4 已不进检索。 */
function degradeSceneForRecall(scene) {
  const lv = Number(scene.forget_level) || 0;
  if (lv >= 3) return { ...scene, summary: '', pattern: '', response_hint: '', cues: (Array.isArray(scene.cues) ? scene.cues : []).slice(0, 2) };
  if (lv === 2) return { ...scene, summary: String(scene.summary || '').slice(0, 50), pattern: '', response_hint: '' };
  if (lv === 1) return { ...scene, summary: String(scene.summary || '').slice(0, 90), pattern: '', response_hint: String(scene.response_hint || '').slice(0, 40) };
  return scene;
}

/**
 * 纯内存打分：同一个快照可以被每条消息反复用，不查库、不 await。
 * 返回 { hits, related }；hits 按分数降序，related 是沿边扩展的一跳邻居。
 */
export function rankScenesForQuery(query, payload = {}, { limit = 3, related = 2, minScore = 0.3 } = {}) {
  const scenes = Array.isArray(payload && payload.scenes) ? payload.scenes : [];
  const edges = Array.isArray(payload && payload.edges) ? payload.edges : [];
  const q = String(query || '').toLowerCase();
  const qs = sceneTokenSet(q);
  if (!scenes.length || qs.size < 1) return { hits: [], related: [] };
  // 稀有词比「今天/那个」值钱：先在这个人的情景集里算 df，再给每个查询词一个 IDF 权重。
  // 不查库、不读全局语料，所以同一条消息的耗时只跟情景数（≤120）有关。
  const docs = [];
  const implicitTokens = new Map();
  for (const scene of scenes) {
    const feature = sceneRankFeatures(scene);
    const ss = feature.ss;
    // 隐式近邻只看线索/话题标题，没有线索才退回标题：摘要和模式里全是「他/聊天/今天」这类共用词，
    // 标题又是没有空格的长串，按二元组切会切出「差报/销和」这种跨词噪声，把真正的重合稀释掉。
    if (ss.size) {
      docs.push({ scene, ss, titleTokens: feature.titleTokens });
      implicitTokens.set(String(scene.id), feature.core);
    }
  }
  const df = new Map();
  for (const tok of qs) {
    let n = 0;
    for (const one of docs) if (one.ss.has(tok)) n += 1;
    df.set(tok, n);
  }
  const qWeight = new Map();
  let totalWeight = 0;
  for (const tok of qs) {
    const w = 1 + Math.log((docs.length + 1) / ((df.get(tok) || 0) + 1));
    qWeight.set(tok, w);
    totalWeight += w;
  }
  const scored = [];
  for (const { scene, ss, titleTokens } of docs) {
    let overlap = 0;
    let hitWeight = 0;
    for (const tok of qs) {
      if (!ss.has(tok)) continue;
      overlap += 1;
      hitWeight += qWeight.get(tok) || 1;
    }
    const coverage = hitWeight / Math.max(0.001, totalWeight);
    const precision = hitWeight / Math.max(1, Math.min(ss.size, 120) * 1.4);
    // 长句里只要命中一个稀有 cue（考试/杭州/碘晶体），就不该被一堆没命中的口头语稀释掉。
    let bestWeight = 0;
    for (const tok of qs) if (ss.has(tok)) bestWeight = Math.max(bestWeight, qWeight.get(tok) || 1);
    const best = totalWeight > 0 ? Math.min(1, bestWeight / (1 + Math.log(docs.length + 1))) : 0;
    let cueHit = 0;
    for (const cue of (Array.isArray(scene.cues) ? scene.cues : [])) {
      const c = String(cue || '').toLowerCase().trim();
      if (!c || c.length < 2) continue;
      if (q.includes(c)) cueHit = Math.max(cueHit, c.length >= 3 ? 0.42 : 0.32);
    }
    let titleHit = 0;
    for (const tok of qs) if (titleTokens.has(tok)) titleHit += 1;
    titleHit = Math.min(0.18, (titleHit / Math.max(1, titleTokens.size)) * 0.18);
    const score = coverage * 0.5 + precision * 0.2 + best * 0.3 + cueHit + titleHit;
    if (score >= minScore) scored.push({ ...scene, score: Math.round(score * 1000) / 1000, why: { overlap, coverage, cueHit, titleHit } });
  }
  scored.sort((a, b) => b.score - a.score || Number(b.activation || 0) - Number(a.activation || 0));
  const hits = scored.slice(0, Math.max(1, Number(limit) || 3));
  const hitIds = new Set(hits.map((h) => String(h.id)));
  const relatedOut = [];
  const seen = new Set(hitIds);
  const maxRelated = Math.max(0, Number(related) || 0);
  for (const e of edges) {
    let src = null;
    let other = null;
    for (const h of hits) {
      if (String(e.from_scene_id) === String(h.id)) { src = h; other = String(e.to_scene_id); break; }
      if (String(e.to_scene_id) === String(h.id)) { src = h; other = String(e.from_scene_id); break; }
    }
    if (!src || !other || seen.has(other)) continue;
    const target = scenes.find((x) => String(x.id) === other);
    if (!target) continue;
    seen.add(other);
    relatedOut.push({ ...target, score: Math.round(src.score * 0.55 * (Number(e.weight) || 0.5) * 1000) / 1000, via: { sceneId: src.id, title: src.title, kind: e.kind, weight: Number(e.weight) || 0 } });
    if (relatedOut.length >= maxRelated) break;
  }
  // 轻量关联检索（P2）：没有显式边（或边不够）时，用标题/线索的词重合补一跳近邻。
  // 只做纯内存的加权 Jaccard，不查库、不调模型；阈值偏高，宁可少给也不硬凑。
  if (relatedOut.length < maxRelated) {
    const sceneById = new Map(scenes.map((s) => [String(s.id), s]));
    const df = new Map();
    for (const toks of implicitTokens.values()) for (const tok of toks) df.set(tok, (df.get(tok) || 0) + 1);
    const idf = (tok) => Math.log((docs.length + 1) / ((df.get(tok) || 0) + 1)) + 0.15;
    const weightOf = (toks) => {
      let sum = 0;
      for (const tok of toks) sum += idf(tok);
      return sum;
    };
    const scoredRelated = [];
    for (const hit of hits) {
      const a = implicitTokens.get(String(hit.id));
      if (!a || !a.size) continue;
      const aw = weightOf(a);
      for (const target of scenes) {
        const id = String(target.id);
        if (seen.has(id) || hitIds.has(id)) continue;
        const b = implicitTokens.get(id);
        if (!b || !b.size) continue;
        let sharedW = 0;
        let sharedN = 0;
        const shared = [];
        for (const tok of a) {
          if (!b.has(tok)) continue;
          sharedN += 1;
          sharedW += idf(tok);
          if (shared.length < 3) shared.push(tok);
        }
        if (!sharedN) continue;
        const bw = weightOf(b);
        const sim = sharedW / Math.max(0.001, aw + bw - sharedW);
        // 两个短标题只重合一个泛词（化学、考试）不算近邻；要么至少两个词，要么一个很稀有的词。
        if (sim < 0.18 || !(sharedN >= 2 || sharedW >= 2.4)) continue;
        scoredRelated.push({ target, src: hit, sim: Math.round(sim * 1000) / 1000, shared });
      }
    }
    scoredRelated.sort((x, y) => y.sim - x.sim || Number(y.src.score || 0) - Number(x.src.score || 0));
    for (const one of scoredRelated) {
      const id = String(one.target.id);
      if (seen.has(id)) continue;
      if (!sceneById.has(id)) continue;
      seen.add(id);
      relatedOut.push({
        ...one.target,
        score: Math.round(one.src.score * 0.45 * one.sim * 1000) / 1000,
        via: { sceneId: one.src.id, title: one.src.title, kind: 'implicit', weight: one.sim, shared: one.shared },
      });
      if (relatedOut.length >= maxRelated) break;
    }
  }
  return { hits, related: relatedOut };
}

/** 把一次检索结果压成可注入的几行；没有命中返回空串（调用方据此不注入）。 */
export function formatSceneRecallForModel(recall, { maxChars = 380 } = {}) {
  const hits = Array.isArray(recall && recall.hits) ? recall.hits : [];
  const related = Array.isArray(recall && recall.related) ? recall.related : [];
  if (!hits.length && !related.length) return '';
  const lines = ['【可能相关的情景】（不是事实断言，参考就好）'];
  for (const s of hits) {
    const cue = (Array.isArray(s.cues) ? s.cues.slice(0, 4) : []).join('/');
    let one = '·' + String(s.title || '') + (cue ? '｜线索：' + cue : '');
    const gist = String(s.summary || '').replace(/\s+/g, ' ').trim();
    if (gist) one += '｜' + gist.slice(0, 90);
    const hint = String(s.response_hint || '').replace(/\s+/g, ' ').trim();
    if (hint) one += '｜可怎么接：' + hint.slice(0, 50);
    lines.push(one);
  }
  if (related.length) {
    lines.push('（相近的：' + related.map((r) => String(r.title || '')).filter(Boolean).join(' / ') + '）');
  }
  let out = lines.join('\n');
  if (out.length > Number(maxChars)) out = out.slice(0, Number(maxChars)) + '…';
  return out;
}

/**
 * 实时挂载（P2 的确定性部分）：新话题进来时，只按 cue 命中挂到已有情景上，不新建情景。
 * 新建/改写交给每天一次做梦 —— 每条消息都建一个「情景」只会把库变成话题副本。
 * 返回 { linked: [{sceneId,title,weight}] }；命中多条时最多挂 3 条。
 */
export function linkTopicToMatchingScenes({ topicId, db: conn, maxScenes = 3 } = {}) {
  const db = conn || openDb();
  const t = db.prepare('SELECT id, subject_id, title, summary FROM topic WHERE id = ?').get(String(topicId || ''));
  if (!t || !t.subject_id) return { ok: false, reason: 'topic-or-subject-missing', linked: [] };
  const body = String(t.title || '') + ' ' + String(t.summary || '');
  const rows = db.prepare("SELECT * FROM memory_scene WHERE subject_id = ? AND status IN ('active','candidate') AND forget_level < 2 ORDER BY activation DESC, importance DESC LIMIT 60").all(String(t.subject_id));
  const scored = [];
  for (const s of rows) {
    const cues = parseJsonArray(s.cues);
    let hit = 0;
    for (const cue of cues) {
      const c = String(cue || '').trim();
      if (c.length >= 2 && body.includes(c)) hit += c.length >= 3 ? 2 : 1;
    }
    if (!hit) continue;
    scored.push({ id: String(s.id), title: String(s.title || ''), hit, weight: Math.min(1, 0.45 + hit * 0.12) });
  }
  scored.sort((a, b) => b.hit - a.hit);
  const linked = [];
  for (const one of scored.slice(0, Math.max(1, Math.min(5, Number(maxScenes) || 3)))) {
    const r = linkTopicScene({ topicId: String(t.id), sceneId: one.id, role: 'member', weight: one.weight, db });
    if (r.ok) linked.push({ sceneId: one.id, title: one.title, weight: one.weight });
  }
  return { ok: true, linked };
}

export function scenesForTopics(topicIds, { db: conn, limit = 20 } = {}) {
  const db = conn || openDb();
  const ids = (Array.isArray(topicIds) ? topicIds : [topicIds]).map((x) => String(x || '')).filter(Boolean);
  if (!ids.length) return [];
  const rows = db.prepare('SELECT ts.topic_id, ts.role, ts.weight, s.* FROM memory_topic_scene ts JOIN memory_scene s ON s.id = ts.scene_id WHERE ts.topic_id IN (' + ids.map(() => '?').join(',') + ") AND s.status IN ('active','candidate') AND s.forget_level < 4 ORDER BY ts.weight DESC, s.activation DESC LIMIT ?").all(...ids, Math.max(1, Math.min(100, Number(limit) || 20)));
  const seen = new Set();
  const out = [];
  for (const r of rows) {
    if (seen.has(String(r.id))) continue;
    seen.add(String(r.id));
    out.push({ ...sceneRow(r), matched_topic_id: r.topic_id, matched_role: r.role, matched_weight: Number(r.weight) || 0 });
  }
  return out;
}

export function linkTopicScene({ topicId, sceneId, role = 'member', weight = 1, db: conn } = {}) {
  const db = conn || openDb();
  const tid = String(topicId || '').trim();
  const sid = String(sceneId || '').trim();
  if (!tid || !sid) return { ok: false, reason: 'empty' };
  if (!db.prepare('SELECT 1 AS x FROM topic WHERE id = ?').get(tid)) return { ok: false, reason: 'topic-not-found' };
  if (!db.prepare('SELECT 1 AS x FROM memory_scene WHERE id = ?').get(sid)) return { ok: false, reason: 'scene-not-found' };
  const r = ['member', 'evidence'].includes(String(role)) ? String(role) : 'member';
  const w = clampNum(weight, 0, 1, 1);
  db.prepare('INSERT INTO memory_topic_scene (topic_id, scene_id, role, weight, created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(topic_id, scene_id) DO UPDATE SET role = excluded.role, weight = MAX(memory_topic_scene.weight, excluded.weight)')
    .run(tid, sid, r, w, Date.now());
  return { ok: true };
}

export function unlinkTopicScene({ topicId, sceneId, db: conn } = {}) {
  const db = conn || openDb();
  const r = db.prepare('DELETE FROM memory_topic_scene WHERE topic_id = ? AND scene_id = ?').run(String(topicId || ''), String(sceneId || ''));
  return { ok: true, removed: Number(r.changes) || 0 };
}

/** 关联是带类型的图，不是「相关」一条边：contrast 用来做模式分离，sequence 用来连先后。 */
export function upsertSceneEdge({ fromSceneId, toSceneId, kind = 'same_cue', weight = 0.5, evidenceTopicIds = [], note = '', db: conn } = {}) {
  const db = conn || openDb();
  const from = String(fromSceneId || '').trim();
  const to = String(toSceneId || '').trim();
  if (!from || !to) return { ok: false, reason: 'empty' };
  if (from === to) return { ok: false, reason: 'self-edge' };
  if (!SCENE_EDGE_KINDS.includes(String(kind))) return { ok: false, reason: 'bad-kind' };
  for (const id of [from, to]) {
    if (!db.prepare('SELECT 1 AS x FROM memory_scene WHERE id = ?').get(id)) return { ok: false, reason: 'scene-not-found' };
  }
  const id = 'se_' + crypto.createHash('sha1').update(from + '|' + to + '|' + String(kind)).digest('hex').slice(0, 16);
  const w = clampNum(weight, 0, 1, 0.5);
  const ev = JSON.stringify((Array.isArray(evidenceTopicIds) ? evidenceTopicIds : []).map((x) => String(x || '')).filter(Boolean).slice(0, 12));
  const now = Date.now();
  db.prepare('INSERT INTO memory_scene_edge (id, from_scene_id, to_scene_id, kind, weight, evidence_topic_ids, note, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(from_scene_id, to_scene_id, kind) DO UPDATE SET weight = excluded.weight, evidence_topic_ids = excluded.evidence_topic_ids, note = excluded.note, updated_at = excluded.updated_at')
    .run(id, from, to, String(kind), w, ev, String(note || '').slice(0, 120), now, now);
  recalcSceneConnectivity(from, { db });
  recalcSceneConnectivity(to, { db });
  return { ok: true, id };
}

function recalcSceneConnectivity(sceneId, { db }) {
  try {
    const n = Number(db.prepare('SELECT COUNT(*) AS n FROM memory_scene_edge WHERE from_scene_id = ? OR to_scene_id = ?').get(String(sceneId), String(sceneId)).n) || 0;
    db.prepare('UPDATE memory_scene SET connectivity = ? WHERE id = ?').run(n, String(sceneId));
  } catch {}
}

export function listSceneEdges({ sceneId = '', kind = '', limit = 50, db: conn } = {}) {
  const db = conn || openDb();
  const where = [];
  const args = [];
  if (sceneId) { where.push('(from_scene_id = ? OR to_scene_id = ?)'); args.push(String(sceneId), String(sceneId)); }
  if (kind) { where.push('kind = ?'); args.push(String(kind)); }
  const rows = db.prepare('SELECT * FROM memory_scene_edge' + (where.length ? ' WHERE ' + where.join(' AND ') : '') + ' ORDER BY weight DESC, updated_at DESC LIMIT ?')
    .all(...args, Math.max(1, Math.min(200, Number(limit) || 50)));
  return rows.map((r) => ({ ...r, weight: Number(r.weight) || 0, evidence_topic_ids: parseJsonArray(r.evidence_topic_ids) }));
}

export function sceneStats({ db: conn } = {}) {
  const db = conn || openDb();
  const one = (sql) => { try { return Number(db.prepare(sql).get().n) || 0; } catch { return 0; } };
  return {
    total: one('SELECT COUNT(*) AS n FROM memory_scene'),
    active: one("SELECT COUNT(*) AS n FROM memory_scene WHERE status = 'active'"),
    candidate: one("SELECT COUNT(*) AS n FROM memory_scene WHERE status = 'candidate'"),
    episode: one("SELECT COUNT(*) AS n FROM memory_scene WHERE kind = 'episode'"),
    schema: one("SELECT COUNT(*) AS n FROM memory_scene WHERE kind = 'schema'"),
    edges: one('SELECT COUNT(*) AS n FROM memory_scene_edge'),
    links: one('SELECT COUNT(*) AS n FROM memory_topic_scene'),
  };
}

export function formatSceneForModel(scene, { maxChars = 600 } = {}) {
  if (!scene) return '没有这个情景。';
  const lines = [];
  const lv = Number(scene.forget_level) || 0;
  lines.push('［' + (scene.kind === 'schema' ? '模式' : '情景') + '·' + String(scene.title || '') + '］');
  if (scene.cues && scene.cues.length) lines.push('线索：' + scene.cues.join(' / '));
  if (lv >= 3) {
    lines.push('（只记得标题和线索，细节已经淡了）');
  } else {
    if (scene.summary) lines.push(String(scene.summary));
    if (lv < 1 && scene.pattern) lines.push('一般怎么发展：' + String(scene.pattern));
    if (lv < 1 && scene.response_hint) lines.push('可以怎么接：' + String(scene.response_hint));
  }
  if (Array.isArray(scene.topic_ids) && scene.topic_ids.length) lines.push('来源话题：' + scene.topic_ids.slice(0, 8).join(' / '));
  let out = lines.join('\n');
  if (out.length > Number(maxChars)) out = out.slice(0, Number(maxChars)) + '…';
  return out;
}

/** 检索命中或人工查看时记账；activation 只小幅抬，并封顶，防止自己把自己刷成「最重要」。 */
export function touchSceneHit({ sceneId, amount = 0.02, db: conn } = {}) {
  const db = conn || openDb();
  const id = String(sceneId || '');
  const hit = db.prepare('SELECT activation, hit_count FROM memory_scene WHERE id = ?').get(id);
  if (!hit) return { ok: false, reason: 'scene-not-found' };
  const act = Math.min(3, Math.max(0, Number(hit.activation) || 0) + clampNum(amount, 0, 0.2, 0.02));
  db.prepare('UPDATE memory_scene SET activation = ?, hit_count = hit_count + 1, last_hit_at = ? WHERE id = ?').run(act, Date.now(), id);
  return { ok: true, activation: act };
}

export function logSceneRetrieval({ scenes = [], conversationKey = '', ownerId = '', source = 'wake', day = '', db: conn } = {}) {
  const db = conn || openDb();
  const now = Date.now();
  const dk = day || dayKey(now);
  let n = 0;
  for (const one of (Array.isArray(scenes) ? scenes : [])) {
    const id = String(one && one.id ? one.id : one || '');
    if (!id) continue;
    db.prepare('INSERT INTO memory_retrieval_log (scene_id, conversation_key, owner_id, day_key, rank, score, source, at, ref_type, ref_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
      .run(id, String(conversationKey || ''), String(ownerId || ''), dk, Number(one.rank) || 0, Number(one.score) || 0, String(source || 'wake'), now, 'scene', id);
    n += 1;
  }
  return { ok: true, logged: n };
}

/** 话题级 credit：只改被引用情景的 activation，不做逐句重写。 */
export function applySceneCredit({ sceneId, credit = 0, used = false, db: conn } = {}) {
  const db = conn || openDb();
  const id = String(sceneId || '');
  const hit = db.prepare('SELECT activation FROM memory_scene WHERE id = ?').get(id);
  if (!hit) return { ok: false, reason: 'scene-not-found' };
  const c = clampNum(credit, -0.5, 0.5, 0);
  const act = Math.max(0, Math.min(3, (Number(hit.activation) || 0) + c));
  db.prepare('UPDATE memory_scene SET activation = ? WHERE id = ?').run(act, id);
  db.prepare('UPDATE memory_retrieval_log SET used = ?, credit = ? WHERE id = (SELECT id FROM memory_retrieval_log WHERE scene_id = ? ORDER BY at DESC LIMIT 1)')
    .run(used ? 1 : 0, c, id);
  return { ok: true, activation: act };
}

/** 遗忘阶梯只降级、不立刻删：4 = 墓碑，真删由 >90 天的清理任务做。 */
export function setSceneForgetLevel({ sceneId, level = 0, reason = '', db: conn } = {}) {
  const db = conn || openDb();
  const id = String(sceneId || '');
  const lv = Math.max(0, Math.min(4, Math.round(Number(level) || 0)));
  const row = db.prepare('SELECT status FROM memory_scene WHERE id = ?').get(id);
  if (!row) return { ok: false, reason: 'scene-not-found' };
  const status = lv >= 4 ? 'archived' : (String(row.status) === 'archived' ? 'active' : String(row.status));
  db.prepare('UPDATE memory_scene SET forget_level = ?, forgotten_at = ?, status = ?, updated_at = ?, updated_by = ? WHERE id = ?')
    .run(lv, lv >= 4 ? Date.now() : 0, status, Date.now(), 'forget', id);
  return { ok: true, level: lv, status, reason: String(reason || '').slice(0, 80) };
}

/**
 * 时间表保留模式（v8 preserveTimeline）：
 * 不物理删除 topic / topic_msg / topic_participant / search_doc，仅将低活跃度日常话题标为 cold，
 * 从情景活跃表退位，同时保留全量原文与 FTS 倒排索引供随时找回并自动复活。
 */
export function archiveColdTopics({ targetDay, activationThreshold = 0.15, db: conn } = {}) {
  const db = conn || openDb();
  const day = String(targetDay || '').trim();
  if (!day) return { ok: false, reason: 'targetDay required', cooledTopics: 0, deleted: { topics: 0, fragments: 0, cache: 0 } };
  const thresh = clampNum(activationThreshold, 0.01, 0.9, 0.15);
  const info = db.prepare(
    "UPDATE topic SET life_state = 'cold' WHERE day_key <= ? AND tier = 'daily' AND importance < 50 AND activation < ? AND COALESCE(life_state, 'probation') != 'cold'",
  ).run(day, thresh);
  return {
    ok: true,
    targetDay: day,
    preservedTimeline: true,
    cooledTopics: Number(info.changes) || 0,
    deleted: { topics: 0, fragments: 0, cache: 0 },
  };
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
      const sc = db.prepare('SELECT id, activation, life_state FROM memory_scene WHERE id = ?').get(sid);
      if (!sc) return;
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
        const topic = db.prepare('SELECT id, activation, life_state FROM topic WHERE id = ?').get(id);
        if (!topic) continue;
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
          const sc = db.prepare('SELECT id, activation, life_state FROM memory_scene WHERE id = ?').get(sid);
          if (!sc) continue;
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
export function appendMediaCaption({ conversationKey = '', caption = '', windowMs = 15 * 60 * 1000, now = Date.now(), db: conn } = {}) {
  const db = conn || openDb();
  const ck = String(conversationKey || '').trim();
  const cap = String(caption || '').replace(/\s+/g, ' ').trim().slice(0, 120);
  if (!ck || !cap) return { ok: false, reason: 'empty', updatedCacheId: 0, updatedTopicId: '' };
  const ts = Number(now) || Date.now();
  const since = ts - Math.max(60_000, Number(windowMs) || 15 * 60 * 1000);
  let updatedCacheId = 0;
  let updatedTopicId = '';

  runInTransaction(db, () => {
    const cacheRow = db.prepare(
      "SELECT id, text, at FROM cache_msg WHERE conversation_key = ? AND at >= ? AND (text LIKE '%[图片]%' OR kind = 'image') ORDER BY at DESC, id DESC LIMIT 1",
    ).get(ck, since);
    if (cacheRow && !String(cacheRow.text || '').includes(cap)) {
      const nextText = `${String(cacheRow.text || '').trim()}\n${cap}`.trim().slice(0, 1000);
      db.prepare('UPDATE cache_msg SET text = ? WHERE id = ?').run(nextText, cacheRow.id);
      updatedCacheId = Number(cacheRow.id) || 0;
    }

    const tmRow = db.prepare(
      "SELECT tm.id, tm.topic_id, tm.text, t.owner_id, t.title, t.summary, t.ended_at FROM topic_msg tm JOIN topic t ON t.id = tm.topic_id WHERE t.conversation_key = ? AND tm.at >= ? AND tm.text LIKE '%[图片]%' ORDER BY tm.at DESC, tm.id DESC LIMIT 1",
    ).get(ck, since);
    if (tmRow && !String(tmRow.text || '').includes(cap)) {
      const nextTmText = `${String(tmRow.text || '').trim()}\n${cap}`.trim().slice(0, 1000);
      db.prepare('UPDATE topic_msg SET text = ? WHERE id = ?').run(nextTmText, tmRow.id);
      const tid = String(tmRow.topic_id);
      updatedTopicId = tid;
      const curSum = String(tmRow.summary || '');
      if (!curSum || curSum === '[图片]' || curSum.startsWith('[图片]')) {
        const nextSum = (curSum ? `${curSum} ${cap}` : cap).slice(0, 120);
        db.prepare('UPDATE topic SET summary = ? WHERE id = ?').run(nextSum, tid);
      }
      const allMsgs = db.prepare('SELECT text FROM topic_msg WHERE topic_id = ? ORDER BY seq').all(tid);
      const head = db.prepare('SELECT title, summary, owner_id, ended_at FROM topic WHERE id = ?').get(tid);
      const bodyParts = [head?.title || '', head?.summary || '', ...allMsgs.map((r) => String(r.text || '').trim())].filter(Boolean);
      upsertSearchDoc({ refType: 'topic', refId: tid, ownerId: String(head?.owner_id || 'unknown'), at: Number(head?.ended_at) || ts, body: bodyParts.join(' '), db });
    }
  });

  return { ok: true, updatedCacheId, updatedTopicId };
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
