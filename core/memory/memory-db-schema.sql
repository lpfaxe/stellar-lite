-- 记忆库 schema（memory-db.js 打开连接时执行；全部 IF NOT EXISTS，可重复跑）
-- 设计：docs/designs/2026-11-13-memory-refactor-design.md §3

-- ① 缓冲：所有聊天先落盘（唯一高频写入表，只 INSERT + 定期 DELETE）
CREATE TABLE IF NOT EXISTS cache_msg (
  id INTEGER PRIMARY KEY,
  conversation_key TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  speaker_id TEXT NOT NULL DEFAULT '',
  speaker_name TEXT NOT NULL DEFAULT '',
  role TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'text',
  text TEXT NOT NULL DEFAULT '',
  quote_id INTEGER,
  source_message_id TEXT NOT NULL DEFAULT '',
  source_role TEXT NOT NULL DEFAULT '',
  fact_text TEXT NOT NULL DEFAULT '',
  attachment_ids TEXT NOT NULL DEFAULT '[]',
  media_caption TEXT NOT NULL DEFAULT '',
  at INTEGER NOT NULL,
  day_key TEXT NOT NULL,
  process_state TEXT NOT NULL DEFAULT 'new',
  keep INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_cache_day ON cache_msg(day_key, process_state);
CREATE INDEX IF NOT EXISTS idx_cache_owner ON cache_msg(owner_id, at DESC);
CREATE INDEX IF NOT EXISTS idx_cache_conv ON cache_msg(conversation_key, at DESC);

-- ② 话题：一段有头有尾的对话（切分产物）
CREATE TABLE IF NOT EXISTS topic (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  conversation_key TEXT NOT NULL,
  day_key TEXT NOT NULL,
  title TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  tier TEXT NOT NULL DEFAULT 'daily',
  importance INTEGER NOT NULL DEFAULT 0,
  facets TEXT NOT NULL DEFAULT '[]',
  sentiment TEXT NOT NULL DEFAULT '',
  msg_count INTEGER NOT NULL DEFAULT 0,
  started_at INTEGER NOT NULL,
  ended_at INTEGER NOT NULL,
  promoted_at INTEGER,
  promote_reason TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  -- scope（2026-11-15 群聊改造）：direct = 她参与过；ambient = 她只是旁观（群里别人在聊）。
  -- 为什么不用 tier 表达：tier 是「值不值得长期留」，scope 是「我在不在场」，两件事不能混。
  scope TEXT NOT NULL DEFAULT 'direct',
  -- 记忆分区（2026-11-27）：region_01 QQ / 02 好友爱看 / 03 B站 / 04 小镇 / 05 未归类
  region_id TEXT NOT NULL DEFAULT '',
  subject_id TEXT NOT NULL DEFAULT '',
  -- 标题来源：auto=切分机械标题，dream=做梦整理，manual=人改（永不自动覆盖）
  title_source TEXT NOT NULL DEFAULT 'auto',
  dreamed_at INTEGER NOT NULL DEFAULT 0,
  -- v8（Memory v2）：话题活跃度、试用期/冷存/覆盖生命周期、软屏蔽与引用统计
  activation REAL NOT NULL DEFAULT 0.70,
  life_state TEXT NOT NULL DEFAULT 'probation',
  superseded_by TEXT NOT NULL DEFAULT '',
  suppressed INTEGER NOT NULL DEFAULT 0,
  hit_count INTEGER NOT NULL DEFAULT 0,
  last_hit_at INTEGER NOT NULL DEFAULT 0,
  audit_at INTEGER NOT NULL DEFAULT 0,
  activity_state TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_topic_cat ON topic(owner_id, tier, ended_at DESC);
CREATE INDEX IF NOT EXISTS idx_topic_day ON topic(day_key, tier);

-- ②b 话题参与者：一个话题里都有谁说过话（谁说了几条、叫什么）。
--   为什么单独一张表而不是往 topic 塞 JSON：检索是「按人找话题」——「A 问起昨天的事，
--   先查与 A 的私聊话题 + A 在群里参与的话题」。按人查必须能走索引，JSON 里翻不动。
--   群聊里一条 topic 通常有 3~5 个人，行数很小。
CREATE TABLE IF NOT EXISTS topic_participant (
  topic_id TEXT NOT NULL,
  qq TEXT NOT NULL,
  name TEXT NOT NULL DEFAULT '',
  role TEXT NOT NULL DEFAULT 'other',
  msgs INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (topic_id, qq)
);
CREATE INDEX IF NOT EXISTS idx_tp_qq ON topic_participant(qq);
CREATE INDEX IF NOT EXISTS idx_tp_topic ON topic_participant(topic_id);

-- ③ 话题正文：important 话题在这里永久保存（不依赖 cache_msg）
CREATE TABLE IF NOT EXISTS topic_msg (
  id INTEGER PRIMARY KEY,
  topic_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  role TEXT NOT NULL,
  speaker_id TEXT NOT NULL DEFAULT '',
  speaker_name TEXT NOT NULL DEFAULT '',
  text TEXT NOT NULL,
  at INTEGER NOT NULL,
  source_cache_id INTEGER NOT NULL DEFAULT 0,
  fact_text TEXT NOT NULL DEFAULT '',
  source_message_id TEXT NOT NULL DEFAULT '',
  source_role TEXT NOT NULL DEFAULT '',
  attachment_ids TEXT NOT NULL DEFAULT '[]',
  media_caption TEXT NOT NULL DEFAULT '',
  UNIQUE(topic_id, seq)
);
CREATE INDEX IF NOT EXISTS idx_tmsg_topic ON topic_msg(topic_id, seq);

-- ④ 零碎记忆：一句话事实/偏好/忌讳
CREATE TABLE IF NOT EXISTS fragment (
  id INTEGER PRIMARY KEY,
  owner_id TEXT NOT NULL,
  day_key TEXT NOT NULL,
  text TEXT NOT NULL,
  facet TEXT NOT NULL DEFAULT '',
  weight INTEGER NOT NULL DEFAULT 1,
  tier TEXT NOT NULL DEFAULT 'daily',
  topic_id TEXT,
  at INTEGER NOT NULL,
  promoted_at INTEGER,
  -- 零碎收件箱：inbox → deferred → archived；routed_to 记录去了哪（fact:/topic:/subject:）
  region_id TEXT NOT NULL DEFAULT '',
  subject_id TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'inbox',
  routed_to TEXT NOT NULL DEFAULT '',
  resolved_at INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_frag_owner ON fragment(owner_id, tier, at DESC);
CREATE INDEX IF NOT EXISTS idx_frag_day ON fragment(day_key, tier);

-- ⑤ 人物侧写（≤50 字，注入最前面）
CREATE TABLE IF NOT EXISTS profile (
  owner_id TEXT PRIMARY KEY,
  persona TEXT NOT NULL DEFAULT '',
  detail TEXT NOT NULL DEFAULT '',
  tags TEXT NOT NULL DEFAULT '[]',
  source TEXT NOT NULL DEFAULT 'auto',
  confidence INTEGER NOT NULL DEFAULT 0,
  msg_count INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  edited_by TEXT NOT NULL DEFAULT '',
  subject_id TEXT NOT NULL DEFAULT ''
);

-- ⑥ 角色风格参考切片（模块三）
CREATE TABLE IF NOT EXISTS style_slice (
  id INTEGER PRIMARY KEY,
  source TEXT NOT NULL,
  part TEXT NOT NULL,
  kind TEXT NOT NULL,
  tags TEXT NOT NULL DEFAULT '[]',
  mood TEXT NOT NULL DEFAULT '',
  text TEXT NOT NULL,
  chars INTEGER NOT NULL DEFAULT 0,
  enabled INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS idx_style_kind ON style_slice(kind, enabled);

-- ⑦ 全文检索：search_doc 是唯一真相，search_fts 由触发器同步（external content）
CREATE TABLE IF NOT EXISTS search_doc (
  id INTEGER PRIMARY KEY,
  ref_type TEXT NOT NULL,
  ref_id TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  body TEXT NOT NULL,
  bigrams TEXT NOT NULL,
  at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_search_owner ON search_doc(owner_id);
CREATE INDEX IF NOT EXISTS idx_search_ref ON search_doc(ref_type, ref_id);
CREATE VIRTUAL TABLE IF NOT EXISTS search_fts USING fts5(body, content='search_doc', content_rowid='id', tokenize='trigram');
CREATE TRIGGER IF NOT EXISTS search_doc_ai AFTER INSERT ON search_doc BEGIN
  INSERT INTO search_fts(rowid, body) VALUES (new.id, new.body);
END;
CREATE TRIGGER IF NOT EXISTS search_doc_ad AFTER DELETE ON search_doc BEGIN
  INSERT INTO search_fts(search_fts, rowid, body) VALUES('delete', old.id, old.body);
END;
CREATE TRIGGER IF NOT EXISTS search_doc_au AFTER UPDATE ON search_doc BEGIN
  INSERT INTO search_fts(search_fts, rowid, body) VALUES('delete', old.id, old.body);
  INSERT INTO search_fts(rowid, body) VALUES (new.id, new.body);
END;

-- ⑦b 中文 2-gram 倒排索引（v8）：消灭 LIKE '%xx%' 全表扫描，支持 O(log N) BM25 检索
CREATE VIRTUAL TABLE IF NOT EXISTS search_bigram_fts USING fts5(bigrams, content='search_doc', content_rowid='id', tokenize='unicode61');
CREATE TRIGGER IF NOT EXISTS search_doc_bigram_ai AFTER INSERT ON search_doc BEGIN
  INSERT INTO search_bigram_fts(rowid, bigrams) VALUES (new.id, new.bigrams);
END;
CREATE TRIGGER IF NOT EXISTS search_doc_bigram_ad AFTER DELETE ON search_doc BEGIN
  INSERT INTO search_bigram_fts(search_bigram_fts, rowid, bigrams) VALUES('delete', old.id, old.bigrams);
END;
CREATE TRIGGER IF NOT EXISTS search_doc_bigram_au AFTER UPDATE ON search_doc BEGIN
  INSERT INTO search_bigram_fts(search_bigram_fts, rowid, bigrams) VALUES('delete', old.id, old.bigrams);
  INSERT INTO search_bigram_fts(rowid, bigrams) VALUES (new.id, new.bigrams);
END;

-- ⑧ 任务台账（后台任务幂等 + 可观测）
CREATE TABLE IF NOT EXISTS job_state (
  name TEXT PRIMARY KEY,
  day_key TEXT NOT NULL DEFAULT '',
  cursor TEXT NOT NULL DEFAULT '',
  state TEXT NOT NULL DEFAULT 'idle',
  last_run_at INTEGER NOT NULL DEFAULT 0,
  last_error TEXT NOT NULL DEFAULT '',
  stats TEXT NOT NULL DEFAULT '{}'
);

-- ⑨ 元信息（schema 版本 / 新机制启用日）
CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);

-- ⑩ 见闻区（2026-11-13 主人要求）：B站 / QQ好友爱看 两个独立区，不按话题分类。
--   她自己看完后写一条精简总结进来（≤200 字），供「今天在b站看了什么」这类问题优先检索。
--   owner_id 固定 'self'：见闻是「她自己看到的」，不属于某个对话对象，检索不按会话 owner 过滤。
CREATE TABLE IF NOT EXISTS zone_note (
  id INTEGER PRIMARY KEY,
  zone TEXT NOT NULL,
  owner_id TEXT NOT NULL DEFAULT 'self',
  day_key TEXT NOT NULL,
  text TEXT NOT NULL,
  items TEXT NOT NULL DEFAULT '[]',
  source TEXT NOT NULL DEFAULT 'tool',
  at INTEGER NOT NULL,
  region_id TEXT NOT NULL DEFAULT '',
  subject_id TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_zone_at ON zone_note(zone, at DESC);
CREATE INDEX IF NOT EXISTS idx_zone_day ON zone_note(zone, day_key);

-- ⑪ 人物事实（2026-11-13 主人要求：重要记忆不再只靠话题，生日这类私人信息单独存、权重高）
--   为什么单独一张表：
--    · 事实的来源不止对话（主人可在面板直接注入、她可自己写），而且不该被两天窗口删掉；
--    · 同一件事会反复提到（「我生日6月29」说了三遍），必须按 (owner, kind, label) 去重而不是堆行；
--    · 隐私要能分级：谁能看到这条事实由 privacy 决定，不靠名字里有没有「生日」猜。
--   privacy: normal（她自己在群里也能用）/ private（只在跟本人的对话里用）/ secret（只本人私聊 + 面板）
CREATE TABLE IF NOT EXISTS fact (
  id INTEGER PRIMARY KEY,
  owner_id TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'note',
  label TEXT NOT NULL,
  text TEXT NOT NULL,
  privacy TEXT NOT NULL DEFAULT 'private',
  weight INTEGER NOT NULL DEFAULT 3,
  source TEXT NOT NULL DEFAULT 'manual',
  day_key TEXT NOT NULL,
  at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  subject_id TEXT NOT NULL DEFAULT '',
  claim_slot TEXT NOT NULL DEFAULT '',
  claim_value_norm TEXT NOT NULL DEFAULT '',
  claim_revision INTEGER NOT NULL DEFAULT 0,
  claim_status TEXT NOT NULL DEFAULT 'active',
  claim_parent_id INTEGER NOT NULL DEFAULT 0,
  UNIQUE(owner_id, kind, label)
);
CREATE INDEX IF NOT EXISTS idx_fact_owner ON fact(owner_id, weight DESC, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_fact_kind ON fact(kind, updated_at DESC);

-- v9 可更正记忆：fact 是现行值投影；每次说法追加到 revision，不对旧版本做 UPDATE 文本。
-- 关系（尤其是 old → new）和幂等回执单独保存；证据只存主人原话摘录与来源摘要。
CREATE TABLE IF NOT EXISTS memory_claim_revision (
  id INTEGER PRIMARY KEY, claim_id INTEGER NOT NULL, owner_id TEXT NOT NULL, slot_key TEXT NOT NULL,
  revision_no INTEGER NOT NULL, kind TEXT NOT NULL, label TEXT NOT NULL, value_text TEXT NOT NULL,
  value_norm TEXT NOT NULL, privacy TEXT NOT NULL DEFAULT 'private', weight INTEGER NOT NULL DEFAULT 3,
  status TEXT NOT NULL DEFAULT 'active', relation TEXT NOT NULL DEFAULT 'initial', actor TEXT NOT NULL DEFAULT 'owner',
  evidence_id INTEGER NOT NULL DEFAULT 0, source TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL,
  UNIQUE(claim_id, revision_no)
);
CREATE INDEX IF NOT EXISTS idx_claim_rev_owner ON memory_claim_revision(owner_id, status, value_norm);
CREATE TABLE IF NOT EXISTS memory_claim_correction (
  id INTEGER PRIMARY KEY, owner_id TEXT NOT NULL, from_claim_id INTEGER NOT NULL DEFAULT 0, to_claim_id INTEGER NOT NULL DEFAULT 0,
  from_revision_id INTEGER NOT NULL DEFAULT 0, to_revision_id INTEGER NOT NULL DEFAULT 0, relation TEXT NOT NULL,
  old_value TEXT NOT NULL DEFAULT '', new_value TEXT NOT NULL DEFAULT '', actor TEXT NOT NULL DEFAULT 'owner',
  evidence_id INTEGER NOT NULL DEFAULT 0, idempotency_key TEXT NOT NULL, request_hash TEXT NOT NULL,
  result_json TEXT NOT NULL DEFAULT '{}', created_at INTEGER NOT NULL, UNIQUE(owner_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS idx_claim_corr_from ON memory_claim_correction(from_claim_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_claim_corr_to ON memory_claim_correction(to_claim_id, created_at DESC);
CREATE TABLE IF NOT EXISTS memory_claim_evidence (
  id INTEGER PRIMARY KEY, owner_id TEXT NOT NULL, message_excerpt TEXT NOT NULL, message_hash TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '', event_type TEXT NOT NULL DEFAULT '', conversation_key TEXT NOT NULL DEFAULT '',
  session_key TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL,
  source_message_id TEXT NOT NULL DEFAULT '', speaker_id TEXT NOT NULL DEFAULT '',
  message_at INTEGER NOT NULL DEFAULT 0, source_role TEXT NOT NULL DEFAULT '', cache_msg_id INTEGER NOT NULL DEFAULT 0
);

-- ⑫ 记忆分区与主体（2026-11-27）。区域页不存正文，按 region 实时生成；
--    主体页 memory_page 才是「关于这个人/这件事我现在怎么看」。
CREATE TABLE IF NOT EXISTS memory_region (
  code TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  sort INTEGER NOT NULL DEFAULT 0,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS memory_subject (
  id TEXT PRIMARY KEY,
  region_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  external_id TEXT NOT NULL DEFAULT '',
  name TEXT NOT NULL DEFAULT '',
  aliases TEXT NOT NULL DEFAULT '[]',
  privacy TEXT NOT NULL DEFAULT 'normal',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(region_id, kind, external_id)
);
CREATE INDEX IF NOT EXISTS idx_msubject_region ON memory_subject(region_id, updated_at DESC);
CREATE TABLE IF NOT EXISTS memory_page (
  id TEXT PRIMARY KEY,
  region_id TEXT NOT NULL,
  subject_id TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT '',
  links TEXT NOT NULL DEFAULT '[]',
  sources TEXT NOT NULL DEFAULT '[]',
  privacy TEXT NOT NULL DEFAULT 'normal',
  version INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  updated_by TEXT NOT NULL DEFAULT 'dream'
);
CREATE INDEX IF NOT EXISTS idx_mpage_subject ON memory_page(subject_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_mpage_region ON memory_page(region_id, updated_at DESC);
CREATE TABLE IF NOT EXISTS memory_page_history (
  id INTEGER PRIMARY KEY,
  page_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  body TEXT NOT NULL DEFAULT '',
  links TEXT NOT NULL DEFAULT '[]',
  sources TEXT NOT NULL DEFAULT '[]',
  privacy TEXT NOT NULL DEFAULT 'normal',
  reason TEXT NOT NULL DEFAULT '',
  at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_mpage_history ON memory_page_history(page_id, version DESC);
CREATE TABLE IF NOT EXISTS memory_title_history (
  id INTEGER PRIMARY KEY,
  topic_id TEXT NOT NULL,
  old_title TEXT NOT NULL DEFAULT '',
  new_title TEXT NOT NULL DEFAULT '',
  source TEXT NOT NULL DEFAULT '',
  reason TEXT NOT NULL DEFAULT '',
  at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_mtitle_topic ON memory_title_history(topic_id, at DESC);

-- ⑬ 情景层（2026-11-29，schema v6/v7）：episode = 一次经历，schema = 跨经历的模式。
--    scene 不拥有 topic：一条话题可属多个情景，一条情景可收多条话题（多对多）。
--    权重拆四维：activation 会衰减、importance 只由身份/承诺/纠正抬、confidence 是结论可信度、
--    connectivity 是关联度；不要再加一个「总分」单标量，否则误召回会自我强化。
CREATE TABLE IF NOT EXISTS memory_scene (
  id TEXT PRIMARY KEY,
  region_id TEXT NOT NULL DEFAULT 'region_05',
  subject_id TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'episode',
  cues TEXT NOT NULL DEFAULT '[]',
  summary TEXT NOT NULL DEFAULT '',
  pattern TEXT NOT NULL DEFAULT '',
  response_hint TEXT NOT NULL DEFAULT '',
  privacy TEXT NOT NULL DEFAULT 'normal',
  status TEXT NOT NULL DEFAULT 'candidate',
  confidence REAL NOT NULL DEFAULT 0.5,
  activation REAL NOT NULL DEFAULT 1.0,
  importance INTEGER NOT NULL DEFAULT 0,
  connectivity INTEGER NOT NULL DEFAULT 0,
  source TEXT NOT NULL DEFAULT 'manual',
  -- 遗忘阶梯：0 原话 / 1 gist / 2 一句话 / 3 仅索引 / 4 墓碑（90 天后才真删）
  forget_level INTEGER NOT NULL DEFAULT 0,
  forgotten_at INTEGER NOT NULL DEFAULT 0,
  merged_into TEXT NOT NULL DEFAULT '',
  last_hit_at INTEGER NOT NULL DEFAULT 0,
  hit_count INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  updated_by TEXT NOT NULL DEFAULT 'manual',
  -- v8（Memory v2）：试用期/冷存/覆盖生命周期与软屏蔽
  life_state TEXT NOT NULL DEFAULT 'probation',
  superseded_by TEXT NOT NULL DEFAULT '',
  suppressed INTEGER NOT NULL DEFAULT 0,
  activity_state TEXT NOT NULL DEFAULT '',
  UNIQUE(region_id, subject_id, kind, title)
);
CREATE INDEX IF NOT EXISTS idx_scene_region ON memory_scene(region_id, status, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_scene_subject ON memory_scene(subject_id, status, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_scene_activation ON memory_scene(status, activation DESC, updated_at DESC);

CREATE TABLE IF NOT EXISTS memory_topic_scene (
  topic_id TEXT NOT NULL,
  scene_id TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'member',
  weight REAL NOT NULL DEFAULT 1.0,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (topic_id, scene_id)
);
CREATE INDEX IF NOT EXISTS idx_tscene_scene ON memory_topic_scene(scene_id);
CREATE INDEX IF NOT EXISTS idx_tscene_topic ON memory_topic_scene(topic_id);

CREATE TABLE IF NOT EXISTS memory_scene_edge (
  id TEXT PRIMARY KEY,
  from_scene_id TEXT NOT NULL,
  to_scene_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  weight REAL NOT NULL DEFAULT 0.5,
  evidence_topic_ids TEXT NOT NULL DEFAULT '[]',
  note TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(from_scene_id, to_scene_id, kind)
);
CREATE INDEX IF NOT EXISTS idx_sedge_from ON memory_scene_edge(from_scene_id, weight DESC);
CREATE INDEX IF NOT EXISTS idx_sedge_to ON memory_scene_edge(to_scene_id, weight DESC);

-- 检索台账：记「这次唤醒参考了哪些情景」，只记 id 与打分，不让她自报引用。
CREATE TABLE IF NOT EXISTS memory_retrieval_log (
  id INTEGER PRIMARY KEY,
  scene_id TEXT NOT NULL,
  conversation_key TEXT NOT NULL DEFAULT '',
  owner_id TEXT NOT NULL DEFAULT '',
  day_key TEXT NOT NULL DEFAULT '',
  rank INTEGER NOT NULL DEFAULT 0,
  score REAL NOT NULL DEFAULT 0,
  source TEXT NOT NULL DEFAULT 'wake',
  used INTEGER NOT NULL DEFAULT 0,
  credit REAL NOT NULL DEFAULT 0,
  at INTEGER NOT NULL,
  -- v8（Memory v2）：统一记录话题级与情景级引用回写及信号来源
  ref_type TEXT NOT NULL DEFAULT 'scene',
  ref_id TEXT NOT NULL DEFAULT '',
  credit_source TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_rlog_at ON memory_retrieval_log(at DESC);
CREATE INDEX IF NOT EXISTS idx_rlog_scene ON memory_retrieval_log(scene_id, at DESC);
CREATE INDEX IF NOT EXISTS idx_rlog_conv ON memory_retrieval_log(conversation_key, at DESC);

-- ⑭ 高亮原话（2026-11-29，schema v7）：情景不是只有摘要，还要留 2–3 句能撑住它的原话。
--    刻意冗余存一份快照：话题原文 D-3 会被清掉，情景若只存 topic_msg 的引用，过几天就只剩空摘要。
--    这里只存「当时为什么觉得这句重要」的分数与来源，不改写原文。
CREATE TABLE IF NOT EXISTS memory_scene_quote (
  scene_id TEXT NOT NULL,
  topic_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  role TEXT NOT NULL DEFAULT '',
  speaker TEXT NOT NULL DEFAULT '',
  text TEXT NOT NULL,
  score REAL NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (scene_id, topic_id, seq)
);
CREATE INDEX IF NOT EXISTS idx_squote_scene ON memory_scene_quote(scene_id, score DESC);
