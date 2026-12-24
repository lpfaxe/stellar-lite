import crypto from 'node:crypto';
import {
  REGION_CODES,
  openDb,
  runInTransaction,
  dayKey,
  bigramsOf,
  clampNum,
  upsertSearchDoc,
} from './memory-db-conn.js';
import { getSubject, subjectForOwner } from './memory-db-regions.js';
import {hotSceneSql,hotTopic,cutoff,topicVisible} from './memory-access.js';

export const SCENE_KINDS = Object.freeze(['episode', 'schema']);
export const SCENE_STATUSES = Object.freeze(['candidate', 'active', 'archived', 'merged']);
export const SCENE_EDGE_KINDS = Object.freeze(['same_cue', 'contrast', 'cause', 'sequence', 'same_entity', 'part_of']);
export const SCENE_FORGET_LEVELS = Object.freeze([0, 1, 2, 3, 4]);

function sceneIdOf(regionId, subjectId, kind, title) {
  const raw = String(regionId || '') + '|' + String(subjectId || '') + '|' + String(kind || '') + '|' + String(title || '');
  return 'sc_' + crypto.createHash('sha1').update(raw).digest('hex').slice(0, 16);
}

const privacyRank = { normal:0, private:1, secret:2 };
function strictPrivacy(...values) {
  return values.reduce((best,v)=>Object.hasOwn(privacyRank,String(v)) && privacyRank[v]>privacyRank[best]?v:best,'normal');
}
function realm(t) {
  const key=String(t?.conversation_key||'');
  return /^(?:private|group):/.test(key)?key:'public';
}
function topicPrivacy(t,subject) {
  return strictPrivacy(subject?.privacy,realm(t).startsWith('private:')?'private':'normal');
}
function sourceRows(sceneId,db) {
  return db.prepare('SELECT t.* FROM memory_topic_scene l JOIN topic t ON t.id=l.topic_id WHERE l.scene_id=?').all(sceneId);
}
function compatibleSources(s,rows) {
  if (rows.some(t=>!t.subject_id || String(t.subject_id)!==String(s.subject_id) ||
      (t.region_id && s.region_id && String(t.region_id)!==String(s.region_id)))) return false;
  const realms = new Set(rows.map(realm));
  return realms.size <= 1;
}
function sourceEligible(t) {
  return !!t && Number(t.suppressed||0)!==1 && !t.superseded_by && t.life_state!=='superseded';
}
function eventHash(ids) {
  return crypto.createHash('sha1').update([...ids].sort().join('|')).digest('hex').slice(0,12);
}
function permittedQuote(scene,topic,subject,related) {
  return sourceEligible(topic) && compatibleSources(scene,[...related,topic]) &&
    privacyRank[scene.privacy||'normal']>=privacyRank[topicPrivacy(topic,subject)];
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
  regionId = 'region_05', subjectId = '', sceneId = '', title, kind = 'episode', cues = [], summary = '',
  pattern = '', responseHint = '', privacy = '', status = 'candidate', confidence = 0.5,
  activation = 1, importance = 0, source = 'manual', updatedBy = 'manual', sources = [],
  replaceSources = false, db: conn,
} = {}) {
  const db = conn || openDb();
  let t = String(title || '').replace(/\s+/g, ' ').trim().slice(0, 40);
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
  const srcList = [...new Set((Array.isArray(sources)?sources:[]).map(x=>String(x||'').trim()).filter(Boolean))];
  const rows = srcList.map(id=>db.prepare('SELECT * FROM topic WHERE id=?').get(id));
  const descriptor = {region_id:rid,subject_id:sid};
  if (rows.some(t=>!sourceEligible(t)) || !compatibleSources(descriptor,rows)) return {ok:false,reason:'source_scope_mismatch'};
  let id = String(sceneId||'').trim(), existing = null;
  if (id) {
    existing=db.prepare('SELECT * FROM memory_scene WHERE id=?').get(id);
    if (!existing || existing.region_id!==rid || existing.subject_id!==sid || existing.kind!==k ||
        !sourceEligible(existing) || !compatibleSources(descriptor,[...sourceRows(id,db),...rows]))
      return {ok:false,reason:'scene_scope_mismatch'};
  } else if (srcList.length && k==='episode') {
    // Reprocessing the same source(s) can re-use exactly one associated episode;
    // title similarity alone must never merge independent events.
    const ph=srcList.map(()=>'?').join(',');
    const matched=db.prepare("SELECT DISTINCT s.* FROM memory_scene s JOIN memory_topic_scene l ON l.scene_id=s.id WHERE s.region_id=? AND s.subject_id=? AND s.kind='episode' AND l.topic_id IN ("+ph+")").all(rid,sid,...srcList)
      .filter(s=>sourceEligible(s) && compatibleSources(descriptor,[...sourceRows(s.id,db),...rows]));
    if (matched.length===1) {existing=matched[0];id=String(existing.id);}
    else {
      const token=eventHash(srcList);
      id='sc_'+crypto.createHash('sha1').update(rid+'|'+sid+'|episode|'+token).digest('hex').slice(0,16);
      existing=db.prepare('SELECT * FROM memory_scene WHERE id=?').get(id)||null;
    }
  } else {
    id=sceneIdOf(rid,sid,k,t);
    existing=db.prepare('SELECT * FROM memory_scene WHERE id=?').get(id)||null;
  }
  const previousSources=existing?sourceRows(id,db):[];
  if(sceneId && updatedBy!=='manual' && previousSources.length && srcList.length && !previousSources.some(r=>srcList.includes(String(r.id)))) return {ok:false,reason:'scene_event_unproven'};
  if (!compatibleSources(descriptor,[...previousSources,...rows])) return {ok:false,reason:'scene_scope_mismatch'};
  if (existing && String(existing.updated_by||'')==='manual' && String(updatedBy||'')!=='manual')
    return {ok:false,reason:'manual-locked',id};
  // Existing schema has a UNIQUE title constraint. Keep the human label and add
  // a deterministic source identifier only on a collision with a distinct event.
  const collision=db.prepare('SELECT id FROM memory_scene WHERE region_id=? AND subject_id=? AND kind=? AND title=? AND id<>?').get(rid,sid,k,t,id);
  if(collision){
    const suffix=' · '+eventHash(srcList.length?srcList:[id]).slice(0,10);
    t=t.slice(0,40-suffix.length)+suffix;
    if(db.prepare('SELECT id FROM memory_scene WHERE region_id=? AND subject_id=? AND kind=? AND title=? AND id<>?').get(rid,sid,k,t,id))
      return {ok:false,reason:'duplicate-title'};
  }
  const priv=strictPrivacy(privacy,subject?.privacy,existing?.privacy,...[...previousSources,...rows].map(r=>topicPrivacy(r,subject)));
  const now=Date.now();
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
    for (const topicId of srcList) {
      const one=linkTopicScene({topicId,sceneId:id,db});
      if (!one.ok) throw new Error('scene_source_link_failed');
      linked += 1;
    }
    // Historical sources are append-only; older replaceSources requests no
    // longer erase the source references that justify previous memories.
    db.prepare('DELETE FROM search_doc WHERE ref_type = ? AND ref_id = ?').run('scene', id);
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
  const id=String(sceneId||''),scene=db.prepare('SELECT * FROM memory_scene WHERE id=?').get(id);
  if(!sourceEligible(scene))return [];
  const related=sourceRows(id,db),subject=getSubject(scene.subject_id,{db});
  const allowed=new Set(related.filter(t=>permittedQuote(scene,t,subject,related)).map(t=>String(t.id)));
  if(!allowed.size)return [];
  const cap=Math.max(1,Math.min(10,Number(limit)||5));
  const rows=db.prepare('SELECT q.*,m.text AS original_text FROM memory_scene_quote q JOIN topic_msg m ON m.topic_id=q.topic_id AND m.seq=q.seq WHERE q.scene_id=? ORDER BY q.score DESC,q.seq ASC').all(id)
    .filter(q=>allowed.has(String(q.topic_id)) && String(q.original_text||'').replace(/\s+/g,' ').trim().startsWith(String(q.text||'').replace(/\s+/g,' ').trim())).slice(0,cap);
  return rows.map((r) => ({
    topicId: String(r.topic_id || ''),
    seq: Number(r.seq) || 0,
    role: String(r.role || ''),
    speaker: String(r.speaker || ''),
    text: String(r.text || ''),
    excerpt: String(r.text||'')!==String(r.original_text||''),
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

export function refreshSceneQuotes({ sceneId, max = 3, db: conn } = {}) {
  const db = conn || openDb();
  const id = String(sceneId || '');
  const scene = db.prepare('SELECT * FROM memory_scene WHERE id = ?').get(id);
  if (!scene) return { ok: false, reason: 'scene-not-found', quotes: [] };
  const cues = parseJsonArray(scene.cues);
  const related=sourceRows(id,db),subject=getSubject(scene.subject_id,{db});
  const topicIds=related.filter(t=>permittedQuote(scene,t,subject,related)).map(t=>String(t.id));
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
  // Previous quote snapshots remain; unverified snapshots are filtered on read.
  const ins = db.prepare('INSERT OR IGNORE INTO memory_scene_quote (scene_id, topic_id, seq, role, speaker, text, score, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
  for (const q of picked) ins.run(id, q.topicId, q.seq, q.role, q.speaker, q.text, q.score, now);
  return { ok: true, quotes: picked };
}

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
  const sourceSubject=getSubject(row.subject_id,{db}); const privacy=strictPrivacy(p.privacy,row.privacy,sourceSubject?.privacy,...sourceRows(id,db).map(t=>topicPrivacy(t,sourceSubject)));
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
  const targetId=id;
  const conflict=db.prepare('SELECT id FROM memory_scene WHERE region_id=? AND subject_id=? AND kind=? AND title=? AND id<>?').get(row.region_id,row.subject_id,kind,title,id);
  if(conflict)return {ok:false,reason:'duplicate-title',conflictId:conflict.id};
  const now = Date.now();
  db.exec('BEGIN');
  try {
    db.prepare('UPDATE memory_scene SET title = ?, kind = ?, cues = ?, summary = ?, pattern = ?, response_hint = ?, privacy = ?, status = ?, confidence = ?, activation = ?, importance = ?, forget_level = ?, forgotten_at = ?, source = ?, updated_at = ?, updated_by = ? WHERE id = ?')
      .run(title, kind, cues, summary, pattern, hint, privacy, status, confidence, activation, importance, forgetLevel, forgottenAt, 'manual', now, 'manual', targetId);
    db.prepare('DELETE FROM search_doc WHERE ref_type = ? AND ref_id = ?').run('scene', id);
    upsertSearchDoc({ refType: 'scene', refId: targetId, ownerId: String(row.subject_id || row.region_id || ''), body: [title, cues, summary, pattern, hint].filter(Boolean).join(' '), at: now, db });
    db.exec('COMMIT');
  } catch (e) {
    try { db.exec('ROLLBACK'); } catch {}
    return { ok: false, reason: 'write-failed', error: String(e?.message ?? e) };
  }
  return { ok: true, id: targetId, title, renamed: title!==String(row.title||'') || kind!==String(row.kind||''), previousId:'' };
}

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
    if (!log || Number(log.used)) continue;
    const s=db.prepare('SELECT * FROM memory_scene WHERE id=?').get(id),related=s?sourceRows(id,db):[];
    if(!sourceEligible(s)||!compatibleSources(s,related)||s.status==='archived'||Number(s.forget_level)>=4)continue;
    if((s.privacy!=='normal'&&key.startsWith('group:'))||related.some(t=>realm(t)!=='public' && realm(t)!==key))continue;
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

export function deleteSceneCascade({ sceneId, db: conn } = {}) {
  const db = conn || openDb();
  const id = String(sceneId || '');
  if (!id) return { ok: false, reason: 'empty' };
  const row = db.prepare('SELECT * FROM memory_scene WHERE id = ?').get(id);
  if (!row) return { ok: false, reason: 'scene-not-found' };
  db.exec('BEGIN');
  try {
  +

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

const SCENE_STOP_BIGRAMS = new Set([
  '今天', '昨天', '明天', '现在', '刚才', '一下', '这个', '那个', '这些', '那些', '什么', '怎么',
  '可以', '能不', '不能', '我要', '我想', '我们', '你们', '他们', '你好', '帮我', '你还', '记得',
  '是不', '不是', '就是', '还是', '没有', '已经', '一个', '一次', '上次', '之前', '以后', '时候',
  '的话', '了吗', '了吧', '着吗', '自己', '有点', '真的', '好像', '知道', '告诉', '看看',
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
    if (/[\u4e00-\u9fa5]{3,}/.test(one)) {
      for (const tok of bigramsOf(one).split(' ')) {
        if (tok.length === 2 && !SCENE_STOP_BIGRAMS.has(tok)) out.add(tok);
      }
    }
  }
  return out;
}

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

export function listScenesForOwner({ownerId='',conversationKey='',solo=false,limit=60,now=Date.now(),db:conn}={}){
  const db=conn||openDb(),subject=subjectForOwner(ownerId,{db});
  if(!subject)return {subject:null,scenes:[],edges:[]};
  const max=Math.max(1,Math.min(120,Number(limit)||60)),rows=[],eligibleSources=new Map();
  // The age/lifecycle filter is applied in SQL before scanning candidates; source
  // audience is checked before counting a row toward the requested LIMIT.
  const query=db.prepare("SELECT s.* FROM memory_scene s WHERE s.subject_id=? AND s.status IN ('active','candidate') AND s.forget_level<4 AND "+hotSceneSql('s')+" ORDER BY s.activation DESC,s.importance DESC,s.updated_at DESC,s.id LIMIT 100 OFFSET ?");
  for(let offset=0;rows.length<max;offset+=100){
    const batch=query.all(String(subject.id),cutoff(now),offset);
    for(const scene of batch){
      const linked=sourceRows(scene.id,db),count=Number(db.prepare('SELECT COUNT(*) n FROM memory_topic_scene WHERE scene_id=?').get(scene.id).n);
      if(count!==linked.length||!compatibleSources(scene,linked)||linked.some(t=>!sourceEligible(t)||!hotTopic(t,now)||!topicVisible(db,t,{ownerId,conversationKey,solo})||privacyRank[scene.privacy||'normal']<privacyRank[topicPrivacy(t,subject)]))continue;
      if(scene.privacy!=='normal'&&conversationKey.startsWith('group:'))continue;
      rows.push(scene);eligibleSources.set(String(scene.id),linked);
      if(rows.length>=max)break;
    }
    if(batch.length<100)break;
  }
  const ids=new Set(rows.map(r=>String(r.id))),edges=[];
  if(ids.size){
    const keys=[...ids],ph=keys.map(()=>'?').join(',');
    for(const e of db.prepare('SELECT * FROM memory_scene_edge WHERE from_scene_id IN ('+ph+') AND to_scene_id IN ('+ph+')').all(...keys,...keys)){
      const a=rows.find(r=>r.id===e.from_scene_id),b=rows.find(r=>r.id===e.to_scene_id),evidence=parseJsonArray(e.evidence_topic_ids);
      if(!edgeScopeAllowed(a,b,evidence,db))continue;
      edges.push({...e,weight:Number(e.weight)||0,evidence_topic_ids:evidence});
    }
  }
  const scenes=rows.map(r=>{
    const topicTitles=(eligibleSources.get(String(r.id))||[]).filter(t=>hotTopic(t,now)).map(t=>({topic_id:String(t.id),title:String(t.title||'')}));
    return degradeSceneForRecall({...sceneRow(r),topic_titles:topicTitles});
  });
  return {subject:{id:subject.id,name:subject.name,kind:subject.kind,privacy:subject.privacy},scenes,edges};
}

function degradeSceneForRecall(scene) {
  const lv = Number(scene.forget_level) || 0;
  if (lv >= 3) return { ...scene, summary: '', pattern: '', response_hint: '', cues: (Array.isArray(scene.cues) ? scene.cues : []).slice(0, 2) };
  if (lv === 2) return { ...scene, summary: String(scene.summary || '').slice(0, 50), pattern: '', response_hint: '' };
  if (lv === 1) return { ...scene, summary: String(scene.summary || '').slice(0, 90), pattern: '', response_hint: String(scene.response_hint || '').slice(0, 40) };
  return scene;
}

export function rankScenesForQuery(query, payload = {}, { limit = 3, related = 2, minScore = 0.3 } = {}) {
  const scenes = Array.isArray(payload && payload.scenes) ? payload.scenes : [];
  const edges = Array.isArray(payload && payload.edges) ? payload.edges : [];
  const q = String(query || '').toLowerCase();
  const qs = sceneTokenSet(q);
  if (!scenes.length || qs.size < 1) return { hits: [], related: [] };
  const docs = [];
  const implicitTokens = new Map();
  for (const scene of scenes) {
    const feature = sceneRankFeatures(scene);
    const ss = feature.ss;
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
  if (relatedOut.length < maxRelated) {
    const sceneById = new Map(scenes.map((s) => [String(s.id), s]));
    const dfRel = new Map();
    for (const toks of implicitTokens.values()) for (const tok of toks) dfRel.set(tok, (dfRel.get(tok) || 0) + 1);
    const idf = (tok) => Math.log((docs.length + 1) / ((dfRel.get(tok) || 0) + 1)) + 0.15;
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

export function formatSceneRecallForModel(recall, { maxChars = 380, includeIds=false } = {}) {
  const hits = Array.isArray(recall && recall.hits) ? recall.hits : [];
  const related = Array.isArray(recall && recall.related) ? recall.related : [];
  if (!hits.length && !related.length) return '';
  const lines = ['【可能相关的情景】（不是事实断言，参考就好）'];
  for (const s of hits) {
    const cue = (Array.isArray(s.cues) ? s.cues.slice(0, 4) : []).join('/');
    let one = '·' + (includeIds&&s.id?'['+s.id+'] ':'') + String(s.title || '') + (cue ? '｜线索：' + cue : '');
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

export function linkTopicToMatchingScenes({ topicId, db: conn, maxScenes = 3 } = {}) {
  const db = conn || openDb();
  const t = db.prepare('SELECT id, subject_id, title, summary FROM topic WHERE id = ?').get(String(topicId || ''));
  if (!t || !t.subject_id) return { ok: false, reason: 'topic-or-subject-missing', linked: [] };
  const body = String(t.title || '') + ' ' + String(t.summary || '');
  const rows=db.prepare("SELECT s.* FROM memory_scene s WHERE s.subject_id=? AND s.kind='schema' AND s.status IN ('active','candidate') AND s.forget_level<2 AND "+hotSceneSql('s')+" ORDER BY activation DESC,importance DESC LIMIT 60").all(String(t.subject_id),cutoff());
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
  const topic=db.prepare('SELECT * FROM topic WHERE id=?').get(tid);
  const scene=db.prepare('SELECT * FROM memory_scene WHERE id=?').get(sid);
  if (!topic) return {ok:false,reason:'topic-not-found'};
  if (!scene) return {ok:false,reason:'scene-not-found'};
  if(!sourceEligible(topic)||!sourceEligible(scene)||!compatibleSources(scene,[...sourceRows(sid,db),topic]))return {ok:false,reason:'source_scope_mismatch'};
  const subject=getSubject(scene.subject_id,{db});
  const priv=strictPrivacy(scene.privacy,topicPrivacy(topic,subject));
  if(priv!==scene.privacy)db.prepare('UPDATE memory_scene SET privacy=? WHERE id=?').run(priv,sid);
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

function edgeScopeAllowed(a,b,ids,db) {
  if(!sourceEligible(a)||!sourceEligible(b))return false;
  const as=sourceRows(a.id,db),bs=sourceRows(b.id,db),rows=[...as,...bs];
  if(!compatibleSources(a,as)||!compatibleSources(b,bs))return false;
  const scopes=new Set(rows.map(realm));
  if(scopes.size>1)return false;
  const restricted=strictPrivacy(a.privacy,b.privacy,getSubject(a.subject_id,{db})?.privacy,getSubject(b.subject_id,{db})?.privacy,
    ...as.map(t=>topicPrivacy(t,getSubject(a.subject_id,{db}))),...bs.map(t=>topicPrivacy(t,getSubject(b.subject_id,{db}))));
  if(a.subject_id!==b.subject_id&&(restricted!=='normal'||!rows.length||scopes.has('public')===false))return false;
  const linked=new Set(rows.filter(sourceEligible).map(t=>String(t.id)));
  return ids.every(id=>linked.has(id));
}

export function upsertSceneEdge({ fromSceneId, toSceneId, kind = 'same_cue', weight = 0.5, evidenceTopicIds = [], note = '', db: conn } = {}) {
  const db = conn || openDb();
  const from = String(fromSceneId || '').trim();
  const to = String(toSceneId || '').trim();
  if (!from || !to) return { ok: false, reason: 'empty' };
  if (from === to) return { ok: false, reason: 'self-edge' };
  if (!SCENE_EDGE_KINDS.includes(String(kind))) return { ok: false, reason: 'bad-kind' };
  const a=db.prepare('SELECT * FROM memory_scene WHERE id=?').get(from),b=db.prepare('SELECT * FROM memory_scene WHERE id=?').get(to);
  if(!a||!b)return {ok:false,reason:'scene-not-found'};
  const ids=[...new Set((Array.isArray(evidenceTopicIds)?evidenceTopicIds:[]).map(x=>String(x||'')).filter(Boolean))].slice(0,12);
  if(!edgeScopeAllowed(a,b,ids,db))return {ok:false,reason:'edge_scope_mismatch'};
  const id = 'se_' + crypto.createHash('sha1').update(from + '|' + to + '|' + String(kind)).digest('hex').slice(0, 16);
  const w = clampNum(weight, 0, 1, 0.5);
  const ev=JSON.stringify(ids);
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
  return rows.filter(r=>edgeScopeAllowed(db.prepare('SELECT * FROM memory_scene WHERE id=?').get(r.from_scene_id),db.prepare('SELECT * FROM memory_scene WHERE id=?').get(r.to_scene_id),parseJsonArray(r.evidence_topic_ids),db)).map(r=>({...r,weight:Number(r.weight)||0,evidence_topic_ids:parseJsonArray(r.evidence_topic_ids)}));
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
