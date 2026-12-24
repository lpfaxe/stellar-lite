import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { prepareRole as prepareRoleRaw, ROLE_PLANS, resolveRolePlans, runtimeDependencies, auditSqlite, sha256File, treeManifest, parseArgs } from './migrate-local-role.mjs';
import { readLocalRegistry } from './local-runtime.mjs';
const rolePlans = { cetus: { qqUin: '100000001' }, vela: { qqUin: '100000002' } };
const fixturePlans = resolveRolePlans(rolePlans);
const prepareRole = (options) => prepareRoleRaw({ deps: fixtureDeps, ...options, rolePlans });
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'stellar-local-migration-test-'));
// Public source archives intentionally exclude private/native installations.
// The migration only validates these files' existence; tests never execute them.
const fixtureDeps = { pythonExe: path.join(tmp,'native','python.exe'), edgeExe: path.join(tmp,'native','edge.exe'), pluginLib: path.join(tmp,'native','town') };
fs.mkdirSync(fixtureDeps.pluginLib, { recursive:true });
for (const file of [fixtureDeps.pythonExe, fixtureDeps.edgeExe, path.join(fixtureDeps.pluginLib,'town-client.js')]) fs.writeFileSync(file,'synthetic dependency - never executed');

let passed = 0;
function check(name, fn) { try { fn(); passed++; console.log('[MIGRATION PASS ' + passed + '] ' + name); } catch (err) { console.error('[MIGRATION FAIL] ' + name + ': ' + String(err.stack || err)); throw err; } }
function expectCode(code, fn) { assert.throws(fn, (err) => err.code === code); }
function fixture(role, homeParent, overrides = {}) {
  const plan = fixturePlans[role];
  const source = path.join(homeParent, 'staging-' + role, role);
  fs.mkdirSync(path.join(source, 'state'), { recursive: true });
  fs.mkdirSync(path.join(source, 'characters', role, 'memory'), { recursive: true });
  const cfg = {
    characterId: role, selfName: plan.name, ownerQQ: '100000003',
    console: { host: '0.0.0.0', port: plan.port, trustProxy: true, passphrase: 'fixture-passphrase-never-real', remoteUrl: 'http://old.invalid', instancesFile: '/old/instances.json', cookieName: 'shared' },
    model: { provider: 'fixture', apiKey: 'fixture-key-never-real', model: 'fixture-model', baseUrl: 'http://127.0.0.1:9' },
    snowluma: { enabled: true, targetUin: plan.qqUin, httpUrl: 'http://127.0.0.1:' + (plan.snowlumaWsPort - 1), wsUrl: 'ws://127.0.0.1:' + plan.snowlumaWsPort, token: 'fixture-onebot-never-real' },
    budget: { dailyCny: role === 'cetus' ? 15 : 1.5, perChannel: { qq: role === 'cetus' ? 8 : 1.5 } },
    approvals: { enabled: true, externalWrite: 'confirm' }, autonomy: { quietHours: ['23:30', '08:30'], mode: 'free' },
    tieba: { enabled: true, browserPath: '/var/lib/stellar-lite/state/linux-chrome' },
    town: { enabled: true, bridge: { enabled: true, base: 'https://fixture.invalid/town', pluginLib: '/opt/stellar-lite/vendor/fishbowl-town/lib', code: 'fixture-town-never-real' } },
    voice: { enabled: true, workerUrl: 'http://127.0.0.1:8791' }, audio: { enabled: true, events: { workerUrl: 'http://127.0.0.1:8792' } },
    ...overrides,
  };
  fs.writeFileSync(path.join(source, 'config.json'), JSON.stringify(cfg, null, 2));
  for (const name of ['console-token', 'panel-token.txt', 'panel-sessions.json', 'panel-login-codes.json', 'remote-allow.json', 'studio-pair.key', 'reminders.db']) fs.writeFileSync(path.join(source, 'state', name), 'fixture-state-' + name);
  const db = new DatabaseSync(path.join(source, 'characters', role, 'memory', 'memory.db'));
  db.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE memories (id INTEGER PRIMARY KEY, text TEXT NOT NULL); INSERT INTO memories(text) VALUES (\'alpha\'),(\'beta\');');
  db.close();
  fs.writeFileSync(path.join(source, 'characters', role, 'memory', 'persona.md'), '# Fixture ' + role + '\n');
  fs.writeFileSync(path.join(source, 'state', 'reminders.db'), 'fixture-notes.db');
  fs.writeFileSync(path.join(source, 'state', 'theme.json'), '{"marker":"' + role + '"}');
  const oldRoot = role === 'cetus' ? '/var/lib/stellar-lite' : '/var/lib/stellar-lite-vela';
  for (const rel of ['bili/subs', 'qzone/seen-pool/2026-12-18/images', 'media/stickers', 'bili/video-index/BVfixture', 'bili/watch-pool/2026-12-18/covers', 'sessions']) fs.mkdirSync(path.join(source, rel), { recursive: true });
  fs.writeFileSync(path.join(source, 'bili', 'subs', 'BVfixture.srt'), 'fixture subtitle');
  fs.writeFileSync(path.join(source, 'bili', 'video-index', 'BVfixture', 'manifest.json'), JSON.stringify({ version: 1, bvid: 'BVfixture', srtPath: oldRoot + '/bili/subs/BVfixture.srt' }));
  fs.writeFileSync(path.join(source, 'qzone', 'seen-pool', '2026-12-18', 'images', 'a.jpg'), 'fixture-image');
  fs.writeFileSync(path.join(source, 'qzone', 'seen-pool', '2026-12-18', 'index.json'), JSON.stringify({ day: '2026-12-18', items: [{ images: [oldRoot + '/qzone/seen-pool/2026-12-18/images/a.jpg'] }] }));
  fs.writeFileSync(path.join(source, 'media', 'stickers', 'a.gif'), 'fixture-sticker');
  fs.writeFileSync(path.join(source, 'state', 'stickers.json'), JSON.stringify({ version: 1, entries: [{ file: oldRoot + '/media/stickers/a.gif' }] }));
  fs.writeFileSync(path.join(source, 'bili', 'watch-pool', '2026-12-18', 'index.json'), JSON.stringify({ day: '2026-12-18', items: [{ coverFile: oldRoot + '/bili/watch-pool/2026-12-18/covers/a.jpg', cover: 'https://fixture.invalid/cover.jpg' }] }));
  fs.writeFileSync(path.join(source, 'sessions', 'console_chat.json'), JSON.stringify({ messages: [{ text: 'generated file: ' + oldRoot + '/files/example.png', preserved: 'no path change' }] }));
  fs.writeFileSync(path.join(source, 'state', 'reminder-meta-fixture.json'), JSON.stringify({ note: oldRoot + '/historical-provenance-not-runtime' }));
  return { source, cfg, oldRoot };
}
try {
  const deps = fixtureDeps;
  check('native dependencies resolve from source checkout without launching them', () => { const discovered = runtimeDependencies(ROOT); assert.ok(path.isAbsolute(discovered.pythonExe)); assert.ok(path.isAbsolute(discovered.pluginLib)); });
  check('dependencies exist without enabling real channels', () => { assert.ok(fs.existsSync(deps.pythonExe)); assert.ok(fs.existsSync(deps.edgeExe)); assert.ok(fs.existsSync(path.join(deps.pluginLib, 'town-client.js'))); });
  check('public plans contain no account defaults; missing or duplicate private plans fail closed', () => {
    assert.ok(Object.values(ROLE_PLANS).every(p => !Object.hasOwn(p, 'qqUin')));
    expectCode('ROLE_PLANS_REQUIRED', () => prepareRoleRaw({}));
    expectCode('ROLE_PLANS_INVALID', () => resolveRolePlans({ cetus:{qqUin:'100000001'}, vela:{qqUin:'100000001'} }));
    expectCode('ROLE_PLANS_INVALID', () => resolveRolePlans({ cetus:{qqUin:'100000001'} }));
  });
  const live = path.join(tmp, 'live');
  const registryFile = path.join(tmp, 'instances.local.json');
  const c = fixture('cetus', live);
  const original = fs.readFileSync(path.join(c.source, 'config.json'));
  const plan = prepareRole({ role: 'cetus', source: c.source, home: path.join(live, 'cetus'), repoRoot: ROOT, registryFile, apply: false });
  check('dry-run reports only safe metadata and does not mutate source or create homes/registry', () => {
    const text = JSON.stringify(plan);
    assert.equal(plan.dryRun, true); assert.equal(plan.role, 'cetus');
    assert.ok(!text.includes('fixture-key-never-real') && !text.includes('fixture-passphrase-never-real') && !text.includes('fixture-onebot-never-real') && !text.includes('fixture-town-never-real'));
    assert.ok(fs.existsSync(c.source)); assert.ok(!fs.existsSync(path.join(live, 'cetus'))); assert.ok(!fs.existsSync(registryFile));
    assert.deepEqual(fs.readFileSync(path.join(c.source, 'config.json')), original);
    assert.ok(fs.existsSync(path.join(c.source, 'state', 'console-token')));
    assert.ok(plan.sqlite.length >= 1 && plan.sqlite.every((x) => x.integrity === 'ok'));
  });
  const done = prepareRole({ role: 'cetus', source: c.source, home: path.join(live, 'cetus'), repoRoot: ROOT, registryFile, apply: true });
  check('apply promotes complete isolated Cetus home and updates only permitted config paths', () => {
    assert.equal(done.dryRun, false); assert.ok(!fs.existsSync(c.source));
    const home = path.join(live, 'cetus'); const cfg = JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8'));
    assert.equal(cfg.console.host, '127.0.0.1'); assert.equal(cfg.console.port, 3400); assert.equal(cfg.console.trustProxy, false); assert.equal(cfg.console.cookieName, 'sl_sess_cetus'); assert.equal(cfg.console.passphrase, '');
    assert.equal(cfg.tieba.pythonPath, deps.pythonExe); assert.equal(cfg.tieba.browserPath, deps.edgeExe); assert.equal(cfg.town.bridge.pluginLib, deps.pluginLib);
    for (const key of ['model', 'snowluma', 'budget', 'approvals', 'autonomy', 'voice', 'audio']) assert.deepEqual(cfg[key], c.cfg[key]);
    assert.equal(cfg.model.apiKey, 'fixture-key-never-real'); assert.equal(cfg.snowluma.token, 'fixture-onebot-never-real');
    assert.ok(!JSON.stringify(done).includes('fixture-key-never-real') && !JSON.stringify(done).includes('fixture-town-never-real'));
    for (const name of ['console-token', 'panel-token.txt', 'panel-sessions.json', 'panel-login-codes.json', 'remote-allow.json']) assert.ok(!fs.existsSync(path.join(home, 'state', name)));
    assert.ok(fs.existsSync(path.join(home, 'state', 'studio-pair.key')));
    assert.ok(fs.existsSync(path.join(home, 'characters', 'cetus', 'memory', 'memory.db')));
    const instances = JSON.parse(fs.readFileSync(path.join(home, 'instances.json'), 'utf8')).instances;
    assert.equal(instances.length, 2); assert.equal(instances[0].consoleUrl, 'http://127.0.0.1:3400'); assert.equal(instances[1].consoleUrl, 'http://127.0.0.1:3410');
    assert.ok(instances.every((x) => x.dataDir.startsWith(live) && !x.consoleUrl.includes('3401')));
    const reg = readLocalRegistry(registryFile); assert.equal(reg.instances.length, 2); assert.ok(reg.instances.every((x) => x.autostart === false));
    assert.equal(done.sqlite.find((x) => x.file.endsWith('memory.db')).tables.memories, 2);
    assert.equal(done.sqlite.find((x) => x.file.endsWith('memory.db')).integrity, 'ok');
    const targetRoot = path.join(live, 'cetus');
    assert.equal(JSON.parse(fs.readFileSync(path.join(home, 'bili', 'video-index', 'BVfixture', 'manifest.json'), 'utf8')).srtPath, targetRoot + '/bili/subs/BVfixture.srt');
    assert.equal(JSON.parse(fs.readFileSync(path.join(home, 'state', 'stickers.json'), 'utf8')).entries[0].file, targetRoot + '/media/stickers/a.gif');
    assert.equal(JSON.parse(fs.readFileSync(path.join(home, 'qzone', 'seen-pool', '2026-12-18', 'index.json'), 'utf8')).items[0].images[0], targetRoot + '/qzone/seen-pool/2026-12-18/images/a.jpg');
    assert.equal(JSON.parse(fs.readFileSync(path.join(home, 'bili', 'watch-pool', '2026-12-18', 'index.json'), 'utf8')).items[0].coverFile, targetRoot + '/bili/watch-pool/2026-12-18/covers/a.jpg');
    assert.equal(JSON.parse(fs.readFileSync(path.join(home, 'sessions', 'console_chat.json'), 'utf8')).messages[0].text, 'generated file: ' + targetRoot + '/files/example.png');
    assert.equal(JSON.parse(fs.readFileSync(path.join(home, 'state', 'reminder-meta-fixture.json'), 'utf8')).note, c.oldRoot + '/historical-provenance-not-runtime');
    assert.equal(done.prepared.rewrittenRuntimeReferences.length, 5); assert.ok(done.prepared.rewrittenRuntimeReferences.every((x) => x.stringsRewritten === 1));
  });
  check('existing live home is never overwritten', () => { const s2 = fixture('cetus', path.join(tmp, 'again')).source; const before = sha256File(path.join(live, 'cetus', 'config.json')); expectCode('HOME_EXISTS', () => prepareRole({ role: 'cetus', source: s2, home: path.join(live, 'cetus'), registryFile, apply: true })); assert.equal(sha256File(path.join(live, 'cetus', 'config.json')), before); assert.ok(fs.existsSync(s2)); });
  const v = fixture('vela', live);
  const vDone = prepareRole({ role: 'vela', source: v.source, home: path.join(live, 'vela'), repoRoot: ROOT, registryFile, apply: true });
  check('second role gets independent home, its own port/Cookie/UIN and unchanged Cetus', () => {
    const vc = JSON.parse(fs.readFileSync(path.join(live, 'vela', 'config.json'), 'utf8')); const cc = JSON.parse(fs.readFileSync(path.join(live, 'cetus', 'config.json'), 'utf8'));
    assert.equal(vc.console.port, 3410); assert.equal(vc.console.cookieName, 'sl_sess_vela'); assert.equal(vc.selfName, 'Vela');
    assert.equal(vc.model.apiKey, 'fixture-key-never-real'); assert.deepEqual(vc.budget, v.cfg.budget); assert.equal(cc.console.port, 3400); assert.equal(cc.model.model, 'fixture-model'); assert.notEqual(path.resolve(live, 'cetus'), path.resolve(live, 'vela')); assert.ok(vDone.sqlite.length >= 1);
  });
  check('swapped role input is rejected', () => { const s = fixture('vela', path.join(tmp, 'swap')).source; expectCode('ROLE_MISMATCH', () => prepareRole({ role: 'cetus', source: s, home: path.join(tmp, 'swap-live', 'cetus'), registryFile, apply: true })); assert.ok(fs.existsSync(s)); });
  check('unexpected remaining Linux config path is rejected before mutation', () => { const s = fixture('cetus', path.join(tmp, 'badpath'), { extra: { note: '/var/lib/stellar-lite/keep' } }).source; const before = sha256File(path.join(s, 'config.json')); expectCode('LINUX_PATH_REMAINS', () => prepareRole({ role: 'cetus', source: s, home: path.join(tmp, 'bad-live', 'cetus'), registryFile, apply: true })); assert.equal(sha256File(path.join(s, 'config.json')), before); assert.ok(fs.existsSync(path.join(s, 'state', 'console-token'))); });
  check('missing native dependency rejected before any staging write', () => { const s = fixture('cetus', path.join(tmp, 'deps')).source; const before = sha256File(path.join(s, 'config.json')); expectCode('DEPENDENCY_MISSING', () => prepareRole({ role: 'cetus', source: s, home: path.join(tmp, 'deps-live', 'cetus'), registryFile, apply: true, deps: { ...deps, pythonExe: path.join(tmp, 'missing-python.exe') } })); assert.equal(sha256File(path.join(s, 'config.json')), before); });
  check('wrong SnowLuma target UIN is rejected', () => { const s = fixture('cetus', path.join(tmp, 'uin'), { snowluma: { enabled: true, targetUin: '100000004', token: 'fixture-never-real' } }).source; expectCode('SNOWLUMA_ID_MISMATCH', () => prepareRole({ role: 'cetus', source: s, home: path.join(tmp, 'uin-live', 'cetus'), registryFile, apply: true })); });
  check('SQLite corruption is detected and not reported ok', () => { const bad = path.join(tmp, 'bad-db'); fs.mkdirSync(bad); fs.writeFileSync(path.join(bad, 'broken.db'), Buffer.concat([Buffer.from('SQLite format 3\0', 'binary'), Buffer.alloc(300, 1)])); expectCode('SQLITE_CHECK_FAILED', () => auditSqlite(bad)); });
  check('CLI parser defaults to dry-run and rejects unknown flags', () => { const args = parseArgs(['--role', 'cetus', '--source', 'a b', '--home', 'c', '--plans', 'private.json']); assert.equal(args.plans, 'private.json'); assert.equal(args.apply, false); assert.equal(args.source, 'a b'); assert.throws(() => parseArgs(['--force'])); });
  const manifest = treeManifest(path.join(live, 'vela'));
  check('tree manifest reports nonzero files/bytes deterministically', () => { assert.ok(manifest.files >= 4 && manifest.bytes > 0); assert.equal(manifest.entriesSha256.length, 64); assert.deepEqual(manifest, treeManifest(path.join(live, 'vela'))); });
  console.log('LOCAL_MIGRATION_TESTS_PASSED=' + passed);
} finally {
  const resolved = path.resolve(tmp); const expected = path.resolve(os.tmpdir());
  if (!resolved.startsWith(expected + path.sep) || !path.basename(resolved).startsWith('stellar-local-migration-test-')) throw new Error('refusing cleanup outside test temp');
  fs.rmSync(resolved, { recursive: true, force: true });
}
