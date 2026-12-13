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
  setSceneForgetLevel,
  sceneStats,
  syncFriendFacts,
  tokenizeSearchQuery,
  expandSearchTokens,
  isPureGreetingQuery,
  extractHitSnippet,
  jobState,
} from './memory-db.js';
import { extractFacts, looksFactful } from './memory-facts.js';
import {
  runSplit,
  runDream,
  runReview,
  runProfiles,
  runSceneMaintenance,
  dreamBacklog,
} from './memory-worker.js';

const SCENE_CACHE_TTL_MS = 60_000;
const JOB_NAMES = ['split', 'dream', 'review', 'window', 'profile', 'scene-forget'];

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
      const greeting = isPureGreetingQuery(qText);
      // 近 2 轮实体补全：代词追问/短句实词不足时，拼接最近 2 条非寒暄用户文本一起检索
      let effectiveQuery = qText;
      const isVagueFollowup = qText.length <= 16 && (/(?:那个|这个|刚才|上面|前面|后来|之后|结果|那家|这家)/.test(qText) || tokenizeSearchQuery(qText).length < 2);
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

      const cat = catalog({ ownerId: oid, limit: 20, db: conn });
      const safePages = Array.isArray(cat.pages)
        ? cat.pages.filter((p) => isPageAllowedForAudience(p, { audience, ownerId: oid }))
        : [];
      const staticPre = [profText, factText].filter(Boolean).join('\n');
      const remainForCat = Math.max(120, cap - Math.min(cap - 120, staticPre.length));
      const catText = rewriteLegacyToolNames(formatCatalogForModel({ ...cat, persona: '', pages: safePages }, {
        titles: 6,
        maxChars: remainForCat,
        regionNames: true,
        compactHint: true,
        ownerQQ: String(this.cfg.ownerQQ || ''),
        selfId: String(selfId || ''),
      }));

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

      // 动态记忆段（纯寒暄静音跳过）：情景联想 + 高相关摘要级预召回（最多 2 条）
      if (!greeting && effectiveQuery) {
        const rawPayload = this._getScenePayloadCached(oid, conn);
        const safeScenes = (rawPayload.scenes || []).filter((s) => isSceneAllowedForAudience(s, { audience }));
        if (safeScenes.length) {
          const recall = rankScenesForQuery(
            effectiveQuery,
            { subject: rawPayload.subject, scenes: safeScenes, edges: rawPayload.edges || [] },
            { limit: 3, related: 2 },
          );
          if (recall.hits.length || recall.related.length) {
            const recallText = formatSceneRecallForModel(recall, {
              maxChars: Math.max(120, Math.floor(cap * 0.35)),
            });
            if (recallText) {
              pushPart(recallText);
              try {
                logSceneRetrieval({
                  scenes: recall.hits.map((h, i) => ({ id: h.id, rank: i + 1, score: h.score })),
                  conversationKey,
                  ownerId: oid,
                  source: 'wake',
                  db: conn,
                });
              } catch {}
            }
          }
        }

        const recallTokens = effectiveQuery.length >= 2 ? tokenizeSearchQuery(effectiveQuery) : [];
        const { expandedTokens } = expandSearchTokens(recallTokens, { limit: 4 });
        if (recallTokens.length >= 1 || expandedTokens.length >= 1) {
          const hits = this.search({
            ownerId: oid,
            q: effectiveQuery,
            scope: audience === 'owner' ? 'owner' : 'current',
            ownerQQ: String(this.cfg?.ownerQQ || ''),
            limit: 2,
          });
          const topicHits = Array.isArray(hits?.topics)
            ? hits.topics.filter((h) => (h.ref_type === 'topic' || h.ref_type === 'page') && (Number(h.score) || 1.5) >= 1.5).slice(0, 2)
            : [];
          if (topicHits.length) {
            const items = topicHits.map((h) => {
              const dt = h.at ? new Date(Number(h.at)).toISOString().slice(5, 10) : '';
              const snip = h.snippet || extractHitSnippet(h.body, [...recallTokens, ...expandedTokens], 22);
              const brief = String(snip || '').slice(0, 42);
              return `${h.ref_type === 'page' ? 'page' : 'topic'}:${h.ref_id}${dt ? `(${dt})` : ''} ${brief}`.trim();
            });
            pushPart('相关记忆索引（用 memory(action="read_topic") 查详情）：' + items.join('；'));
          }
        }
      }

      if (!foldStatic && catText) {
        pushPart(catText);
      }

      const text = parts.join('\n').trim();
      return text.length > cap ? text.slice(0, cap).trimEnd() + '…' : text;
    } catch {
      return '';
    }
  }

  search({ ownerId = '', q = '', scope = 'current', about = '', ownerQQ = '', limit = 6 } = {}) {
    const conn = this.db();
    const effectiveOwnerQQ = String(ownerQQ || this.cfg?.ownerQQ || '');
    const sc = String(scope || 'current').trim().toLowerCase();
    const audience = (sc === 'owner' || sc === 'all') ? 'owner' : 'other';
    const textHits = searchMemoryDb({ q, ownerId, scope, about, ownerQQ: effectiveOwnerQQ, audience, limit, db: conn }) || [];
    const factHits = searchFacts({ q, ownerId, scope, limit, db: conn }) || [];
    return {
      topics: textHits,
      facts: factHits.filter((f) => sc === 'owner' || sc === 'all' || f.privacy === 'normal'),
    };
  }

  readTopic(topicId, { full = false, maxChars = 2000, query = '' } = {}) {
    const conn = this.db();
    const res = readTopic(topicId, { full, maxChars, query, db: conn });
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
      dbBytes,
      dbFile: this.dbFile,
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

  async runMaintenance({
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
      sceneMaint = runSceneMaintenance({ now, db: conn, log: logFn });
    } catch (error) {
      sceneMaint = { ok: false, error: error?.message ?? String(error) };
    }

    const contactsSync = this.syncContactsToFacts(contactsFile);

    let dream = null;
    if (runDreamJob && typeof ask === 'function') {
      dream = await runDream({ ask, db: conn, log: logFn, now, force: Boolean(force), window });
    }

    let review = null;
    if ((runReviewJob || runDreamJob) && typeof ask === 'function') {
      review = await runReview({ ask, db: conn, log: logFn, now, force: Boolean(force && runReviewJob), window });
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
      profile,
      backlog: dreamBacklog({ db: conn }),
    };
  }

  dreamBacklog() {
    return dreamBacklog({ db: this.db() });
  }
}
