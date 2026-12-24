import {ensureReview,currentGuard,detectCorrection,detectContinuityDirective,usableFacts} from './truth.js';
import fs from 'node:fs';
import {archiveSearch,archiveReadMessage,archiveZone,hotTopic,hotScene,topicVisible,sceneVisible,pageVisible,cutoff,explicitArchiveRequest,zonedDay} from './memory-access.js';
import path from 'node:path';
import { characterPaths } from '../paths.js';
import {
  openDb,
  closeDb,
  append,
  appendSelf,
  ownerIdForKey,
  catalog,
  formatCatalogForModel,
  readTopic,
  formatTopicForModel,
  updateTopicTitle,
  listFacts,
  searchFacts,
  upsertFact,
  deleteFact,
  saveManualFact,
  saveClaim,
  claimHistory,
  listInvalidatedClaimTexts,
  suppressInvalidatedRecall,
  factStats,
  formatFactsForModel,
  getProfile,
  upsertProfile,
  listProfiles,
  recentTopics,
  listZoneNotes,
  insertZoneNote,
  upsertDailyZoneNote,
  deleteZoneNote,
  zoneStats,
  listStyleSlicesAll,
  setStyleSliceEnabled,
  search as searchMemoryDb,
  stats,
  promoteTopic,
  ensureRegions,
  listRegions,
  regionStats,
  listSubjects,
  ensureSubjectForOwner,
  subjectForOwner,
  listPages,
  getPage,
  upsertPage,
  pageHistory,
  formatPageForModel,
  listScenes,
  getScene,
  upsertScene,
  listSceneEdges,
  listSceneQuotes,
  listScenesForOwner,
  rankScenesForQuery,
  formatSceneRecallForModel,
  formatSceneForModel,
  touchSceneHit,
  logSceneRetrieval,
  creditMemoryUsage,
  appendMediaCaption as appendMediaCaptionDb,
  setMemorySuppressed,
  markMemorySuperseded,
  memoryLifecycleStats,
  setSceneForgetLevel,
  sceneStats,
  syncFriendFacts,
  tokenizeSearchQuery,
  expandSearchTokens,
  isPureGreetingQuery,
  analyzeQueryText,
  extractHitSnippet,
  jobState,
} from './memory-db.js';
import { extractFacts, looksFactful } from './memory-facts.js';
import { isNoiseOnlyText } from './text-cleaner.js';
import { rememberRecall, queueSceneCredit, flushSceneLog } from './memory-scene-log.js';
import {
  runSplit,
  runDream,
  runReview,
  runProfiles,
  runSceneMaintenance,
  runConsolidate,
  runSummaryAudit,
  dreamBacklog,
  dreamCandidates,extractFactsFromRows,syncVerifiedTaskActivity,
} from './memory-worker.js';
import {dualTrackRetrieve,formatCompactSummaryPack,isHighRiskPrecisionQuery,extractTimeWindow} from './retrieval-v2.js';
import {
  detectStyleTags,
  pickStyleSlices,
  renderStyleRefBlock,
  nextStyleStreak,
} from './style-refs.js';

const SCENE_CACHE_TTL_MS = 60_000;
const JOB_NAMES = ['split', 'consolidate', 'dream', 'review', 'window', 'profile', 'scene-forget'];

function rewriteLegacyToolNames(text) {
  return String(text || '')
    .replace(/stellar_memory_catalog/g, 'memory(action="catalog")')
    .replace(/stellar_memory_topic/g, 'memory(action="read_topic")')
    .replace(/stellar_memory_search/g, 'memory(action="search")')
    .replace(/stellar_memory_zone\(action=list\)/g, 'memory(action="zone_notes")');
}

function isPageAllowedForAudience(page, { audience = 'group', ownerId = '' } = {}) {
  if (!page) return false;
  if (audience === 'owner') return true;
  const priv = String(page.privacy || 'normal');
  if (priv === 'secret') return false;
  if (priv === 'private') return false;
  return true;
}

export class MemoryService {
  constructor(paths, cfg = {}, logger = null) {
    this.paths = paths;
    this.cfg = cfg;
    this.logger = logger;
    this.dbFile = this._resolveDbFile(cfg);
    this.sceneCache = new Map();
    this.turnRecalled = new Map();
    this._styleCache = { at: 0, slices: [] };
    this._styleStreak = new Map();
    this._maintenanceRunning = false;
    this._lightIndexFailCount = 0;
    this._lightIndexLastError = '';
    this._lightIndexLastErrorAt = 0;
    this._lightIndexWarnAt = 0;
    this._ensureSchema();
  }

  _resolveDbFile(cfg = this.cfg) {
    const custom = String(cfg?.memory?.dbFile || '').trim();
    if (custom) {
      const resolved = path.resolve(this.paths.dataDir, custom);
      const dataRoot = path.resolve(this.paths.dataDir);
      if (resolved === dataRoot || resolved.startsWith(dataRoot + path.sep)) {
        return resolved;
      }
    }
    return characterPaths(this.paths, cfg?.characterId || 'deepseek').memoryDbFile;
  }

  _ensureSchema() {
    try {
      const conn = openDb({ file: this.dbFile });
      ensureRegions(conn); ensureReview(conn);
    } catch {}
  }

  _invalidateCache() {
    this.sceneCache.clear();
    this._styleCache = { at: 0, slices: [] };
  }

  syncConfig(nextCfg = {}) {
    this.cfg = nextCfg;
    const nextFile = this._resolveDbFile(nextCfg);
    if (nextFile !== this.dbFile) {
      this.close();
      this.dbFile = nextFile;
      this._invalidateCache();
      this._ensureSchema();
    }
    return this.dbFile;
  }

  db() {
    return openDb({ file: this.dbFile });
  }

  close() {
    closeDb({ file: this.dbFile });
    this._invalidateCache();
  }

  appendMessage(entry = {}) {
    try {
      const conn=this.db();
      const res=append({...entry,db:conn});
      // Only the stored authenticated direct utterance can seed a memory fact.
      if(!res.replayed&&res.id){
        const row=conn.prepare('SELECT id,conversation_key AS ck,owner_id AS oid,speaker_id,role,fact_text,text,source_message_id,source_role,attachment_ids,at,day_key FROM cache_msg WHERE id=?').get(res.id);
        if(row?.fact_text&&row.source_message_id&&row.source_role)extractFactsFromRows([row],{db:conn});
      }
      return res;
    }catch(err){this.logger?.warn('tools','memory.append.error',{error:err?.message??String(err)});return {ok:false};}
  }

  appendSelf(entry = {}) {
    try {
      return appendSelf({ ...entry, db: this.db() });
    } catch (err) {
      this.logger?.warn('tools', 'memory.appendSelf.error', { error: err?.message ?? String(err) });
      return { ok: false };
    }
  }

  recordTurnRecalledIds(conversationKey = '', ids = []) {
    const ck = String(conversationKey || '').trim();
    if (!ck) return 0;
    const clean = (Array.isArray(ids) ? ids : [ids])
      .map((x) => String(x || '').trim())
      .filter((x) => /^(?:tp_|sc_)/.test(x));
    if (!clean.length) return 0;
    const now = Date.now();
    const prev = this.turnRecalled.get(ck);
    const idsSet = prev && (now - prev.at < 30 * 60 * 1000) ? prev.ids : new Set();
    for (const id of clean) idsSet.add(id);
    if (this.turnRecalled.size >= 200 && !this.turnRecalled.has(ck)) {
      const oldest = this.turnRecalled.keys().next().value;
      if (oldest !== undefined) this.turnRecalled.delete(oldest);
    }
    this.turnRecalled.set(ck, { at: now, ids: idsSet });
    return idsSet.size;
  }

  creditTurnUsage({ conversationKey = '', ownerId = '', explicitIds = [], readIds = [], replyText = '', now = Date.now() } = {}) {
    try {
      const ck = String(conversationKey || '').trim();
      const oid = String(ownerId || ownerIdForKey(ck) || '').trim();
      const conn = this.db();
      const rec = ck ? this.turnRecalled.get(ck) : null;
      const recalledSet = rec && (now - rec.at < 30 * 60 * 1000) ? rec.ids : null;

      const rawExplicit = [...new Set((Array.isArray(explicitIds) ? explicitIds : []).map((x) => String(x || '').trim()).filter((x) => /^(?:tp_|sc_)/.test(x)))];
      // 有本轮召回记录时，强制校验显式 ID 必须来自真实召回/读取集合，防止模型幻觉编 ID 抬权
      const validExplicit = recalledSet && recalledSet.size > 0
        ? rawExplicit.filter((id) => recalledSet.has(id))
        : [];
      const explicitSet = new Set(validExplicit);

      const rawRead = [...new Set((Array.isArray(readIds) ? readIds : []).map((x) => String(x || '').trim()).filter((x) => /^(?:tp_|sc_)/.test(x)))];
      const remainingRead=rawRead.filter(id=>recalledSet?.has(id)&&!explicitSet.has(id));

      const explicitRes = validExplicit.length
        ? creditMemoryUsage({ conversationKey: ck, ownerId: oid, ids: validExplicit, source: 'tool_ids', now, db: conn })
        : { ok: true, creditedTopics: 0, creditedScenes: 0, skippedCooldown: 0 };
      const readRes = remainingRead.length
        ? creditMemoryUsage({ conversationKey: ck, ownerId: oid, ids: remainingRead, source: 'read_topic', now, db: conn })
        : { ok: true, creditedTopics: 0, creditedScenes: 0, skippedCooldown: 0 };

      let fallbackQueued = 0;
      if (!validExplicit.length && !remainingRead.length && ck && String(replyText || '').trim()) {
        const fb = queueSceneCredit({ conversationKey: ck, text: String(replyText) });
        fallbackQueued = Number(fb?.queued) || 0;
        if (fallbackQueued > 0) {
          flushSceneLog({ db: conn }).catch(() => {});
        }
      }
      if (explicitRes.creditedScenes || readRes.creditedScenes) this.sceneCache.clear();
      return { ok: true, explicit: explicitRes, read: readRes, fallbackQueued };
    } catch (err) {
      this.logger?.warn?.('brain', 'memory.credit_turn.error', { error: err?.message ?? String(err) });
      return { ok: false, error: err?.message ?? String(err) };
    }
  }

  appendMediaCaption(entry={}) {
    try {
      return appendMediaCaptionDb({...entry,db:this.db()});
    } catch (err) {
      this.logger?.warn?.('brain', 'memory.media_caption.error', { error: err?.message ?? String(err) });
      return { ok: false, error: err?.message ?? String(err) };
    }
  }

  _getScenePayloadCached(ownerId, conn) {
    const key = String(ownerId || '').trim();
    if (!key) return { subject: null, scenes: [], edges: [] };
    const hit = this.sceneCache.get(key);
    if (hit && Date.now() - hit.at < SCENE_CACHE_TTL_MS) {
      return hit.payload;
    }
    const payload = listScenesForOwner({ ownerId: key, limit: 60, db: conn });
    this.sceneCache.set(key, { at: Date.now(), payload });
    return payload;
  }

  /**
   * 极轻记忆索引（按原版 Stellar Schema v7 分层拼装）：
   * 1) 人物侧写（<=120 字）
   * 2) 重要事实（群聊严格屏蔽 private/secret）
   * 3) 情景联想召回（基于当前消息打分，写检索台账，不泄漏私密情景）
   * 4) 记忆分区与主体页目录（带出五区统计与主体页标题）
   * 5) 回忆关键词检索索引提示
   */
  buildLightIndex({ conversationKey = '', queryText = '', audience = 'group', peerId = '', maxChars = 600, selfId = '', sessionKey = '', recentUserTexts = [], historyMessages = [], observe = true, deferObservation = null, now = Date.now() } = {}) {
    try {
      const conn = this.db();
      const oid = ownerIdForKey(conversationKey) || 'self';
      const cap = Math.max(180, Math.min(1200, Number(maxChars) || 600));
      const parts = [];
      let recallObservation=null;
      let usedChars = 0;
      const pushPart = (block) => {
        const clean = String(block || '').trim();
        if (!clean || usedChars >= cap) return;
        const left = cap - usedChars - (parts.length ? 1 : 0);
        if (left <= 16) return;
        const sliced = clean.length > left ? clean.slice(0, left - 1).trimEnd() + '…' : clean;
        parts.push(sliced);
        usedChars += sliced.length + (parts.length > 1 ? 1 : 0);
      };

      const qText = String(queryText || '').trim();
      const queryAnalysis = analyzeQueryText(qText);
      const greeting = queryAnalysis.greeting || (qText.length > 0 && isNoiseOnlyText(qText));
      // 近 2 轮实体补全：代词追问/短句实词不足时，拼接最近 2 条非寒暄用户文本一起检索
      let effectiveQuery = qText;
      const isVagueFollowup = qText.length <= 16 && (/(?:那个|这个|刚才|上面|前面|后来|之后|结果|那家|这家)/.test(qText) || queryAnalysis.tokens.length < 2);
      if (!greeting && isVagueFollowup && Array.isArray(recentUserTexts) && recentUserTexts.length) {
        const ctxExtra = recentUserTexts
          .map((t) => String(t || '').replace(/^\[[^\]]+\]\s*/, '').replace(/\s+/g, ' ').trim())
          .filter((t) => t && t !== qText && !isPureGreetingQuery(t))
          .slice(-2)
          .join(' ')
          .slice(0, 120);
        if (ctxExtra) effectiveQuery = `${qText} ${ctxExtra}`.trim();
      }

      const invalidated = currentGuard(conn,oid).old;
      const prof = getProfile(oid, { db: conn });
      const profRaw = prof?.persona ? `［侧写］${String(prof.persona).trim().slice(0, 120)}` : '';
      const profText=audience==='owner'&&profRaw&&prof?.source==='manual'?'［侧写］（人工印象，不是已核验证据）'+String(prof.persona).slice(0,120):'';

      const factAudience = audience === 'owner' ? 'owner' : 'self';
      const rawGroupFacts = listFacts({ ownerId: oid, limit: 200, privacy:audience==='owner'?'':'normal', db: conn });
      const rawFacts = Array.isArray(rawGroupFacts) ? [...rawGroupFacts] : [];
      const cleanPeerId = String(peerId || '').trim();
      if (String(conversationKey || '').startsWith('group:') && /^\d{4,15}$/.test(cleanPeerId)) {
        const peerNormalFacts = listFacts({ ownerId: cleanPeerId, limit: 200, privacy:'normal', db: conn });
        const seenFactIds = new Set(rawFacts.map((f) => f?.id).filter((id) => id != null));
        for (const f of peerNormalFacts) {
          if (f && f.id != null && !seenFactIds.has(f.id)) {
            seenFactIds.add(f.id);
            rawFacts.push(f);
          }
        }
      }
      let prioritizedFacts = rawFacts;
      if (!greeting && effectiveQuery && prioritizedFacts.length > 0) {
        const matched = searchFacts({
          q: effectiveQuery,
          ownerId: oid,
          scope: 'current',
          visibleToOwnerId: audience==='owner'?oid:'',
          limit: 4,
          db: conn,
        });
        if (Array.isArray(matched) && matched.length) {
          const seenId = new Set();
          const ordered = [];
          for (const f of matched) {
            if (f && !seenId.has(f.id)) { seenId.add(f.id); ordered.push(f); }
          }
          for (const f of prioritizedFacts) {
            if (f && !seenId.has(f.id)) { seenId.add(f.id); ordered.push(f); }
          }
          prioritizedFacts = ordered;
        }
      }
      prioritizedFacts=usableFacts(prioritizedFacts,conn,oid);
      const factText = prioritizedFacts.length
        ? formatFactsForModel(prioritizedFacts, {
            audience: factAudience,
            ownerId: oid,
            maxChars: Math.max(100, Math.floor(cap * 0.35)),
          })
        : '';

      // 目录只在空查询预览时注入；普通提问/寒暄不输出目录，不为折叠哈希白跑全目录统计。
      let catText = '';
      if (!qText) {
        const cat = catalog({ ownerId: oid, limit: 20, db: conn });
        const safePages = Array.isArray(cat.pages)
          ? cat.pages.filter((p) => isPageAllowedForAudience(p, { audience, ownerId: oid }))
          : [];
        const staticPre = [profText, factText].filter(Boolean).join('\n');
        const remainForCat = Math.max(120, cap - Math.min(cap - 120, staticPre.length));
        catText = rewriteLegacyToolNames(formatCatalogForModel({ ...cat, persona: '', pages: safePages }, {
          titles: 6,
          maxChars: remainForCat,
          regionNames: true,
          compactHint: true,
          ownerQQ: String(this.cfg.ownerQQ || ''),
          selfId: String(selfId || ''),
        }));
      }

      // Fold only if the complete identical facts/profile are present in retained model history.
      // A preview, a failed projection or a compaction-discarded anchor cannot consume a turn.
      const staticPayload=[profText,factText].filter(Boolean).join('\n');
      const anchorHead='\n\n【记忆索引（详情用 memory 工具按需查）】\n';
      let foldStatic=false;
      if(sessionKey && staticPayload && !catText && !invalidated.length){
        const prior=(Array.isArray(historyMessages)?historyMessages:[]).filter(m=>m?.role==='user'&&typeof m.eventText==='string').slice(-7);
        foldStatic=prior.some(m=>{
          const body=typeof m.content==='string'?m.content:m.content?.[0]?.text;
          if(typeof body!=='string'||!body.startsWith('【现在】'))return false;
          const i=body.indexOf(anchorHead), eventAt=body.indexOf('\n\n【当前事件（');
          if(i<0||eventAt<0||i>=eventAt)return false;
          const block=body.slice(i+anchorHead.length,eventAt);
          return block===staticPayload||block.startsWith(staticPayload+'\n');
        });
      }

      if (foldStatic) {
        pushPart('【侧写/硬事实/目录同本会话前文，未变更】');
      } else {
        if (profText) pushPart(profText);
        if (factText) pushPart(factText);
        if (factText && invalidated.length) pushPart('〔现行优先：以上是有效值；回顾里已失效的旧说法不要执行，memory claim_history 可查更正链〕');
      }

      // 动态记忆段（纯寒暄静音跳过，普通对话不再硬塞无关目录，命中回忆才给带日期紧凑概要包）
      const requestedWindow=explicitArchiveRequest(qText)?extractTimeWindow(qText,now):null;
      const oldArchiveRequest=Boolean(requestedWindow?.hasTime&&requestedWindow.endMs<cutoff(now));
      if(oldArchiveRequest)pushPart('历史回顾需使用 memory archive_search 明确日期 '+requestedWindow.startDay+' 至 '+requestedWindow.endDay+'，核对原文，不凭近况猜测。');
      if(!greeting&&effectiveQuery&&!oldArchiveRequest){
        const rawPayload = this._getScenePayloadCached(oid, conn);
        const queryTokens = effectiveQuery === qText ? queryAnalysis.tokens : tokenizeSearchQuery(effectiveQuery);
        const res = dualTrackRetrieve({
          db: conn,
          ownerId: oid,
          query: effectiveQuery,
          now,
          audience,
          ownerQQ: String(this.cfg?.ownerQQ || ''),
          sceneLimit: 2,
          topicLimit: 4,
          minRelevance: 0.25,
          scenePayload: rawPayload,
          precomputedQueryTokens: queryTokens,
        });

        if (res.scenes.length || res.relatedScenes.length) {
          const recallRaw = formatSceneRecallForModel(
            { hits: res.scenes, related: res.relatedScenes },
            { maxChars: Math.max(120, Math.floor(cap * 0.35)), includeIds:true },
          );
          const recallText=recallRaw;
          if (recallText) {
            pushPart(recallText);
            recallObservation={scenes:res.scenes,topics:[]};
          }
        }

        const packRaw = formatCompactSummaryPack(res, { maxChars: Math.max(180, Math.min(340, Math.floor(cap * 0.45))) });
        const pack=packRaw;
        if (pack) {
          pushPart(pack);
          recallObservation=recallObservation||{scenes:[],topics:[]};
          recallObservation.topics=res.topics;
        }
      }

      // 仅在空问句预览时附带目录；常规聊天与纯寒暄不做无关目录倾倒，显著节约动态 token
      if (!foldStatic && !qText && catText) {
        pushPart(catText);
      }

      const text = parts.join('\n').trim();
      const result=text.length>cap?text.slice(0,cap-1).trimEnd()+'…':text;
      if(recallObservation){
        const commit=(actual=result)=>{
          try {
            const scenes=recallObservation.scenes.filter(h=>String(actual).includes(h.id));
            const topics=recallObservation.topics.filter(t=>String(actual).includes(t.id));
            if(scenes.length){
              logSceneRetrieval({scenes:scenes.map((h,i)=>({id:h.id,rank:i+1,score:h.score})),conversationKey,ownerId:oid,source:'wake',db:conn});
              rememberRecall(conversationKey,oid,scenes,Date.now());
            }
            this.recordTurnRecalledIds(conversationKey,[...scenes,...topics].map(h=>h.id));
          }catch{}
        };
        if(typeof deferObservation==='function')deferObservation(commit);
        else if(observe)commit();
      }
      return result;
    } catch (error) {
      this._lightIndexFailCount += 1;
      this._lightIndexLastError = error && error.message ? error.message : String(error);
      this._lightIndexLastErrorAt = Date.now();
      if (this._lightIndexLastErrorAt - this._lightIndexWarnAt >= 60000) {
        this._lightIndexWarnAt = this._lightIndexLastErrorAt;
        try {
          this.logger?.warn?.('brain', 'memory.light_index_failed', { error: this._lightIndexLastError, failures: this._lightIndexFailCount });
        } catch {}
      }
      return '';
    }
  }

  /** Current scoped claim projection independent of any truncated session (no duplicated historical raw messages). */
  buildContinuityIndex({conversationKey='',audience='group',queryText='',maxChars=480}={}){
    const owner=String(this.cfg?.ownerQQ||'');
    if(audience!=='owner'||!owner||conversationKey!=='private:'+owner||isPureGreetingQuery(queryText)||!String(queryText).trim())return '';
    try{
      const db=this.db();
      const rows=db.prepare("SELECT f.*, COALESCE(r.evidence_id,0) AS evidence_id FROM fact f LEFT JOIN memory_claim_revision r ON r.claim_id=f.id AND r.revision_no=f.claim_revision WHERE f.owner_id=? AND f.claim_status='active' AND (f.kind='promise' OR (f.kind='note' AND (f.label LIKE '%决定%' OR f.label LIKE '%待办%' OR f.label LIKE '%任务%' OR f.label LIKE '%约定%' OR f.label LIKE '%计划%' OR f.label LIKE '%安排%' OR f.label LIKE '%目标%'))) ORDER BY f.updated_at DESC,f.id DESC").all(owner);
      const allowed=usableFacts(rows,db,owner).filter(r=>['owner_claim','owner_correction','manual','panel','reviewed'].includes(r.source));
      const terms=tokenizeSearchQuery(queryText), query=String(queryText).toLowerCase();
      const relevant=r=>{const h=(r.label+' '+r.text).toLowerCase();return (query.includes(r.label.toLowerCase())?5:0)+terms.filter(t=>h.includes(t)).length*2;};
      const candidates=allowed.filter(r=>relevant(r)>0||(/待办|决定|约定|计划|进度|继续|上次|还记得/.test(queryText)&&/待办|决定|约定|计划|任务|安排|目标/.test(r.label)));
      candidates.sort((a,b)=>relevant(b)-relevant(a)||b.weight-a.weight||b.updated_at-a.updated_at||a.id-b.id);
      if(!candidates.length)return '';
      const cap=Math.max(180,Math.min(800,Number(maxChars)||480));
      const lines=['【现行长期决定/未完成约定（主人确认的事实版本；按需 memory facts_list/claim_history 复核）】'];
      for(const r of candidates){
        const date=new Date(Number(r.updated_at)||0).toISOString().slice(0,10);
        const line='#'+r.id+' v'+r.claim_revision+' '+date+' ['+r.source+(r.evidence_id?' 证据#'+r.evidence_id:'')+'] '+r.label+'：'+r.text;
        if(lines.join('\n').length+line.length+1>cap)continue;
        lines.push(line);
        if(lines.length>=5)break;
      }
      return lines.length>1?lines.join('\n'):'';
    }catch{return '';}
  }

  /** High-precision answers should see whole, currently valid claims with IDs rather than chopped values. */
  buildPrecisionEvidence({conversationKey='',audience='group',queryText='',maxChars=360}={}){
    const owner=String(this.cfg?.ownerQQ||'');
    if(audience!=='owner'||!owner||conversationKey!=='private:'+owner||!isHighRiskPrecisionQuery(queryText))return '';
    const header='【精确核证（现行、已确认事实）】';
    try{
      const db=this.db();
      const terms=tokenizeSearchQuery(queryText).filter(t=>!(/^(具体|数字|多少|怎么|原话|确定|真的|几点|几号|什么|是否|以前|现在|记得|时间)$/.test(t)));
      const hits=usableFacts(searchFacts({q:queryText,ownerId:owner,scope:'current',limit:6,db}),db,owner).filter(r=>['owner_claim','owner_correction','manual','panel','reviewed'].includes(r.source)&&terms.some(t=>(r.label+' '+r.text).toLowerCase().includes(t)));
      const lines=[header];
      for(const r of hits){
        const line='#'+r.id+' v'+r.claimRevision+' ['+r.source+'] '+r.label+'：'+r.text;
        if(lines.join('\n').length+1+line.length>maxChars-38)continue;
        lines.push(line);if(lines.length>=4)break;
      }
      if(lines.length===1)return header+'\n没有匹配的现行确证事实；用 memory search/read_topic 核对原文，仍无依据就明确说不知道。';
      return lines.join('\n')+'\n只在主体与问题确切对应时使用；其余查原文，不能猜。';
    }catch{return header+'\n核证暂不可用，无法确认时请明确说明。';}
  }

  search({ownerId='',factOwnerId='',q='',scope='current',about='',ownerQQ='',limit=6,includeSuperseded=false,crossSubjectFacts=false}={}) {
    const conn = this.db();
    const effectiveOwnerQQ = String(ownerQQ || this.cfg?.ownerQQ || '');
    const sc = String(scope || 'current').trim().toLowerCase();
    const audience = (sc === 'owner' || sc === 'all') ? 'owner' : 'other';
    const textHits = searchMemoryDb({ q, ownerId, scope, about, ownerQQ: effectiveOwnerQQ, audience, limit, includeSuperseded, db: conn }) || [];
    const viewer=(sc==='owner'||sc==='all') ? (effectiveOwnerQQ||String(ownerId||'')) : '';
    // Reading one's own private facts must not silently opt into other people's facts.
    const factSubject=String(factOwnerId||ownerId);
    const factScope=factSubject&&!(crossSubjectFacts&&viewer===String(ownerId)&&!factOwnerId)?'current':scope;
    const factHits=searchFacts({q,ownerId:factSubject,scope:factScope,limit,visibleToOwnerId:viewer,db:conn})||[];
    const invalidated = ownerId ? currentGuard(conn,ownerId).old : [];
    return {
      topics:textHits.filter(t=>t.ref_type!=='fact'),
      facts: usableFacts(factHits,conn,ownerId).filter((f) => f.privacy==='normal' || (viewer && f.ownerId===viewer)),
      ...(invalidated.length ? { claimNotice: '重要事实的旧说法已失效、以 facts 里的现行值和 claim_history 的更正链为准；历史话题或摘要中的旧安排不要再执行。' } : {}),
    };
  }

  availableFacts(opts={}) {
    return usableFacts(this.listFacts({...opts,limit:200}),this.db(),opts.ownerId).slice(0,Math.max(1,Math.min(200,Number(opts.limit)||30)));
  }
  archiveSearch(opts={}){return archiveSearch(this.db(),opts);}
  archiveReadMessage(opts={}){return archiveReadMessage(this.db(),opts);}
  archiveZone(opts={}){return archiveZone(this.db(),opts);}
  topicAccess(topicId,access={}){
    const db=this.db(),t=db.prepare('SELECT * FROM topic WHERE id=?').get(String(topicId));
    return !!t&&topicVisible(db,t,access)&&(access.allowArchive===true||hotTopic(t));
  }
  pageAccess(page,access={}){return pageVisible(this.db(),page,access);}

  dualTrackSearch({ ownerId = '', query = '', audience = 'group', now = Date.now(), sceneLimit = 2, topicLimit = 4, minRelevance = 0.2, includeSuperseded = false } = {}) {
    const conn = this.db();
    const payload = this._getScenePayloadCached(ownerId, conn);
    const found=dualTrackRetrieve({
      db: conn,
      ownerId,
      query,
      audience,
      ownerQQ: String(this.cfg?.ownerQQ || ''),
      now,
      sceneLimit,
      topicLimit,
      minRelevance,
      includeSuperseded,
      scenePayload: payload,
    });
    if(!includeSuperseded){
      // Current claim versions take precedence, but unrelated historical phrases never disappear.
    }
    return found;
  }

  setSuppressed({ refType = 'topic', id = '', suppressed = true } = {}) {
    const res = setMemorySuppressed({ refType, id, suppressed, db: this.db() });
    if (res.ok) this._invalidateCache();
    return res;
  }

  markSuperseded({ refType = 'topic', oldId = '', newId = '' } = {}) {
    const res = markMemorySuperseded({ refType, oldId, newId, db: this.db() });
    if (res.ok) this._invalidateCache();
    return res;
  }

  shouldRealtimeConsolidate({ now = Date.now() } = {}) {
    const rtCfg = this.cfg?.memory?.realtimeConsolidate || {};
    if (rtCfg.enabled === false) return { due: false, reason: 'disabled', pending: 0 };
    const minPending = Math.max(2, Number(rtCfg.minPendingTopics) || 5);
    const idleMs = Math.max(60_000, (Number(rtCfg.idleMinutes) || 15) * 60_000);
    const conn = this.db();
    const lc = memoryLifecycleStats({ db: conn });
    const pending = Number(lc.pendingConsolidate) || 0;
    if (pending < minPending) return { due: false, reason: 'below-threshold', pending, minPending };
    let lastMsgAt = 0;
    try {
      const r = conn.prepare('SELECT MAX(at) AS m FROM cache_msg').get();
      lastMsgAt = Number(r?.m) || 0;
    } catch {}
    if (lastMsgAt > 0 && (Number(now) - lastMsgAt) < idleMs) {
      return { due: false, reason: 'active-chat', pending, idleRemainingMs: idleMs - (Number(now) - lastMsgAt) };
    }
    return { due: true, pending };
  }

  async runRealtimeConsolidate({ ask = null, log = null, now = Date.now(), maxTopics = 8, force = false } = {}) {
    if (this._maintenanceRunning) return { ok: false, reason: 'maintenance_running' };
    if (typeof ask !== 'function') return { ok: false, skipped: 'model-unavailable' };
    this._maintenanceRunning = true;
    try {
      const conn = this.db();
      const logFn = typeof log === 'function' ? log : () => {};
      const split = runSplit({ db: conn, log: logFn, now });
      const prevCon = jobState('consolidate', { db: conn });
      let prevStats = {};
      try { prevStats = prevCon?.stats ? JSON.parse(String(prevCon.stats)) : {}; } catch {}
      if (!force && prevCon && String(prevCon.state) === 'failed' && Number(prevStats.nextRetryAt) > now) {
        return { ok: false, skipped: 'backoff', nextRetryAt: Number(prevStats.nextRetryAt), split, consolidate: null };
      }
      if (!this._rtState) {
        this._rtState = { lastFailFingerprint: '', lastSuccessFingerprint: '', backoffMs: 0, nextRetryAt: 0 };
      }
      const cand = dreamCandidates({ now, db: conn, maxTopics });
      if (!cand.topics.length && !cand.fragments.length) {
        return { ok: true, skipped: 'empty', split, consolidate: { ok: true, realtime: true, topics: 0, empty: true } };
      }
      const fp = [
        't:' + cand.topics.map((x) => x.id).sort().join(','),
        'f:' + cand.fragments.map((x) => x.id).sort((a, b) => a - b).join(','),
      ].join('|');
      if (!force && fp === this._rtState.lastFailFingerprint && this._rtState.nextRetryAt > now) {
        return { ok: false, skipped: 'backoff', nextRetryAt: this._rtState.nextRetryAt, split, consolidate: null };
      }
      if (!force && fp === this._rtState.lastSuccessFingerprint) {
        return { ok: true, skipped: 'duplicate-batch', split, consolidate: { ok: true, realtime: true, skipped: 'duplicate-batch', topics: 0 } };
      }
      const consolidate = await runConsolidate({ ask, db: conn, log: logFn, now, force:true,maxTopics,realtime:true,window:{...this.cfg?.memory?.window,days:Math.max(14,Number(this.cfg?.memory?.window?.days)||14)} });
      if (consolidate && consolidate.ok === false) {
        const nextBackoff = this._rtState.backoffMs ? Math.min(30 * 60_000, this._rtState.backoffMs * 2) : 2 * 60_000;
        this._rtState.lastFailFingerprint = fp;
        this._rtState.backoffMs = nextBackoff;
        this._rtState.nextRetryAt = now + nextBackoff;
        return { ok: false, split, consolidate, nextRetryAt: this._rtState.nextRetryAt, backoffMs: nextBackoff };
      }
      this._rtState.lastSuccessFingerprint = fp;
      this._rtState.lastFailFingerprint = '';
      this._rtState.backoffMs = 0;
      this._rtState.nextRetryAt = 0;
      this._invalidateCache();
      return { ok: Boolean(consolidate.ok), split, consolidate };
    } finally {
      this._maintenanceRunning = false;
    }
  }

  readTopic(topicId,{full=false,maxChars=2000,query='',ownerId='',access=null,afterSeq=0,offsetChars=0}={}) {
    const conn=this.db();
    if(access&&!this.topicAccess(topicId,access))return null;
    const res=readTopic(topicId,{full,maxChars,query,ownerId,afterSeq,offsetChars,db:conn});
    if (!res) return null;
    return { ...res, formatted: formatTopicForModel(res, { maxChars }) };
  }

  listTopics({ ownerId = '', regionId = '', days = 7, limit = 30, access=null } = {}) {
    const conn = this.db();
    const rid = String(regionId || '').trim();
    if (!rid) {
      const rows=recentTopics({ownerId,days:Math.min(30,days),limit:access?50:limit,db:conn});
      return access?rows.filter(t=>this.topicAccess(t.id,access)).slice(0,limit):rows;
    }
    const n = Math.max(1, Math.min(80, Number(limit) || 30));
    const d = Math.max(1, Math.min(90, Number(days) || 30));
    const since = Date.now() - d * 86400000;
    const who = String(ownerId || '').trim();
    const where = ["COALESCE(NULLIF(t.region_id, ''), 'region_05') = ?", 't.ended_at >= ?'];
    const args = [rid, since];
    if (who) {
      where.push('t.owner_id = ?');
      args.push(who);
    }
    const sql = 'SELECT t.id, t.title, t.summary, t.tier, t.day_key, t.scope, t.owner_id, t.msg_count,'
      + ' t.region_id, t.subject_id, t.title_source, t.dreamed_at, t.started_at, t.ended_at'
      + ` FROM topic t WHERE ${where.join(' AND ')} ORDER BY (t.tier = 'important') DESC, t.ended_at DESC LIMIT ?`;
    const rows=conn.prepare(sql).all(...args,n);return access?rows.filter(t=>this.topicAccess(t.id,access)).slice(0,limit):rows;
  }

  updateTopicTitle(opts = {}) {
    return updateTopicTitle({ ...opts, db: this.db() });
  }

  promoteTopic(topicId, reason = 'manual') {
    const ok = Boolean(promoteTopic(topicId, { reason, db: this.db() }));
    return { ok, topicId: String(topicId || '') };
  }

  listFacts(opts = {}) {
    return listFacts({ ...opts, db: this.db() });
  }

  factStats({ ownerId = '' } = {}) {
    return factStats({ ownerId, db: this.db() });
  }

  saveFact(opts = {}) {
    const source = String(opts.source || 'manual').trim();
    if (['tool', 'unverified_tool', 'auto', 'dream', 'consolidate', 'review', 'friends'].includes(source)) return upsertFact({ ...opts, db: this.db() });
    return saveManualFact({ ...opts, db: this.db(), source });
  }

  protect(owner,text,source={}) {
    const db=this.db();const evidence={...source,owner,text,requestId:source.requestId||source.messageId};
    const correction=detectCorrection(db,evidence)||detectContinuityDirective(db,evidence);
    if(correction){this._invalidateCache();if(correction.ok&&correction.factId)syncVerifiedTaskActivity({db,claimId:correction.factId});}
    const guard=currentGuard(db,owner,text);
    if(correction&&!correction.ok)guard.notice+=' 本轮更正尚未生效，请询问要改的原值和新值，不要自行补全。';
    return {...guard,correction};
  }

  saveClaim(opts = {}) {
    const result=saveClaim({ ...opts, db: this.db() });
    if(result.ok){this._invalidateCache();if(result.factId)syncVerifiedTaskActivity({db:this.db(),claimId:result.factId});}
    return result;
  }

  claimHistory(opts = {}) {
    return claimHistory({ ...opts, db: this.db() });
  }

  invalidatedClaimTexts(ownerId = '') {
    return currentGuard(this.db(),ownerId).old;
  }

  deleteFact(id) {
    return deleteFact(id, { db: this.db() });
  }

  getProfile(ownerId) {
    return getProfile(ownerId, { db: this.db() });
  }

  listProfiles() {
    return listProfiles({ db: this.db() });
  }

  saveProfile(opts = {}) {
    return upsertProfile({ ...opts, db: this.db() });
  }

  listZoneNotes(opts = {}) {
    return listZoneNotes({ ...opts, db: this.db() });
  }

  zoneStats({ day = '' } = {}) {
    return zoneStats({ day, db: this.db() });
  }

  insertZoneNote(opts = {}) {
    return insertZoneNote({ ...opts, db: this.db() });
  }

  /** 兼容旧调用名（inbox 归档曾误用 saveZoneNote，导致见闻一条都写不进去）。 */
  saveZoneNote(opts = {}) {
    return insertZoneNote({ ...opts, db: this.db() });
  }

  upsertDailyZoneNote(opts = {}) {
    return upsertDailyZoneNote({ ...opts, db: this.db() });
  }

  deleteZoneNote(id) {
    return deleteZoneNote(id, { db: this.db() });
  }

  listStyleRefs() {
    return listStyleSlicesAll({ db: this.db() });
  }

  setStyleRefEnabled(id, enabled) {
    this._styleCache = { at: 0, slices: [] };
    return setStyleSliceEnabled(id, enabled, { db: this.db() });
  }

  _enabledStyleSlices() {
    const now = Date.now();
    if (this._styleCache && now - this._styleCache.at < SCENE_CACHE_TTL_MS) {
      return this._styleCache.slices;
    }
    let slices = [];
    try {
      slices = listStyleSlicesAll({ db: this.db() }) || [];
    } catch {
      slices = [];
    }
    this._styleCache = { at: now, slices };
    return slices;
  }

  buildStyleRefBlock({
    key = '',
    text = '',
    isGroup = false,
    addressed = true,
    personaName = '',
    maxSlices = 2,
    maxChars = 900,
    triggerOnly = true,
    observe = true,
    deferObservation = null,
  } = {}) {
    const slices = this._enabledStyleSlices();
    if (!slices.length) return '';
    const body = String(text || '').trim();
    if (body.length < 2) return '';
    const detect = detectStyleTags(body, { isGroup, addressed });
    if (triggerOnly && !detect.high) return '';
    if (!detect.tags.length) return '';
    const sig = detect.tags.slice().sort().join(',');
    const streakKey = String(key || 'default');
    const next = nextStyleStreak(this._styleStreak.get(streakKey), sig, 3);
    const commit=()=>this._styleStreak.set(streakKey,next);
    if (next.skip) {
      if(typeof deferObservation==='function')deferObservation(commit);else if(observe)commit();
      return '';
    }
    const picks = pickStyleSlices(slices, { tags: detect.tags, maxSlices, maxChars });
    const rendered = renderStyleRefBlock(picks, { personaName: personaName || this.cfg?.selfName || '' });
    if (!rendered) return '';
    if(typeof deferObservation==='function')deferObservation(commit);else if(observe)commit();
    return rendered;
  }

  listRegions() {
    const conn = this.db();
    ensureRegions(conn);
    return listRegions({ db: conn });
  }

  regionStats() {
    const conn = this.db();
    ensureRegions(conn);
    return regionStats({ db: conn });
  }

  listSubjects({ regionId = '', limit = 50 } = {}) {
    return listSubjects({ regionId, limit, db: this.db() });
  }

  ensureSubjectForOwner(ownerId) {
    return ensureSubjectForOwner(ownerId, { db: this.db() });
  }

  listPages({ regionId = '', subjectId = '', ownerId = '', limit = 30 } = {}) {
    const conn = this.db();
    let sid = String(subjectId || '').trim();
    if (!sid && ownerId) {
      const sub = subjectForOwner(ownerId, { db: conn });
      if (!sub) return [];
      sid = sub.id;
    }
    return listPages({ regionId, subjectId: sid, limit, db: conn });
  }

  readPage(pageId, { maxChars = 2400 } = {}) {
    const conn = this.db();
    const page = getPage(pageId, { db: conn });
    if (!page) return null;
    return {
      ...page,
      history: pageHistory(page.id, { limit: 10, db: conn }),
      formatted: formatPageForModel(page, { maxChars }),
    };
  }

  savePage({ ownerId = '', subjectId = '', title, body, links = [], sources = ['manual'], privacy = '', reason = 'manual', updatedBy = 'manual' } = {}) {
    const conn = this.db();
    let sid = String(subjectId || '').trim();
    if (!sid && ownerId) {
      const sub = ensureSubjectForOwner(ownerId, { db: conn });
      sid = sub ? String(sub.id) : '';
    }
    if (!sid) return { ok: false, reason: 'subject-required' };
    const src = Array.isArray(sources) && sources.length ? sources : ['manual'];
    return upsertPage({ subjectId: sid, title, body, links, sources: src, privacy, reason, updatedBy, db: conn });
  }

  pageHistory(pageId, { limit = 20 } = {}) {
    return pageHistory(pageId, { limit, db: this.db() });
  }

  listScenes({ regionId = '', subjectId = '', ownerId = '', status = '', kind = '', q = '', limit = 50 } = {}) {
    const conn = this.db();
    let sid = String(subjectId || '').trim();
    if (!sid && ownerId) {
      const sub = subjectForOwner(ownerId, { db: conn });
      if (!sub) return [];
      sid = sub.id;
    }
    return listScenes({ regionId, subjectId: sid, status, kind, q, limit, db: conn });
  }

  readScene(sceneId,{maxChars=800,touch=false,access=null}={}){
    const conn=this.db(),scene=getScene(sceneId,{db:conn});
    if(!scene)return null;
    if(access&&(!sceneVisible(conn,scene,access)||(!access.allowArchive&&!hotScene(scene))))return null;
    const topicOk=id=>!access||this.topicAccess(id,access);
    const quotes=(Array.isArray(scene.quotes)?scene.quotes:listSceneQuotes(scene.id,{limit:5,db:conn})).filter(q=>topicOk(q.topicId));
    const edges=listSceneEdges({sceneId:scene.id,limit:15,db:conn}).filter(e=>{
      if(!access)return true;const other=String(e.from_scene_id)===String(scene.id)?e.to_scene_id:e.from_scene_id;
      const target=conn.prepare("SELECT * FROM memory_scene WHERE id=?").get(other);
      return sceneVisible(conn,target,access)&&(access.allowArchive||hotScene(target))&&(e.evidence_topic_ids||[]).every(topicOk);
    });
    const topics=(scene.topics||[]).filter(t=>topicOk(t.topic_id));
    // Even authorized archive reads never increase hot relevance.
    if(touch&&!access?.allowArchive&&hotScene(scene)){try{touchSceneHit({sceneId:scene.id,db:conn});}catch{}}
    const safe={...scene,topics,topic_ids:topics.map(t=>t.topic_id),quotes,edges};return {...safe,formatted:formatSceneForModel(safe,{maxChars})};
  }

  saveScene({
    ownerId = '', subjectId = '', regionId = '', title, kind = 'episode', cues = [], summary = '',
    pattern = '', responseHint = '', privacy = '', status = 'active', importance = 20,
    sourceTopicIds = [], updatedBy = 'manual',
  } = {}) {
    const conn = this.db();
    let sid = String(subjectId || '').trim();
    let rid = String(regionId || '').trim();
    if (!sid && ownerId) {
      const sub = ensureSubjectForOwner(ownerId, { db: conn });
      if (sub) {
        sid = String(sub.id);
        if (!rid) rid = String(sub.region_id || '');
      }
    }
    const res = upsertScene({
      regionId: rid || 'region_05',
      subjectId: sid,
      title,
      kind,
      cues,
      summary,
      pattern,
      responseHint,
      privacy,
      status,
      importance,
      source: updatedBy,
      updatedBy,
      sources: sourceTopicIds,
      db: conn,
    });
    if (res?.ok) this._invalidateCache();
    return res;
  }

  listSceneEdges({ sceneId = '', kind = '', limit = 50 } = {}) {
    return listSceneEdges({ sceneId, kind, limit, db: this.db() });
  }

  setSceneForgetLevel(sceneId, level, reason = 'manual') {
    const res = setSceneForgetLevel({ sceneId, level, reason, db: this.db() });
    if (res?.ok) this._invalidateCache();
    return res;
  }

  sceneStats() {
    return sceneStats({ db: this.db() });
  }

  listFragments({ ownerId = '', status = '', limit = 40 } = {}) {
    const conn = this.db();
    const where = [];
    const args = [];
    if (ownerId) { where.push('owner_id = ?'); args.push(String(ownerId)); }
    if (status) { where.push("COALESCE(status, 'inbox') = ?"); args.push(String(status)); }
    const sql = 'SELECT id, owner_id, day_key, text, facet, weight, tier, region_id, subject_id, status, routed_to, at '
      + 'FROM fragment' + (where.length ? ' WHERE ' + where.join(' AND ') : '') + ' ORDER BY at DESC LIMIT ?';
    return conn.prepare(sql).all(...args, Math.max(1, Math.min(200, Number(limit) || 40)));
  }

  syncContactsToFacts(contactsFile = '') {
    const file = contactsFile || path.join(this.paths.stateDir, 'contacts.json');
    if (!fs.existsSync(file)) return { ok: true, written: 0, skipped: 0, failed: 0 };
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      const list = Array.isArray(raw) ? raw : (Array.isArray(raw?.contacts) ? raw.contacts : []);
      const people = list.map((c) => ({
        uin: String(c?.uin || c?.id || '').trim(),
        remark: String(c?.remark || c?.name || '').trim(),
        nickname: String(c?.nickname || '').trim(),
      }));
      return syncFriendFacts({ people, selfId: String(this.cfg?.snowluma?.targetUin || ''), db: this.db() });
    } catch {
      return { ok: false, written: 0, skipped: 0, failed: 0 };
    }
  }

  jobStates() {
    const conn = this.db();
    return JOB_NAMES.map((name) => {
      const row = jobState(name, { db: conn });
      if (!row) return { name, state: 'idle', day: '', lastRunAt: 0, error: '', stats: null };
      let parsed = null;
      try { parsed = row.stats ? JSON.parse(row.stats) : null; } catch {}
      return {
        name,
        state: row.state || 'idle',
        day: row.day_key || '',
        lastRunAt: Number(row.last_run_at) || 0,
        error: String(row.last_error || ''),
        stats: parsed,
      };
    });
  }

  stats() {
    const conn = this.db();
    const base = stats({ db: conn });
    const sc = sceneStats({ db: conn });
    const one = (sql) => { try { const r = conn.prepare(sql).get(); return r ? Number(Object.values(r)[0] || 0) : 0; } catch { return 0; } };
    let dbBytes = 0;
    try { dbBytes = fs.statSync(this.dbFile).size; } catch {}
    return {
      ...base,
      scenes: sc.total,
      scenesActive: sc.active,
      pages: one('SELECT COUNT(*) FROM memory_page'),
      subjects: one('SELECT COUNT(*) FROM memory_subject'),
      facts: one("SELECT COUNT(*) FROM fact WHERE claim_status = 'active'"),
      zones: one('SELECT COUNT(*) FROM zone_note'),
      lifecycle: memoryLifecycleStats({ db: conn }),
      dbBytes,
      dbFile: this.dbFile,
      lightIndexFailures: this._lightIndexFailCount,
      lightIndexLastError: this._lightIndexLastError,
      lightIndexLastErrorAt: this._lightIndexLastErrorAt,
    };
  }

  overview({ ownerId = '' } = {}) {
    return {
      characterId: this.cfg?.characterId || 'deepseek',
      dbFile: this.dbFile,
      stats: this.stats(),
      regions: this.regionStats(),
      sceneStats: this.sceneStats(),
      factStats: this.factStats({ ownerId }),
      zoneStats: this.zoneStats(),
      backlog: this.dreamBacklog(),
      jobs: this.jobStates(),
    };
  }

  async runMaintenance(args = {}) {
    if (this._maintenanceRunning) return { ok: false, reason: 'maintenance_running' };
    this._maintenanceRunning = true;
    try {
      return await this._runMaintenanceUnlocked(args);
    } finally {
      this._maintenanceRunning = false;
    }
  }

  async _runMaintenanceUnlocked({
    ask = null,
    log = null,
    runDreamJob = false,
    runReviewJob = false,
    runProfileJob = false,
    force = false,
    now = Date.now(),
    contactsFile = '',
    window = undefined,
  } = {}) {
    const conn=this.db();
    window={...this.cfg?.memory?.window,...window,days:Math.max(14,Number(window?.days??this.cfg?.memory?.window?.days)||14)};
    const logFn=typeof log==='function'?log:()=>{};
    ensureRegions(conn);

    const split = runSplit({ db: conn, log: logFn, now });
    let sceneMaint = null;
    try {
      sceneMaint = runSceneMaintenance({ now, db: conn, decay: this.cfg?.memory?.decay, log: logFn });
    } catch (error) {
      sceneMaint = { ok: false, error: error?.message ?? String(error) };
    }

    const contactsSync = this.syncContactsToFacts(contactsFile);

    const preserveTimeline=true;
    const useV2Consolidate = this.cfg?.memory?.consolidateV2 !== false && preserveTimeline;
    let dream = null;
    let review = null;
    let consolidate = null;
    let audit = null;

    if (useV2Consolidate && (runDreamJob || runReviewJob) && typeof ask === 'function') {
      consolidate = await runConsolidate({ ask, db: conn, log: logFn, now, force: Boolean(force), window });
      dream = consolidate;
      if (consolidate && consolidate.ok !== false) {
        try {
          audit = await runSummaryAudit({ ask, db: conn, log: logFn, now });
        } catch (e) {
          audit = { ok: false, error: e?.message ?? String(e) };
        }
      }
    } else {
      if (runDreamJob && typeof ask === 'function') {
        dream = await runDream({ ask, db: conn, log: logFn, now, force: Boolean(force), window });
      }
      if ((runReviewJob || runDreamJob) && typeof ask === 'function') {
        review = await runReview({ ask, db: conn, log: logFn, now, force: Boolean(force && runReviewJob), window, preserveTimeline });
      }
    }

    let profile = null;
    if (runProfileJob && typeof ask === 'function') {
      profile = await runProfiles({ ask, db: conn, log: logFn, now });
    }

    this._invalidateCache();
    return {
      ok: true,
      tick: { split, sceneMaint },
      split,
      sceneMaint,
      contactsSync,
      dream,
      review,
      consolidate,
      audit,
      profile,
      backlog:dreamBacklog({db:conn,days:window.days}),
    };
  }

  dreamBacklog() {
    return dreamBacklog({db:this.db(),days:Math.max(14,Number(this.cfg?.memory?.window?.days)||14)});
  }
}
