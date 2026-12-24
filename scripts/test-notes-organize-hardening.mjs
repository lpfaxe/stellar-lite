import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Readable } from 'node:stream';
import { NotesStore } from '../core/notes/store.js';
import { NotesOrganizer } from '../core/notes/organize.js';
import { createNotesTool, saveOwnerCorrection } from '../tools/notes/index.js';
import { handleNotesRoutes } from '../console/routes/notes.js';
import { saveNote as saveNotepadNote } from '../tools/notepad/core.js';

const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
let passed = 0; let failed = 0;
async function testCase(name, fn) {
  try { await fn(); passed += 1; process.stdout.write('PASS ' + name + '\n'); }
  catch (err) { failed += 1; process.stderr.write('FAIL ' + name + '\n' + (err && err.stack || err) + '\n'); }
}
function tmpDir(label) { return fs.mkdtempSync(path.join(os.tmpdir(), 'stellar-notes-hard-' + label + '-')); }
function cleanupDir(dir) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} }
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
function makeRes() {
  return {
    headersSent: false, statusCode: 0, body: '', headers: {},
    setHeader(k, v) { this.headers[k] = v; return this; },
    writeHead(status, headers) { this.statusCode = status; this.headers = headers || {}; this.headersSent = true; return this; },
    end(buf) { this.body = Buffer.isBuffer(buf) ? buf.toString('utf8') : String(buf ?? ''); this.headersSent = true; return this; },
  };
}
const ownerAuth = {
  isAuthed(req) { return Boolean(req && req.headers && req.headers['x-owner-session'] === 'valid'); },
  requireLocalOrAllowedWrite(req, res) {
    if (!this.isAuthed(req)) { res.writeHead(403, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: false, code: 'forbidden', message: 'forbidden' })); return false; }
    return true;
  },
};
async function callNotesRoute({ method = 'GET', pathname, query = '', body, app, auth = ownerAuth, owner = true } = {}) {
  const req = Readable.from(body !== undefined ? [Buffer.from(JSON.stringify(body), 'utf8')] : []);
  req.method = method; req.headers = { host: '127.0.0.1', ...(owner ? { 'x-owner-session': 'valid' } : {}) };
  const res = makeRes();
  const url = new URL('http://127.0.0.1' + pathname + (query ? '?' + query : ''));
  const ctx = { req, res, url, app };
  if (auth !== null) ctx.auth = auth;
  const handled = await handleNotesRoutes(ctx);
  let json = null;
  try { json = JSON.parse(res.body); } catch {}
  return { handled, status: res.statusCode, json, raw: res.body };
}
function makeEnv(label, { enabled = true, applyEnabled = true } = {}) {
  const dataDir = tmpDir(label);
  const cfg = { characterId: 'cetus', notesOrganize: { enabled, applyEnabled, maxGroupsPerWeek: 5, staleDays: 90, summaryLimit: 3, summaryMaxChars: 800 } };
  const paths = { dataDir };
  const tool = createNotesTool({ paths, getConfig: () => cfg });
  const app = { paths, getConfig: () => cfg };
  const root = path.join(dataDir, 'cetus-notes');
  const store = new NotesStore({ root });
  const org = new NotesOrganizer({ store, role: 'cetus', options: cfg.notesOrganize, now: () => Date.now() });
  return { dataDir, root, cfg, tool, app, store, org, cleanup: () => cleanupDir(dataDir) };
}
function activeIds(env) { return env.store.list({ limit: 500 }).notes.map((n) => n.id); }
async function seedFour(env) {
  const bodies = [];
  for (let gi = 1; gi <= 2; gi += 1) {
    const body = '整理安全回归组' + gi + '：这是一段完整而独立的正文，只有同组副本才可进入合并候选。' + ' 同一事实。'.repeat(2);
    bodies.push(body);
    for (let i = 0; i < 2; i += 1) {
      const r = await env.tool({ action: 'save', title: '安全组' + gi + ' 副本' + i, text: body + ' '.repeat(i + 1), origin: 'self', author: 'Cetus' });
      assert.equal(r.ok, true, 'seed failed: ' + JSON.stringify(r));
    }
  }
  return bodies;
}
async function plannedEnv(label, opts = {}) {
  const env = makeEnv(label, opts);
  await seedFour(env);
  const plan = await callNotesRoute({ method: 'POST', pathname: '/api/notes/organize/plan', body: {}, app: env.app });
  assert.equal(plan.status, 200, plan.raw); assert.equal(plan.json.ok, true, plan.raw);
  assert.equal(plan.json.groups.length, 2, JSON.stringify(plan.json.groups));
  const g1 = plan.json.groups.find((g) => g.title.includes('组1')); const g2 = plan.json.groups.find((g) => g.title.includes('组2'));
  assert.ok(g1 && g2, 'two groups expected: ' + JSON.stringify(plan.json.groups));
  assert.equal(new Set([...g1.sourceIds, ...g2.sourceIds]).size, 4);
  return { ...env, plan: plan.json, g1, g2 };
}
async function preview(env, groupIds) {
  return await callNotesRoute({ method: 'POST', pathname: '/api/notes/organize/apply', body: { planId: env.plan.planId, groupIds }, app: env.app });
}
async function confirm(env, groupIds, previewJson) {
  return await callNotesRoute({ method: 'POST', pathname: '/api/notes/organize/apply', body: { planId: env.plan.planId, groupIds, confirm: true, planVersion: previewJson.planVersion, selectionVersion: previewJson.selectionVersion }, app: env.app });
}

await testCase('HARD-01: empty/missing/wrong-type/unknown/mixed/duplicate selection rejected on preview AND confirm, files byte-identical', async () => {
  const env = await plannedEnv('invalid');
  try {
    const before = filesUnder(env.dataDir);
    const invalid = [
      { label: 'missing', groupIds: undefined },
      { label: 'empty', groupIds: [] },
      { label: 'null', groupIds: null },
      { label: 'string', groupIds: env.g1.id },
      { label: 'number member', groupIds: [123] },
      { label: 'object member', groupIds: [{ id: env.g1.id }] },
      { label: 'unknown', groupIds: ['g-not-real'] },
      { label: 'mixed valid+unknown', groupIds: [env.g1.id, 'g-not-real'] },
      { label: 'mixed valid+number', groupIds: [env.g1.id, 7] },
      { label: 'duplicate id', groupIds: [env.g1.id, env.g1.id] },
    ];
    for (const c of invalid) {
      const body = { planId: env.plan.planId, confirm: true };
      if (c.groupIds !== undefined) body.groupIds = c.groupIds;
      const rr = await callNotesRoute({ method: 'POST', pathname: '/api/notes/organize/apply', body, app: env.app });
      assert.equal(rr.json && rr.json.ok, false, c.label + ' confirm must reject: ' + rr.raw);
      assert.equal(rr.json.code, 'INVALID_SELECTION', c.label + ' code: ' + rr.raw);
      const pbody = { planId: env.plan.planId };
      if (c.groupIds !== undefined) pbody.groupIds = c.groupIds;
      const pr = await callNotesRoute({ method: 'POST', pathname: '/api/notes/organize/apply', body: pbody, app: env.app });
      assert.equal(pr.json && pr.json.ok, false, c.label + ' preview must reject: ' + pr.raw);
      assert.equal(pr.json.code, 'INVALID_SELECTION', c.label + ' preview code: ' + pr.raw);
      assert.deepEqual(filesUnder(env.dataDir), before, c.label + ' reject must not write');
    }
    assert.equal(activeIds(env).length, 4);
  } finally { env.cleanup(); }
});

await testCase('HARD-02: read-only all preview is explicit; confirm requires complete ID list; explicit all works; duplicate submit is safe', async () => {
  const env = await plannedEnv('all');
  try {
    const before = filesUnder(env.dataDir);
    const allPrev = await callNotesRoute({ method: 'POST', pathname: '/api/notes/organize/apply', body: { planId: env.plan.planId, all: true }, app: env.app });
    assert.equal(allPrev.status, 200, allPrev.raw); assert.equal(allPrev.json.ok, true); assert.equal(allPrev.json.previewOnly, true);
    assert.equal(allPrev.json.applied.length, 0); assert.equal(allPrev.json.groups.length, 2);
    assert.deepEqual([...allPrev.json.selectedGroupIds].sort(), [env.g1.id, env.g2.id].sort());
    assert.equal(typeof allPrev.json.planVersion, 'string'); assert.equal(typeof allPrev.json.selectionVersion, 'string');
    assert.deepEqual(filesUnder(env.dataDir), before, 'all preview is read-only');
    const allConfirm = await callNotesRoute({ method: 'POST', pathname: '/api/notes/organize/apply', body: { planId: env.plan.planId, all: true, confirm: true, planVersion: allPrev.json.planVersion, selectionVersion: allPrev.json.selectionVersion }, app: env.app });
    assert.equal(allConfirm.json.ok, false, 'all:true must not be accepted for confirm: ' + allConfirm.raw);
    assert.equal(allConfirm.json.code, 'INVALID_SELECTION');
    assert.deepEqual(filesUnder(env.dataDir), before);
    const ids = [env.g1.id, env.g2.id];
    const prev = await preview(env, ids);
    assert.equal(prev.status, 200, prev.raw); assert.equal(prev.json.ok, true); assert.equal(prev.json.groups.length, 2);
    assert.deepEqual(prev.json.selectedGroupIds, ids); assert.deepEqual(filesUnder(env.dataDir), before);
    const done = await confirm(env, ids, prev.json);
    assert.equal(done.status, 200, done.raw); assert.equal(done.json.ok, true, done.raw); assert.equal(done.json.previewOnly, false);
    assert.equal(done.json.applied.length, 2); assert.equal(activeIds(env).length, 2);
    assert.deepEqual(done.json.selectedGroupIds, ids);
    const after = filesUnder(env.dataDir);
    const again = await confirm(env, ids, prev.json);
    assert.equal(again.json.ok, false, 'duplicate submit must not succeed: ' + again.raw);
    assert.ok(['PLAN_STALE', 'ALREADY_APPLIED'].includes(again.json.code), again.raw);
    assert.deepEqual(filesUnder(env.dataDir), after, 'duplicate submit must not write');
    assert.equal(activeIds(env).length, 2);
  } finally { env.cleanup(); }
});

await testCase('HARD-03: selecting only group 2 merges exactly group 2 and leaves group 1 notes untouched', async () => {
  const env = await plannedEnv('only2');
  try {
    const g1Bodies = Object.fromEntries(env.g1.sourceIds.map((id) => [id, env.store.read({ id }).body]));
    const prev = await preview(env, [env.g2.id]);
    assert.equal(prev.json.ok, true, prev.raw); assert.equal(prev.json.groups.length, 1); assert.deepEqual(prev.json.selectedGroupIds, [env.g2.id]);
    const done = await confirm(env, [env.g2.id], prev.json);
    assert.equal(done.json.ok, true, done.raw); assert.equal(done.json.applied.length, 1);
    const nowIds = activeIds(env);
    assert.equal(nowIds.length, 3);
    for (const id of env.g1.sourceIds) { assert.ok(nowIds.includes(id), 'group1 note must stay active: ' + id); assert.equal(env.store.read({ id }).body, g1Bodies[id]); }
    for (const id of env.g2.sourceIds) assert.equal(nowIds.includes(id), false);
    const archives = await callNotesRoute({ method: 'GET', pathname: '/api/notes/organize/archive', app: env.app });
    assert.equal(archives.json.items.length, 1);
    assert.deepEqual([...archives.json.items[0].sourceIds].sort(), [...env.g2.sourceIds].sort());
  } finally { env.cleanup(); }
});

await testCase('HARD-04: confirm binds plan + selected IDs + content version; missing/mismatched bindings never write', async () => {
  const env = await plannedEnv('binding');
  try {
    const prev = await preview(env, [env.g1.id]); assert.equal(prev.json.ok, true, prev.raw);
    assert.ok(prev.json.planVersion && prev.json.selectionVersion);
    const before = filesUnder(env.dataDir);
    const base = { planId: env.plan.planId, groupIds: [env.g1.id], confirm: true };
    for (const extra of [{}, { planVersion: prev.json.planVersion }, { selectionVersion: prev.json.selectionVersion }]) {
      const r = await callNotesRoute({ method: 'POST', pathname: '/api/notes/organize/apply', body: { ...base, ...extra }, app: env.app });
      assert.equal(r.json.ok, false, r.raw); assert.equal(r.json.code, 'CONFIRM_BINDING_REQUIRED', r.raw);
    }
    for (const extra of [
      { planVersion: '0'.repeat(64), selectionVersion: prev.json.selectionVersion },
      { planVersion: prev.json.planVersion, selectionVersion: '0'.repeat(64) },
    ]) {
      const r = await callNotesRoute({ method: 'POST', pathname: '/api/notes/organize/apply', body: { ...base, ...extra }, app: env.app });
      assert.equal(r.json.ok, false, r.raw); assert.equal(r.json.code, 'CONFIRM_BINDING_MISMATCH', r.raw);
    }
    const both = await callNotesRoute({ method: 'POST', pathname: '/api/notes/organize/apply', body: { ...base, groupIds: [env.g1.id, env.g2.id], planVersion: prev.json.planVersion, selectionVersion: prev.json.selectionVersion }, app: env.app });
    assert.equal(both.json.ok, false, both.raw); assert.equal(both.json.code, 'CONFIRM_BINDING_MISMATCH', both.raw);
    const noConfirm = await callNotesRoute({ method: 'POST', pathname: '/api/notes/organize/apply', body: { planId: env.plan.planId, groupIds: [env.g1.id], planVersion: prev.json.planVersion, selectionVersion: prev.json.selectionVersion }, app: env.app });
    assert.equal(noConfirm.json.ok, true); assert.equal(noConfirm.json.previewOnly, true); assert.equal(noConfirm.json.applied.length, 0);
    assert.deepEqual(filesUnder(env.dataDir), before);
    const ok = await confirm(env, [env.g1.id], prev.json); assert.equal(ok.json.ok, true, ok.raw);
    const second = await callNotesRoute({ method: 'POST', pathname: '/api/notes/organize/apply', body: { planId: env.plan.planId, groupIds: [env.g2.id], confirm: true, planVersion: prev.json.planVersion, selectionVersion: prev.json.selectionVersion }, app: env.app });
    assert.equal(second.json.ok, false, 'g1 token cannot confirm g2: ' + second.raw); assert.equal(second.json.code, 'CONFIRM_BINDING_MISMATCH');
  } finally { env.cleanup(); }
});

await testCase('HARD-05: stale content after plan is rejected on preview and confirm, including plan recovery', async () => {
  const env = await plannedEnv('stale');
  try {
    const prev = await preview(env, [env.g1.id]); assert.equal(prev.json.ok, true, prev.raw);
    assert.equal(env.store.update({ id: env.g1.sourceIds[0], text: '用户刚刚修改了这条笔记，整理不得覆盖。' }).ok, true);
    const before = filesUnder(env.dataDir);
    const p2 = await preview(env, [env.g1.id]);
    assert.equal(p2.json.ok, false, p2.raw); assert.equal(p2.json.code, 'PLAN_STALE', p2.raw);
    assert.ok(p2.json.conflicts.some((c) => c.id === env.g1.sourceIds[0]));
    const r = await confirm(env, [env.g1.id], prev.json);
    assert.equal(r.json.ok, false, r.raw); assert.equal(r.json.code, 'PLAN_STALE', r.raw);
    assert.deepEqual(filesUnder(env.dataDir), before, 'stale rejection must not write');
    assert.equal(env.store.read({ id: env.g1.sourceIds[0] }).body, '用户刚刚修改了这条笔记，整理不得覆盖。');
    const fresh = await callNotesRoute({ method: 'POST', pathname: '/api/notes/organize/plan', body: {}, app: env.app });
    assert.equal(fresh.json.ok, true, fresh.raw); assert.notEqual(fresh.json.planId, env.plan.planId, 'stale plan should be regenerated');
    const old = await callNotesRoute({ method: 'POST', pathname: '/api/notes/organize/apply', body: { planId: env.plan.planId, groupIds: [env.g1.id], confirm: true, planVersion: prev.json.planVersion, selectionVersion: prev.json.selectionVersion }, app: env.app });
    assert.equal(old.json.ok, false, old.raw);
  } finally { env.cleanup(); }
});

await testCase('HARD-06: expired plan rejects preview/confirm without writes', async () => {
  const env = await plannedEnv('expired');
  try {
    const prev = await preview(env, [env.g1.id]); assert.equal(prev.json.ok, true, prev.raw);
    const dir = path.join(env.root, 'organizer', 'plans');
    const file = path.join(dir, fs.readdirSync(dir).find((n) => n.endsWith('.json')));
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.ok(Number(raw.expiresAt) > Date.now(), 'new plan should carry expiresAt');
    raw.expiresAt = Date.now() - 1000; fs.writeFileSync(file, JSON.stringify(raw, null, 2) + '\n');
    const before = filesUnder(env.dataDir);
    const p2 = await preview(env, [env.g1.id]);
    assert.equal(p2.json.ok, false, p2.raw); assert.equal(p2.json.code, 'PLAN_EXPIRED', p2.raw);
    const r = await confirm(env, [env.g1.id], prev.json);
    assert.equal(r.json.ok, false, r.raw); assert.equal(r.json.code, 'PLAN_EXPIRED', r.raw);
    assert.deepEqual(filesUnder(env.dataDir), before);
    assert.equal(activeIds(env).length, 4);
  } finally { env.cleanup(); }
});

await testCase('HARD-07: applyEnabled off refuses valid owner confirm, preview remains read-only', async () => {
  const env = await plannedEnv('applyoff', { applyEnabled: false });
  try {
    const prev = await preview(env, [env.g1.id]); assert.equal(prev.json.ok, true, prev.raw); assert.equal(prev.json.previewOnly, true);
    const before = filesUnder(env.dataDir);
    const r = await confirm(env, [env.g1.id], prev.json);
    assert.equal(r.json.ok, false, r.raw); assert.equal(r.json.code, 'NOTES_APPLY_DISABLED', r.raw);
    assert.deepEqual(filesUnder(env.dataDir), before); assert.equal(activeIds(env).length, 4);
  } finally { env.cleanup(); }
});

await testCase('HARD-08: server rechecks protection after plan (pin, user origin, explicit correction); stale-plan metadata change rejects', async () => {
  const env = await plannedEnv('protected');
  try {
    const prev1 = await preview(env, [env.g1.id]); const prev2 = await preview(env, [env.g2.id]);
    assert.equal(prev1.json.ok, true); assert.equal(prev2.json.ok, true);
    assert.equal(env.store.update({ id: env.g1.sourceIds[0], pinned: true }).ok, true);
    let before = filesUnder(env.dataDir);
    let r = await confirm(env, [env.g1.id], prev1.json);
    assert.equal(r.json.ok, false, r.raw); assert.equal(r.json.code, 'PLAN_STALE', r.raw);
    assert.ok((r.json.conflicts || []).some((c) => c.id === env.g1.sourceIds[0] && c.reason === 'protected'), r.raw);
    assert.deepEqual(filesUnder(env.dataDir), before);
    let p1 = await preview(env, [env.g1.id]); assert.equal(p1.json.ok, false, p1.raw);
    assert.equal(env.store.update({ id: env.g2.sourceIds[0], origin: 'user' }).ok, true);
    before = filesUnder(env.dataDir);
    r = await confirm(env, [env.g2.id], prev2.json);
    assert.equal(r.json.ok, false, r.raw); assert.equal(r.json.code, 'PLAN_STALE', r.raw);
    assert.ok((r.json.conflicts || []).some((c) => c.id === env.g2.sourceIds[0] && c.reason === 'protected'), r.raw);
    assert.deepEqual(filesUnder(env.dataDir), before);
    assert.equal(activeIds(env).length, 4);
  } finally { env.cleanup(); }
  const env2 = makeEnv('user-protected');
  try {
    await seedFour(env2);
    const extra = env2.store.save({ title: '安全组1 用户亲写副本', text: '用户亲写内容：不属于可自动整理的自写资料。', origin: 'user', author: '主人' });
    assert.equal(extra.ok, true);
    const plan = await callNotesRoute({ method: 'POST', pathname: '/api/notes/organize/plan', body: {}, app: env2.app });
    assert.equal(plan.json.ok, true, plan.raw);
    assert.equal(plan.json.groups.length, 2);
    assert.equal(plan.json.groups.some((g) => g.sourceIds.includes(extra.note.id)), false, 'user note must never enter a plan');
  } finally { env2.cleanup(); }
});

await testCase('HARD-09: undo is owner-preview bound; duplicate undo safe; archive tamper/path traversal rejected without writes', async () => {
  const env = await plannedEnv('undo');
  try {
    const prev = await preview(env, [env.g1.id]); const done = await confirm(env, [env.g1.id], prev.json);
    assert.equal(done.json.ok, true, done.raw); const ap = done.json.applied[0];
    let before = filesUnder(env.dataDir);
    const pv = await callNotesRoute({ method: 'POST', pathname: '/api/notes/organize/restore', body: { archiveId: ap.archiveId }, app: env.app });
    assert.equal(pv.status, 200, pv.raw); assert.equal(pv.json.ok, true, pv.raw); assert.equal(pv.json.previewOnly, true);
    assert.equal(typeof pv.json.restoreVersion, 'string'); assert.deepEqual(filesUnder(env.dataDir), before);
    let r = await callNotesRoute({ method: 'POST', pathname: '/api/notes/organize/restore', body: { archiveId: ap.archiveId, confirm: true }, app: env.app });
    assert.equal(r.json.ok, false, r.raw); assert.equal(r.json.code, 'CONFIRM_BINDING_REQUIRED', r.raw); assert.deepEqual(filesUnder(env.dataDir), before);
    r = await callNotesRoute({ method: 'POST', pathname: '/api/notes/organize/restore', body: { archiveId: ap.archiveId, confirm: true, restoreVersion: '0'.repeat(64) }, app: env.app });
    assert.equal(r.json.ok, false, r.raw); assert.equal(r.json.code, 'CONFIRM_BINDING_MISMATCH', r.raw); assert.deepEqual(filesUnder(env.dataDir), before);
    r = await callNotesRoute({ method: 'POST', pathname: '/api/notes/organize/restore', body: { archiveId: ap.archiveId, confirm: true, restoreVersion: pv.json.restoreVersion }, app: env.app });
    assert.equal(r.status, 200, r.raw); assert.equal(r.json.ok, true, r.raw); assert.equal(r.json.status, 'restored');
    assert.equal(activeIds(env).length, 4);
    const afterRestore = filesUnder(env.dataDir);
    const again = await callNotesRoute({ method: 'POST', pathname: '/api/notes/organize/restore', body: { archiveId: ap.archiveId, confirm: true, restoreVersion: pv.json.restoreVersion }, app: env.app });
    assert.equal(again.json.ok, false, again.raw); assert.equal(again.json.code, 'ARCHIVE_NOT_COMMITTED', again.raw);
    assert.deepEqual(filesUnder(env.dataDir), afterRestore);
    for (const badId of ['../plans/x', '..\\..\\evil', 'ar-bad', 123]) {
      const rr = await callNotesRoute({ method: 'POST', pathname: '/api/notes/organize/restore', body: { archiveId: badId, confirm: true, restoreVersion: pv.json.restoreVersion }, app: env.app });
      assert.equal(rr.json.ok, false, rr.raw); assert.deepEqual(filesUnder(env.dataDir), afterRestore);
    }
  } finally { env.cleanup(); }
  for (const tamper of ['body', 'origin', 'newHash']) {
    const e2 = await plannedEnv('archive-tamper-' + tamper);
    try {
      const p = await preview(e2, [e2.g1.id]); const d = await confirm(e2, [e2.g1.id], p.json); assert.equal(d.json.ok, true, d.raw);
      const aid = d.json.applied[0].archiveId;
      const af = path.join(e2.root, 'organizer', 'archive', aid + '.json');
      const a = JSON.parse(fs.readFileSync(af, 'utf8'));
      if (tamper === 'body') a.sources[0].body += ' 篡改';
      else if (tamper === 'origin') a.sources[0].entry.origin = 'user';
      else a.newHash = '0'.repeat(64);
      fs.writeFileSync(af, JSON.stringify(a, null, 2) + '\n');
      const before = filesUnder(e2.dataDir);
      const pv = await callNotesRoute({ method: 'POST', pathname: '/api/notes/organize/restore', body: { archiveId: aid }, app: e2.app });
      assert.equal(pv.json.ok, false, tamper + ' preview: ' + pv.raw); assert.equal(pv.json.code, 'ARCHIVE_INVALID', pv.raw);
      const rr = await callNotesRoute({ method: 'POST', pathname: '/api/notes/organize/restore', body: { archiveId: aid, confirm: true }, app: e2.app });
      assert.equal(rr.json.ok, false, tamper + ' confirm: ' + rr.raw); assert.equal(rr.json.code, 'ARCHIVE_INVALID', rr.raw);
      assert.deepEqual(filesUnder(e2.dataDir), before, tamper + ' tampered archive must not write');
      assert.equal(activeIds(e2).length, 3);
    } finally { e2.cleanup(); }
  }
});

await testCase('HARD-10: model tool apply/restore always NOTES_OWNER_ONLY even with confirm=true or valid owner preview tokens; no writes', async () => {
  const env = await plannedEnv('model-confirm');
  try {
    const prev = await preview(env, [env.g1.id]); assert.equal(prev.json.ok, true, prev.raw);
    const before = filesUnder(env.dataDir);
    for (const args of [
      { action: 'apply', planId: env.plan.planId, groupIds: [env.g1.id], confirm: true, planVersion: prev.json.planVersion, selectionVersion: prev.json.selectionVersion },
      { action: 'apply', planId: env.plan.planId, groupIds: [], confirm: true },
      { action: 'restore', archiveId: 'ar-abc-00000000', confirm: true, restoreVersion: 'x' },
    ]) {
      const r = await env.tool(args);
      assert.equal(r.ok, false, 'model ' + args.action + ' must not write: ' + JSON.stringify(r));
      assert.equal(r.code, 'NOTES_OWNER_ONLY', JSON.stringify(r));
      assert.deepEqual(filesUnder(env.dataDir), before, 'model reject must not write');
    }
    assert.equal(activeIds(env).length, 4);
    const done = await confirm(env, [env.g1.id], prev.json); assert.equal(done.json.ok, true, done.raw);
    const afterApply = filesUnder(env.dataDir);
    const r = await env.tool({ action: 'restore', archiveId: done.json.applied[0].archiveId, confirm: true });
    assert.equal(r.ok, false, JSON.stringify(r)); assert.equal(r.code, 'NOTES_OWNER_ONLY');
    assert.deepEqual(filesUnder(env.dataDir), afterApply);
    assert.equal(activeIds(env).length, 3);
  } finally { env.cleanup(); }
  const off = makeEnv('model-off', { enabled: false, applyEnabled: false });
  try {
    const r = await off.tool({ action: 'apply', planId: 'x', groupIds: [], confirm: true });
    assert.equal(r.ok, false); assert.equal(r.code, 'NOTES_OWNER_ONLY');
    const rr = await off.tool({ action: 'restore', archiveId: 'x', confirm: true });
    assert.equal(rr.ok, false); assert.equal(rr.code, 'NOTES_OWNER_ONLY');
  } finally { off.cleanup(); }
});

await testCase('HARD-11: model read-only plan/review/archive/recall work and ignore confirm=true; notes/index/archive unchanged', async () => {
  const env = await plannedEnv('model-read');
  try {
    const notesBefore = filesUnder(env.root);
    const p = await env.tool({ action: 'plan', confirm: true });
    assert.equal(p.ok, true, JSON.stringify(p)); assert.equal(p.groups.length, 2);
    const rev = await env.tool({ action: 'review', planId: env.plan.planId, confirm: true });
    assert.equal(rev.ok, true, JSON.stringify(rev)); assert.equal(rev.groups.length, 2); assert.ok(rev.groups[0].diff && rev.groups[0].sources[0].body);
    assert.equal(typeof rev.planVersion, 'string'); assert.ok(rev.groups.every((g) => g.sources.every((s) => typeof s.origin === 'string')));
    const arc = await env.tool({ action: 'archive', confirm: true });
    assert.equal(arc.ok, true); assert.equal(arc.items.length, 0);
    assert.deepEqual(filesUnder(env.root), notesBefore, 'read-only tool actions must not change notes/index/archive');
    assert.equal(activeIds(env).length, 4);
  } finally { env.cleanup(); }
});

await testCase('HARD-12: recall normal reading path excludes corrected old claim; search/list exclude it; owner notepad is untouched and never mixed', async () => {
  const env = makeEnv('recall');
  try {
    const np = saveNotepadNote({ root: env.dataDir, title: '主人私人记事本', text: '主人私人内容 NOTEPAD-SENTINEL-R9 绝不混进自写笔记', tags: ['owner'] });
    assert.ok(np && np.ok !== false);
    const npBefore = filesUnder(path.join(env.dataDir, 'notepad'));
    const now = Date.now();
    const old = await env.tool({ action: 'save', title: '阿岚的饮料旧说法', text: '阿岚以前只喝奶茶 OLDTOKEN-R9 旧内容。', origin: 'self', author: 'Cetus', person: '阿岚', personKey: 'alan', scope: '饮料', claim: '奶茶', kind: 'note', validFrom: now - 60000 });
    assert.equal(old.ok, true, JSON.stringify(old));
    const cur = saveOwnerCorrection({paths:env.app.paths,getConfig:env.app.getConfig},{ title: '主人更正阿岚的饮料', text: '主人明确更正：阿岚现在只喝美式咖啡 NEWTOKEN-R9。', origin: 'user', author: '主人', person: '阿岚', personKey: 'alan', scope: '饮料', claim: '美式', kind: 'note', explicitCorrection: true, validFrom: now });
    assert.equal(cur.ok, true, JSON.stringify(cur));
    const oldRead = await env.tool({ action: 'read', id: old.note.id });
    assert.ok(Array.isArray(oldRead.note.correctedBy) && oldRead.note.correctedBy.includes(cur.note.id), 'tool save must reconcile correction');
    for (const q of ['OLDTOKEN-R9', '阿岚']) {
      const s = await env.tool({ action: 'search', query: q, limit: 50, confirm: true });
      assert.equal(s.notes.some((n) => n.id === old.note.id), false, 'normal search must not revive corrected old note: ' + q);
      if (q === '阿岚') assert.ok(s.notes.some((n) => n.id === cur.note.id));
      const r = await env.tool({ action: 'recall', query: q, confirm: true });
      assert.equal(r.ok, true, JSON.stringify(r));
      assert.equal(r.notes.some((n) => n.id === old.note.id), false, 'recall must not revive corrected old note: ' + q);
      if (q === '阿岚') assert.ok(r.notes.some((n) => n.id === cur.note.id));
      assert.equal(r.text.includes('OLDTOKEN-R9'), false);
    }
    const l = await env.tool({ action: 'list', limit: 500 });
    assert.equal(l.notes.some((n) => n.id === old.note.id), false);
    assert.ok(l.notes.some((n) => n.id === cur.note.id));
    for (const q of ['NOTEPAD-SENTINEL-R9', '主人私人']) {
      for (const action of ['search', 'recall', 'list']) {
        const r = await env.tool({ action, query: q, limit: 50 });
        assert.equal((r.notes || []).length, 0, action + ' must not include owner notepad: ' + q);
        assert.equal(String(r.text || r.snippet || '').includes('NOTEPAD-SENTINEL-R9'), false);
      }
    }
    assert.deepEqual(filesUnder(path.join(env.dataDir, 'notepad')), npBefore, 'owner notepad must be untouched');
    const st = await env.tool({ action: 'stats' });
    assert.equal(st.organize.stores.notes.count, 2); assert.equal(st.organize.stores.notepad.count, 1);
    assert.ok(st.organize.byOrigin.self.count >= 1 && st.organize.byOrigin.user.count >= 1);
  } finally { env.cleanup(); }
});

await testCase('HARD-13: read-only tool outputs carry normalized origin/source fields (unknown origin not hidden)', async () => {
  const env = makeEnv('origin');
  try {
    const r = env.store.save({ title: '未知来源笔记', text: '没有给 origin 的旧笔记正文 ORIGIN-UNKNOWN-R9。', author: '未知作者' });
    assert.equal(r.ok, true);
    const l = await env.tool({ action: 'list', limit: 50 });
    const ln = l.notes.find((n) => n.id === r.note.id); assert.ok(ln); assert.equal(ln.origin, 'unknown');
    const s = await env.tool({ action: 'search', query: 'ORIGIN-UNKNOWN-R9' });
    const sn = s.notes.find((n) => n.id === r.note.id); assert.ok(sn); assert.equal(sn.origin, 'unknown');
    const rd = await env.tool({ action: 'read', id: r.note.id }); assert.equal(rd.note.origin, 'unknown');
    const rc = await env.tool({ action: 'recall', query: 'ORIGIN-UNKNOWN-R9' });
    assert.equal(rc.ok, true, JSON.stringify(rc)); assert.equal(rc.notes[0].origin, 'unknown');
  } finally { env.cleanup(); }
});

await testCase('HARD-14: organizer never calls original store.delete; merge uses archive transaction', async () => {
  const env = await plannedEnv('no-delete');
  try {
    const prev = await preview(env, [env.g1.id]); assert.equal(prev.json.ok, true, prev.raw);
    const originalDelete = env.store.delete;
    let deleteCalls = 0;
    env.store.delete = () => { deleteCalls += 1; throw new Error('organizer must not call store.delete'); };
    try {
      const r = env.org.apply({ planId: env.plan.planId, groupIds: [env.g1.id], confirm: true, planVersion: prev.json.planVersion, selectionVersion: prev.json.selectionVersion });
      assert.equal(r.ok, true, JSON.stringify(r));
      assert.equal(deleteCalls, 0);
      assert.equal(env.org.archive().items.length, 1);
    } finally { env.store.delete = originalDelete; }
  } finally { env.cleanup(); }
});

await testCase('HARD-15: organizer routes reject missing/unauthenticated owner auth and never mutate', async () => {
  const env = await plannedEnv('auth');
  try {
    const prev = await preview(env, [env.g1.id]); assert.equal(prev.json.ok, true, prev.raw);
    const before = filesUnder(env.dataDir);
    for (const authVariant of [null, { ...ownerAuth, isAuthed: () => false }]) {
      for (const { method, pathname, body, query = '' } of [
        { method: 'GET', pathname: '/api/notes/organize/status' },
        { method: 'GET', pathname: '/api/notes/organize/review', query: 'planId=' + encodeURIComponent(env.plan.planId) },
        { method: 'POST', pathname: '/api/notes/organize/plan', body: {} },
        { method: 'POST', pathname: '/api/notes/organize/apply', body: { planId: env.plan.planId, groupIds: [env.g1.id], confirm: true, planVersion: prev.json.planVersion, selectionVersion: prev.json.selectionVersion } },
        { method: 'POST', pathname: '/api/notes/organize/restore', body: { archiveId: 'ar-abc-00000000', confirm: true } },
      ]) {
        const r = await callNotesRoute({ method, pathname, query, body, app: env.app, auth: authVariant });
        assert.ok([401, 403].includes(r.status), 'unauth ' + pathname + ' status=' + r.status + ' raw=' + r.raw);
        assert.equal(r.json.ok, false, r.raw);
      }
    }
    const req = Readable.from([Buffer.from('{}')]); req.method = 'GET'; req.headers = { host: '127.0.0.1' };
    const res = makeRes();
    const handled = await handleNotesRoutes({ req, res, url: new URL('http://127.0.0.1/api/notes/organize/status'), app: env.app });
    assert.equal(handled, true); assert.ok([401, 403].includes(res.statusCode));
    assert.deepEqual(filesUnder(env.dataDir), before, 'unauth attempts must not write');
  } finally { env.cleanup(); }
});


function claimFixture(env,origin,claim,extra={}) {
  const result=env.store.save({title:claim,text:'模拟偏好 '+claim,personKey:'person-test',scope:'drink',origin,claim,...extra});
  assert.equal(result.ok,true);
  return result.note.id;
}
await testCase('HARD-16: a later self correction cannot hide a user correction',async()=>{
  const env=makeEnv('priority');
  try {
    const time=Date.now();
    const user=claimFixture(env,'user','用户选择',{explicitCorrection:true,validFrom:time-5000});
    const self=claimFixture(env,'self','推测选择',{explicitCorrection:true,validFrom:time-1000});
    env.org.reconcile();
    assert.ok(activeIds(env).includes(user));
    assert.ok(!env.store.read({id:user}).note.correctedBy);
    assert.ok(!env.org.summarySearch({query:'推测选择'}).notes.some(n=>n.id===self));
    const newer=claimFixture(env,'user','更新选择',{explicitCorrection:true,validFrom:time-100});
    env.org.reconcile();
    assert.deepEqual(activeIds(env),[newer]);
  } finally {env.cleanup()}
});
await testCase('HARD-17: self correction vs user statement stays unresolved',async()=>{
  const env=makeEnv('statement');
  try {
    const user=claimFixture(env,'user','本人说法');
    claimFixture(env,'self','自写说法',{explicitCorrection:true});
    const state=env.org.reconcile();
    assert.ok(activeIds(env).includes(user));
    assert.equal(state.conflicts.length,1);
  } finally {env.cleanup()}
});
await testCase('HARD-18: external-only query cannot resurrect a disputed claim',async()=>{
  const env=makeEnv('external');
  try {
    claimFixture(env,'user','用户明确说法',{explicitCorrection:true});
    claimFixture(env,'external','外部旧说法');
    const other=claimFixture(env,'external','外部另一个人',{personKey:'other'});
    const independent=claimFixture(env,'external','外部另一范围',{scope:'sport'});
    assert.equal(env.org.summarySearch({query:'旧说法'}).notes.length,0);
    assert.deepEqual(env.org.summarySearch({query:'另一个人'}).notes.map(n=>n.id),[other]);
    assert.deepEqual(env.org.summarySearch({query:'另一范围'}).notes.map(n=>n.id),[independent]);
  } finally {env.cleanup()}
});


await testCase('HARD-19: untrusted tool cannot grant itself owner metadata or mutate protected records',async()=>{
  const e=makeEnv('source');
  try{
    const user=claimFixture(e,'user','真实记录',{explicitCorrection:true});
    const unknown=claimFixture(e,'unknown','历史');
    for(const fields of [{origin:'user'},{explicitCorrection:true},{correctedBy:[user]},{archiveId:'fake'},{authors:['owner']},{author:'主人'},{supersedes:[user]}]){
      const res=await e.tool({action:'save',title:'伪造',text:'伪造',...fields},{isOwner:true,trusted:true});
      assert.equal(res.code,'NOTES_SOURCE_RESERVED');
    }
    for(const id of [user,unknown])for(const action of ['update','delete']){
      assert.equal((await e.tool({action,id,text:'覆盖'})).ok,false);
    }
    assert.equal(e.store.stats().count,2);
    const saved=await e.tool({action:'save',text:'普通',title:'普通'});
    assert.ok(saved.ok);
    assert.equal((await e.tool({action:'update',id:saved.note.id,origin:'user'})).ok,false);
    assert.equal((await e.tool({action:'update',id:saved.note.id,origin:'external'})).ok,false);
    const web=await e.tool({action:'save',title:'网页',text:'网页',sourceRefs:['https://example.invalid/']});
    assert.equal(web.note.origin,'external');
    assert.equal((await e.tool({action:'update',id:web.note.id,origin:'self'})).ok,false);
  }finally{e.cleanup()}
});
await testCase('HARD-20: separate hit requests and returned notes, exclude empty probes, no text persisted',async()=>{
  const e=makeEnv('counts');
  try{
    for(const title of ['privacy-marker-a','privacy-marker-b'])await e.tool({action:'save',title,text:title});
    for(const action of ['search','recall'])for(const query of ['privacy-marker','no-results-private',' '])await e.tool({action,query});
    const metrics=e.org.stats().toolMetrics;
    for(const key of ['search','recall']){
      assert.equal(metrics[key].calls,2);assert.equal(metrics[key].matchedCalls,1);
      assert.equal(metrics[key].returned,2);assert.ok(metrics[key].chars>0);
    }
    for(const f of [e.org._usageFile(),path.join(e.org.orgDir,'tool-metrics.json')])
      assert.doesNotMatch(fs.readFileSync(f,'utf8'),/privacy-marker|no-results-private/);
    assert.equal(e.org.stats().retrieval.hits,2);
  }finally{e.cleanup()}
});


await testCase('HARD-21: console displays request hit rate and zero samples',async()=>{
  const {renderNoteMetrics}=await import('../console/public/js/pages/notes.js');
  const html=renderNoteMetrics({search:{calls:2,matchedCalls:1,returned:8,chars:33},recall:{calls:0}});
  assert.ok(html.includes('50.0%')&&html.includes('8 条')&&html.includes('暂无样本'));
  assert.ok(!renderNoteMetrics({recall:{calls:1,matchedCalls:1,chars:'<b>raw</b>'}}).includes('raw'));
});

process.stdout.write('\nnotes-organize hardening: ' + passed + ' passed, ' + failed + ' failed\n');
if (failed > 0) process.exitCode = 1;
