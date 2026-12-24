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
import {
  openDb, pendingRows, heldRows, segmentRows, insertTopic, insertFragment,
  markRows, dropStaleHeld, pruneWindow, archiveColdTopics, saveJobState, jobState, dayKey, stats,
  promoteTopic, getProfile, upsertProfile, upsertFact, normalizeFactKind, ensureSubjectForOwner, upsertPage, updateTopicTitle, REGIONS,
  listScenes, upsertScene, upsertSceneEdge, setSceneForgetLevel, linkTopicToMatchingScenes, SCENE_EDGE_KINDS,
  refreshSceneQuotes, collectSceneTombstones,
  markMemorySuperseded, listTopicsForAudit,
} from './memory-db.js';
import crypto from 'node:crypto';
import { saveClaim } from './memory-claims.js';
import { verifiedCurrentFact } from './memory-integrity.js';
import { hotTopicSql,hotSceneSql,cutoff } from './memory-access.js';
import { extractFacts, looksFactful } from './memory-facts.js';
import { cleanForMemoryTitle, cleanInboundText, isNoiseOnlyText, normalizeRelativeDatesInText, checkSummaryQuality } from './text-cleaner.js';
import {
  REVIEW_SYSTEM_PROMPT,
  DREAM_SYSTEM_PROMPT,
  SCENE_DREAM_SYSTEM_PROMPT,
  CONSOLIDATE_SYSTEM_PROMPT,
  AUDIT_SYSTEM_PROMPT,
  PROFILE_SYSTEM_PROMPT,
  buildReviewPrompt,
  buildDreamPrompt,
  buildSceneDreamPrompt,
  buildConsolidatePrompt,
  buildAuditPrompt,
  buildProfilePrompt,
  askJsonWithFallback,
} from './memory-worker-prompts.js';

export {
  REVIEW_SYSTEM_PROMPT,
  DREAM_SYSTEM_PROMPT,
  SCENE_DREAM_SYSTEM_PROMPT,
  CONSOLIDATE_SYSTEM_PROMPT,
  AUDIT_SYSTEM_PROMPT,
  PROFILE_SYSTEM_PROMPT,
  buildReviewPrompt,
  buildDreamPrompt,
  buildSceneDreamPrompt,
  buildConsolidatePrompt,
  buildAuditPrompt,
  buildProfilePrompt,
};

const HOLD_MS = 2 * 60 * 60 * 1000;      // 单边段最多挂 2 小时
const MONOLOGUE_MIN_CHARS = 40;          // 单边独白够长才降级成零碎记忆
// 复核时间（本地）：默认 06:30 —— 这台机器 0 点后断电断网、早上 6 点恢复供电，
// 排在 00:05 的作业等于永远不跑。实际值由 config.json 的 memory.window 覆盖。
const WINDOW_HOUR = 6;
const WINDOW_MINUTE = 30;
const WINDOW_DAYS = 14;                    // D-3（2026-11-22 主人：daily 话题留 3 天再清）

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
function verifiedFactSource(db,row){
  const id=Number(row?.source_cache_id||row?.id)||0;
  let stored=id?db.prepare("SELECT id,conversation_key AS ck,owner_id AS oid,speaker_id,role,at,source_message_id,source_role,fact_text,attachment_ids FROM cache_msg WHERE id=?").get(id):null;
  if(!stored&&row?.source_message_id&&row?.source_role&&row?.speaker_id&&row?.at){
    stored=db.prepare("SELECT m.source_cache_id AS id,t.conversation_key AS ck,t.owner_id AS oid,m.speaker_id,m.role,m.at,m.source_message_id,m.source_role,m.fact_text,m.attachment_ids FROM topic_msg m JOIN topic t ON t.id=m.topic_id WHERE m.source_message_id=? AND m.source_role=? AND m.speaker_id=? AND m.at=? AND m.role='user'").get(row.source_message_id,row.source_role,row.speaker_id,row.at)||null;
  }
  // Old rows without persisted raw-text lineage and explicit message identity
  // are historical text only; never manufacture stable personal facts from them.
  if(!stored||stored.role!=='user'||!stored.source_message_id||!stored.source_role||!stored.fact_text||
      !/^\d{5,15}$/.test(String(stored.speaker_id||''))||!/^(private|group):/.test(stored.ck)||
      (stored.ck.startsWith('private:')&&stored.ck!=='private:'+stored.speaker_id))return null;
  if(row.source_message_id && String(row.source_message_id)!==String(stored.source_message_id))return null;
  if(row.source_role && String(row.source_role)!==String(stored.source_role))return null;
  if(row.speaker_id && String(row.speaker_id)!==String(stored.speaker_id))return null;
  if(row.at && Number(row.at)!==Number(stored.at))return null;
  if(row.fact_text && String(row.fact_text)!==String(stored.fact_text))return null;
  try{const a=JSON.parse(String(stored.attachment_ids||'[]'));if(!Array.isArray(a)||a.length)return null;}catch{return null;}
  return stored;
}
function saveVerifiedAutoFact(db,stored,f){
  const owner=String(stored.speaker_id),ck=String(stored.ck),fact={
    kind:normalizeFactKind(f.kind),label:String(f.label||'记录'),text:String(f.text||''),
    privacy:f.privacy==='secret'?'secret':'private',weight:Number(f.weight)||3
  };
  const old=db.prepare('SELECT * FROM fact WHERE owner_id=? AND kind=? AND label=?').get(owner,fact.kind,fact.label);
  const rank={normal:0,private:1,secret:2};
  if(old){
    const same=String(old.text).trim()===fact.text.trim() && String(old.claim_status||'active')==='active';
    if(!same)return {ok:false,code:'fact_conflict_requires_confirmation'};
    if((rank[old.privacy]??-1)>=rank[fact.privacy]&&verifiedCurrentFact(db,old))return {ok:true,id:old.id,duplicate:true};
    if((rank[old.privacy]??-1)>rank[fact.privacy])fact.privacy=old.privacy;
    // The same legacy value with fresh verified source is allowed to acquire a
    // verified revision; an unverified historical projection is never enough.
  }
  const idempotencyKey='auto-raw:'+crypto.createHash('sha256').update(JSON.stringify([stored.source_role,ck,stored.source_message_id,fact.kind,fact.label,fact.text])).digest('hex').slice(0,48);
  return saveClaim({db,ownerId:owner,actor:'auto',source:'auto',relation:'new',...fact,requireEvidence:true,evidenceText:stored.fact_text,sourceExcerpt:stored.fact_text,
    requestId:stored.source_message_id,speakerId:owner,messageAt:stored.at,roleKey:stored.source_role,conversationKey:ck,cacheMsgId:stored.id,
    dayKey:dayKey(Number(stored.at)),sessionKey:ck.startsWith('private:')?'owner:private':ck,eventType:ck.startsWith('group:')?'qq:group-message':'qq:private-message',idempotencyKey});
}
export function extractFactsFromRows(rows = [], { db: conn, log } = {}) {
  const db=conn||openDb(),out={scanned:0,written:0,skipped:0,ids:[]};
  for(const row of rows){
    if(String(row.role||'')!=='user')continue;
    const stored=verifiedFactSource(db,row);if(!stored||!looksFactful(stored.fact_text))continue;
    out.scanned++;
    for(const f of extractFacts(stored.fact_text)){
      try{const r=saveVerifiedAutoFact(db,stored,f);if(r?.ok){if(r.duplicate||r.idempotent)out.skipped++;else{out.written++;if(r.id||r.factId)out.ids.push(r.id||r.factId);}}else out.skipped++;}
      catch{out.skipped++;if(log)log('[记忆] 原话事实写入失败（保留来源，等待核验）');}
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
    "SELECT id, conversation_key AS ck, owner_id AS oid, speaker_id, role, text, at, day_key,source_message_id,source_role,fact_text,attachment_ids FROM cache_msg "
    + "WHERE role = 'user' AND fact_text<>'' AND source_message_id<>'' AND source_role<>'' ORDER BY at DESC LIMIT ?",
  ).all(Number(limit) || 5000);
  const res = extractFactsFromRows(rows, { db, log });
  let facts = 0;
  try { facts = Number(db.prepare("SELECT COUNT(*) AS n FROM fact WHERE claim_status = 'active'").get().n) || 0; } catch {}
  return { ok: true, rows: rows.length, ...res, facts };
}

/** Host-only task lifecycle sync. Activity is derived from verified personal
 * task claims, not from model-generated importance, title or guesswork. */
export function syncVerifiedTaskActivity({db:conn,topicIds=null,claimId=0,now=Date.now()}={}){
  const db=conn||openDb(),ids=Array.isArray(topicIds)?[...new Set(topicIds.map(String))].slice(0,400):null;
  if(ids&&!ids.length)return {ok:true,topics:0,scenes:0};
  const joined=" FROM topic_msg m JOIN topic t ON t.id=m.topic_id JOIN memory_claim_evidence e ON e.source_message_id<>'' AND e.source_message_id=m.source_message_id AND e.source_role=m.source_role AND e.speaker_id=m.speaker_id AND e.message_at=m.at AND e.conversation_key=t.conversation_key JOIN memory_claim_revision r ON r.evidence_id=e.id JOIN fact f ON f.id=r.claim_id AND f.owner_id=e.speaker_id AND f.kind='note' AND f.label LIKE '待办:%'";
  const args=[];let where=" WHERE COALESCE(t.suppressed,0)=0";
  if(ids){where+=" AND t.id IN ("+ids.map(()=>'?').join(',')+")";args.push(...ids);}
  if(Number(claimId)>0){where+=" AND f.id=?";args.push(Number(claimId));}
  const topics=db.prepare("SELECT DISTINCT t.id"+joined+where+" ORDER BY t.ended_at ASC LIMIT 400").all(...args);
  const affectedScenes=new Set();let changed=0,scenes=0;
  for(const {id} of topics){
    const rows=db.prepare("SELECT DISTINCT f.*,r.revision_no AS source_revision"+joined+" WHERE t.id=?").all(id);
    const open=rows.some(r=>r.source_revision===r.claim_revision && verifiedCurrentFact(db,r,now));
    const closed=!open&&rows.some(r=>String(r.claim_status)==='cancelled'&&db.prepare("SELECT 1 ok FROM memory_claim_revision rr JOIN memory_claim_evidence ee ON ee.id=rr.evidence_id WHERE rr.claim_id=? AND rr.revision_no=? AND rr.status='cancelled' AND ee.source_message_id<>'' AND ee.source_role<>'' AND ee.speaker_id=?").get(r.id,r.claim_revision,r.owner_id));
    if(!open&&!closed)continue;
    const state=open?'open':'closed';
    changed+=Number(db.prepare("UPDATE topic SET activity_state=?,importance=CASE WHEN ?='open' THEN MAX(importance,50) ELSE importance END WHERE id=? AND (activity_state<>? OR (?='open' AND importance<50))").run(state,state,id,state,state).changes);
    for(const a of db.prepare('SELECT scene_id FROM memory_topic_scene WHERE topic_id=?').all(id))affectedScenes.add(String(a.scene_id));
  }
  for(const id of affectedScenes){
    const links=db.prepare('SELECT t.activity_state,t.importance FROM memory_topic_scene l JOIN topic t ON t.id=l.topic_id WHERE l.scene_id=? AND COALESCE(t.suppressed,0)=0').all(id);
    const state=links.some(t=>t.activity_state==='open'&&Number(t.importance)>=50)?'open':links.some(t=>t.activity_state==='closed')?'closed':'';
    if(!state)continue;
    scenes+=Number(db.prepare("UPDATE memory_scene SET activity_state=?,importance=CASE WHEN ?='open' THEN MAX(importance,50) ELSE importance END WHERE id=? AND COALESCE(suppressed,0)=0 AND (activity_state<>? OR (?='open' AND importance<50))").run(state,state,id,state,state).changes);
  }
  return {ok:true,topics:changed,scenes};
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
  if(!opts.dryRun)try {syncVerifiedTaskActivity({db,topicIds:out.topics,now:Number(opts.now)||Date.now()});}catch{out.errors.push('task_activity_sync');}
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

/** 判断 JSON 文本是否疑似截断（括号/引号未闭合），绝不放宽解析接受损坏 JSON。 */
function looksTruncatedJson(text) {
  const FENCE = String.fromCharCode(96, 96, 96);
  const raw = String(text || '').trim().split(FENCE + 'json').join('').split(FENCE).join('').trim();
  const start = raw.search(/[\{\[]/);
  if (start < 0) return false;
  const sub = raw.slice(start);
  let inStr = false;
  let escape = false;
  let braces = 0;
  let brackets = 0;
  for (let i = 0; i < sub.length; i += 1) {
    const ch = sub[i];
    if (inStr) {
      if (escape) { escape = false; continue; }
      if (ch === '\\') { escape = true; continue; }
      if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === '{') braces += 1;
    else if (ch === '}') braces -= 1;
    else if (ch === '[') brackets += 1;
    else if (ch === ']') brackets -= 1;
  }
  return inStr || braces > 0 || brackets > 0;
}

export function classifyModelJsonFailure({ text = '', parsed = null, error = null, finishReason = '', validate = null } = {}) {
  if (error) return 'upstream_error';
  if (String(finishReason || '').toLowerCase() === 'length') return 'truncated';
  if (parsed === null || parsed === undefined) {
    const raw = String(text || '').trim();
    if (!raw) return 'unknown';
    if (looksTruncatedJson(raw)) return 'truncated';
    return 'non_json';
  }
  if (typeof parsed !== 'object' || Array.isArray(parsed)) return 'schema_mismatch';
  if (typeof validate === 'function' && !validate(parsed)) return 'schema_mismatch';
  return 'unknown';
}

function isPlainObj(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function isStringArray(v) {
  return Array.isArray(v) && v.every((x) => typeof x === 'string');
}

function isValidConsolidatePayload(obj, { topicIds = null, fragIds = null } = {}) {
  if (!isPlainObj(obj)) return false;
  const arrayKeys = ['topics', 'scenes', 'facts', 'fragments'];
  let hasKnownKey = Object.prototype.hasOwnProperty.call(obj, 'reason');
  if (Object.prototype.hasOwnProperty.call(obj, 'reason') && typeof obj.reason !== 'string') return false;
  for (const k of arrayKeys) {
    if (Object.prototype.hasOwnProperty.call(obj, k)) {
      hasKnownKey = true;
      if (!Array.isArray(obj[k])) return false;
    }
  }
  if (!hasKnownKey) return false;

  if (Array.isArray(obj.topics)) {
    for (const item of obj.topics) {
      if (!isPlainObj(item)) return false;
      const id = typeof item.id === 'string' ? item.id.trim() : '';
      if (!id) return false;
      if (topicIds && !topicIds.has(id)) return false;
      if (item.status !== undefined && !['rewrite','unchanged'].includes(item.status)) return false;
      if (item.title !== undefined && typeof item.title !== 'string') return false;
      if (item.summary !== undefined && typeof item.summary !== 'string') return false;
      if (item.keywords !== undefined && !isStringArray(item.keywords)) return false;
      if (item.importance !== undefined && (!Number.isFinite(Number(item.importance)))) return false;
      if (item.supersedesId !== undefined && typeof item.supersedesId !== 'string') return false;
    }
  }

  if (Array.isArray(obj.scenes)) {
    for (const item of obj.scenes) {
      if (!isPlainObj(item)) return false;
      const title = typeof item.title === 'string' ? item.title.trim() : '';
      if (!title) return false;
      if (!Array.isArray(item.topicIds) || !item.topicIds.length) return false;
      for (const tidRaw of item.topicIds) {
        const tid = typeof tidRaw === 'string' ? tidRaw.trim() : '';
        if (!tid) return false;
        if (topicIds && !topicIds.has(tid)) return false;
      }
      if (item.kind !== undefined && item.kind !== '' && item.kind !== 'episode' && item.kind !== 'schema') return false;
      if (item.cues !== undefined && !isStringArray(item.cues)) return false;
      if (item.summary !== undefined && typeof item.summary !== 'string') return false;
      if (item.pattern !== undefined && typeof item.pattern !== 'string') return false;
      if (item.responseHint !== undefined && typeof item.responseHint !== 'string') return false;
      if (item.response_hint !== undefined && typeof item.response_hint !== 'string') return false;
      if (item.supersedesSceneId !== undefined && typeof item.supersedesSceneId !== 'string') return false;
      if (item.confidence !== undefined && !Number.isFinite(Number(item.confidence))) return false;
      if (item.importance !== undefined && !Number.isFinite(Number(item.importance))) return false;
    }
  }

  if (Array.isArray(obj.facts)) {
    for (const item of obj.facts) {
      if (!isPlainObj(item)) return false;
      const oid = typeof item.ownerId === 'string' ? item.ownerId.trim() : '';
      const text = typeof item.text === 'string' ? item.text.trim() : '';
      if (!oid || !text) return false;
      if (item.topicId !== undefined && typeof item.topicId !== 'string') return false;
      if (item.kind !== undefined && typeof item.kind !== 'string') return false;
      if (item.label !== undefined && typeof item.label !== 'string') return false;
      if (item.privacy !== undefined && item.privacy !== '' && !['normal', 'private', 'secret'].includes(item.privacy)) return false;
    }
  }

  if (Array.isArray(obj.fragments)) {
    for (const item of obj.fragments) {
      if (!isPlainObj(item)) return false;
      const rawId = item.id;
      const id = (typeof rawId === 'number' || (typeof rawId === 'string' && rawId.trim() !== '')) ? Number(rawId) : NaN;
      if (!Number.isFinite(id)) return false;
      if (fragIds && !fragIds.has(id)) return false;
      if (item.status !== undefined && item.status !== '' && !['promoted', 'deferred', 'archived'].includes(String(item.status).toLowerCase())) return false;
      if (item.note !== undefined && typeof item.note !== 'string') return false;
    }
  }

  return true;
}

function readJobStats(row) {
  if (!row?.stats) return {};
  try {
    const obj = JSON.parse(String(row.stats));
    return obj && typeof obj === 'object' ? obj : {};
  } catch {
    return {};
  }
}

function computeJobBackoff({ prevStats = {}, now = Date.now(), minMs = 2 * 60_000, maxMs = 30 * 60_000 } = {}) {
  const prevBackoff = Math.max(0, Number(prevStats?.backoffMs) || 0);
  const backoffMs = prevBackoff ? Math.min(maxMs, prevBackoff * 2) : minMs;
  const failCount = Math.max(0, Number(prevStats?.failCount) || 0) + 1;
  return { failCount, backoffMs, nextRetryAt: now + backoffMs };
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

  const preserveTimeline = true;
  const cand = reviewCandidates({ targetDay, db });
  const reviewed = cand.topics.length + cand.fragments.length;
  if (!reviewed) {
    // 没东西可复核：preserveTimeline=true 时仅冷存低分话题不删原文，不花钱调模型
    const res = opts.dryRun
      ? { ok: true, dryRun: true, deleted: {} }
      : (preserveTimeline ? archiveColdTopics({ targetDay, db, now }) : pruneWindow({ targetDay, trashDir: opts.trashDir, db }));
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
  let errorClass = '';
  let outputLength = 0;
  let modelCalls = 0;
  let finishReason = '';
  const countedAsk = (p) => { modelCalls += 1; return ask(p); };
  try {
    const out = await askJsonWithFallback({
      ask: countedAsk,
      system: REVIEW_SYSTEM_PROMPT,
      user: buildReviewPrompt(cand, windowDays(opts.window)),
      maxTokens: 1200,
      primaryEffort: opts.reasoningEffort || 'none',
      fallbackEffort: 'low',
      parse: parseReviewJson,
    });
    outputLength = Number(out.outputLength) || 0;
    finishReason = String(out.finishReason || '');
    decision = out.parsed;
    if (!decision || typeof decision !== 'object' || Array.isArray(decision)) {
      errorClass = classifyModelJsonFailure({ text: out.text, parsed: decision, finishReason });
      decision = null;
      askError = `${errorClass}:review`;
    }
  } catch (error) {
    errorClass = classifyModelJsonFailure({ error });
    askError = `${errorClass}:review`;
  }
  if (!decision) {
    const prevWin = jobState('window', { db });
    const backoff = computeJobBackoff({ prevStats: readJobStats(prevWin), now });
    try {
      saveJobState('window', {
        state: 'failed',
        lastRunAt: now,
        lastError: askError,
        stats: { stage: 'review', errorClass: errorClass || 'unknown', reviewed, outputLength, modelCalls, failCount: backoff.failCount, backoffMs: backoff.backoffMs, nextRetryAt: backoff.nextRetryAt, lastAttemptDay: check.today || ymd(now) },
      }, { db });
    } catch {}
    log(`[memory] 复核失败（不删除、不推进游标，${Math.round(backoff.backoffMs / 60_000)}m 后重试）：${askError}`);
    return { ok: false, error: askError, errorClass: errorClass || 'unknown', stage: 'review', targetDay, reviewed, outputLength, modelCalls, nextRetryAt: backoff.nextRetryAt, backoffMs: backoff.backoffMs };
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
    const summary = String((item && item.summary) || '').replace(/\s+/g,' ').trim().slice(0,80);
    if(!title&&!summary)continue;
    const original=db.prepare('SELECT text FROM topic_msg WHERE topic_id=? ORDER BY seq').all(id).map(r=>r.text).join('\n');
    if(summary&&!checkSummaryQuality({summary,rawText:original}).ok){errors.push('rewrite_quality:'+id);continue;}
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
      const res = archiveColdTopics({ targetDay, db, now });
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
  return Number.isFinite(n) && n >= 1 && n <= 365 ? n : WINDOW_DAYS;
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
  const preserveTimeline = true;
  try {
    const res = preserveTimeline
      ? archiveColdTopics({ targetDay, db, now })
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
function pendingTopicWhere(db,allowColdBackfill=false) {
  const hasActivity=db.prepare("PRAGMA table_info(topic)").all().some(c=>c.name==='activity_state');
  const open=hasActivity?" OR (activity_state='open' AND importance>=50)":"";
  return "(tier='daily'"+open+") AND COALESCE(dreamed_at,0)=0 AND COALESCE(suppressed,0)=0 AND COALESCE(superseded_by,'')='' AND COALESCE(life_state,'')<>'superseded'"+(allowColdBackfill?'':" AND (COALESCE(life_state,'')<>'cold' AND COALESCE(activity_state,'')<>'closed'"+open+")");
}
function scopeWindow(db) {
  const hasActivity=db.prepare("PRAGMA table_info(topic)").all().some(c=>c.name==='activity_state');
  return hasActivity?"(day_key>=? OR (activity_state='open' AND importance>=50))":"day_key>=?";
}
export function dreamBacklog({targetDay='',db:conn,days=WINDOW_DAYS,now=Date.now(),allowColdBackfill=false}={}){
  const db=conn||openDb(),floor=ymd(now-30*86400000),wanted=targetDay||ymd(now-windowDays({days})*86400000),since=allowColdBackfill?wanted:(wanted<floor?floor:wanted);
  return Number(db.prepare("SELECT COUNT(*) n FROM topic WHERE "+pendingTopicWhere(db,allowColdBackfill)+" AND "+scopeWindow(db)+" AND day_key<=?").get(since,ymd(now))?.n||0);
}

export function dreamCandidates({now=Date.now(),db:conn,days=WINDOW_DAYS,maxTopics=12,maxChars=1200,allowColdBackfill=false}={}){
  const db=conn||openDb(),since=ymd(now-(allowColdBackfill?windowDays({days}):Math.min(30,windowDays({days})))*86400000),today=ymd(now);
  const cap=Math.max(1,Math.min(40,Math.floor(Number(maxTopics)||12))),textMax=Math.max(128,Math.min(6000,Number(maxChars)||1200));
  const topics=db.prepare("SELECT id,owner_id,title,summary,subject_id,region_id,day_key,scope,conversation_key,ended_at,title_source FROM topic WHERE "+pendingTopicWhere(db,allowColdBackfill)+" AND "+scopeWindow(db)+" AND day_key<=? ORDER BY day_key ASC,ended_at ASC,id ASC LIMIT ?").all(since,today,cap);
  const out=[];
  for(const t of topics){
    const msgs=db.prepare('SELECT role,speaker_name,speaker_id,text,at,source_cache_id,source_message_id,source_role,fact_text FROM topic_msg WHERE topic_id=? ORDER BY seq').all(t.id);
    let used=0,partial=false;const lines=[],userEvidence=[],factEvidence=[];
    for(const m of msgs){
      const text=String(m.text||'').replace(/\s+/g,' ').trim();if(!text)continue;
      const prefix=(m.role==='user'?String(m.speaker_name||'对方'):'她')+'：';
      const room=textMax-used-prefix.length;
      if(room<=0){partial=true;break;}
      const slice=text.slice(0,room);lines.push(prefix+slice);used+=prefix.length+slice.length+1;
      if(m.role==='user'&&slice.length===text.length){
        const stored=verifiedFactSource(db,m);
        if(stored&&String(stored.speaker_id)===String(t.owner_id)&&!/(?:假设|如果|假如|转述|引用|比如|据说|听说|开玩笑)/.test(stored.fact_text)){
          userEvidence.push(stored.fact_text);
          for(const fact of extractFacts(stored.fact_text))factEvidence.push({stored,fact});
        }
      }
      if(slice.length!==text.length){partial=true;break;}
    }
    out.push({id:String(t.id),ownerId:String(t.owner_id||''),title:String(t.title||''),summary:String(t.summary||''),subjectId:String(t.subject_id||''),regionId:String(t.region_id||''),dayKey:String(t.day_key||''),scope:String(t.scope||'direct'),conversationKey:String(t.conversation_key||''),endedAt:Number(t.ended_at)||now,titleSource:t.title_source,text:lines.join('\n'),partial,userEvidence,factEvidence});
  }
  const fragments=db.prepare("SELECT id,owner_id,text,facet,status,day_key FROM fragment WHERE COALESCE(status,'inbox') IN ('inbox','deferred') AND day_key>=? AND day_key<=? ORDER BY at ASC,id ASC LIMIT 30").all(since,today).map(r=>({id:Number(r.id),ownerId:String(r.owner_id||''),dayKey:String(r.day_key||''),text:String(r.text||'').slice(0,200),facet:String(r.facet||''),status:String(r.status||'inbox')}));
  return {since,topics:out,fragments};
}

/**
 * 做梦后的情景阶段（P2）：把这一批话题聚成「一次经历 / 一类模式」，并给情景连边。
 * 输入只给 id/标题/摘要，不把原文再喂一遍；输出按主体校验，绝不把两个人的事拼进一个情景。
 */
function relevantHotScenes(cand,db,now,limit=40){
  const out=[],seen=new Set();
  for(const t of cand.topics||[]){
    if(!t.subjectId||!t.conversationKey)continue;
    const rows=db.prepare("SELECT s.* FROM memory_scene s WHERE s.subject_id=? AND s.status IN ('active','candidate') AND "+hotSceneSql('s')+
      " AND EXISTS(SELECT 1 FROM memory_topic_scene l JOIN topic t ON t.id=l.topic_id WHERE l.scene_id=s.id AND t.conversation_key=?)"+
      " AND NOT EXISTS(SELECT 1 FROM memory_topic_scene l LEFT JOIN topic t ON t.id=l.topic_id WHERE l.scene_id=s.id AND (t.id IS NULL OR t.conversation_key<>? OR COALESCE(t.suppressed,0)=1 OR COALESCE(t.superseded_by,'')<>'' OR NOT("+hotTopicSql('t')+")))"+
      " ORDER BY s.updated_at DESC LIMIT ?").all(t.subjectId,cutoff(now),t.conversationKey,t.conversationKey,cutoff(now),limit);
    for(const s of rows){
      if(seen.has(s.id))continue;seen.add(s.id);
      let cues=[];try{cues=JSON.parse(String(s.cues||'[]'));}catch{}
      out.push({id:String(s.id),title:String(s.title||''),kind:String(s.kind||'episode'),cues:Array.isArray(cues)?cues:[]});
    }
  }
  return out.slice(0,60);
}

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
  const existing=relevantHotScenes(cand,db,Date.now(),60);
  return { topics, existing };
}

export async function runDreamScenes({ cand, ask, db: conn, log = () => {}, now = Date.now(), reasoningEffort = '' } = {}) {
  const db = conn || openDb();
  const cand2 = dreamSceneCandidates(cand, { db });
  if (!cand2.topics.length) return { ok: true, scenes: 0, links: 0, edges: 0, empty: true };
  if (typeof ask !== 'function') return { ok: false, skipped: 'model-unavailable', scenes: 0, links: 0, edges: 0 };
  let decision = null;
  try {
    const out = await askJsonWithFallback({
      ask,
      system: SCENE_DREAM_SYSTEM_PROMPT,
      user: buildSceneDreamPrompt(cand2),
      maxTokens: 1400,
      primaryEffort: reasoningEffort || 'none',
      fallbackEffort: 'low',
      parse: parseReviewJson,
    });
    decision = out.parsed;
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
      source: 'dream', updatedBy: 'dream', sources: topicIds, db,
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
  const db=opts.db||openDb(),now=Number(opts.now)||Date.now();
  const due=dreamDue({now,db,window:opts.window});
  if(!opts.force&&!due.due)return {ok:true,skipped:due.reason,topics:0};
  const result=await runConsolidate({...opts,db,now,force:!!opts.force,window:opts.window,maxTopics:opts.maxTopics||12});
  return {...result,pages:0,via:'verified-consolidate',scene:{ok:result.ok!==false,scenes:Number(result.scenes)||0,edges:0}};
}

/**
 * 墓碑真删（P3）：4 级且冻结满 90 天才删；删前一定先写 memory-trash/scene-purge-*.jsonl。
 * 只删墓碑，不碰 active/candidate；单次有上限，避免一次维护卡太久。
 */
export function purgeSceneTombstones({ now=Date.now(), olderThanDays=90, dryRun=false, limit=20, db:conn }={}) {
  const db=conn||openDb();
  const plan=collectSceneTombstones({olderThanDays,now,limit,db}).map(r=>({id:String(r.id),title:String(r.title||''),forgottenAt:Number(r.forgotten_at)||0}));
  // Never automatically destroy original scene rows, quotes, sources or edges.
  return {ok:true,dryRun,candidates:plan.length,purged:0,retained:plan.length,policy:'preserve-originals',plan};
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

  const rows = db.prepare("SELECT id, title, kind, importance, activation, life_state, hit_count, forget_level, created_at, updated_at, updated_by, last_hit_at, suppressed,activity_state FROM memory_scene WHERE status != 'merged' AND forget_level < 4").all();
  const plan = [];
  for (const s of rows) {
    const lv = Number(s.forget_level) || 0;
    const contentAt = String(s.updated_by || '') === 'forget' ? Number(s.created_at) || 0 : Math.max(Number(s.created_at) || 0, Number(s.updated_at) || 0);
    const lastAt=contentAt;
    const ageDays = Math.max(0, (now - lastAt) / 86400000);
    if(ageDays<30||(s.activity_state==='open'&&Number(s.importance)>=50))continue;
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
    const topicRows = db.prepare("SELECT id, activation, life_state, importance, hit_count, created_at,ended_at,activity_state FROM topic WHERE COALESCE(suppressed, 0) = 0 AND COALESCE(life_state, 'probation') != 'superseded'").all();
    const updTopic = db.prepare('UPDATE topic SET activation = ?, life_state = ? WHERE id = ?');
    for (const t of topicRows) {
      const life = String(t.life_state || 'probation');
      const imp = Number(t.importance) || 0;
      const floor = importanceFloor(imp);
      const tHalf = life === 'probation' ? probationHalf : topicHalf;
      const curAct = Number.isFinite(Number(t.activation)) ? Number(t.activation) : 0.70;
      const nextAct = Math.max(floor, curAct * Math.pow(0.5, stepDays / tHalf));
      const ageDays=Math.max(0,(now-(Number(t.ended_at)||Number(t.created_at)||now))/86400000);
      const protectedOpen=t.activity_state==='open'&&imp>=50;
      let nextLife=life;
      if(!protectedOpen&&(ageDays>=30||t.activity_state==='closed')){if(nextLife!=='cold')topicsCooled++;nextLife='cold';}
      else if(nextLife==='cold')nextLife='probation';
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
      const contentAt=String(s.updated_by||'')==='forget'?(Number(s.created_at)||0):Math.max(Number(s.created_at)||0,Number(s.updated_at)||0);
      const ageDays=Math.max(0,(now-(contentAt||now))/86400000);
      const protectedOpen=s.activity_state==='open'&&imp>=50;
      let nextLife=life;
      if(!protectedOpen&&(ageDays>=30||s.activity_state==='closed')){if(nextLife!=='cold')scenesCooled++;nextLife='cold';}
      else if(nextLife==='cold')nextLife='probation';
      updScene.run(nextAct, nextLife, String(s.id));
    }

    for (const one of plan) {
      try{db.prepare("UPDATE memory_scene SET forget_level=?,forgotten_at=CASE WHEN ?>=4 THEN COALESCE(NULLIF(forgotten_at,0),?) ELSE forgotten_at END,status=CASE WHEN ?>=4 THEN 'archived' ELSE status END,life_state='cold' WHERE id=? AND activity_state<>'open'").run(one.to,one.to,now,one.to,one.id);}catch{}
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
export async function runConsolidate({ now = Date.now(), db: conn, ask = null, log = () => {}, force = false, maxTopics = 12, window: win = null, realtime = false, reasoningEffort = '' } = {}) {
  const db = conn || openDb();
  const today = ymd(now);
  const days = windowDays(win);
  const prevCon = jobState('consolidate', { db });
  const prevConStats = readJobStats(prevCon);
  if (!force) {
    if (!realtime && prevCon && String(prevCon.state) === 'done' && String(prevCon.day_key || '') === today) {
      return { ok: true, skipped: 'done-today', topics: 0 };
    }
    if (prevCon && String(prevCon.state) === 'failed' && Number(prevConStats.nextRetryAt) > now) {
      return {
        ok: false,
        skipped: 'backoff',
        errorClass: String(prevConStats.errorClass || 'unknown'),
        stage: 'consolidate',
        nextRetryAt: Number(prevConStats.nextRetryAt),
        backoffMs: Number(prevConStats.backoffMs) || 0,
        topics: 0,
      };
    }
  }
  const cand = dreamCandidates({ now, db, days, maxTopics });
  if (!cand.topics.length && !cand.fragments.length) {
    if (!realtime) {
      try { saveJobState('consolidate', { dayKey: today, cursor: cand.since, state: 'done', lastRunAt: now, lastError: '', stats: { stage: 'consolidate', topics: 0, failCount: 0, backoffMs: 0, nextRetryAt: 0, errorClass: '' } }, { db }); } catch {}
      try { saveJobState('dream', { dayKey: today, cursor: cand.since, state: 'done', lastRunAt: now, lastError: '', stats: { stage: 'dream', topics: 0, via: 'consolidate', failCount: 0, backoffMs: 0, nextRetryAt: 0, errorClass: '' } }, { db }); } catch {}
    }
    return { ok: true, realtime, topics: 0, renamed: 0, scenes: 0, links: 0, facts: 0, fragments: 0, superseded: 0, qualityFlags: 0, empty: true };
  }
  if (typeof ask !== 'function') {
    return { ok: false, skipped: 'model-unavailable', topics: cand.topics.length };
  }

  const existingScenes=relevantHotScenes(cand,db,now,40);
  const existingTopics=[],oldSeen=new Set();
  for(const t of cand.topics.slice(0,12)){
    for(const old of db.prepare("SELECT t.id,t.owner_id,t.day_key,t.title FROM topic t WHERE t.owner_id=? AND t.conversation_key=? AND COALESCE(t.dreamed_at,0)>0 AND "+hotTopicSql('t')+" ORDER BY t.ended_at DESC LIMIT 8").all(t.ownerId,t.conversationKey,cutoff(now))){
      if(oldSeen.has(old.id))continue;oldSeen.add(old.id);
      existingTopics.push({id:String(old.id),ownerId:String(old.owner_id),dayKey:String(old.day_key),title:String(old.title||'').slice(0,20)});
    }
  }
  const userPrompt = buildConsolidatePrompt({ cand, existingTopics, existingScenes });

  let decision = null;
  let askError = '';
  let errorClass = '';
  let outputLength = 0;
  let modelCalls = 0;
  let finishReason = '';
  const validTopicIds = new Set(cand.topics.map((t) => String(t.id)));
  const validFragIds = new Set(cand.fragments.map((x) => Number(x.id)));
  const validatePayload = (obj) => isValidConsolidatePayload(obj, { topicIds: validTopicIds, fragIds: validFragIds });
  const countedAsk = (p) => { modelCalls += 1; return ask(p); };
  try {
    const out = await askJsonWithFallback({
      ask: countedAsk,
      system: CONSOLIDATE_SYSTEM_PROMPT,
      user: userPrompt,
      maxTokens: 2200,
      primaryEffort: reasoningEffort || 'none',
      fallbackEffort: 'low',
      parse: parseReviewJson,
    });
    outputLength = Number(out.outputLength) || 0;
    finishReason = String(out.finishReason || '');
    const candidateParsed = out.parsed;
    if (!candidateParsed || !validatePayload(candidateParsed)) {
      errorClass = classifyModelJsonFailure({ text: out.text, parsed: candidateParsed, finishReason, validate: validatePayload });
      askError = `${errorClass}:consolidate`;
      decision = null;
    } else {
      decision = candidateParsed;
    }
  } catch (error) {
    errorClass = classifyModelJsonFailure({ error });
    askError = `${errorClass}:consolidate`;
  }
  if (!decision || typeof decision !== 'object') {
    const backoff = computeJobBackoff({ prevStats: prevConStats, now });
    if (!realtime) {
      try {
        saveJobState('consolidate', {
          state: 'failed',
          lastRunAt: now,
          lastError: askError,
          stats: {
            stage: 'consolidate',
            errorClass: errorClass || 'unknown',
            topics: cand.topics.length,
            fragments: cand.fragments.length,
            outputLength,
            modelCalls,
            failCount: backoff.failCount,
            backoffMs: backoff.backoffMs,
            nextRetryAt: backoff.nextRetryAt,
            lastAttemptDay: today,
          },
        }, { db });
      } catch {}
    }
    log(`[memory] 整理失败（不写、不推进游标，${Math.round(backoff.backoffMs / 60_000)}m 后重试）：${askError} topics=${cand.topics.length} len=${outputLength} calls=${modelCalls}`);
    return {
      ok: false,
      realtime,
      error: askError,
      errorClass: errorClass || 'unknown',
      stage: 'consolidate',
      topics: cand.topics.length,
      fragments: cand.fragments.length,
      outputLength,
      modelCalls,
      failCount: backoff.failCount,
      backoffMs: backoff.backoffMs,
      nextRetryAt: backoff.nextRetryAt,
    };
  }

  const byId=new Map(cand.topics.map(t=>[t.id,t]));
  const outcomes=new Map(cand.topics.map(t=>[t.id,{id:t.id,status:'missing',reason:'model_omitted_candidate'}]));
  const writes=new Map(),factPlans=[],scenePlans=[],fragmentPlans=[];
  const failed=(id,reason)=>{if(byId.has(id))outcomes.set(id,{id,status:'failed',reason});};
  const quality=(sum,t)=>checkSummaryQuality({summary:sum,rawText:normalizeRelativeDatesInText(t.text||'',t.endedAt),allowedNumbers:String(t.dayKey||'').split('-')});
  for(const item of (Array.isArray(decision.topics)?decision.topics:[])){
    const id=String(item.id).trim(),t=byId.get(id);
    if(writes.has(id)||outcomes.get(id)?.status==='failed'){failed(id,'duplicate_candidate_result');continue;}
    const unchanged=item.status==='unchanged';
    const summary=unchanged?t.summary:normalizeRelativeDatesInText(String(item.summary||''),t.endedAt).slice(0,80);
    const title=unchanged?t.title:String(item.title||'').trim().slice(0,24);
    if(!t.text||!title||!quality(summary,t).ok||/\[CQ:/i.test(title)){failed(id,'summary_quality');continue;}
    writes.set(id,{item,t,summary,title,unchanged});
    outcomes.set(id,{id,status:'ready',reason:''});
  }
  const norm=x=>String(x||'').replace(/\s+/g,' ').trim().replace(/[。！？!？；;]+$/,'').trim();
  const evidenceMatches=(f,t)=>String(f.ownerId)===t.ownerId ? (t.factEvidence||[]).filter(x=>
    normalizeFactKind(f.kind)===x.fact.kind && String(f.label||'').trim()===x.fact.label && norm(f.text)===norm(x.fact.text)):[];
  for(const f of (Array.isArray(decision.facts)?decision.facts.slice(0,10):[])){
    const requested=String(f.topicId||'').trim();
    const matches=cand.topics.flatMap(t=>(!requested||t.id===requested)?evidenceMatches(f,t).map(e=>({id:t.id,...e})):[]);
    if(!matches.length){
      const affected=requested&&byId.has(requested)?[requested]:cand.topics.filter(t=>t.ownerId===String(f.ownerId)).map(t=>t.id);
      for(const id of (affected.length?affected:[...byId.keys()]))failed(id,'unsupported_fact');
      continue;
    }
    // Repeated raw evidence of one already equal fact is idempotent; choose the
    // earliest source from the bounded authorized candidate set.
    matches.sort((a,b)=>Number(a.stored.at)-Number(b.stored.at));
    factPlans.push(matches[0]);
  }
  for(const item of (Array.isArray(decision.scenes)?decision.scenes.slice(0,8):[])){
    const ids=[...new Set(item.topicIds.map(x=>String(x).trim()))].slice(0,6),topics=ids.map(id=>byId.get(id));
    if(!ids.length||topics.some(t=>!t)||new Set(topics.map(t=>t.subjectId)).size!==1||
       new Set(topics.map(t=>t.regionId)).size!==1||new Set(topics.map(t=>t.conversationKey)).size!==1||!topics[0].subjectId){
      for(const id of ids)failed(id,'scene_scope_mismatch');
      continue;
    }
    const raw=topics.map(t=>normalizeRelativeDatesInText(t.text||'',t.endedAt)).join('\n');
    const supplied=String(item.summary||'').trim();
    if(supplied&&!checkSummaryQuality({summary:supplied,rawText:raw,allowedNumbers:topics.flatMap(t=>String(t.dayKey||'').split('-'))}).ok){for(const id of ids)failed(id,'scene_quality');continue;}
    scenePlans.push({item,ids,first:topics[0],summary:supplied||topics.map(t=>writes.get(t.id)?.summary||'').filter(Boolean).join('；').slice(0,120)});
  }
  const seenFragments=new Set();
  for(const f of (Array.isArray(decision.fragments)?decision.fragments.slice(0,60):[])){
    const id=Number(f.id);
    if(seenFragments.has(id))continue;
    seenFragments.add(id);fragmentPlans.push(f);
  }
  let renamed=0,scenes=0,links=0,facts=0,factsSkipped=0,fragments=0,superseded=0,supersedeDeferred=0;
  const savepointName='consolidate_batch_v1';
  let finalStats=null,resultOk=false,resultBackoff=null;
  try{
    db.exec('SAVEPOINT '+savepointName);
    for(const [id,w] of writes){
      if(outcomes.get(id).status!=='ready')continue;
      db.exec('SAVEPOINT consolidate_candidate');
      let renamedHere=0,factsHere=0,skippedHere=0,superHere=0,deferredHere=0;
      try{
        if(!w.unchanged){
          const r=updateTopicTitle({topicId:id,title:w.title,summary:w.summary,keywords:Array.isArray(w.item.keywords)?w.item.keywords:[],source:'dream',reason:realtime?'consolidate-rt':'consolidate',db});
          if(!r?.ok){
            const cur=db.prepare('SELECT title,summary FROM topic WHERE id=?').get(id);
            if(!(r?.reason==='dream-newer'&&cur?.title===w.title&&cur?.summary===w.summary))throw Object.assign(Error('topic_update_failed'),{candidateReason:r?.reason||'topic_update_failed'});
          }else renamedHere++;
        }
        const imp=Number(w.item.importance);
        if(Number.isFinite(imp)&&imp>0)db.prepare('UPDATE topic SET importance=MAX(importance,?) WHERE id=?').run(Math.min(100,Math.round(imp)),id);
        // A model may propose a replacement but only explicit evidence in the
        // same participant/domain and a named earlier event can authorize it.
        const oldId=String(w.item.supersedesId||'').trim();
        if(oldId&&oldId!==id){
          const old=db.prepare('SELECT * FROM topic WHERE id=?').get(oldId),name=String(old?.title||'').trim();
          const explicit=w.t.userEvidence.some(raw=>/(取消|改成|换成|不再|作废|更正)/.test(raw)&&name.length>=4&&raw.includes(name));
          if(old&&explicit&&old.owner_id===w.t.ownerId&&old.subject_id===w.t.subjectId&&old.conversation_key===w.t.conversationKey&&Number(old.ended_at)<w.t.endedAt){
            if(!markMemorySuperseded({refType:'topic',oldId,newId:id,db})?.ok)throw Error('topic_supersede_failed');
            superHere++;
          }else deferredHere++;
        }
        for(const f of factPlans.filter(x=>x.id===id)){
          const saved=saveVerifiedAutoFact(db,f.stored,f.fact);
          if(saved?.ok!==true)throw Object.assign(Error('fact_upsert_failed'),{candidateReason:saved?.code||'fact_upsert_failed'});
          if(saved.duplicate||saved.idempotent||saved.outcome==='reaffirmed')skippedHere++;else factsHere++;
        }
        db.exec('RELEASE SAVEPOINT consolidate_candidate');
        renamed+=renamedHere;facts+=factsHere;factsSkipped+=skippedHere;superseded+=superHere;supersedeDeferred+=deferredHere;
        outcomes.set(id,{id,status:w.unchanged?'unchanged':'completed',reason:''});
      }catch(err){
        db.exec('ROLLBACK TO SAVEPOINT consolidate_candidate');db.exec('RELEASE SAVEPOINT consolidate_candidate');
        if(!err?.candidateReason)throw err;
        failed(id,String(err.candidateReason).slice(0,80));
      }
    }
    for(const plan of scenePlans){
      if(plan.ids.some(id=>!['completed','unchanged'].includes(outcomes.get(id)?.status)))continue;
      const item=plan.item,cues=(Array.isArray(item.cues)?item.cues:[]).map(x=>String(x||'').trim().slice(0,12)).filter(Boolean).slice(0,6);
      const res=upsertScene({regionId:plan.first.regionId,subjectId:plan.first.subjectId,title:String(item.title||'').trim().slice(0,20),
        kind:item.kind==='schema'?'schema':'episode',cues,summary:plan.summary.slice(0,120),pattern:String(item.pattern||'').slice(0,100),
        responseHint:String(item.responseHint||item.response_hint||'').slice(0,80),status:'active',confidence:Math.max(0,Math.min(1,Number(item.confidence)||0.6)),
        importance:Math.max(0,Math.min(100,Number(item.importance)||30)),source:'dream',updatedBy:'dream',sources:plan.ids,db});
      if(!res?.ok){for(const id of plan.ids)failed(id,res?.reason||'scene_upsert_failed');continue;}
      scenes++;links+=Number(res.linked)||0;
      refreshSceneQuotes({sceneId:res.id,max:3,db});
      if(item.supersedesSceneId)supersedeDeferred++;
    }
    // Fragments are archival labels, not facts. Only real provided fragment IDs
    // may be modified; no fabricated text or timeline replacement.
    for(const item of fragmentPlans){
      const id=Number(item.id),status=String(item.status||'').toLowerCase();
      if(!['promoted','archived','deferred'].includes(status))continue;
      const note=String(item.note||'').slice(0,120);
      const info=status==='promoted'?db.prepare("UPDATE fragment SET status='promoted',tier='important',routed_to=?,promoted_at=?,resolved_at=? WHERE id=?").run(note,now,now,id):
        db.prepare('UPDATE fragment SET status=?,routed_to=?,resolved_at=? WHERE id=?').run(status,note,now,id);
      if(Number(info.changes)!==1)throw Error('fragment_update_failed');
      fragments++;
    }
    syncVerifiedTaskActivity({db,topicIds:[...byId.keys()],now});
    const mark=db.prepare('UPDATE topic SET dreamed_at=? WHERE id=? AND COALESCE(dreamed_at,0)=0 AND COALESCE(suppressed,0)=0');
    for(const r of outcomes.values())if(['completed','unchanged'].includes(r.status)&&Number(mark.run(now,r.id).changes)!==1)throw Error('topic_mark_failed');
    const candidateResults=[...outcomes.values()];
    resultOk=candidateResults.every(r=>['completed','unchanged'].includes(r.status));
    const qualityFlags=candidateResults.filter(r=>r.reason==='summary_quality'||r.reason==='scene_quality').length;
    finalStats={stage:'consolidate',topics:cand.topics.length,completed:candidateResults.filter(r=>['completed','unchanged'].includes(r.status)).length,
      renamed,scenes,links,facts,factsSkipped,fragments,superseded,supersedeDeferred,qualityFlags,outputLength,modelCalls,candidateResults};
    // Partial success never advances the batch's successful day/cursor. Good
    // candidates are idempotently marked; omitted/rejected ones remain pending.
    if(!resultOk)resultBackoff=computeJobBackoff({prevStats:prevConStats,now});
    if(!realtime){
      if(resultOk){
        const extra={...finalStats,failCount:0,backoffMs:0,nextRetryAt:0,errorClass:''};
        saveJobState('consolidate',{dayKey:today,cursor:cand.since,state:'done',lastRunAt:now,lastError:'',stats:extra},{db});
        saveJobState('dream',{dayKey:today,cursor:cand.since,state:'done',lastRunAt:now,lastError:'',stats:{...extra,stage:'dream',via:'consolidate'}},{db});
      }else{
        const extra={...finalStats,...resultBackoff,errorClass:'candidate_incomplete',lastAttemptDay:today};
        saveJobState('consolidate',{state:'failed',lastRunAt:now,lastError:'candidate_incomplete',stats:extra},{db});
        saveJobState('dream',{state:'failed',lastRunAt:now,lastError:'candidate_incomplete',stats:{...extra,stage:'dream',via:'consolidate'}},{db});
      }
    }
    db.exec('RELEASE SAVEPOINT '+savepointName);
  }catch(err){
    try{db.exec('ROLLBACK TO SAVEPOINT '+savepointName);}catch{}
    try{db.exec('RELEASE SAVEPOINT '+savepointName);}catch{}
    const backoff=computeJobBackoff({prevStats:prevConStats,now}),code='write_failed:consolidate';
    if(!realtime)try{saveJobState('consolidate',{state:'failed',lastRunAt:now,lastError:code,stats:{stage:'consolidate',errorClass:'write_failed',topics:cand.topics.length,outputLength,modelCalls,...backoff}},{db});}catch{}
    return {ok:false,realtime,error:code,errorClass:'write_failed',stage:'consolidate',topics:cand.topics.length,renamed:0,scenes:0,links:0,facts:0,fragments:0,superseded:0,qualityFlags:0,outputLength,modelCalls,...backoff,errors:[code],candidateResults:[...byId.keys()].map(id=>({id,status:'failed',reason:'write_failed'}))};
  }
  log('[memory] 三合一整理：候选 '+cand.topics.length+'、已核对 '+finalStats.completed+'、待重试 '+(cand.topics.length-finalStats.completed));
  return {ok:resultOk,realtime,...finalStats,...(resultBackoff||{}),errorClass:resultOk?'':'candidate_incomplete',errors:resultOk?[]:['candidate_incomplete']};
}

/**
 * 概要抽查第 3 层（仅针对 hit_count >= minHits 的高频记忆）：
 * 夜间批量拉取原文比对一次，有偏差则静默重写并记 audit_at，避免错误概要长期误导。
 */
export async function runSummaryAudit({ now = Date.now(), db: conn, ask = null, log = () => {}, minHits = 3, limit = 5, reasoningEffort = '' } = {}) {
  const db = conn || openDb();
  const cands = listTopicsForAudit({ minHits, limit, db });
  if (!cands.length || typeof ask !== 'function') return { ok: true, checked: 0, fixed: 0 };

  let decision = null;
  try {
    const out = await askJsonWithFallback({
      ask,
      system: AUDIT_SYSTEM_PROMPT,
      user: buildAuditPrompt(cands),
      maxTokens: 900,
      primaryEffort: reasoningEffort || 'none',
      fallbackEffort: 'low',
      parse: parseReviewJson,
    });
    decision = out.parsed;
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
    const meta=byId.get(id);
    if(!meta || typeof a.accurate!=='boolean')continue;
    if(a.accurate===false){
      if(!String(a.fixedSummary||'').trim())continue;
      const anchored=normalizeRelativeDatesInText(String(a.fixedSummary).trim(),meta.endedAt).slice(0,80);
      if(!checkSummaryQuality({summary:anchored,rawText:normalizeRelativeDatesInText(meta.rawText||'',meta.endedAt)}).ok)continue;
      const r=updateTopicTitle({topicId:id,summary:anchored,source:'audit',reason:'audit',db});
      if(r.ok)fixed++;else continue;
    }
    try { if(Number(markAudit.run(now,id).changes)===1)checked++; } catch {}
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

/** 每日侧写：有模型通道才跑；每人一次调用，失败不影响别人。 */
export async function runProfiles(opts = {}) {
  const db = opts.db || openDb();
  const log = typeof opts.log === 'function' ? opts.log : () => {};
  const now = Number(opts.now) || Date.now();
  const today = ymd(now);
  const ask = typeof opts.ask === 'function' ? opts.ask : null;
  const cands = profileCandidates({ db });
  if (!ask) return { ok: false, skipped: 'model-unavailable', candidates: cands.length };
  if (!cands.length) return { ok: true, skipped: 'no-candidates', candidates: 0 };
  const done = [];
  const errors = [];
  let totalCalls = 0;
  let lastOutputLen = 0;
  let lastErrorClass = '';
  for (const cand of cands.slice(0, 6)) {
    try {
      const user = buildProfilePrompt(cand);
      const attempts = [
        { maxTokens: 1200, reasoningEffort: opts.reasoningEffort || 'none' },
        { maxTokens: 1800, reasoningEffort: 'low', note: '只输出一行合法 JSON，不要写解释。' },
      ];
      let obj = null;
      let persona = '';
      let lastText = '';
      let lastFinish = '';
      for (const attempt of attempts) {
        totalCalls += 1;
        const rawResp = await ask({
          system: PROFILE_SYSTEM_PROMPT,
          user: attempt.note ? user + '\n\n' + attempt.note : user,
          maxTokens: attempt.maxTokens,
          reasoningEffort: attempt.reasoningEffort,
        });
        if (rawResp && typeof rawResp === 'object' && !Array.isArray(rawResp)) {
          lastText = String(rawResp.text ?? rawResp.content ?? '');
          lastFinish = String(rawResp.finishReason || rawResp.finish_reason || '');
        } else {
          lastText = String(rawResp || '');
          lastFinish = '';
        }
        lastOutputLen = lastText.length;
        const parsed = parseProfileJson(lastText);
        const got = String((parsed.obj && parsed.obj.persona) || '').replace(/\s+/g, ' ').trim().slice(0, 50);
        // 抠到 persona 才算这遍成立；只有 detail 的 JSON 也要再试一次。
        if (parsed.obj && got) { obj = parsed.obj; persona = got; break; }
      }
      if (!obj) {
        lastErrorClass = classifyModelJsonFailure({ text: lastText, parsed: null, finishReason: lastFinish });
        throw new Error(`${lastErrorClass}:profile`);
      }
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
      if (!lastErrorClass) lastErrorClass = classifyModelJsonFailure({ error });
      errors.push(cand.ownerId + ': ' + (error && error.message && /^(non_json|truncated|schema_mismatch|upstream_error|unknown):/.test(error.message) ? error.message : `${lastErrorClass}:profile`));
    }
  }
  const prevProf = jobState('profile', { db });
  if (errors.length) {
    const backoff = computeJobBackoff({ prevStats: readJobStats(prevProf), now });
    try {
      saveJobState('profile', {
        state: 'failed',
        lastRunAt: now,
        lastError: errors[0] || '',
        stats: { stage: 'profile', errorClass: lastErrorClass || 'unknown', candidates: cands.length, written: done.length, outputLength: lastOutputLen, modelCalls: totalCalls, failCount: backoff.failCount, backoffMs: backoff.backoffMs, nextRetryAt: backoff.nextRetryAt, lastAttemptDay: today },
      }, { db });
    } catch {}
    if (done.length) log('[memory] 侧写更新 ' + done.length + ' 人');
    log(`[memory] 侧写失败（${Math.round(backoff.backoffMs / 60_000)}m 后重试）：${lastErrorClass || 'unknown'} candidates=${cands.length} calls=${totalCalls}`);
    return { ok: false, errorClass: lastErrorClass || 'unknown', stage: 'profile', candidates: cands.length, written: done.length, owners: done, errors, outputLength: lastOutputLen, modelCalls: totalCalls, nextRetryAt: backoff.nextRetryAt, backoffMs: backoff.backoffMs };
  }
  try {
    saveJobState('profile', {
      dayKey: today,
      state: 'done',
      lastRunAt: now,
      lastError: '',
      stats: { stage: 'profile', errorClass: '', candidates: cands.length, written: done.length, outputLength: lastOutputLen, modelCalls: totalCalls, failCount: 0, backoffMs: 0, nextRetryAt: 0 },
    }, { db });
  } catch {}
  if (done.length) log('[memory] 侧写更新 ' + done.length + ' 人');
  return { ok: true, candidates: cands.length, written: done.length, owners: done, errors, outputLength: lastOutputLen, modelCalls: totalCalls };
}
