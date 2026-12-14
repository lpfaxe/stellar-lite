import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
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
} from './memory-worker.js';
import { dualTrackRetrieve, formatCompactSummaryPack } from './retrieval-v2.js';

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

function isSceneAllowedForAudience(scene, { audience = 'group' } = {}) {
  if (!scene) return false;
  if (audience === 'owner') return true;
  const priv = String(scene.privacy || 'normal');
  if (priv === 'secret' || priv === 'private') return false;
  return true;
}

export class MemoryService {
  constructor(paths, cfg = {}, logger = null) {
    this.paths = paths;
    this.cfg = cfg;
    this.logger = logger;
    this.dbFile = this._resolveDbFile(cfg);
    this.sceneCache = new Map();
    this.foldState = new Map();
    this.turnRecalled = new Map();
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
      ensureRegions(conn);
    } catch {}
  }

  _invalidateCache() {
    this.sceneCache.clear();
    this.foldState.clear();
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
      const conn = this.db();
      const res = append({ ...entry, db: this.dbFile });
      const text = String(entry.text || '');
      if (entry.role === 'user' && looksFactful(text)) {
        const convKey = String(entry.conversationKey || '');
        const speakerId = String(entry.speakerId || '').trim();
        // 群聊里事实归属到具体发言人 speakerId，不再挂到 group:<群号> 上导致互相覆盖或泄漏
        const factOwnerId = (convKey.startsWith('group:') && speakerId)
          ? speakerId
          : (entry.ownerId || ownerIdForKey(convKey));
        if (factOwnerId) {
          for (const f of extractFacts(text)) {
            try {
              upsertFact({
                ownerId: factOwnerId,
                kind: f.kind,
                label: f.label,
                text: f.text,
                privacy: f.privacy,
                weight: f.weight,
                source: 'auto',
                db: conn,
              });
            } catch {}
          }
        }
      }
      return res;
    } catch (err) {
      this.logger?.warn('tools', 'memory.append.error', { error: err?.message ?? String(err) });
      return { ok: false };
    }
  }

  appendSelf(entry = {}) {
    try {
      return appendSelf({ ...entry, db: this.dbFile });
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
        : rawExplicit;
      const explicitSet = new Set(validExplicit);

      const rawRead = [...new Set((Array.isArray(readIds) ? readIds : []).map((x) => String(x || '').trim()).filter((x) => /^(?:tp_|sc_)/.test(x)))];
      const remainingRead = rawRead.filter((id) => !explicitSet.has(id));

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

  appendMediaCaption({ conversationKey = '', caption = '', now = Date.now() } = {}) {
    try {
      return appendMediaCaptionDb({ conversationKey, caption, now, db: this.db() });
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
  buildLightIndex({ conversationKey = '', queryText = '', audience = 'group', peerId = '', maxChars = 600, selfId = '', sessionKey = '', recentUserTexts = [] } = {}) {
    try {
      const conn = this.db();
      const oid = ownerIdForKey(conversationKey) || 'self';
      const cap = Math.max(180, Math.min(1200, Number(maxChars) || 600));
      const parts = [];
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

      const prof = getProfile(oid, { db: conn });
      const profText = prof?.persona ? `［侧写］${String(prof.persona).trim().slice(0, 120)}` : '';

      const factAudience = audience === 'owner' ? 'owner' : 'self';
      const rawGroupFacts = listFacts({ ownerId: oid, limit: 30, db: conn });
      const rawFacts = Array.isArray(rawGroupFacts) ? [...rawGroupFacts] : [];
      const cleanPeerId = String(peerId || '').trim();
      if (String(conversationKey || '').startsWith('group:') && /^\d{4,15}$/.test(cleanPeerId)) {
        const peerNormalFacts = listFacts({ ownerId: cleanPeerId, limit: 10, db: conn })
          .filter((f) => String(f?.privacy || 'private') === 'normal');
        const seenFactIds = new Set(rawFacts.map((f) => f?.id).filter((id) => id != null));
        for (const f of peerNormalFacts) {
          if (f && f.id != null && !seenFactIds.has(f.id)) {
            seenFactIds.add(f.id);
            rawFacts.push(f);
          }
        }
      }
      let prioritizedFacts = rawFacts;
      if (!greeting && effectiveQuery && prioritizedFacts.length > 4) {
        const matched = searchFacts({
          q: effectiveQuery,
          ownerId: oid,
          scope: audience === 'owner' ? 'owner' : 'current',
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
      const factText = prioritizedFacts.length
        ? formatFactsForModel(prioritizedFacts, {
            audience: factAudience,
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

      // 会话内增量折叠：静态侧写+事实+目录无变化时，中间第 2~8 轮折叠为 1 行锚点，第 1 / 9 / 变化时全量刷新
      const staticPayload = [profText, factText, catText].filter(Boolean).join('\n');
      let foldStatic = false;
      if (sessionKey && staticPayload) {
        const sHash = crypto.createHash('sha1').update(staticPayload).digest('hex').slice(0, 12);
        const fKey = `${sessionKey}|${oid}|${audience}`;
        const prev = this.foldState.get(fKey);
        const turns = (prev && prev.hash === sHash) ? (prev.turns + 1) : 1;
        if (this.foldState.size > 200) this.foldState.clear();
        this.foldState.set(fKey, { hash: sHash, turns });
        foldStatic = turns > 1 && turns % 8 !== 1;
      }

      if (foldStatic) {
        pushPart('【侧写/硬事实/目录同本会话前文，未变更】');
      } else {
        if (profText) pushPart(profText);
        if (factText) pushPart(factText);
      }

      // 动态记忆段（纯寒暄静音跳过，普通对话不再硬塞无关目录，命中回忆才给带日期紧凑概要包）
      if (!greeting && effectiveQuery) {
        const rawPayload = this._getScenePayloadCached(oid, conn);
        const queryTokens = effectiveQuery === qText ? queryAnalysis.tokens : tokenizeSearchQuery(effectiveQuery);
        const res = dualTrackRetrieve({
          db: conn,
          ownerId: oid,
          query: effectiveQuery,
          audience,
          ownerQQ: String(this.cfg?.ownerQQ || ''),
          sceneLimit: 2,
          topicLimit: 4,
          minRelevance: 0.25,
          scenePayload: rawPayload,
          precomputedQueryTokens: queryTokens,
        });

        if (res.scenes.length || res.relatedScenes.length) {
          const recallText = formatSceneRecallForModel(
            { hits: res.scenes, related: res.relatedScenes },
            { maxChars: Math.max(120, Math.floor(cap * 0.35)) },
          );
          if (recallText) {
            pushPart(recallText);
            try {
              logSceneRetrieval({
                scenes: res.scenes.map((h, i) => ({ id: h.id, rank: i + 1, score: h.score })),
                conversationKey,
                ownerId: oid,
                source: 'wake',
                db: conn,
              });
              rememberRecall(conversationKey, oid, res.scenes, Date.now());
              this.recordTurnRecalledIds(conversationKey, res.scenes.map((h) => h.id));
            } catch {}
          }
        }

        const pack = formatCompactSummaryPack(res, { maxChars: Math.max(180, Math.min(340, Math.floor(cap * 0.45))) });
        if (pack) {
          pushPart(pack);
          this.recordTurnRecalledIds(conversationKey, res.topics.map((t) => t.id));
        }
      }

      // 仅在空问句预览时附带目录；常规聊天与纯寒暄不做无关目录倾倒，显著节约动态 token
      if (!foldStatic && !qText && catText) {
        pushPart(catText);
      }

      const text = parts.join('\n').trim();
      return text.length > cap ? text.slice(0, cap).trimEnd() + '…' : text;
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

  search({ ownerId = '', q = '', scope = 'current', about = '', ownerQQ = '', limit = 6, includeSuperseded = false } = {}) {
    const conn = this.db();
    const effectiveOwnerQQ = String(ownerQQ || this.cfg?.ownerQQ || '');
    const sc = String(scope || 'current').trim().toLowerCase();
    const audience = (sc === 'owner' || sc === 'all') ? 'owner' : 'other';
    const textHits = searchMemoryDb({ q, ownerId, scope, about, ownerQQ: effectiveOwnerQQ, audience, limit, includeSuperseded, db: conn }) || [];
    const factHits = searchFacts({ q, ownerId, scope, limit, db: conn }) || [];
    return {
      topics: textHits,
      facts: factHits.filter((f) => sc === 'owner' || sc === 'all' || f.privacy === 'normal'),
    };
  }

  dualTrackSearch({ ownerId = '', query = '', audience = 'group', now = Date.now(), sceneLimit = 2, topicLimit = 4, minRelevance = 0.2, includeSuperseded = false } = {}) {
    const conn = this.db();
    const payload = this._getScenePayloadCached(ownerId, conn);
    return dualTrackRetrieve({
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

  async runRealtimeConsolidate({ ask = null, log = null, now = Date.now(), maxTopics = 8 } = {}) {
    if (this._maintenanceRunning) return { ok: false, reason: 'maintenance_running' };
    if (typeof ask !== 'function') return { ok: false, skipped: 'model-unavailable' };
    this._maintenanceRunning = true;
    try {
      const conn = this.db();
      const logFn = typeof log === 'function' ? log : () => {};
      const split = runSplit({ db: conn, log: logFn, now });
      const consolidate = await runConsolidate({ ask, db: conn, log: logFn, now, force: true, maxTopics, realtime: true });
      this._invalidateCache();
      return { ok: Boolean(consolidate.ok), split, consolidate };
    } finally {
      this._maintenanceRunning = false;
    }
  }

  readTopic(topicId, { full = false, maxChars = 2000, query = '', ownerId = '' } = {}) {
    const conn = this.db();
    const res = readTopic(topicId, { full, maxChars, query, ownerId, db: conn });
    if (!res) return null;
    return { ...res, formatted: formatTopicForModel(res, { maxChars }) };
  }

  listTopics({ ownerId = '', regionId = '', days = 7, limit = 30 } = {}) {
    const conn = this.db();
    const rid = String(regionId || '').trim();
    if (!rid) {
      return recentTopics({ ownerId, days, limit, db: conn });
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
    return conn.prepare(sql).all(...args, n);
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
    return upsertFact({ ...opts, db: this.db() });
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
    return setStyleSliceEnabled(id, enabled, { db: this.db() });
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

  readScene(sceneId, { maxChars = 800, touch = false } = {}) {
    const conn = this.db();
    const scene = getScene(sceneId, { db: conn });
    if (!scene) return null;
    if (touch) {
      try { touchSceneHit({ sceneId: scene.id, db: conn }); } catch {}
    }
    const edges = listSceneEdges({ sceneId: scene.id, limit: 15, db: conn });
    const quotes = Array.isArray(scene.quotes) ? scene.quotes : listSceneQuotes(scene.id, { limit: 5, db: conn });
    return {
      ...scene,
      quotes,
      edges,
      formatted: formatSceneForModel(scene, { maxChars }),
    };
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
      facts: one('SELECT COUNT(*) FROM fact'),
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
    const conn = this.db();
    const logFn = typeof log === 'function' ? log : () => {};
    ensureRegions(conn);

    const split = runSplit({ db: conn, log: logFn, now });
    let sceneMaint = null;
    try {
      sceneMaint = runSceneMaintenance({ now, db: conn, decay: this.cfg?.memory?.decay, log: logFn });
    } catch (error) {
      sceneMaint = { ok: false, error: error?.message ?? String(error) };
    }

    const contactsSync = this.syncContactsToFacts(contactsFile);

    const preserveTimeline = this.cfg?.memory?.preserveTimeline !== false;
    const useV2Consolidate = this.cfg?.memory?.consolidateV2 !== false && preserveTimeline;
    let dream = null;
    let review = null;
    let consolidate = null;
    let audit = null;

    if (useV2Consolidate && (runDreamJob || runReviewJob) && typeof ask === 'function') {
      consolidate = await runConsolidate({ ask, db: conn, log: logFn, now, force: Boolean(force), window });
      dream = consolidate;
      try {
        audit = await runSummaryAudit({ ask, db: conn, log: logFn, now });
      } catch (e) {
        audit = { ok: false, error: e?.message ?? String(e) };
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
      backlog: dreamBacklog({ db: conn }),
    };
  }

  dreamBacklog() {
    return dreamBacklog({ db: this.db() });
  }
}
