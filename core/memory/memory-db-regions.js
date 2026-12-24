import crypto from 'node:crypto';
import {
  REGIONS,
  REGION_CODES,
  REGION_NAMES,
  SUBJECT_KINDS,
  openDb,
  runInTransaction,
  ensureRegions,
  upsertSearchDoc,
} from './memory-db-conn.js';

export function regionName(code) {
  return REGION_NAMES[String(code || '')] || String(code || '未归类');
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
  return runInTransaction(db,()=>{
  db.prepare('INSERT INTO memory_title_history (topic_id, old_title, new_title, source, reason, at) VALUES (?, ?, ?, ?, ?, ?)')
    .run(id, String(row.title || ''), t || String(row.title || ''), next, String(reason || '').slice(0, 80), Date.now());
  db.prepare('UPDATE topic SET title = CASE WHEN ? <> \'\' THEN ? ELSE title END, summary = CASE WHEN ? <> \'\' THEN ? ELSE summary END, title_source = ? WHERE id = ?')
    .run(t, t, s, s, next, id);
  const kw = Array.isArray(keywords)
    ? [...new Set(keywords.map((x) => String(x || '').replace(/\s+/g, ' ').trim().slice(0, 16)).filter((x) => x.length >= 2))].slice(0, 8)
    : [];
  const body=[t||row.title,s||row.summary,kw.length?'【检索词】'+kw.join(' '):''].filter(Boolean).join(' ');
  upsertSearchDoc({db,refType:'topic',refId:id,ownerId:row.owner_id,body,at:row.ended_at});
  return {ok:true,id,title:t||String(row.title||''),source:next};
  });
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
    return { ok: false, error: String(error?.message ?? error) };
  }
  return out;
}
