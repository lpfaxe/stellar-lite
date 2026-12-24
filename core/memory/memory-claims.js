/**
 * 新记忆更正旧记忆（v9 第一版，append-only）。
 * fact 表仍是现行投影；memory_claim_revision 保存每个说法快照，
 * memory_claim_correction 保存 old → new 关系与幂等回执，evidence 保存主人原话摘录。
 * 本模块不 import memory-db.js，memory-db 在打开库和写事实时调用这里，避免循环依赖。
 */
import crypto from 'node:crypto';
import {validateClaimEvidence,verifiedCurrentFact} from './memory-integrity.js';

export const CLAIM_RELATIONS = ['new', 'corrected', 'rectified', 'cancelled', 'supplemented', 'reaffirmed'];
const CLAIM_KINDS = ['birthday', 'anniversary', 'like', 'dislike', 'allergy', 'contact', 'address', 'nickname', 'promise', 'identity', 'note'];
const KIND_LABELS = { birthday: '生日', anniversary: '纪念日', like: '喜欢', dislike: '不吃/讨厌', allergy: '过敏', contact: '联系方式', address: '地址', nickname: '称呼', promise: '约定', identity: '身份', note: '其它' };
const PRIVACIES = ['normal', 'private', 'secret'];
const AUTO_SOURCES = new Set(['auto', 'dream', 'consolidate', 'review', 'friends']);

function tx(db, fn) {
  if (db.isTransaction) return fn();
  db.exec('BEGIN IMMEDIATE');
  try { const out = fn(); db.exec('COMMIT'); return out; }
  catch (error) { try { db.exec('ROLLBACK'); } catch {} throw error; }
}
function sha256(text) { return crypto.createHash('sha256').update(String(text)).digest('hex'); }
function normKind(kind) { const k = String(kind || '').trim().toLowerCase(); return CLAIM_KINDS.includes(k) ? k : 'note'; }
function normLabel(kind, label) { return (String(label || KIND_LABELS[kind] || '其它').trim().slice(0, 24) || '其它'); }
function normPrivacy(p) { const v = String(p || '').trim().toLowerCase(); return PRIVACIES.includes(v) ? v : 'private'; }
function normWeight(w, fallback = 3) { const n = Number(w); return Math.max(1, Math.min(5, Number.isFinite(n) && n > 0 ? n : fallback)); }
function bigramsOf(text) {
  const clean = String(text || '').replace(/[\r\n\t]+/g, ' ').trim();
  const out = [];
  for (let i = 0; i < clean.length - 1; i += 1) { const pair = clean.slice(i, i + 2); if (pair.trim().length >= 2) out.push(pair); }
  return (' ' + out.join(' ') + ' ').trim();
}

/** 同义复述由说话者用 reaffirmed 明确声明；这里只消除全半角、空白和句末标点差异。 */
export function normalizeClaimText(text) {
  return String(text || '').normalize('NFKC').trim().toLowerCase().replace(/\s+/g, ' ').replace(/[。.!！?？;；,，、]+$/g, '').trim();
}

function writeSearchDoc(db, factId, ownerId, label, text, at) {
  db.prepare("DELETE FROM search_doc WHERE ref_type = 'fact' AND ref_id = ?").run(String(factId));
  db.prepare("INSERT INTO search_doc (ref_type, ref_id, owner_id, body, bigrams, at) VALUES ('fact', ?, ?, ?, ?, ?)").run(String(factId), ownerId, label + '：' + text, bigramsOf(label + '：' + text), Number(at) || Date.now());
}
function deleteSearchDoc(db, factId) {
  db.prepare("DELETE FROM search_doc WHERE ref_type = 'fact' AND ref_id = ?").run(String(factId));
}

function insertRevision(db, p) {
  const info = db.prepare('INSERT INTO memory_claim_revision (claim_id, owner_id, slot_key, revision_no, kind, label, value_text, value_norm, privacy, weight, status, relation, actor, evidence_id, source, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
    p.claimId, p.ownerId, p.slotKey, p.revisionNo, p.kind, p.label, p.text, p.norm, p.privacy, p.weight, p.status, p.relation, p.actor, Number(p.evidenceId) || 0, String(p.source || '').slice(0, 20), Number(p.now) || Date.now());
  return Number(info.lastInsertRowid);
}
function insertCorrection(db, p) {
  const info = db.prepare('INSERT INTO memory_claim_correction (owner_id, from_claim_id, to_claim_id, from_revision_id, to_revision_id, relation, old_value, new_value, actor, evidence_id, idempotency_key, request_hash, result_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').run(
    p.ownerId, p.fromClaimId, p.toClaimId, Number(p.fromRevId) || 0, Number(p.toRevId) || 0, p.relation, p.oldValue || '', p.newValue || '', p.actor, Number(p.evidenceId) || 0, String(p.idemKey || p.idempotencyKey || ''), p.requestHash, JSON.stringify(p.result || {}), Number(p.now) || Date.now());
  return Number(info.lastInsertRowid);
}
function insertEvidence(db, proof, note, now) {
  if(!proof?.verified)return 0;
  const info=db.prepare('INSERT INTO memory_claim_evidence (owner_id,message_excerpt,message_hash,note,event_type,conversation_key,session_key,created_at,source_message_id,speaker_id,message_at,source_role,cache_msg_id) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)')
    .run(proof.ownerId,proof.sourceExcerpt,proof.sourceHash,String(note||'').slice(0,200),proof.eventType,proof.conversationKey,proof.sessionKey,now,proof.requestId,proof.speakerId,proof.messageAt,proof.roleKey,proof.cacheMsgId||0);
  return Number(info.lastInsertRowid);
}

/** 老事实一次性纳入 claim 管理：每个旧行成为初始版本 1，内容不改。 */
export function ensureClaimRows(db) {
  return tx(db, () => {
    const rows = db.prepare("SELECT * FROM fact WHERE COALESCE(claim_slot, '') = '' OR COALESCE(claim_revision, 0) = 0").all();
    for (const row of rows) {
      const kind = normKind(row.kind);
      const label = normLabel(kind, row.label);
      const norm = normalizeClaimText(row.text);
      const slot = `legacy:${row.owner_id}:${kind}:${label}`;
      db.prepare("UPDATE fact SET claim_slot = ?, claim_value_norm = ?, claim_revision = 1, claim_status = 'active' WHERE id = ?").run(slot, norm, row.id);
      insertRevision(db, { claimId: Number(row.id), ownerId: String(row.owner_id), slotKey: slot, revisionNo: 1, kind, label, text: String(row.text || ''), norm, privacy: normPrivacy(row.privacy), weight: normWeight(row.weight), status: 'active', relation: 'initial', actor: 'migrated', evidenceId: 0, source: String(row.source || 'legacy').slice(0, 20), now: Number(row.updated_at) || Date.now() });
    }
    return rows.length;
  });
}

// An old revision invalidates that exact slot/evidence, never every occurrence of its words.
export function listInvalidatedClaimTexts(db, ownerId) {
  const owner=String(ownerId||'');if(!owner)return [];
  return db.prepare(`SELECT r.claim_id,r.slot_key,r.kind,r.label,r.value_text,r.value_norm,
    e.source_message_id,e.source_role,e.conversation_key,e.message_at
    FROM memory_claim_revision r LEFT JOIN memory_claim_evidence e ON e.id=r.evidence_id
    WHERE r.owner_id=? AND r.status IN ('superseded','cancelled') AND COALESCE(r.value_norm,'')<>''
    AND NOT EXISTS (SELECT 1 FROM fact f WHERE f.id=r.claim_id AND f.owner_id=r.owner_id AND f.claim_status='active' AND f.claim_value_norm=r.value_norm)
    ORDER BY r.id DESC`).all(owner).map(r=>({ownerId:owner,claimId:Number(r.claim_id),slotKey:r.slot_key,kind:r.kind,label:r.label,text:r.value_text,norm:r.value_norm,
      requestId:r.source_message_id||'',roleKey:r.source_role||'',conversationKey:r.conversation_key||'',messageAt:Number(r.message_at)||0}));
}
export function matchesRetired(text,list=[],scope={}){
  const n=normalizeClaimText(text),owner=String(scope.ownerId||scope.owner_id||'');
  if(!n||!owner)return false;
  return list.some(v=>{
    if(v.ownerId!==owner||!v.norm||n!==v.norm)return false;
    const sameSlot=scope.slotKey&&scope.slotKey===v.slotKey||scope.claimId&&Number(scope.claimId)===v.claimId||
      scope.kind&&scope.label&&scope.kind===v.kind&&scope.label===v.label;
    if(!sameSlot)return false;
    // Text without source provenance cannot prove the old occurrence is the one being recalled.
    // An explicit valid statement can naturally reaffirm a historical value on a later genuine message.
    return Boolean(v.requestId&&scope.requestId===v.requestId&&scope.roleKey===v.roleKey&&scope.conversationKey===v.conversationKey);
  });
}
export function isInvalidatedClaimText(db,ownerId,text,scope={}) {
  return matchesRetired(text,listInvalidatedClaimTexts(db,ownerId),{...scope,ownerId});
}
export function suppressInvalidatedRecall(text,invalidated=[],scope={}) {
  const s=String(text||'');
  return matchesRetired(s,invalidated,scope)?'':s;
}

function currentRevision(db, claimId, revisionNo) {
  return db.prepare('SELECT * FROM memory_claim_revision WHERE claim_id = ? AND revision_no = ?').get(claimId, revisionNo);
}

/** 仅面板人工写入走这里（不要求主人原话，仍保留版本链）。工具 fact_save 不绕过 claim 门槛。 */
export function saveManualFact(entry = {}) {
  const db = entry.db;
  const ownerId = String(entry.ownerId || entry.owner_id || 'unknown');
  const kind = normKind(entry.kind);
  const label = normLabel(kind, entry.label);
  const row = db.prepare('SELECT * FROM fact WHERE owner_id = ? AND kind = ? AND label = ?').get(ownerId, kind, label);
  const res = saveClaim({ ...entry, db, ownerId, kind, label, actor: 'manual', actorKind: 'manual', relation: row ? 'corrected' : 'new', targetId: row ? row.id : 0, requireEvidence: false, source: String(entry.source || 'manual') });
  if (!res.ok) return res;
  return { ok: true, id: res.factId || res.claimId, created: res.outcome === 'created', duplicated: res.outcome !== 'created', claim: res };
}

/**
 * 原子追加新说法/更正/更正为/取消/补充/明确同义复述。
 * 相同 idempotencyKey + 相同载荷返回原回执；同键不同载荷报 idempotency_conflict。
 */
export function saveClaim(entry = {}) {
  const db = entry.db;
  if (!db || typeof db.prepare !== 'function') return { ok: false, code: 'no_db' };
  const ownerId = String(entry.ownerId || entry.owner_id || '').trim();
  if (!ownerId) return { ok: false, code: 'owner_required' };
  const actor = String(entry.actor || entry.actorKind || 'owner');
  const kind = normKind(entry.kind);
  const label = normLabel(kind, entry.label);
  const rawText = String(entry.text || '').trim();
  if(rawText.length>200||String(entry.label||'').trim().length>24)return {ok:false,code:'claim_too_long',message:'完整值不得截断'};
  let relation = String(entry.relation || (Number(entry.targetId) ? 'corrected' : 'new')).trim().toLowerCase();
  if (!CLAIM_RELATIONS.includes(relation)) return { ok: false, code: 'invalid_relation', message: 'relation 必须是 ' + CLAIM_RELATIONS.join('/') };
  const privacy = normPrivacy(entry.privacy);
  const weight = normWeight(entry.weight);
  const now = Number(entry.now) || Date.now();
  const evidenceText = String(entry.evidenceText || entry.evidence || '').trim();
  if(evidenceText.length>600)return {ok:false,code:'evidence_too_long'};
  if (!['reaffirmed', 'cancelled'].includes(relation) && !rawText) return { ok: false, code: 'text_required' };
  const targetId = Number(entry.targetId || entry.factId || entry.id) || 0;
  const norm = normalizeClaimText(rawText);
  const requestHash = sha256(JSON.stringify([ownerId,actor,relation,targetId,kind,label,rawText,privacy,weight,evidenceText,String(entry.sourceExcerpt||''),String(entry.requestId||''),String(entry.speakerId||''),String(entry.roleKey||''),Number(entry.messageAt)||0,String(entry.conversationKey||''),String(entry.sessionKey||''),String(entry.eventType||''),entry.panelConfirmed===true,String(entry.evidenceNote||'').trim().slice(0,200)]));
  const idemKey = String(entry.idempotencyKey || `auto:${requestHash.slice(0, 48)}`).trim().slice(0, 160);
  try {
    return tx(db, () => {
      const prior = db.prepare('SELECT * FROM memory_claim_correction WHERE owner_id = ? AND idempotency_key = ?').get(ownerId, idemKey);
      if (prior) {
        if (String(prior.request_hash) !== requestHash) return { ok: false, code: 'idempotency_conflict', message: '同一个 idempotencyKey 被用于不同载荷' };
        let result = {}; try { result = JSON.parse(prior.result_json || '{}'); } catch {}
        return { ...result, ok: true, replayed: true, correctionId: Number(prior.id) };
      }
      const findTarget = () => targetId ? db.prepare('SELECT * FROM fact WHERE id = ? AND owner_id = ?').get(targetId, ownerId) : db.prepare('SELECT * FROM fact WHERE owner_id = ? AND kind = ? AND label = ?').get(ownerId, kind, label);
      const finish = (result, correction, evidenceId, value = {}) => {
        correction.idempotencyKey = idemKey; correction.requestHash = requestHash; correction.result = { ...result, ok: true }; correction.evidenceId = evidenceId; correction.actor = actor; correction.ownerId = ownerId; correction.now = now; correction.relation = correction.relation || relation; correction.oldValue = correction.oldValue ?? ''; correction.newValue = correction.newValue ?? '';
        const cid = insertCorrection(db, { ...correction, result: correction.result });
        return { ...result, ok: true, correctionId: cid, evidenceId: Number(evidenceId) || 0, ...value };
      };
      const targetForProof=relation==='new'?null:findTarget();
      if(relation!=='new'&&!targetForProof)return {ok:false,code:'target_not_found'};
      // Old manual/fixture records can remain listed as unverified. They cannot replace or cancel any fact.
      const legacyManual=actor==='manual'&&entry.requireEvidence===false&&entry.panelConfirmed!==true&&relation==='new';
      const proof=legacyManual?{ok:true,verified:false}:validateClaimEvidence({...entry,db,ownerId,actor,kind,label,relation,
        text:relation==='reaffirmed'&&!rawText?targetForProof?.text:rawText,now},targetForProof);
      if(!proof.ok)return proof;
      const makeEvidence=()=>insertEvidence(db,proof,entry.evidenceNote,now);
      // Older recovered evidence/worker rows must not overwrite a newer known assertion.
      const isOlder=target=>{
        if(!proof.verified||!target)return false;
        const previous=db.prepare('SELECT e.message_at FROM memory_claim_revision r JOIN memory_claim_evidence e ON e.id=r.evidence_id WHERE r.claim_id=? AND r.revision_no=?').get(target.id,target.claim_revision);
        return Number(previous?.message_at)>proof.messageAt;
      };
      const appendActiveRevision=(target,revisionRelation,outcome,newText=rawText)=>{
        const oldRev=currentRevision(db,Number(target.id),Number(target.claim_revision)),ev=makeEvidence(),newNo=Number(target.claim_revision)+1,newNorm=normalizeClaimText(newText);
        if(target.claim_status==='active')db.prepare("UPDATE memory_claim_revision SET status='superseded' WHERE claim_id=? AND revision_no=?").run(target.id,target.claim_revision);
        const revisedPrivacy=target.privacy==='secret'&&privacy!=='secret'&&entry.panelConfirmed!==true?'secret':privacy;
        const newRev=insertRevision(db,{claimId:Number(target.id),ownerId,slotKey:target.claim_slot,revisionNo:newNo,kind:target.kind,label:target.label,text:newText,norm:newNorm,privacy:revisedPrivacy,weight:Math.max(weight,Number(target.weight)||1),status:'active',relation:revisionRelation,actor,evidenceId:ev,source:entry.source||'owner_claim',now});
        db.prepare("UPDATE fact SET text=?,privacy=?,weight=MAX(weight,?),source=?,updated_at=?,claim_value_norm=?,claim_revision=?,claim_status='active' WHERE id=?").run(newText,revisedPrivacy,weight,String(entry.source||'owner_claim').slice(0,20),now,newNorm,newNo,target.id);
        if(ev)writeSearchDoc(db,target.id,ownerId,target.label,newText,now);else deleteSearchDoc(db,target.id);
        const result={outcome,relation:revisionRelation,factId:Number(target.id),claimId:Number(target.id),revisionId:newRev,revision:newNo,previous:{text:target.text,revision:Number(target.claim_revision),status:target.claim_status},current:{id:Number(target.id),text:newText,label:target.label,kind:target.kind,privacy:revisedPrivacy,status:'active',revision:newNo}};
        return finish(result,{fromClaimId:target.id,toClaimId:target.id,fromRevId:oldRev?.id,toRevId:newRev,relation:revisionRelation,oldValue:target.text,newValue:newText},ev);
      };
      const reaffirm=(target,outcome='unchanged')=>{
        if(!proof.verified)return {ok:false,code:'unverified_reaffirmation'};
        if(isOlder(target))return {ok:false,code:'stale_evidence'};
        // The original legacy revision remains unverified; a new genuine affirmation creates
        // the current verified revision instead of rewriting historical evidence.
        if(!verifiedCurrentFact(db,target,now))return appendActiveRevision(target,'reaffirmed','reaffirmed',target.text);
        const ev=makeEvidence(),oldRev=currentRevision(db,Number(target.id),Number(target.claim_revision));
        db.prepare('UPDATE fact SET updated_at=MAX(updated_at,?) WHERE id=?').run(now,target.id);
        const result={outcome,relation:'reaffirmed',factId:Number(target.id),claimId:Number(target.id),revisionId:Number(oldRev?.id),revision:Number(target.claim_revision),current:{...factSummary(target),status:'active',revision:Number(target.claim_revision)},message:'现行说法已是这个值，未重复修改'};
        return finish(result,{fromClaimId:target.id,toClaimId:target.id,fromRevId:oldRev?.id,toRevId:oldRev?.id,relation:'reaffirmed',oldValue:target.text,newValue:target.text},ev);
      };
      if (relation === 'new') {
        if (targetId) return { ok: false, code: 'target_not_allowed', message: 'new 不接受 targetId；改口请用 corrected/rectified' };
        const existing = db.prepare('SELECT * FROM fact WHERE owner_id = ? AND kind = ? AND label = ?').get(ownerId, kind, label);
        if (existing) {
          if(isOlder(existing))return {ok:false,code:'stale_evidence'};
          if(String(existing.claim_status)!=='active'){
            // Same-named new todo is a new task occurrence (new revision of the stable slot).
            // The completed revision stays cancelled/history, not silently re-opened by stale text.
            if(proof.verified&&kind==='note'&&label.startsWith('待办:'))return appendActiveRevision(existing,'new','created');
            return {ok:false,code:'claim_exists',message:'该槽位已取消；恢复或改口需明确原话',factId:Number(existing.id)};
          }
          if(String(existing.claim_value_norm)===norm)return reaffirm(existing);
          return { ok: false, code: 'claim_exists', message: '该槽位已有不同的现行说法；改口请用 corrected/rectified，保留原值并列请用 supplemented 并更换 label', factId: Number(existing.id), current: { text: existing.text, status: existing.claim_status } };
        }
        const ev = makeEvidence();
        const slot = `claim:${kind}:${label}`;
        const info = db.prepare("INSERT INTO fact (owner_id, kind, label, text, privacy, weight, source, day_key, at, updated_at, claim_slot, claim_value_norm, claim_revision, claim_status, claim_parent_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 'active', 0)").run(ownerId, kind, label, rawText, privacy, weight, String(entry.source || 'owner_claim').slice(0, 20), String(entry.dayKey || '').slice(0, 10) || '', now, now, slot, norm);
        const id = Number(info.lastInsertRowid);
        const revId = insertRevision(db, { claimId: id, ownerId, slotKey: slot, revisionNo: 1, kind, label, text: rawText, norm, privacy, weight, status: 'active', relation: 'new', actor, evidenceId: ev, source: entry.source || 'owner_claim', now });
        if(ev)writeSearchDoc(db,id,ownerId,label,rawText,now);
        const result = { outcome: 'created', relation: 'new', factId: id, claimId: id, revisionId: revId, revision: 1, current: { id, text: rawText, label, kind, privacy, status: 'active', revision: 1 } };
        return finish(result, { fromClaimId: 0, toClaimId: id, fromRevId: 0, toRevId: revId, relation: 'new', oldValue: '', newValue: rawText, evidenceId: ev }, ev);
      }
      const target = targetForProof;
      if(isOlder(target))return {ok:false,code:'stale_evidence'};
      if (relation === 'supplemented') {
        if (String(target.claim_status) !== 'active') return { ok: false, code: 'target_inactive', message: '目标说法已取消，不能往已失效说法上补充' };
        const supplements = db.prepare("SELECT * FROM fact WHERE owner_id = ? AND kind = ? AND claim_parent_id = ? AND claim_status = 'active'").all(ownerId, kind, Number(target.id));
        const same = supplements.find((f) => String(f.claim_value_norm) === norm);
        if(same)return reaffirm(same);
        let n = 1; let newLabel=label!==target.label&&!db.prepare('SELECT 1 FROM fact WHERE owner_id=? AND kind=? AND label=?').get(ownerId,kind,label)?label:''; for (; !newLabel&&n < 1000; n += 1) { const suffix = `·补充${n}`; newLabel = String(target.label).slice(0, Math.max(1, 24 - suffix.length)) + suffix; if (!db.prepare('SELECT 1 FROM fact WHERE owner_id = ? AND kind = ? AND label = ?').get(ownerId, kind, newLabel)) break; newLabel=''; }
        const ev = makeEvidence(); const slot = `supplement:${target.id}:${n}`;
        const info = db.prepare("INSERT INTO fact (owner_id, kind, label, text, privacy, weight, source, day_key, at, updated_at, claim_slot, claim_value_norm, claim_revision, claim_status, claim_parent_id) VALUES (?, ?, ?, ?, ?, ?, ?, '', ?, ?, ?, ?, 1, 'active', ?)").run(ownerId, kind, newLabel, rawText, privacy, weight, String(entry.source || 'owner_claim').slice(0, 20), now, now, slot, norm, Number(target.id));
        const id = Number(info.lastInsertRowid); const revId = insertRevision(db, { claimId: id, ownerId, slotKey: slot, revisionNo: 1, kind, label: newLabel, text: rawText, norm, privacy, weight, status: 'active', relation: 'supplemented', actor, evidenceId: ev, source: entry.source || 'owner_claim', now });
        writeSearchDoc(db, id, ownerId, newLabel, rawText, now);
        const oldRev = currentRevision(db, Number(target.id), Number(target.claim_revision));
        const result = { outcome: 'supplemented', relation: 'supplemented', factId: id, claimId: id, parentClaimId: Number(target.id), revisionId: revId, revision: 1, current: { id, text: rawText, label: newLabel, kind, privacy, status: 'active', revision: 1 } };
        return finish(result, { fromClaimId: target.id, toClaimId: id, fromRevId: oldRev && oldRev.id, toRevId: revId, relation: 'supplemented', oldValue: target.text, newValue: rawText, evidenceId: ev }, ev);
      }
      const oldRev = currentRevision(db, Number(target.id), Number(target.claim_revision));
      if(relation==='reaffirmed'){
        if(target.claim_status!=='active')return {ok:false,code:'target_inactive'};
        if(rawText&&normalizeClaimText(rawText)!==normalizeClaimText(target.text))return {ok:false,code:'unsupported_value'};
        return reaffirm(target,'reaffirmed');
      }
      if (relation === 'cancelled') {
        if (String(target.claim_status) === 'cancelled') {
          const ev = makeEvidence(); const res = { outcome: 'already_cancelled', relation: 'cancelled', factId: Number(target.id), claimId: Number(target.id), revisionId: Number(oldRev && oldRev.id), revision: Number(target.claim_revision), current: { id: Number(target.id), text: target.text, label: target.label, kind: target.kind, privacy: target.privacy, status: 'cancelled', revision: Number(target.claim_revision) } };
          return finish(res, { fromClaimId: target.id, toClaimId: target.id, fromRevId: oldRev && oldRev.id, toRevId: oldRev && oldRev.id, relation: 'cancelled', oldValue: target.text, newValue: '', evidenceId: ev }, ev);
        }
        const ev = makeEvidence(target.text); const newNo = Number(target.claim_revision) + 1;
        db.prepare("UPDATE memory_claim_revision SET status = 'superseded' WHERE claim_id = ? AND revision_no = ?").run(target.id, target.claim_revision);
        const revId = insertRevision(db, { claimId: Number(target.id), ownerId, slotKey: target.claim_slot, revisionNo: newNo, kind: target.kind, label: target.label, text: target.text, norm: normalizeClaimText(target.text), privacy: target.privacy, weight: target.weight, status: 'cancelled', relation: 'cancelled', actor, evidenceId: ev, source: entry.source || 'owner_claim', now });
        db.prepare("UPDATE fact SET claim_status = 'cancelled', claim_revision = ?, updated_at = ? WHERE id = ?").run(newNo, now, target.id);
        deleteSearchDoc(db, target.id);
        const result = { outcome: 'cancelled', relation: 'cancelled', factId: Number(target.id), claimId: Number(target.id), revisionId: revId, revision: newNo, previous: { text: target.text, revision: Number(target.claim_revision) }, current: { id: Number(target.id), text: target.text, label: target.label, kind: target.kind, privacy: target.privacy, status: 'cancelled', revision: newNo } };
        return finish(result, { fromClaimId: target.id, toClaimId: target.id, fromRevId: oldRev && oldRev.id, toRevId: revId, relation: 'cancelled', oldValue: target.text, newValue: '', evidenceId: ev }, ev);
      }
      // corrected/rectified: only an actually newer, fully supported assertion can advance this slot.
      if(target.claim_status==='active'&&normalizeClaimText(target.text)===norm)return reaffirm(target);
      return appendActiveRevision(target,relation,relation==='rectified'?'rectified':'corrected');

    });
  } catch (error) { return { ok: false, code: 'claim_write_failed', message: String(error && error.message || error) }; }
}
function factSummary(row) { return { id: Number(row.id), text: row.text, label: row.label, kind: row.kind, privacy: row.privacy }; }

/** 查看某条 claim 的全部版本及与之有关的更正关系（包括从它补充出去的分支）。 */
export function claimHistory({ db, ownerId = '', claimId = 0, id = 0, limit = 100 } = {}) {
  if (!db || typeof db.prepare !== 'function') return { ok: false, code: 'no_db' };
  const cid = Number(claimId || id) || 0;
  const owner = String(ownerId || '');
  if (!cid) {
    const rows = owner
      ? db.prepare('SELECT * FROM fact WHERE owner_id = ? ORDER BY updated_at DESC, id DESC LIMIT 50').all(owner)
      : db.prepare('SELECT * FROM fact ORDER BY updated_at DESC, id DESC LIMIT 50').all();
    return { ok: true, claims: rows.map((r) => ({ id: Number(r.id), ownerId: r.owner_id, kind: r.kind, label: r.label, text: r.text, status: r.claim_status, revision: Number(r.claim_revision), parentClaimId: Number(r.claim_parent_id) || 0, updatedAt: Number(r.updated_at) })) };
  }
  const row = owner ? db.prepare('SELECT * FROM fact WHERE id = ? AND owner_id = ?').get(cid, owner) : db.prepare('SELECT * FROM fact WHERE id = ?').get(cid);
  if (!row) return { ok: false, code: 'not_found' };
  const n = Math.max(1, Math.min(300, Number(limit) || 100));
  const revisions = db.prepare('SELECT r.id, r.revision_no, r.value_text, r.value_norm, r.status, r.relation, r.actor, r.privacy, r.weight, r.source, r.evidence_id, r.created_at, e.message_excerpt AS evidence_text, e.note AS evidence_note, e.source_message_id,e.speaker_id,e.message_at,e.source_role,e.cache_msg_id,e.event_type,e.conversation_key,e.session_key FROM memory_claim_revision r LEFT JOIN memory_claim_evidence e ON e.id = r.evidence_id WHERE r.claim_id = ? ORDER BY r.revision_no DESC LIMIT ?').all(cid, n).map((r) => ({ id: Number(r.id), revision: Number(r.revision_no), text: r.value_text, norm: r.value_norm, status: r.status, relation: r.relation, actor: r.actor, privacy: r.privacy, weight: Number(r.weight), source: r.source, evidenceId: Number(r.evidence_id) || 0, evidenceText: r.evidence_text || '', evidenceNote: r.evidence_note || '', sourceMessageId:r.source_message_id||'',speakerId:r.speaker_id||'',messageAt:Number(r.message_at)||0,sourceRole:r.source_role||'',cacheMsgId:Number(r.cache_msg_id)||0,eventType:r.event_type||'',conversationKey:r.conversation_key||'',sessionKey:r.session_key||'',createdAt: Number(r.created_at) }));
  const relations = db.prepare('SELECT c.*, e.message_excerpt AS evidence_text, e.note AS evidence_note,e.source_message_id,e.speaker_id,e.message_at,e.source_role,e.cache_msg_id,e.event_type,e.conversation_key,e.session_key FROM memory_claim_correction c LEFT JOIN memory_claim_evidence e ON e.id = c.evidence_id WHERE c.from_claim_id = ? OR c.to_claim_id = ? ORDER BY c.id DESC LIMIT ?').all(cid, cid, n).map((r) => ({ id: Number(r.id), relation: r.relation, actor: r.actor, fromClaimId: Number(r.from_claim_id), toClaimId: Number(r.to_claim_id), fromRevisionId: Number(r.from_revision_id), toRevisionId: Number(r.to_revision_id), oldValue: r.old_value, newValue: r.new_value, evidenceId: Number(r.evidence_id) || 0, evidenceText: r.evidence_text || '', evidenceNote: r.evidence_note || '', sourceMessageId:r.source_message_id||'',speakerId:r.speaker_id||'',messageAt:Number(r.message_at)||0,sourceRole:r.source_role||'',cacheMsgId:Number(r.cache_msg_id)||0,eventType:r.event_type||'',conversationKey:r.conversation_key||'',sessionKey:r.session_key||'',createdAt: Number(r.created_at) }));
  return { ok: true, claim: { id: Number(row.id), ownerId: row.owner_id, kind: row.kind, label: row.label, text: row.text, status: row.claim_status, revision: Number(row.claim_revision), parentClaimId: Number(row.claim_parent_id) || 0, updatedAt: Number(row.updated_at) }, revisions, relations };
}

/** 显式删除事实时同步清除它的版本、关系和原话证据，不留隐私残片。 */
export function purgeClaimHistory(db, claimId) {
  const cid = Number(claimId) || 0;
  if (!cid) return 0;
  const corr = db.prepare('SELECT id, evidence_id FROM memory_claim_correction WHERE from_claim_id = ? OR to_claim_id = ?').all(cid, cid);
  const ids = new Set(corr.map((c) => Number(c.evidence_id)).filter(Boolean));
  for (const r of db.prepare('SELECT evidence_id FROM memory_claim_revision WHERE claim_id = ?').all(cid)) if (r.evidence_id) ids.add(Number(r.evidence_id));
  db.prepare('DELETE FROM memory_claim_correction WHERE from_claim_id = ? OR to_claim_id = ?').run(cid, cid);
  db.prepare('DELETE FROM memory_claim_revision WHERE claim_id = ?').run(cid);
  for (const ev of ids) db.prepare('DELETE FROM memory_claim_evidence WHERE id = ?').run(ev);
  return corr.length;
}
