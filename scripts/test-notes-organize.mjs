import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Readable } from 'node:stream';
import { NotesStore, revisionOfEntry } from '../core/notes/store.js';
import { NotesOrganizer, organizeSettingsFromConfig, resolveNotesRole, isoWeekKey } from '../core/notes/organize.js';
import { createNotesTool, saveOwnerCorrection } from '../tools/notes/index.js';
import { handleNotesRoutes } from '../console/routes/notes.js';
import { saveNote as saveNotepadNote } from '../tools/notepad/core.js';
import { backupRole, restoreDrill, resolveLatestBackupDir } from './local-backup.mjs';
import { estimateTokens } from '../core/brain/context-assembler.js';

const DAY = 86400000;
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const T0 = Date.UTC(2027, 0, 15, 12, 0, 0);
let localPassed = 0; let localFailed = 0;
async function localTestCase(name, fn) {
  try { await fn(); localPassed += 1; process.stdout.write('PASS ' + name + '\n'); }
  catch (err) { localFailed += 1; process.stderr.write('FAIL ' + name + '\n' + (err && err.stack || err) + '\n'); }
}
function tmpDir(label) { return fs.mkdtempSync(path.join(os.tmpdir(), 'stellar-notes-' + label + '-')); }
function cleanupDir(dir) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} }
function makeEnv(label, { now = T0, options = {} } = {}) {
  const root = tmpDir(label);
  const clock = { now };
  const store = new NotesStore({ root });
  const opts = { enabled: true, applyEnabled: true, maxGroupsPerWeek: 5, staleDays: 90, summaryLimit: 3, summaryMaxChars: 800, ...options };
  const org = new NotesOrganizer({ store, role: 'cetus', options: opts, now: () => clock.now });
  return { root, store, org, clock, options: opts, cleanup: () => cleanupDir(root) };
}
function add(env, fields, raw = false) {
  const input = raw ? fields : { origin: 'self', author: 'Cetus', ...fields };
  const r = env.store.save(input);
  assert.equal(r.ok, true, 'seed failed: ' + (r.message || ''));
  return r.note.id;
}
function saveSelf(env, fields) { return add(env, fields); }
function saveRaw(env, fields) { return add(env, fields, true); }
function age(env, id, { updatedAt, createdAt } = {}) {
  const index = env.store._readIndex();
  const entry = index.notes.find((n) => n.id === id);
  assert.ok(entry, 'cannot age unknown note ' + id);
  if (updatedAt !== undefined) entry.updatedAt = updatedAt;
  if (createdAt !== undefined) entry.createdAt = createdAt;
  env.store._writeIndex(index);
}
function activeIds(store) { return store.list({ limit: 500 }).notes.map((n) => n.id); }
function filesUnder(root) {
  const out = [];
  const walk = (dir) => {
    let ents = [];
    try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const ent of ents) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (ent.isFile()) out.push(full.slice(root.length + 1).replaceAll('\\', '/') + ':' + sha(fs.readFileSync(full)));
    }
  };
  walk(root);
  return out.sort();
}
function jsonFiles(dir) { try { return fs.readdirSync(dir).filter((n) => n.endsWith('.json')).sort(); } catch { return []; } }
function findDuplicates(env, label, n = 2, meta = {}) {
  const ids = [];
  const base = '重排记录 ' + label + '：' + '这是一段需要合并整理的完整正文，保留每一个事实。'.repeat(2);
  for (let i = 0; i < n; i += 1) ids.push(add(env, { title: label + ' 副本' + i, text: base + ' '.repeat(i + 1), ...meta }));
  return ids;
}
function saveClaim(env, f) {
  return add(env, { author: f.origin === 'user' ? '主人' : 'Cetus', kind: 'note', scope: 'general', ...f });
}
function makeRes() {
  return {
    headersSent: false, statusCode: 0, body: '', headers: {},
    writeHead(status, headers) { this.statusCode = status; this.headers = headers || {}; this.headersSent = true; return this; },
    end(buf) { this.body = Buffer.isBuffer(buf) ? buf.toString('utf8') : String(buf ?? ''); this.headersSent = true; return this; },
  };
}
const ownerRouteAuth = { isAuthed: () => true, requireLocalOrAllowedWrite: () => true };
async function callNotesRoute({ method = 'GET', pathname = '/api/notes', query = '', body, app, auth = ownerRouteAuth }) {
  const req = Readable.from(body !== undefined ? [Buffer.from(JSON.stringify(body), 'utf8')] : []);
  req.method = method; req.headers = {};
  const res = makeRes();
  const url = new URL('http://127.0.0.1' + pathname + (query ? '?' + query : ''));
  const handled = await handleNotesRoutes({ req, res, url, app, auth });
  let json = null;
  try { json = JSON.parse(res.body); } catch {}
  return { handled, status: res.statusCode, json, raw: res.body };
}
// Legacy tests exercise the business layer after the owner has previewed. Tokens are mandatory now.
function previewOrgApply(org, planId, groupIds) {
  const pv = org.apply({ planId, groupIds });
  assert.equal(pv.ok, true, 'owner preview must work: ' + JSON.stringify(pv));
  assert.equal(pv.previewOnly, true); assert.equal(pv.applied.length, 0);
  assert.equal(typeof pv.planVersion, 'string'); assert.equal(typeof pv.selectionVersion, 'string');
  return pv;
}
function confirmOrgApply(org, planId, groupIds) {
  const pv = previewOrgApply(org, planId, groupIds);
  return org.apply({ planId, groupIds, confirm: true, planVersion: pv.planVersion, selectionVersion: pv.selectionVersion });
}
function confirmOrgRestore(org, archiveId) {
  const pv = org.restore({ archiveId });
  assert.equal(pv.ok, true, 'owner restore preview must work: ' + JSON.stringify(pv));
  assert.equal(pv.previewOnly, true); assert.equal(typeof pv.restoreVersion, 'string');
  return org.restore({ archiveId, confirm: true, restoreVersion: pv.restoreVersion });
}

export async function runNotesOrganizeTests({ testCase = localTestCase } = {}) {
  await testCase('Batch3-01: 默认关闭、旧 notes CRUD 保持、只读 stats 无正文泄漏', async () => {
    const dir = tmpDir('switch');
    try {
      const cfg = { characterId: 'cetus-notes' };
      const defaults = organizeSettingsFromConfig(cfg);
      assert.equal(defaults.enabled, false); assert.equal(defaults.applyEnabled, false);
      assert.equal(defaults.maxGroupsPerWeek, 5); assert.equal(defaults.staleDays, 90);
      assert.equal(defaults.summaryLimit, 3); assert.equal(defaults.summaryMaxChars, 800);
      assert.equal(resolveNotesRole({ characterId: 'fallback', console: { instanceId: 'cetus' } }), 'cetus');
      assert.equal(resolveNotesRole({ characterId: 'fallback' }), 'fallback');
      const paths = { dataDir: path.join(dir, 'data') };
      fs.mkdirSync(paths.dataDir, { recursive: true });
      const np = saveNotepadNote({ root: paths.dataDir, title: '主人的私人记事本', text: '主人的内容绝不参与整理', tags: ['owner'] });
      assert.ok(np && np.ok !== false);
      const notepadBefore = filesUnder(path.join(paths.dataDir, 'notepad'));
      const time = '2027-01-15T12:00:00.000Z';
      const tool = createNotesTool({ paths, getConfig: () => cfg });
      const saved = await tool({ action: 'save', title: '旧工具保存', text: '旧工具仍可正常保存正文', sourceRefs: ['chat:old-1'] });
      assert.equal(saved.ok, true); assert.equal(saved.note.origin, 'self');
      const read = await tool({ action: 'read', id: saved.note.id }); assert.equal(read.body, '旧工具仍可正常保存正文');
      const updated = await tool({ action: 'update', id: saved.note.id, text: '旧工具更新仍正常' });
      assert.equal(updated.ok, true); assert.equal(updated.note.origin, 'self');
      assert.equal((await tool({ action: 'search', query: '更新仍正常' })).notes.length, 1);
      const list = await tool({ action: 'list' }); assert.ok(list.notes.some((n) => n.id === saved.note.id));
      assert.equal(list.notes[0].line.includes(saved.note.id), true);
      for (const action of ['plan', 'review', 'apply', 'archive', 'restore', 'recall']) {
        const r = await tool({ action, query: '旧工具', planId: 'x', archiveId: 'x', confirm: true });
        assert.equal(r.ok, false, action + ' should never write via model');
        if (action === 'apply' || action === 'restore') assert.equal(r.code, 'NOTES_OWNER_ONLY', action + ' is owner-console only');
        else assert.equal(r.code, 'NOTES_ORGANIZE_DISABLED', action + ' read-only is disabled with the feature');
      }
      const store = new NotesStore({ root: path.join(paths.dataDir, 'cetus-notes') });
      const org = new NotesOrganizer({ store, role: 'cetus', options: defaults, now: () => T0 });
      await tool({ action: 'save', title: '统计样本', text: '统计里不能出现这段私有正文-SENTINEL-7301', origin: 'self', author: 'Cetus' });
      await tool({ action: 'save', title: '第二个样本', text: '另一段正文-SENTINEL-7301', origin: 'self', author: 'Cetus' });
      // direct raw save (unknown origin) must also be counted and protected
      store.save({ title: '来源不明', text: '身份不明的记录-SENTINEL-7301', author: '未知' });
      const before = filesUnder(paths.dataDir);
      const stats = org.stats();
      assert.equal(stats.role, 'cetus'); assert.equal(stats.enabled, false);
      // The earlier old-tool note was updated in place and remains an active self note.
      assert.equal(stats.logicalNotes, 4); assert.equal(stats.physicalBodyFiles, 4);
      assert.equal(stats.byOrigin.self.count, 3); assert.equal(stats.byOrigin.unknown.count, 1);
      assert.ok(stats.byOrigin.self.bytes > 0);
      assert.equal(typeof stats.retrieval.calls, 'number'); assert.equal(typeof stats.retrieval.hits, 'number');
      assert.ok(stats.stores.notepad && stats.stores.notepad.count === 1);
      assert.ok(stats.stores.notes && stats.stores.notes.count === 4);
      assert.ok(stats.promptFootprint && stats.promptFootprint.autonomy && stats.promptFootprint.mind);
      assert.equal(stats.promptFootprint.autonomy.chars > 0, true);
      assert.equal(JSON.stringify(stats).includes('SENTINEL-7301'), false, 'stats leaked body');
      assert.equal(JSON.stringify(stats).includes('主人绝'), false);
      assert.deepEqual(filesUnder(paths.dataDir), before, 'stats must be read-only');
      assert.deepEqual(filesUnder(path.join(paths.dataDir, 'notepad')), notepadBefore, 'notepad must be untouched');
      const review = org.review('missing'); assert.equal(review.ok, false);
      // The disabled organizer still refuses mutating methods.
      assert.equal(org.plan().code, 'NOTES_ORGANIZE_DISABLED');
      assert.equal(org.apply({ planId: 'none', confirm: true }).code, 'NOTES_ORGANIZE_DISABLED');
      assert.equal(org.restore({ archiveId: 'none', confirm: true }).code, 'NOTES_ORGANIZE_DISABLED');
    } finally { cleanupDir(dir); }
  });

  await testCase('Batch3-02: 周预案只预览、最多5组、review含diff/来源，apply默认不落盘', async () => {
    const env = makeEnv('plan');
    try {
      const pairs = [];
      for (let i = 0; i < 7; i += 1) pairs.push(findDuplicates(env, '簇' + i, 2));
      // Recent similar self notes: not stale => not candidates.
      add(env, { title: '最近相似', text: '最近写的记录，完全相同的正文。' });
      add(env, { title: '最近相似', text: '最近写的记录，完全相同的正文。  ' });
      const idsBefore = activeIds(env.store).sort();
      const bytesBefore = filesUnder(env.root);
      const plan = env.org.plan();
      assert.equal(plan.ok, true); assert.equal(plan.previewOnly, true); assert.equal(plan.applied, false);
      assert.equal(plan.role, 'cetus'); assert.equal(plan.weekKey, isoWeekKey(T0));
      assert.equal(plan.groups.length, 5); assert.equal(plan.maxGroupsPerWeek, 5);
      assert.equal(plan.groups.every((g) => g.kind === 'exact-duplicate' && g.sourceIds.length === 2), true);
      assert.equal('sources' in plan.groups[0], false, 'plan summary must not contain bodies');
      assert.equal('text' in plan.groups[0], false);
      assert.deepEqual(activeIds(env.store).sort(), idsBefore);
      // plan writes organizer/plans only, never the notes index or drafts
      const planFiles = jsonFiles(path.join(env.root, 'organizer', 'plans'));
      assert.equal(planFiles.length, 1);
      const again = env.org.plan();
      assert.equal(again.planId, plan.planId); assert.equal(again.reused, true); assert.equal(again.groups.length, 5);
      assert.equal(jsonFiles(path.join(env.root, 'organizer', 'plans')).length, 1);
      const beforeReview = filesUnder(env.root);
      const review = env.org.review(plan.planId);
      assert.equal(review.ok, true); assert.equal(review.groups.length, 5);
      const g1 = review.groups[0];
      assert.equal(g1.sources.length, 2);
      assert.ok(g1.sources.every((s) => typeof s.body === 'string' && s.body.length > 0 && s.hash && s.revision && s.id));
      assert.ok(g1.proposed && typeof g1.proposed.text === 'string' && g1.proposed.text.length > 0);
      assert.ok(Array.isArray(g1.diff.addedLines));
      assert.equal(typeof g1.diff.removedLines, 'object');
      assert.deepEqual(filesUnder(env.root), beforeReview, 'review must be read-only');
      const noConfirm = env.org.apply({ planId: plan.planId, groupIds: [plan.groups[0].id] });
      assert.equal(noConfirm.ok, true); assert.equal(noConfirm.previewOnly, true); assert.equal(noConfirm.applied.length, 0);
      const strConfirm = env.org.apply({ planId: plan.planId, groupIds: [plan.groups[0].id], confirm: 'yes' });
      assert.equal(strConfirm.ok, true); assert.equal(strConfirm.previewOnly, true); assert.equal(strConfirm.applied.length, 0);
      assert.deepEqual(activeIds(env.store).sort(), idsBefore);
      assert.equal(jsonFiles(path.join(env.root, 'organizer', 'tx')).length, 0);
      assert.equal(jsonFiles(path.join(env.root, 'organizer', 'archive')).length, 0);
      // switch applyEnabled=false => explicit confirm is refused without touching data
      const envOff = makeEnv('applyoff', { options: { applyEnabled: false } });
      try {
        findDuplicates(envOff, '只读', 2);
        const p = envOff.org.plan();
        const offGid = [p.groups[0].id]; const offPv = previewOrgApply(envOff.org, p.planId, offGid);
        const r = envOff.org.apply({ planId: p.planId, groupIds: offGid, confirm: true, planVersion: offPv.planVersion, selectionVersion: offPv.selectionVersion });
        assert.equal(r.ok, false); assert.equal(r.code, 'NOTES_APPLY_DISABLED');
        assert.equal(activeIds(envOff.store).length, 2);
        assert.equal(jsonFiles(path.join(envOff.root, 'organizer', 'tx')).length, 0);
        assert.equal(jsonFiles(path.join(envOff.root, 'organizer', 'archive')).length, 0);
      } finally { envOff.cleanup(); }
    } finally { env.cleanup(); }
  });

  await testCase('Batch3-03: 合并保留来源/时间/作者，旧ID跳转，撤销恢复原稿，归档不参与检索', async () => {
    const env = makeEnv('apply');
    try {
      const old = env.clock.now - 101 * DAY; const newer = env.clock.now - 95 * DAY;
      const aId = saveSelf(env, { title: '咖啡偏好', text: 'Cetus 的咖啡偏好记录：只喝美式咖啡，不加糖，通常下午三点左右喝。', sourceRefs: ['chat:session-1'], author: 'Cetus' });
      const bId = saveSelf(env, { title: '咖啡偏好', text: 'Cetus 的咖啡偏好记录：只喝美式咖啡，不加糖，通常下午三点左右喝。\n周末会换成低因美式。', sourceRefs: ['chat:session-2', 'chat:session-1'], author: 'Cetus' });
      age(env, aId, { createdAt: old - 3 * DAY, updatedAt: old });
      age(env, bId, { createdAt: old - DAY, updatedAt: newer });
      // make timestamps line up with validFrom metadata as well
      const changed = env.store.update({ id: aId, validFrom: old - 3 * DAY, lastUsedAt: old });
      assert.equal(changed.ok, true);
      env.store.update({ id: bId, validFrom: old - DAY, lastUsedAt: newer });
      // update() touches updatedAt, restore the old timestamps so both are stale
      age(env, aId, { createdAt: old - 3 * DAY, updatedAt: old });
      age(env, bId, { createdAt: old - DAY, updatedAt: newer });
      const aBody = env.store.read({ id: aId }).body; const bBody = env.store.read({ id: bId }).body;
      const aSnap = env.store.read({ id: aId }).note; const bSnap = env.store.read({ id: bId }).note;
      const plan = env.org.plan();
      assert.equal(plan.ok, true); assert.equal(plan.groups.length, 1, JSON.stringify(plan.groups));
      const g = plan.groups[0];
      assert.equal(g.kind, 'stale-similar'); assert.deepEqual([...g.sourceIds].sort(), [aId, bId].sort());
      const review = env.org.review(plan.planId);
      const rg = review.groups[0];
      assert.ok(rg.proposed.text.includes('周末会换成低因美式。'));
      assert.ok(rg.diff.addedLines.includes('周末会换成低因美式。'));
      assert.equal(rg.diff.titleChanged, false);
      assert.equal(rg.sources.length, 2);
      const result = confirmOrgApply(env.org, plan.planId, [g.id]);
      assert.equal(result.ok, true, JSON.stringify(result)); assert.equal(result.applied.length, 1);
      const ap = result.applied[0];
      assert.ok(ap.newId && ap.archiveId && ap.newId !== aId && ap.newId !== bId);
      const index = env.store._readIndex();
      assert.equal(index.notes.length, 1); assert.equal(index.notes[0].id, ap.newId);
      const merged = env.store.read({ id: ap.newId });
      assert.equal(merged.ok, true);
      assert.ok(merged.body.includes('不加糖')); assert.ok(merged.body.includes('周末会换成低因美式。'));
      assert.equal(merged.note.createdAt, old - 3 * DAY);
      assert.equal(merged.note.author, 'Cetus');
      assert.equal(merged.note.origin, 'self');
      assert.equal(merged.note.updatedAt, env.clock.now);
      assert.equal(merged.note.hash, sha(merged.body));
      assert.equal(merged.note.revision, undefined); // revision is derived, never trusted from disk
      assert.equal(revisionOfEntry(merged.note, merged.body), sha(merged.note.title + '\n' + merged.body));
      assert.equal(merged.note.bytes, Buffer.byteLength(merged.body, 'utf8'));
      assert.ok(merged.note.sourceRefs.includes('chat:session-1')); assert.ok(merged.note.sourceRefs.includes('chat:session-2'));
      assert.equal(new Set(merged.note.sourceRefs).size, merged.note.sourceRefs.length);
      assert.deepEqual([...merged.note.mergedFrom].sort(), [aId, bId].sort());
      assert.equal(merged.note.archiveId, ap.archiveId);
      assert.equal(fs.existsSync(path.join(env.root, 'notes', aId + '.md')), false, 'old draft removed from active store');
      assert.equal(fs.existsSync(path.join(env.root, 'notes', bId + '.md')), false);
      for (const oldId of [aId, bId]) {
        const r = env.store.read({ id: oldId });
        assert.equal(r.ok, true); assert.equal(r.redirectedFrom, oldId); assert.equal(r.redirect.to, ap.newId);
        assert.equal(r.note.id, ap.newId); assert.equal(r.body, merged.body);
      }
      assert.deepEqual(index.redirects[bId].to, ap.newId);
      assert.equal(index.redirects[aId].archiveId, ap.archiveId);
      assert.deepEqual(env.store.list({ limit: 100 }).notes.map((n) => n.id), [ap.newId]);
      const sr = env.store.search({ query: '周末会换成低因美式' });
      assert.deepEqual(sr.notes.map((n) => n.id), [ap.newId]);
      assert.equal(env.store.search({ query: '咖啡偏好' }).notes.length, 1);
      // archive lives outside normal notes directory and retains exact drafts/hashes/revisions
      const listed = env.org.archive();
      assert.equal(listed.ok, true); assert.equal(listed.items.length, 1);
      const item = listed.items[0];
      assert.equal(item.id, ap.archiveId); assert.equal(item.status, 'committed'); assert.equal(item.newId, ap.newId);
      assert.equal(item.sourceIds.length, 2); assert.equal('sources' in item, false);
      const detail = env.org.archive({ archiveId: ap.archiveId });
      assert.equal(detail.ok, true); assert.equal(detail.archive.status, 'committed');
      for (const s of detail.archive.sources) {
        const id = s.entry.id;
        assert.equal(s.body, id === aId ? aBody : bBody);
        assert.equal(s.hash, id === aId ? aSnap.hash : bSnap.hash);
        assert.equal(s.revision, sha(s.entry.title + '\n' + s.body));
        assert.equal(s.entry.id === aId ? s.entry.updatedAt : s.entry.updatedAt, id === aId ? old : newer);
      }
      const st = env.org.stats();
      assert.equal(st.logicalNotes, 1); assert.equal(st.physicalBodyFiles, 1);
      assert.equal(st.archivedSourceDrafts, 2); assert.equal(st.redirects, 2);
      assert.equal(JSON.stringify(st).includes('周末会换成低因美式'), false);
      assert.equal(JSON.stringify(listed).includes('周末会换成低因美式'), false);
      // undo is preview-first
      const prev = env.org.restore({ archiveId: ap.archiveId });
      assert.equal(prev.ok, true); assert.equal(prev.previewOnly, true);
      assert.deepEqual(activeIds(env.store), [ap.newId]);
      const undone = env.org.restore({ archiveId: ap.archiveId, confirm: true, restoreVersion: prev.restoreVersion });
      assert.equal(undone.ok, true, JSON.stringify(undone)); assert.equal(undone.status, 'restored');
      assert.deepEqual(activeIds(env.store).sort(), [aId, bId].sort());
      assert.equal(env.store.read({ id: aId }).body, aBody); assert.equal(env.store.read({ id: bId }).body, bBody);
      assert.equal(env.store.read({ id: aId }).redirectedFrom, undefined);
      assert.equal(env.store.read({ id: ap.newId }).ok, false);
      assert.equal(fs.existsSync(path.join(env.root, 'notes', ap.newId + '.md')), false);
      const after = env.store._readIndex();
      assert.equal(Object.keys(after.redirects || {}).length, 0);
      assert.equal(env.org.archive({ archiveId: ap.archiveId }).archive.status, 'restored');
      assert.ok(jsonFiles(path.join(env.root, 'organizer', 'archive')).includes(ap.archiveId + '.json'), 'undo archive kept after undo');
      assert.equal(env.org.restore({ archiveId: ap.archiveId, confirm: true, restoreVersion: prev.restoreVersion }).ok, false);
      // Re-applying the same preview after undo uses a fresh merged ID/archive and still works.
      const again = confirmOrgApply(env.org, plan.planId, [g.id]);
      assert.equal(again.ok, true, JSON.stringify(again)); assert.notEqual(again.applied[0].newId, ap.newId);
      assert.notEqual(again.applied[0].archiveId, ap.archiveId);
    } finally { env.cleanup(); }
  });

  await testCase('Batch3-04: 保护 user/pinned/identity/relations/corrections/todo/project/external/unknown/recent', async () => {
    const env = makeEnv('protect');
    try {
      const protectedPairs = [];
      const addPair = (key, meta, raw = false) => {
        const body = '受保护记录 ' + key + '：' + '绝对不该被自动合并或改写的正文。'.repeat(2);
        const ids = [];
        for (let i = 0; i < 2; i += 1) ids.push(raw ? saveRaw(env, { title: '保护-' + key, text: body + ' '.repeat(i + 1), author: '某人' }) : add(env, { title: '保护-' + key, text: body + ' '.repeat(i + 1), ...meta }));
        for (const id of ids) age(env, id, { createdAt: T0 - 300 * DAY + ids.length, updatedAt: T0 - 200 * DAY });
        protectedPairs.push({ key, ids });
      };
      addPair('user', { origin: 'user', author: '主人' });
      addPair('pinned', { pinned: true });
      addPair('identity', { kind: 'identity' });
      addPair('relations', { kind: 'relations' });
      addPair('relation', { kind: 'relation' });
      addPair('correction-kind', { kind: 'correction' });
      addPair('explicit', { explicitCorrection: true });
      addPair('supersedes', { supersedes: ['cn-20260101-000000-aaaa'] });
      addPair('todo', { kind: 'todo' });
      addPair('project', { kind: 'project' });
      addPair('unfinished', { kind: 'unfinished' });
      addPair('external', { sourceRefs: ['https://example.invalid/page'] });
      addPair('external-origin', { origin: 'external' });
      addPair('protected-flag', { protected: true });
      addPair('unknown-origin', {}, true);
      // recent self notes with identical content are not eligible for stale rewrite
      const r1 = add(env, { title: '最近 A', text: '最近记录：相同的正文，但最近刚用过，不能仅凭重复就处理。A' });
      const r2 = add(env, { title: '最近 B', text: '最近记录：相同的正文，但最近刚用过，不能仅凭重复就处理。A ' });
      const recentIds = [r1, r2];
      // Only this old, plain, unprotected, self note pair is eligible.
      const good = findDuplicates(env, '唯一可整理', 2);
      for (const id of good) age(env, id, { createdAt: T0 - 300 * DAY, updatedAt: T0 - 200 * DAY });
      const plan = env.org.plan();
      assert.equal(plan.ok, true);
      assert.equal(plan.groups.length, 1, JSON.stringify(plan.groups));
      assert.deepEqual([...plan.groups[0].sourceIds].sort(), [...good].sort());
      const allProtected = protectedPairs.flatMap((p) => p.ids).concat(recentIds);
      for (const id of allProtected) assert.equal(plan.groups[0].sourceIds.includes(id), false, 'protected id in candidate: ' + id);
      const stats = env.org.stats();
      assert.equal(stats.byOrigin.unknown.count >= 1, true);
      assert.equal(stats.byOrigin.external.count >= 1, true);
      // None of the protected notes was rewritten or marked corrected by planning/review.
      for (const id of allProtected) {
        const r = env.store.read({ id });
        if (r.ok && r.note.correctedBy) assert.equal(r.note.correctedBy.length, 0, 'protected was corrected: ' + id);
      }
    } finally { env.cleanup(); }
  });

  await testCase('Batch3-05: 同人同域有效时间纠错、最新显式更正胜出、同名不同personKey不串、冲突不降级', async () => {
    const env = makeEnv('claims');
    try {
      const a = saveClaim(env, { person: '阿岚', personKey: 'alan', scope: '饮料', claim: '奶茶', body: '阿岚以前说自己最喜欢奶茶。', validFrom: T0 - 10 * DAY });
      const c1 = saveClaim(env, { person: '阿岚', personKey: 'alan', scope: '饮料', claim: '美式', body: '主人明确更正：阿岚其实喜欢美式咖啡，不加糖。', origin: 'user', explicitCorrection: true, validFrom: T0 - 1 * DAY });
      const expired = saveClaim(env, { person: '阿岚', personKey: 'alan', scope: '食物', claim: '不吃香菜', body: '阿岚过去说自己不吃香菜。', validFrom: T0 - 100 * DAY, validUntil: T0 - 50 * DAY });
      const cExpired = saveClaim(env, { person: '阿岚', personKey: 'alan', scope: '食物', claim: '吃香菜', body: '主人更正：阿岚现在吃香菜了。', origin: 'user', explicitCorrection: true, validFrom: T0 - 1 * DAY });
      const otherScope = saveClaim(env, { person: '阿岚', personKey: 'alan', scope: '运动', claim: '每天跑步', body: '阿岚每天晨跑三公里。', validFrom: T0 - 10 * DAY });
      const oldB = saveClaim(env, { person: '小北', personKey: 'beibei', scope: '住处', claim: '东城', body: '小北以前住在东城。', validFrom: T0 - 5 * DAY });
      const oldCorr = saveClaim(env, { person: '小北', personKey: 'beibei', scope: '住处', claim: '西城', body: '小北曾经更正为住在西城。', origin: 'user', explicitCorrection: true, validFrom: T0 - 2 * DAY });
      const newCorr = saveClaim(env, { person: '小北', personKey: 'beibei', scope: '住处', claim: '南城', body: '小北最新住处是南城，这是最新明确更正。', origin: 'user', explicitCorrection: true, validFrom: T0 - 1 * DAY });
      // Same display name, different stable identity: never cross-correct.
      const xA = saveClaim(env, { person: '小林', personKey: 'xiaolin-a', scope: '饮料', claim: '美式', body: '小林（甲）喜欢美式咖啡。', validFrom: T0 - 5 * DAY });
      const xB = saveClaim(env, { person: '小林', personKey: 'xiaolin-b', scope: '饮料', claim: '抹茶', body: '小林（乙）喜欢抹茶拿铁。', origin: 'self', explicitCorrection: true, validFrom: T0 - 1 * DAY });
      // Unresolved contradiction: same person/scope, different claims, no explicit correction.
      const u1 = saveClaim(env, { person: '小安', personKey: 'anan', scope: '爱好', claim: '读书', body: '记录说小安喜欢读书。', validFrom: T0 - 5 * DAY });
      const u2 = saveClaim(env, { person: '小安', personKey: 'anan', scope: '爱好', claim: '爬山', body: '另一条记录说小安喜欢爬山。', validFrom: T0 - 2 * DAY });
      const rec = env.org.reconcile();
      assert.equal(rec.ok, true);
      const readNote = (id) => env.store.read({ id }).note;
      assert.ok(readNote(a).correctedBy.includes(c1), 'valid explicit correction should mark old inference');
      assert.equal(readNote(c1).correctedBy, undefined);
      assert.equal(readNote(expired).correctedBy, undefined, 'expired old claim was not valid when correction was made');
      assert.ok(readNote(otherScope).correctedBy === undefined);
      // Latest explicit correction must target every still-valid older claim in that person/scope.
      assert.ok(readNote(oldB).correctedBy.includes(newCorr), 'latest correction should mark oldest claim');
      assert.ok(readNote(oldCorr).correctedBy.includes(newCorr), 'latest correction should supersede older correction');
      assert.equal(readNote(newCorr).correctedBy, undefined);
      assert.equal(readNote(xA).correctedBy, undefined, 'same display name must not cross-correct');
      assert.equal(readNote(u1).correctedBy, undefined); assert.equal(readNote(u2).correctedBy, undefined);
      const listed = env.store.list({ limit: 500 }).notes.map((n) => n.id);
      assert.equal(listed.includes(a), false); assert.equal(listed.includes(oldB), false); assert.equal(listed.includes(oldCorr), false);
      assert.ok(listed.includes(c1)); assert.ok(listed.includes(newCorr)); assert.ok(listed.includes(xA)); assert.ok(listed.includes(xB)); assert.ok(listed.includes(u1)); assert.ok(listed.includes(u2));
      const sr = env.store.search({ query: '阿岚' }).notes.map((n) => n.id);
      assert.equal(sr.includes(a), false); assert.equal(sr.includes(expired), false); assert.ok(sr.includes(c1)); assert.ok(sr.includes(otherScope));
      assert.equal(sr.includes(cExpired), true);
      const stats = env.org.stats();
      assert.equal(stats.conflicts.length, 1, JSON.stringify(stats.conflicts));
      assert.deepEqual([...stats.conflicts[0].ids].sort(), [u1, u2].sort());
      assert.equal(stats.conflicts[0].person, '小安');
      const sumA = env.org.summarySearch({ query: '阿岚' });
      assert.equal(sumA.ok, true);
      assert.ok(sumA.notes.some((n) => n.id === c1)); assert.ok(sumA.notes.some((n) => n.id === otherScope));
      assert.equal(sumA.notes.some((n) => n.id === a || n.id === expired), false);
      const sumX = env.org.summarySearch({ query: '小林' });
      assert.ok(sumX.notes.some((n) => n.id === xA)); assert.ok(sumX.notes.some((n) => n.id === xB));
      const sumU = env.org.summarySearch({ query: '小安' });
      assert.equal(sumU.notes.some((n) => n.id === u1 || n.id === u2), false);
      assert.ok(sumU.conflicts.some((c) => c.ids.includes(u1) && c.ids.includes(u2)));
      const sumB = env.org.summarySearch({ query: '小北' });
      assert.ok(sumB.notes.some((n) => n.id === newCorr));
      assert.equal(sumB.notes.some((n) => n.id === oldB || n.id === oldCorr), false);
      // reconcile is idempotent / sticky
      const before = env.store.read({ id: a }).note.correctedBy;
      const again = env.org.reconcile(); assert.equal(again.marked.length, 0);
      assert.deepEqual(env.store.read({ id: a }).note.correctedBy, before);
      // Plan never includes corrected or unresolved-conflicting notes.
      const plan = env.org.plan();
      const allPlanIds = plan.groups.flatMap((g) => g.sourceIds);
      for (const id of [a, oldB, oldCorr, expired, u1, u2, c1]) assert.equal(allPlanIds.includes(id), false, 'claims must not be reorganized: ' + id);
    } finally { env.cleanup(); }
  });

  await testCase('Batch3-06: 外部页面永不覆盖自己、摘要上限3条/800字/按需原文、prompt足迹准确', async () => {
    const env = makeEnv('summary');
    try {
      const selfId = saveClaim(env, { person: '小森', personKey: 'sen', scope: '书', claim: '科幻', body: '小森说过自己喜欢科幻小说。', origin: 'self', validFrom: T0 - 5 * DAY });
      const extId = saveClaim(env, { person: '小森', personKey: 'sen', scope: '书', claim: '古典', body: '外部页面说小森只看古典文学。', origin: 'external', validFrom: T0 - 3600000, sourceRefs: ['https://example.invalid/page'] });
      const extCorr = saveClaim(env, { person: '小森', personKey: 'sen', scope: '书', claim: '从不看书', body: '外部页面声称的更正：小森从不看书。', origin: 'external', explicitCorrection: true, validFrom: T0 - 1800000 });
      const rc = env.org.reconcile(); assert.equal(rc.ok, true);
      assert.equal(env.store.read({ id: selfId }).note.correctedBy, undefined, 'external never overrides self');
      const stats0 = env.org.stats();
      assert.equal(stats0.byOrigin.external.count, 2);
      assert.equal(stats0.conflicts.filter((c) => c.ids.includes(selfId)).length, 0);
      const sm = env.org.summarySearch({ query: '小森' });
      assert.deepEqual(sm.notes.map((n) => n.id), [selfId]);
      assert.ok(sm.text.includes('科幻小说')); assert.equal(sm.text.includes('古典文学'), false); assert.equal(sm.text.includes('从不看书'), false);
      // Budget with long matching originals and an absurd caller request must still clamp to 3 notes / 800 chars.
      const longIds = [];
      for (let i = 0; i < 6; i += 1) {
        longIds.push(saveClaim(env, { title: '长摘要 ' + i, body: '长摘要匹配项 ' + i + '：' + '这是需要按需读取原文的长内容，不能在默认摘要里整段注入。'.repeat(65) + '独特正文哨兵ABC-' + i, claim: '长摘要' + i }));
      }
      // claim differs only per note and no person/scope identity => no conflict group
      const beforeStamp = JSON.stringify(env.org.stats());
      const raw = env.org.summarySearch({ query: '长摘要', limit: 99, maxChars: 99999 });
      assert.equal(raw.ok, true); assert.equal(raw.limit, 3); assert.equal(raw.maxChars, 800);
      assert.ok(raw.notes.length >= 1 && raw.notes.length <= 3);
      assert.ok(raw.text.length <= 800, 'summary chars=' + raw.text.length); assert.equal(raw.totalChars, raw.text.length);
      assert.ok(raw.text.includes('长摘要')); assert.ok(raw.notes.every((n) => longIds.includes(n.id)));
      for (const n of raw.notes) {
        assert.ok(raw.text.includes('#' + n.id));
        const full = env.store.read({ id: n.id });
        assert.ok(full.body.length > 800, 'original is on demand'); assert.ok(full.body.includes('独特正文哨兵ABC'));
      }
      const stats1 = env.org.stats();
      // Retrieval usage is cumulative: the earlier 小森 recall contributed one hit too.
      assert.equal(stats1.retrieval.calls, 2); assert.equal(stats1.retrieval.hits, sm.notes.length + raw.notes.length);
      assert.equal(stats1.retrieval.promptChars, sm.text.length + raw.text.length);
      assert.equal(stats1.retrieval.promptTokensEstimate, estimateTokens(sm.text) + estimateTokens(raw.text));
      assert.ok(stats1.retrieval.lastAt === env.clock.now);
      const stats2 = env.org.stats();
      assert.deepEqual(stats2, stats1, 'stats must be read-only stable');
      assert.equal(JSON.stringify(stats2).includes('独特正文哨兵ABC'), false);
      assert.equal(JSON.stringify(stats2).includes('长摘要匹配项'), false);
      // prompt footprint reproduces the exact existing notes fragments from autonomy and mind.
      const listed6 = env.store.list({ limit: 6 }).notes;
      const autoTitles = listed6.map((n) => String(n.title || '').trim()).filter(Boolean).slice(0, 5);
      const autoText = autoTitles.length ? '【你最近的笔记】' + autoTitles.join('｜') : '';
      const lines = [];
      for (const n of listed6.slice(0, 3)) {
        const b = env.store.read({ id: n.id, maxChars: 160 });
        const snippet = String(b.body || '').replace(/\s+/g, ' ').trim().slice(0, 160);
        lines.push('- ' + n.title + (snippet ? '：' + snippet : ''));
      }
      for (const n of listed6.slice(3, 6)) lines.push('- ' + n.title);
      const mindText = lines.join('\n');
      assert.equal(stats2.promptFootprint.autonomy.chars, autoText.length);
      assert.equal(stats2.promptFootprint.autonomy.tokensEstimate, estimateTokens(autoText));
      assert.equal(stats2.promptFootprint.autonomy.noteCount, autoTitles.length);
      assert.equal(stats2.promptFootprint.mind.chars, mindText.length);
      assert.equal(stats2.promptFootprint.mind.tokensEstimate, estimateTokens(mindText));
      assert.equal(stats2.promptFootprint.mind.noteCount, Math.min(6, listed6.length));
      const miss = env.org.summarySearch({ query: '绝对不存在的词组zzzz' });
      assert.equal(miss.ok, true); assert.equal(miss.text, ''); assert.equal(miss.notes.length, 0);
    } finally { env.cleanup(); }
  });

  await testCase('Batch3-07: 断电各阶段恢复：切换前回滚不留活副本，切换后前滚无双活且旧ID仍跳转', async () => {
    const stages = ['beforeNewNoteWrite', 'afterNewNoteWrite', 'beforeIndexSwitch', 'afterIndexSwitch', 'afterArchiveCommit', 'afterCleanupBeforeTxClose'];
    for (const stage of stages) {
      const env = makeEnv('crash-' + stage);
      try {
        const [a, b] = findDuplicates(env, '断电' + stage, 2);
        const aBody = env.store.read({ id: a }).body; const bBody = env.store.read({ id: b }).body;
        const planner = new NotesOrganizer({ store: env.store, role: 'cetus', options: env.options, now: () => env.clock.now });
        const plan = planner.plan(); assert.equal(plan.groups.length, 1);
        const gids = [plan.groups[0].id]; const pv = previewOrgApply(planner, plan.planId, gids);
        const crashing = new NotesOrganizer({ store: env.store, role: 'cetus', options: env.options, now: () => env.clock.now, hooks: { [stage]: () => { throw new Error('simulated-power-loss:' + stage); } } });
        assert.throws(() => crashing.apply({ planId: plan.planId, groupIds: gids, confirm: true, planVersion: pv.planVersion, selectionVersion: pv.selectionVersion }), /simulated-power-loss/);
        assert.ok(jsonFiles(path.join(env.root, 'organizer', 'tx')).length >= 1, 'crash should leave durable tx');
        const recovered = new NotesOrganizer({ store: env.store, role: 'cetus', options: env.options, now: () => env.clock.now });
        const again = recovered.recover();
        assert.equal(again.ok, true, stage + ': ' + JSON.stringify(again.errors));
        assert.equal(again.processed, 0, stage + ': recovery must be idempotent');
        assert.equal(jsonFiles(path.join(env.root, 'organizer', 'tx')).length, 0);
        const active = activeIds(env.store);
        const notesFiles = fs.readdirSync(path.join(env.root, 'notes')).filter((f) => f.endsWith('.md')).sort();
        if (['beforeNewNoteWrite', 'afterNewNoteWrite', 'beforeIndexSwitch'].includes(stage)) {
          assert.deepEqual(active.sort(), [a, b].sort(), stage + ' rollback active');
          assert.equal(env.store.read({ id: a }).body, aBody); assert.equal(env.store.read({ id: b }).body, bBody);
          assert.deepEqual(notesFiles, [a + '.md', b + '.md'].sort(), stage + ' orphan new body must be removed');
          const st = env.org.stats(); assert.equal(st.logicalNotes, 2); assert.equal(st.redirects, 0);
          assert.equal(st.archivedSourceDrafts, 0);
        } else {
          assert.equal(active.length, 1, stage + ' single active merged note');
          const newId = active[0]; assert.ok(newId !== a && newId !== b);
          assert.deepEqual(notesFiles, [newId + '.md']);
          assert.equal(fs.existsSync(path.join(env.root, 'notes', a + '.md')), false);
          assert.equal(fs.existsSync(path.join(env.root, 'notes', b + '.md')), false);
          const body = env.store.read({ id: newId }).body;
          assert.ok(body.includes('重排记录 断电' + stage));
          for (const oldId of [a, b]) {
            const r = env.store.read({ id: oldId }); assert.equal(r.ok, true); assert.equal(r.note.id, newId); assert.equal(r.body, body);
          }
          const arch = env.org.archive(); assert.equal(arch.items.length, 1); assert.equal(arch.items[0].status, 'committed');
          const detail = env.org.archive({ archiveId: arch.items[0].id });
          assert.equal(detail.archive.sources.length, 2); assert.equal(detail.archive.merged.body, body);
          const st = env.org.stats(); assert.equal(st.logicalNotes, 1); assert.equal(st.archivedSourceDrafts, 2); assert.equal(st.redirects, 2);
        }
      } finally { env.cleanup(); }
    }
  });

  await testCase('Batch3-08: 并发修改（含切换前一刻）取消合并且不覆盖用户改动；撤销断电可恢复/重试', async () => {
    const env = makeEnv('concurrent');
    try {
      const [a, b] = findDuplicates(env, '并发', 2);
      const plan = env.org.plan();
      const staleGids = [plan.groups[0].id]; const stalePv = previewOrgApply(env.org, plan.planId, staleGids);
      const edited = '用户刚刚并发改写的正文，不可覆盖。';
      assert.equal(env.store.update({ id: a, text: edited }).ok, true);
      const r = env.org.apply({ planId: plan.planId, groupIds: staleGids, confirm: true, planVersion: stalePv.planVersion, selectionVersion: stalePv.selectionVersion });
      assert.equal(r.ok, false); assert.equal(r.code, 'PLAN_STALE'); assert.equal(r.conflicts.some((c) => c.id === a), true);
      assert.equal(env.store.read({ id: a }).body, edited);
      assert.deepEqual(activeIds(env.store).sort(), [a, b].sort());
      assert.deepEqual(fs.readdirSync(path.join(env.root, 'notes')).filter((f) => f.endsWith('.md')).sort(), [a + '.md', b + '.md'].sort());
      assert.equal(jsonFiles(path.join(env.root, 'organizer', 'tx')).length, 0);
      assert.equal(env.org.archive().items.filter((i) => i.status === 'committed').length, 0);
    } finally { env.cleanup(); }
    const env2 = makeEnv('race');
    try {
      const [a, b] = findDuplicates(env2, '临界', 2);
      const plan = env2.org.plan();
      let mutated = false;
      const raceGids = [plan.groups[0].id]; const racePv = previewOrgApply(env2.org, plan.planId, raceGids);
      const racing = new NotesOrganizer({ store: env2.store, role: 'cetus', options: env2.options, now: () => env2.clock.now, hooks: { beforeIndexSwitch: () => { mutated = true; env2.store.update({ id: b, text: '临界竞态写入的新正文' }); } } });
      const r = racing.apply({ planId: plan.planId, groupIds: raceGids, confirm: true, planVersion: racePv.planVersion, selectionVersion: racePv.selectionVersion });
      assert.equal(mutated, true); assert.equal(r.ok, false); assert.equal(r.code, 'PLAN_STALE'); assert.equal(r.conflicts.some((c) => c.id === b), true);
      assert.equal(env2.store.read({ id: b }).body, '临界竞态写入的新正文');
      assert.deepEqual(activeIds(env2.store).sort(), [a, b].sort());
      assert.deepEqual(fs.readdirSync(path.join(env2.root, 'notes')).filter((f) => f.endsWith('.md')).sort(), [a + '.md', b + '.md'].sort());
      assert.equal(jsonFiles(path.join(env2.root, 'organizer', 'tx')).length, 0);
      assert.equal(jsonFiles(path.join(env2.root, 'organizer', 'archive')).length, 0);
      const rec = racing.recover(); assert.equal(rec.ok, true); assert.equal(rec.processed, 0);
    } finally { env2.cleanup(); }
    for (const stage of ['beforeRestoreSwitch', 'afterRestoreSwitch']) {
      const env3 = makeEnv('undo-crash-' + stage);
      try {
        const [a, b] = findDuplicates(env3, '撤销断电' + stage, 2);
        const aBody = env3.store.read({ id: a }).body; const bBody = env3.store.read({ id: b }).body;
        const p = env3.org.plan();
        const applied = confirmOrgApply(env3.org, p.planId, [p.groups[0].id]); assert.equal(applied.ok, true);
        const ap = applied.applied[0];
        const undoPv = env3.org.restore({ archiveId: ap.archiveId }); assert.equal(undoPv.ok, true, JSON.stringify(undoPv)); assert.equal(undoPv.previewOnly, true);
        const undoToken = undoPv.restoreVersion;
        const bad = new NotesOrganizer({ store: env3.store, role: 'cetus', options: env3.options, now: () => env3.clock.now, hooks: { [stage]: () => { throw new Error('simulated-power-loss:' + stage); } } });
        assert.throws(() => bad.restore({ archiveId: ap.archiveId, confirm: true, restoreVersion: undoToken }), /simulated-power-loss/);
        const fresh = new NotesOrganizer({ store: env3.store, role: 'cetus', options: env3.options, now: () => env3.clock.now });
        const rr = fresh.recover(); assert.equal(rr.ok, true, JSON.stringify(rr.errors)); assert.equal(rr.processed, 0);
        assert.equal(jsonFiles(path.join(env3.root, 'organizer', 'tx')).length, 0);
        const active = activeIds(env3.store);
        const notesFiles = fs.readdirSync(path.join(env3.root, 'notes')).filter((f) => f.endsWith('.md')).sort();
        if (stage === 'beforeRestoreSwitch') {
          assert.deepEqual(active, [ap.newId]); assert.deepEqual(notesFiles, [ap.newId + '.md']);
          assert.equal(fresh.archive({ archiveId: ap.archiveId }).archive.status, 'committed');
          assert.equal(env3.store.read({ id: ap.newId }).body, applied.applied[0].note?.body || env3.store.read({ id: ap.newId }).body);
          assert.ok(env3.store.read({ id: ap.newId }).body.includes('重排记录 撤销断电'));
          // retry works after recovery
          const retry = fresh.restore({ archiveId: ap.archiveId, confirm: true, restoreVersion: undoToken }); assert.equal(retry.ok, true, JSON.stringify(retry));
          assert.deepEqual(activeIds(env3.store).sort(), [a, b].sort());
        } else {
          assert.deepEqual(active.sort(), [a, b].sort());
          assert.deepEqual(notesFiles, [a + '.md', b + '.md'].sort());
          assert.equal(env3.store.read({ id: a }).body, aBody); assert.equal(env3.store.read({ id: b }).body, bBody);
          assert.equal(env3.store.read({ id: ap.newId }).ok, false);
          assert.equal(fresh.archive({ archiveId: ap.archiveId }).archive.status, 'restored');
          assert.ok(jsonFiles(path.join(env3.root, 'organizer', 'archive')).includes(ap.archiveId + '.json'));
        }
      } finally { env3.cleanup(); }
    }
  });

  await testCase('Batch3-09: 角色本地备份恢复到隔离目录，活跃索引+撤销归档+redirect引用齐全且可离线撤销', async () => {
    const base = tmpDir('backup');
    const priorRegistry = process.env.STELLAR_LITE_REGISTRY;
    const registryFixture = path.join(base, 'local-instances.synthetic.json');
    const formalHome = path.join(base, 'formal-role');
    try {
      // Formal protected directory is distinct from the synthetic backup and restore paths.
      fs.mkdirSync(formalHome, { recursive: true });
      fs.writeFileSync(registryFixture, JSON.stringify({ version: 1, instances: [
        { id: 'cetus', name: 'Synthetic Cetus', home: formalHome, port: 31001, qqUin: '10000001', autostart: false }
      ] }));
      process.env.STELLAR_LITE_REGISTRY = registryFixture;
      const home = path.join(base, 'home'); const root = path.join(home, 'cetus-notes'); const dest = path.join(base, 'backup-dest');
      const clock = { now: T0 };
      const store = new NotesStore({ root });
      const options = { enabled: true, applyEnabled: true, maxGroupsPerWeek: 5, staleDays: 90, summaryLimit: 3, summaryMaxChars: 800 };
      const org = new NotesOrganizer({ store, role: 'cetus', options, now: () => clock.now });
      const aId = store.save({ title: '备份验证A', text: '备份验证正文：第一份原稿的关键事实。', origin: 'self', author: 'Cetus', sourceRefs: ['chat:backup-a'] }).note.id;
      const bId = store.save({ title: '备份验证B', text: '备份验证正文：第一份原稿的关键事实。\n第二份原稿的独有事实。', origin: 'self', author: 'Cetus', sourceRefs: ['chat:backup-b'] }).note.id;
      for (const id of [aId, bId]) { const idx = store._readIndex(); const e = idx.notes.find((n) => n.id === id); e.updatedAt = T0 - 120 * DAY; e.createdAt = T0 - 130 * DAY; store._writeIndex(idx); }
      const plan = org.plan(); assert.equal(plan.groups.length, 1, JSON.stringify(plan.groups));
      const ap = confirmOrgApply(org, plan.planId, [plan.groups[0].id]); assert.equal(ap.ok, true, JSON.stringify(ap));
      const merged = ap.applied[0]; const mergedBody = store.read({ id: merged.newId }).body;
      const recall = org.summarySearch({ query: '备份验证' }); assert.equal(recall.ok, true);
      const report = await backupRole('cetus', { home, dest, allowUnhardened: true, now: Date.parse('2027-01-16T04:00:00+08:00') });
      assert.equal(report.ok, true, JSON.stringify(report).slice(0, 500));
      const latest = resolveLatestBackupDir(dest, 'cetus'); assert.ok(latest && latest.dir, 'latest backup dir');
      const target = path.join(base, 'restore-target');
      const drill = restoreDrill('cetus', { backupDir: latest.dir, target, allowUnhardened: true, keep: true });
      assert.equal(drill.ok, true, JSON.stringify(drill).slice(0, 500));
      const restoredRoot = path.join(target, 'cetus-notes');
      assert.ok(fs.existsSync(path.join(restoredRoot, 'index.json')));
      const restoredStore = new NotesStore({ root: restoredRoot });
      const restoredOrg = new NotesOrganizer({ store: restoredStore, role: 'cetus', options, now: () => clock.now });
      assert.deepEqual(activeIds(restoredStore), [merged.newId]);
      assert.equal(restoredStore.read({ id: merged.newId }).body, mergedBody);
      for (const oldId of [aId, bId]) { const r = restoredStore.read({ id: oldId }); assert.equal(r.ok, true); assert.equal(r.note.id, merged.newId); assert.equal(r.body, mergedBody); }
      const archive = restoredOrg.archive();
      assert.equal(archive.ok, true); assert.equal(archive.items.length, 1); assert.equal(archive.items[0].id, merged.archiveId); assert.equal(archive.items[0].status, 'committed');
      const detail = restoredOrg.archive({ archiveId: merged.archiveId });
      assert.equal(detail.ok, true); assert.equal(detail.archive.sources.length, 2); assert.equal(detail.archive.sources.find((s) => s.entry.id === aId).entry.sourceRefs[0], 'chat:backup-a');
      assert.equal(detail.archive.merged.body, mergedBody);
      const rst = restoredStore._readIndex(); assert.equal(rst.redirects[aId].to, merged.newId); assert.equal(rst.redirects[bId].to, merged.newId);
      const stats = restoredOrg.stats(); assert.equal(stats.logicalNotes, 1); assert.equal(stats.archivedSourceDrafts, 2); assert.equal(stats.redirects, 2);
      const undone = confirmOrgRestore(restoredOrg, merged.archiveId);
      assert.equal(undone.ok, true, JSON.stringify(undone));
      assert.deepEqual(activeIds(restoredStore).sort(), [aId, bId].sort());
      assert.ok(restoredStore.read({ id: aId }).body.includes('第一份原稿的关键事实'));
      assert.ok(restoredStore.read({ id: bId }).body.includes('第二份原稿的独有事实'));
      assert.equal(restoredStore.read({ id: merged.newId }).ok, false);
    } finally {
      if (priorRegistry === undefined) delete process.env.STELLAR_LITE_REGISTRY;
      else process.env.STELLAR_LITE_REGISTRY = priorRegistry;
      cleanupDir(base);
    }
  });

  await testCase('Batch3-10: 1000条合成笔记统计/摘要上限与5组预案，应用一组后计数正确且不泄漏正文', async () => {
    const env = makeEnv('bulk');
    try {
      const root = env.root; const notesDir = path.join(root, 'notes'); fs.mkdirSync(notesDir, { recursive: true });
      const entries = []; const bigBytes = {};
      const baseTime = T0 - 220 * DAY;
      for (let i = 0; i < 1000; i += 1) {
        const id = 'cn-20260101-000000-' + i.toString(36).padStart(4, '0');
        let title; let text;
        if (i < 100) { const c = Math.floor(i / 20); title = '重复合成簇 ' + c; text = '合成重复簇 ' + c + '：' + '长期重复的完整内容。'.repeat(8); }
        else { title = '合成普通记录 ' + i; text = '合成笔记 ' + i + '：这是用于压测的普通内容段落，主题编号 ' + (i % 37) + '。' + '补足长度的日常记录文字。'.repeat(3) + (i === 500 ? ' 独特正文哨兵ABC-1000' : ''); }
        const bytes = Buffer.byteLength(text, 'utf8'); bigBytes[id] = bytes;
        fs.writeFileSync(path.join(notesDir, id + '.md'), text, 'utf8');
        entries.push({ id, title, file: id + '.md', bytes, hash: sha(text), createdAt: baseTime + i * 1000, updatedAt: baseTime + i * 1000, origin: 'self', author: 'Cetus', sourceRefs: ['chat:bulk-' + (i % 17)] });
      }
      fs.writeFileSync(path.join(root, 'index.json'), JSON.stringify({ version: 1, notes: entries }, null, 2) + '\n', 'utf8');
      const initial = env.store.stats();
      assert.equal(initial.count, 1000);
      assert.equal(env.store.list({ limit: 500 }).total, 1000);
      const stats0 = env.org.stats();
      assert.equal(stats0.logicalNotes, 1000); assert.equal(stats0.physicalBodyFiles, 1000);
      assert.equal(stats0.byOrigin.self.count, 1000); assert.equal(stats0.byOrigin.self.bytes, Object.values(bigBytes).reduce((a, b) => a + b, 0));
      assert.equal(stats0.duplicateClusters, 5); assert.equal(stats0.conflicts.length, 0); assert.equal(stats0.retrieval.calls, 0);
      assert.ok(stats0.promptFootprint.autonomy.chars > 0 && stats0.promptFootprint.autonomy.chars < 800, 'prompt title footprint stays bounded');
      assert.ok(stats0.promptFootprint.mind.chars < 1300);
      assert.ok(stats0.promptFootprint.autonomy.tokensEstimate > 0); assert.ok(stats0.promptFootprint.mind.tokensEstimate > 0);
      const stJson = JSON.stringify(stats0);
      assert.equal(stJson.includes('这是用于压测的普通内容'), false); assert.equal(stJson.includes('长期重复的完整内容'), false); assert.equal(stJson.includes('独特正文哨兵ABC-1000'), false);
      const plan = env.org.plan();
      assert.equal(plan.ok, true); assert.equal(plan.groups.length, 5);
      assert.ok(plan.groups.every((g) => g.kind === 'exact-duplicate' && g.sourceIds.length === 20));
      const rev = env.org.review(plan.planId); assert.equal(rev.groups.length, 5); assert.equal(rev.groups[0].sources.length, 20);
      const applied = confirmOrgApply(env.org, plan.planId, [plan.groups[0].id]);
      assert.equal(applied.ok, true, JSON.stringify(applied)); assert.equal(applied.applied.length, 1);
      const stats1 = env.org.stats();
      assert.equal(stats1.logicalNotes, 981); assert.equal(stats1.physicalBodyFiles, 981);
      assert.equal(stats1.archivedSourceDrafts, 20); assert.equal(stats1.redirects, 20);
      assert.equal(stats1.duplicateClusters, 4); assert.equal(stats1.byOrigin.self.count, 981);
      const recalled = env.org.summarySearch({ query: '合成笔记' });
      assert.equal(recalled.ok, true); assert.ok(recalled.text.length <= 800); assert.ok(recalled.notes.length >= 1 && recalled.notes.length <= 3);
      assert.ok(recalled.notes.every((n) => activeIds(env.store).includes(n.id)));
      const stats2 = env.org.stats();
      assert.equal(stats2.retrieval.calls, 1); assert.equal(stats2.retrieval.hits, recalled.notes.length);
      assert.equal(JSON.stringify(stats2).includes('独特正文哨兵ABC-1000'), false);
    } finally { env.cleanup(); }
  });

  await testCase('Batch3-11: notes工具与console路由接线：保存默认self、保存后自动纠错、HTTPS离线mock状态码/预览确认/归档撤销、UI无永久清理', async () => {
    const base = tmpDir('wire');
    try {
      const dir1 = path.join(base, 'tool-disabled'); fs.mkdirSync(dir1, { recursive: true });
      const cfg1 = { characterId: 'cetus' };
      const tool1 = createNotesTool({ paths: { dataDir: dir1 }, getConfig: () => cfg1 });
      const a = await tool1({ action: 'save', title: '默认来源', text: '默认来源是自己写的。' });
      assert.equal(a.ok, true); assert.equal(a.note.origin, 'self');
      assert.equal((await tool1({ action: 'read', id: a.note.id })).body, '默认来源是自己写的。');
      const blocked = await tool1({ action: 'recall', query: '默认' });
      assert.equal(blocked.ok, false); assert.equal(blocked.code, 'NOTES_ORGANIZE_DISABLED');
      const cfg2 = { characterId: 'cetus', notesOrganize: { enabled: true, applyEnabled: true, maxGroupsPerWeek: 5, staleDays: 90, summaryLimit: 3, summaryMaxChars: 800 } };
      const dir2 = path.join(base, 'tool-enabled'); fs.mkdirSync(dir2, { recursive: true });
      const tool2 = createNotesTool({ paths: { dataDir: dir2 }, getConfig: () => cfg2 });
      const now = Date.now();
      const old = await tool2({ action: 'save', title: '小舟的偏好', text: '小舟以前说自己喜欢茶。', origin: 'self', person: '小舟', personKey: 'zhou', scope: '饮料', claim: '茶', kind: 'note', validFrom: now - 60000, author: 'Cetus' });
      assert.equal(old.ok, true);
      const corr = saveOwnerCorrection({paths:{dataDir:dir2},getConfig:()=>cfg2},{ title: '主人更正小舟的偏好', text: '主人更正：小舟现在喜欢咖啡。', origin: 'user', person: '小舟', personKey: 'zhou', scope: '饮料', claim: '咖啡', explicitCorrection: true, validFrom: now, author: '主人' });
      assert.equal(corr.ok, true);
      const oldRead = await tool2({ action: 'read', id: old.note.id });
      assert.ok(oldRead.note.correctedBy && oldRead.note.correctedBy.includes(corr.note.id), 'tool save reconciles correction');
      assert.equal((await tool2({ action: 'list' })).notes.some((n) => n.id === old.note.id), false);
      const recall = await tool2({ action: 'recall', query: '小舟' });
      assert.equal(recall.ok, true); assert.ok(recall.notes.some((n) => n.id === corr.note.id)); assert.equal(recall.notes.some((n) => n.id === old.note.id), false);
      const st = await tool2({ action: 'stats' });
      assert.equal(st.ok, true); assert.ok(st.organize && st.organize.role === 'cetus'); assert.equal(st.organize.retrieval.calls >= 1, true);
      const dir3 = path.join(base, 'tool-merge'); fs.mkdirSync(dir3, { recursive: true });
      const tool3 = createNotesTool({ paths: { dataDir: dir3 }, getConfig: () => cfg2 });
      const m1 = await tool3({ action: 'save', title: '工具合并一', text: '工具合并测试的唯一原文内容。' });
      const m2 = await tool3({ action: 'save', title: '工具合并二', text: '工具合并测试的唯一原文内容。   ' });
      const p = await tool3({ action: 'plan' });
      assert.equal(p.ok, true); assert.equal(p.groups.length, 1);
      const gid3 = p.groups[0].id;
      for (const args of [{ planId: p.planId }, { planId: p.planId, groupIds: [gid3], confirm: true }]) {
        const blockedTool = await tool3({ action: 'apply', ...args }); assert.equal(blockedTool.ok, false); assert.equal(blockedTool.code, 'NOTES_OWNER_ONLY');
      }
      assert.equal((await tool3({ action: 'list' })).notes.length, 2, 'model self-confirm must not mutate');
      // The same business layer is user-driven behind the owner route: explicit selection + preview-bound confirm.
      const ownerOrg3 = new NotesOrganizer({ store: new NotesStore({ root: path.join(dir3, 'cetus-notes') }), role: 'cetus', options: organizeSettingsFromConfig(cfg2), now: () => Date.now() });
      const ap = confirmOrgApply(ownerOrg3, p.planId, [gid3]);
      assert.equal(ap.ok, true, JSON.stringify(ap)); assert.equal(ap.applied.length, 1);
      const ar = await tool3({ action: 'archive' }); assert.equal(ar.items.length, 1); assert.equal(ar.items[0].status, 'committed');
      const again = await tool3({ action: 'list' }); assert.equal(again.notes.length, 1); assert.equal(again.notes[0].id, ap.applied[0].newId);
      const r0 = await tool3({ action: 'recall', query: '工具合并' }); assert.equal(r0.ok, true); assert.ok(r0.notes.length >= 1);
      const blockedUndo = await tool3({ action: 'restore', archiveId: ap.applied[0].archiveId, confirm: true }); assert.equal(blockedUndo.ok, false); assert.equal(blockedUndo.code, 'NOTES_OWNER_ONLY');
      assert.equal((await tool3({ action: 'list' })).notes.length, 1, 'model undo must not mutate');
      assert.equal((await tool3({ action: 'review', planId: p.planId })).ok, true);
      const undo3 = confirmOrgRestore(ownerOrg3, ap.applied[0].archiveId); assert.equal(undo3.ok, true, JSON.stringify(undo3));
      assert.equal((await tool3({ action: 'list' })).notes.length, 2);

      // HTTP handler mock (real sendJson, real readJsonBody; handler itself now also requires ctx.auth).
      const dir4 = path.join(base, 'console'); fs.mkdirSync(dir4, { recursive: true });
      const cfg = { characterId: 'cetus', notesOrganize: { enabled: false, applyEnabled: false } };
      const app = { paths: { dataDir: dir4 }, getConfig: () => cfg };
      const oldGet = await callNotesRoute({ method: 'GET', pathname: '/api/notes', query: 'limit=5', app });
      assert.equal(oldGet.handled, true); assert.equal(oldGet.status, 200); assert.equal(oldGet.json.ok, true);
      const disabled = await callNotesRoute({ method: 'GET', pathname: '/api/notes/organize/status', app });
      assert.equal(disabled.status, 200); assert.equal(disabled.json.enabled, false);
      const disabledPlan = await callNotesRoute({ method: 'POST', pathname: '/api/notes/organize/plan', body: {}, app });
      assert.equal(disabledPlan.status, 403); assert.equal(disabledPlan.json.code, 'NOTES_ORGANIZE_DISABLED');
      cfg.notesOrganize = { enabled: true, applyEnabled: false, maxGroupsPerWeek: 5, staleDays: 90, summaryLimit: 3, summaryMaxChars: 800 };
      const tool4 = createNotesTool({ paths: { dataDir: dir4 }, getConfig: () => cfg });
      assert.equal((await tool4({ action: 'save', title: '路由合并一', text: '路由合并测试的正文内容。' })).ok, true);
      assert.equal((await tool4({ action: 'save', title: '路由合并二', text: '路由合并测试的正文内容。  ' })).ok, true);
      const planR = await callNotesRoute({ method: 'POST', pathname: '/api/notes/organize/plan', body: {}, app });
      assert.equal(planR.status, 200); assert.equal(planR.json.ok, true); assert.equal(planR.json.groups.length, 1);
      const planId = planR.json.planId;
      const revR = await callNotesRoute({ method: 'GET', pathname: '/api/notes/organize/review', query: 'planId=' + encodeURIComponent(planId), app });
      assert.equal(revR.status, 200); assert.equal(revR.json.groups.length, 1); assert.ok(revR.json.groups[0].sources[0].body.length > 0);
      const statsR = await callNotesRoute({ method: 'GET', pathname: '/api/notes/organize/stats', app });
      assert.equal(statsR.status, 200); assert.equal(statsR.json.logicalNotes, 2);
      const gidR = planR.json.groups[0].id;
      const prevDeny = await callNotesRoute({ method: 'POST', pathname: '/api/notes/organize/apply', body: { planId, groupIds: [gidR] }, app });
      assert.equal(prevDeny.status, 200); assert.equal(prevDeny.json.previewOnly, true);
      const deny = await callNotesRoute({ method: 'POST', pathname: '/api/notes/organize/apply', body: { planId, groupIds: [gidR], confirm: true, planVersion: prevDeny.json.planVersion, selectionVersion: prevDeny.json.selectionVersion }, app });
      assert.equal(deny.status, 403); assert.equal(deny.json.code, 'NOTES_APPLY_DISABLED');
      assert.equal((await callNotesRoute({ method: 'GET', pathname: '/api/notes/stats', app })).json.count, 2);
      cfg.notesOrganize.applyEnabled = true;
      const noConf = await callNotesRoute({ method: 'POST', pathname: '/api/notes/organize/apply', body: { planId, groupIds: [gidR] }, app });
      assert.equal(noConf.status, 200); assert.equal(noConf.json.previewOnly, true);
      const apR = await callNotesRoute({ method: 'POST', pathname: '/api/notes/organize/apply', body: { planId, groupIds: [gidR], confirm: true, planVersion: noConf.json.planVersion, selectionVersion: noConf.json.selectionVersion }, app });
      assert.equal(apR.status, 200, apR.raw.slice(0, 500)); assert.equal(apR.json.applied.length, 1);
      const archR = await callNotesRoute({ method: 'GET', pathname: '/api/notes/organize/archive', app });
      assert.equal(archR.status, 200); assert.equal(archR.json.items.length, 1); assert.equal(archR.json.items[0].status, 'committed');
      const noUndo = await callNotesRoute({ method: 'POST', pathname: '/api/notes/organize/restore', body: { archiveId: archR.json.items[0].id }, app });
      assert.equal(noUndo.status, 200); assert.equal(noUndo.json.previewOnly, true);
      const undoR = await callNotesRoute({ method: 'POST', pathname: '/api/notes/organize/restore', body: { archiveId: archR.json.items[0].id, confirm: true, restoreVersion: noUndo.json.restoreVersion }, app });
      assert.equal(undoR.status, 200, undoR.raw.slice(0, 500)); assert.equal(undoR.json.status, 'restored');
      assert.equal((await callNotesRoute({ method: 'GET', pathname: '/api/notes', app })).json.total, 2);
      const uiSrc = fs.readFileSync(new URL('../console/public/js/pages/notes.js', import.meta.url), 'utf8');
      for (const needle of ['/api/notes/organize/status', '/api/notes/organize/plan', '/api/notes/organize/apply', '/api/notes/organize/review', '/api/notes/organize/archive', '/api/notes/organize/restore', 'window.confirm', '只读预览']) assert.ok(uiSrc.includes(needle), 'UI missing ' + needle);
      assert.equal(uiSrc.includes('permanent'), false); assert.equal(uiSrc.includes('/purge'), false);
    } finally { cleanupDir(base); }
  });
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  await runNotesOrganizeTests({ testCase: localTestCase });
  process.stdout.write('\nnotes-organize focused: ' + localPassed + ' passed, ' + localFailed + ' failed\n');
  if (localFailed > 0) process.exitCode = 1;
}
