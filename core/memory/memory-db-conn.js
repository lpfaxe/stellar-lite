import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { activeMemoryPaths } from './character-persona.js';
import { ensureClaimRows } from './memory-claims.js';

export const SCHEMA_VERSION = 10;
export const DB_FILE_NAME = 'memory.db';

const SCHEMA_FILE = new URL('./memory-db-schema.sql', import.meta.url);
const connections = new Map();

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

/**
 * 单连接写事务：已在事务里就直接加入（由最外层负责提交/回滚），
 * 否则开一个 IMMEDIATE 事务。node:sqlite 的 isTransaction 保证嵌套调用不会重复 BEGIN。
 */
export function runInTransaction(conn, fn) {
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
export function migrateColumns(db) {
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
    ['fact', 'claim_slot', "TEXT NOT NULL DEFAULT ''"],
    ['fact', 'claim_value_norm', "TEXT NOT NULL DEFAULT ''"],
    ['fact', 'claim_revision', 'INTEGER NOT NULL DEFAULT 0'],
    ['fact', 'claim_status', "TEXT NOT NULL DEFAULT 'active'"],
    ['fact', 'claim_parent_id', 'INTEGER NOT NULL DEFAULT 0'],
    ['profile', 'subject_id', "TEXT NOT NULL DEFAULT ''"],
    // v10: immutable source identity and active unfinished work; old blanks remain unverified.
    ['cache_msg','source_message_id',"TEXT NOT NULL DEFAULT ''"],
    ['cache_msg','source_role',"TEXT NOT NULL DEFAULT ''"],
    ['cache_msg','fact_text',"TEXT NOT NULL DEFAULT ''"],
    ['cache_msg','attachment_ids',"TEXT NOT NULL DEFAULT '[]'"],
    ['cache_msg','media_caption',"TEXT NOT NULL DEFAULT ''"],
    ['topic_msg','fact_text',"TEXT NOT NULL DEFAULT ''"],
    ['topic_msg','source_cache_id','INTEGER NOT NULL DEFAULT 0'],
    ['topic_msg','source_message_id',"TEXT NOT NULL DEFAULT ''"],
    ['topic_msg','source_role',"TEXT NOT NULL DEFAULT ''"],
    ['topic_msg','attachment_ids',"TEXT NOT NULL DEFAULT '[]'"],
    ['topic_msg','media_caption',"TEXT NOT NULL DEFAULT ''"],
    ['memory_claim_evidence','source_message_id',"TEXT NOT NULL DEFAULT ''"],
    ['memory_claim_evidence','speaker_id',"TEXT NOT NULL DEFAULT ''"],
    ['memory_claim_evidence','message_at','INTEGER NOT NULL DEFAULT 0'],
    ['memory_claim_evidence','source_role',"TEXT NOT NULL DEFAULT ''"],
    ['memory_claim_evidence','cache_msg_id','INTEGER NOT NULL DEFAULT 0'],
    ['topic','activity_state',"TEXT NOT NULL DEFAULT ''"],
    ['memory_scene','activity_state',"TEXT NOT NULL DEFAULT ''"],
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
  db.exec('DROP INDEX IF EXISTS idx_cache_source_v10');
  db.exec("CREATE UNIQUE INDEX IF NOT EXISTS idx_cache_source_v10_scoped ON cache_msg(conversation_key,role,source_role,speaker_id,source_message_id) WHERE source_message_id<>''");
  db.exec('CREATE INDEX IF NOT EXISTS idx_topic_msg_source_v10 ON topic_msg(source_cache_id,source_message_id)');
  db.exec('CREATE INDEX IF NOT EXISTS idx_topic_msg_speaker_v10 ON topic_msg(source_message_id,source_role,speaker_id)');
  db.exec("CREATE INDEX IF NOT EXISTS idx_evidence_source_v10 ON memory_claim_evidence(source_role,conversation_key,source_message_id)");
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
  // Older v7 external-content documents may predate the trigram virtual table.
  // Rebuild before any trigger tries to delete an unindexed existing row.
  runInTransaction(db,()=>{
    if(db.prepare("SELECT v FROM meta WHERE k='trigram_rebuilt_v10'").get()?.v==='1')return;
    db.exec("INSERT INTO search_fts(search_fts) VALUES('rebuild')");
    db.prepare("INSERT INTO meta(k,v) VALUES('trigram_rebuilt_v10','1') ON CONFLICT(k) DO UPDATE SET v='1'").run();
  });
  ensureClaimRows(db);
  ensureRegions(db);
  // Rebuild old prefix-only documents from existing raw rows, not inferred summaries.
  // Atomic + rerunnable. No source is written, removed, or invented.
  runInTransaction(db, () => {
    const done=db.prepare("SELECT v FROM meta WHERE k='topic_chunk_index_v10'").get();
    if(done?.v==='1')return;
    for(const t of db.prepare("SELECT id,owner_id,title,summary,ended_at FROM topic").iterate()){
      const existing=db.prepare("SELECT body FROM search_doc WHERE ref_type='topic' AND ref_id=? ORDER BY id LIMIT 1").get(t.id);
      upsertSearchDoc({db,refType:'topic',refId:t.id,ownerId:t.owner_id,at:t.ended_at,body:[t.title,t.summary,existing?.body||''].join(' ')});
    }
    db.prepare("INSERT INTO meta(k,v) VALUES('topic_chunk_index_v10','1') ON CONFLICT(k) DO UPDATE SET v='1'").run();
  });
  try {
    db.prepare('INSERT INTO meta(k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v').run('schema_version', String(SCHEMA_VERSION));
    db.prepare('INSERT OR IGNORE INTO meta(k, v) VALUES (?, ?)').run('engine', 'memorydb-v1');
  } catch {}
  connections.set(dbFile, db);
  return db;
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

export function nowMs(at) {
  return Number.isFinite(Number(at)) ? Number(at) : Date.now();
}

export function clampNum(v, min, max, fallback) {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

/** 检索文档 upsert（同一 ref 只留一条，靠 (ref_type, ref_id) 删旧插新）。 */
export function upsertSearchDoc({ refType, refId, ownerId, body, at, db: conn } = {}) {
  const db = conn || openDb();
  let text = String(body || '');
  if(refType==='topic'){
    const raw=db.prepare("SELECT text,media_caption FROM topic_msg WHERE topic_id=? ORDER BY seq").all(String(refId));
    const seen=new Set();
    text=[text,...raw.flatMap(r=>[r.text,r.media_caption])].map(x=>String(x||'').trim()).filter(x=>x&&!seen.has(x)&&seen.add(x)).join(' ');
  }
  const chunks=[];
  // Overlap spans the tokenizer boundary. Distinct documents share the stable topic ID.
  if(refType==='topic'){
    for(let i=0;i<text.length;i+=3400){chunks.push(text.slice(i,i+3600));if(i+3600>=text.length)break;}
  }else chunks.push(text.slice(0,4000));
  if(!chunks.length)chunks.push('');
  runInTransaction(db, () => {
    db.prepare('DELETE FROM search_doc WHERE ref_type = ? AND ref_id = ?').run(String(refType), String(refId));
    const ins=db.prepare('INSERT INTO search_doc (ref_type, ref_id, owner_id, body, bigrams, at) VALUES (?, ?, ?, ?, ?, ?)');
    for(const chunk of chunks)ins.run(String(refType),String(refId),String(ownerId||'unknown'),chunk,bigramsOf(chunk),Number(at)||Date.now());
  });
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

export const SEARCH_SYNONYM_INDEX = (() => {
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
