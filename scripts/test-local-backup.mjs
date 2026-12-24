#!/usr/bin/env node
// Offline synthetic tests for scripts/local-backup.mjs + scripts/local-backup-task.mjs.
// All data, homes, backups, locks, and restore targets live under one OS temp directory.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import {
  LITE_ROOT, ROLES, backupRole, verifyBatch, restoreDrill, retentionReport,
  validateArchiveRelPath, isHardenedSddl, currentUserSid, inspectDirectoryAcl,
  copyStableFile, safeRemoveTree, publicError, loadRegistryHomes, resolveLatestBackupDir, trustedPowerShellEnv,
} from './local-backup.mjs';
import {
  DEFAULT_TASK_PREFIX, DEFAULT_TIMES, buildTaskSpecs, runTaskAction, createWindowsTaskBackend,
} from './local-backup-task.mjs';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stellar-lite-local-backup-test-'));
const formalHomes = Object.fromEntries(['cetus', 'vela'].map(role => [role, path.join(root, 'formal-homes', role)]));
for (const home of Object.values(formalHomes)) fs.mkdirSync(home, { recursive: true });
const registryFixture = path.join(root, 'local-instances.synthetic.json');
fs.writeFileSync(registryFixture, JSON.stringify({ version: 1, instances: [
  { id: 'cetus', name: 'Synthetic Cetus', home: formalHomes.cetus, port: 31001, qqUin: '10000001', autostart: false },
  { id: 'vela', name: 'Synthetic Vela', home: formalHomes.vela, port: 31002, qqUin: '10000002', autostart: false },
] }));
// Use the same host configuration as local-runtime; every subprocess (including WSH) inherits it.
process.env.STELLAR_LITE_REGISTRY = registryFixture;
process.env.STELLAR_LITE_LOCAL_BACKUP_ROOT = path.join(root, 'default-dest');
const script = path.join(LITE_ROOT, 'scripts', 'local-backup.mjs');
const taskScript = path.join(LITE_ROOT, 'scripts', 'local-backup-task.mjs');
const vbsPath = path.join(LITE_ROOT, 'scripts', 'local-backup-hidden.vbs');
let passed = 0;
const failures = [];

function ok(cond, name, extra) {
  if (cond) { passed += 1; console.log('[PASS] ' + name); }
  else { failures.push(name); console.log('[FAIL] ' + name + (extra ? ' -- ' + String(extra) : '')); }
}
function section(title) { console.log('\n## ' + title); }
function sha(buf) { return crypto.createHash('sha256').update(buf).digest('hex'); }
function writeAt(base, rel, data) {
  const p = path.join(base, ...rel.split('/'));
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, data);
  return p;
}
function createDbAt(base, rel, tables, opts = {}) {
  const p = path.join(base, ...rel.split('/'));
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const db = new DatabaseSync(p);
  try {
    if (opts.wal) db.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;');
    for (const [name, count] of Object.entries(tables)) {
      db.exec('CREATE TABLE "' + name + '" (id INTEGER PRIMARY KEY, value TEXT NOT NULL)');
      const ins = db.prepare('INSERT INTO "' + name + '" (value) VALUES (?)');
      for (let i = 0; i < count; i += 1) ins.run('v' + i);
    }
  } finally { db.close(); }
  return p;
}
async function expectReject(fn, name, expectedCode) {
  try {
    await Promise.resolve().then(fn);
    ok(false, name, 'expected ' + expectedCode + ' but succeeded');
  } catch (err) {
    const e = publicError(err);
    ok(e.code === expectedCode, name, 'got ' + e.code + ' :: ' + e.message);
  }
}
function payloadPath(batchDir, rel) { return path.join(batchDir, 'payload', ...rel.split('/')); }
function realManifest(batchDir) { return JSON.parse(fs.readFileSync(path.join(batchDir, 'manifest.json'), 'utf8')); }
function cloneBatch(src, name) {
  const dst = path.join(root, 'clones', name);
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  fs.cpSync(src, dst, { recursive: true });
  return dst;
}
function reseal(dir, mutate, opts = {}) {
  const mp = path.join(dir, 'manifest.json');
  const cp = path.join(dir, 'COMPLETE.json');
  const m = JSON.parse(fs.readFileSync(mp, 'utf8'));
  mutate(m);
  const nb = Buffer.from(JSON.stringify(m, null, 2) + '\n');
  fs.writeFileSync(mp, nb);
  const c = JSON.parse(fs.readFileSync(cp, 'utf8'));
  c.manifestSha256 = sha(nb);
  c.manifestBytes = nb.length;
  if (opts.recomputeCompleteTotals !== false) {
    c.fileCount = m.files.length;
    c.totalBytes = m.files.reduce((n, e) => n + e.size, 0);
    c.sqliteDatabases = m.files.filter((e) => e.method === 'sqlite-backup-api').length;
  }
  fs.writeFileSync(cp, JSON.stringify(c, null, 2) + '\n');
}
function runNode(args, opts = {}) {
  return spawnSync(process.execPath, ['--no-warnings', ...args], {
    encoding: 'utf8', timeout: opts.timeout || 60000, windowsHide: true, maxBuffer: 16 * 1024 * 1024,
    env: opts.env || process.env,
  });
}
function parseOutput(r) {
  try { return JSON.parse(String(r.stdout || '')); } catch { return null; }
}
function withModulePath(env, value) {
  const out = Object.assign({}, env);
  for (const key of Object.keys(out)) if (key.toLowerCase() === 'psmodulepath') delete out[key];
  if (value !== undefined) out.PSModulePath = value;
  return out;
}
function writeAclChildProbeScript() {
  const moduleUrl = pathToFileURL(path.join(LITE_ROOT, 'scripts', 'local-backup.mjs')).href;
  const lines = [
    "import path from 'node:path';",
    "import { spawnSync } from 'node:child_process';",
    "import { trustedPowerShellEnv, inspectDirectoryAcl, backupRole, verifyBatch, restoreDrill } from " + JSON.stringify(moduleUrl) + ";",
    "const [mode, home, hardened, weak, dest, target] = process.argv.slice(2);",
    "const initial = process.env.PSModulePath || '';",
    "const out = { mode, initial, platform: process.platform };",
    "try {",
    "  if (mode === 'probe') {",
    "    const before = process.env.PSModulePath;",
    "    const trusted = trustedPowerShellEnv();",
    "    const ps = 'Get-Command Get-Acl,Get-FileHash -ErrorAction Stop | ForEach-Object Name';",
    "    const command = spawnSync(trusted.exe, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', ps], { env: trusted.env, encoding: 'utf8', windowsHide: true, timeout: 15000 });",
    "    Object.assign(out, { after: process.env.PSModulePath, sameAfter: process.env.PSModulePath === before, status: command.status, cmdOut: command.stdout, cmdErr: String(command.stderr || '').slice(-300), trustedModulePath: trusted.env.PSModulePath, hardened: inspectDirectoryAcl(hardened), weak: inspectDirectoryAcl(weak) });",
    "  } else if (mode === 'chain') {",
    "    const b = await backupRole('cetus', { home, dest });",
    "    const dir = path.join(dest, 'cetus', ...b.batch.split('/'));",
    "    const v = verifyBatch('cetus', dir);",
    "    const r = await restoreDrill('cetus', { backupDir: dir, target });",
    "    Object.assign(out, { backup: { ok: b.ok, acl: b.acl, batch: b.batch }, verify: { ok: v.ok, files: v.files }, restore: { ok: r.ok, acl: r.acl, isolated: r.isolated, cleanup: r.cleanup, checks: r.checks, restored: r.restored }, after: process.env.PSModulePath, sameAfter: process.env.PSModulePath === initial });",
    "  } else throw new Error('unknown mode');",
    "  out.ok = true;",
    "} catch (e) { out.ok = false; out.error = { code: e.code, message: String(e.message).slice(0, 300) }; }",
    "process.stdout.write(JSON.stringify(out));",
  ];
  const p = path.join(root, 'acl-child-probe.mjs');
  fs.writeFileSync(p, lines.join('\n'));
  return p;
}

function completeBatchCount(roleDir) {
  const base = path.join(roleDir, 'batches');
  let n = 0;
  if (!fs.existsSync(base)) return 0;
  for (const d of fs.readdirSync(base, { withFileTypes: true })) {
    if (!d.isDirectory()) continue;
    for (const b of fs.readdirSync(path.join(base, d.name), { withFileTypes: true })) {
      if (b.isDirectory() && fs.existsSync(path.join(base, d.name, b.name, 'COMPLETE.json'))) n += 1;
    }
  }
  return n;
}

// ---------- Synthetic fixtures ----------
const longRel = 'notepad/notes/' + Array.from({ length: 10 }, (_, i) => '很长的中文目录名称_' + i).join('/') + '/超长中文文件名_' + '终稿'.repeat(20) + '.md';
const longText = '这是中文长路径合成附件，仅用于离线验收。\nLine two.\n';
const fakeSecret = 'FAKE_TEST_SECRET_SENTINEL_DO_NOT_PRINT_7f3c';
const credRels = ['config.json', 'bili/credentials.json', 'state/console-token', 'state/panel-token.txt', 'state/studio-pair.key', 'state/tieba/browser-home/Default/Cookies'];

function makeBaseline() {
  const home = path.join(root, 'homes', 'cetus');
  fs.mkdirSync(home, { recursive: true });
  writeAt(home, 'characters/cetus/persona.md', '# Synthetic persona\n只用于离线备份验收，不是真实角色数据。\n');
  writeAt(home, 'notepad/notes/提醒.md', '合成提醒：仅测试。\n');
  writeAt(home, longRel, longText);
  const bin = Buffer.alloc(128 * 1024);
  for (let i = 0; i < bin.length; i += 1) bin[i] = ((i * 31) + 7) % 256;
  writeAt(home, 'attachments/合成图片.bin', bin);
  writeAt(home, 'media/附件.pdf', Buffer.from('%PDF-1.4 fake synthetic attachment for hash test\n'));
  writeAt(home, 'state/autonomy.json', '{"enabled":false,"note":"synthetic"}\n');
  for (const [rel, tables] of [
    ['work/work-ledger.db', { ledger: 4 }],
    ['state/reminders.db', { reminders: 5 }],
    ['state/tieba/tieba.db', { posts: 2 }],
    ['legacy-archive/town/town.db', { town: 3 }],
    ['initiative/initiative.db', { goals: 2 }],
    ['state/voice-jobs.db', { jobs: 1 }],
  ]) createDbAt(home, rel, tables);
  createDbAt(home, 'characters/cetus/memory/memory.db', { memories: 2 });
  const writer = new DatabaseSync(path.join(home, 'characters', 'cetus', 'memory', 'memory.db'));
  writer.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; BEGIN IMMEDIATE;');
  writer.prepare('INSERT INTO memories(value) VALUES (?)').run('uncommitted-row-must-not-leak-into-backup');
  // credentials / login material (all fake values)
  writeAt(home, 'config.json', JSON.stringify({ apiKey: fakeSecret, note: 'fake synthetic config' }));
  writeAt(home, 'bili/credentials.json', JSON.stringify({ cookies: 'SESSDATA=' + fakeSecret }));
  writeAt(home, 'state/console-token', fakeSecret + '-console');
  writeAt(home, 'state/panel-token.txt', fakeSecret + '-panel');
  writeAt(home, 'state/studio-pair.key', fakeSecret + '-studio-key');
  writeAt(home, 'state/tieba/browser-home/Default/Cookies', 'synthetic-browser-cookie-sentinel');
  // transient state that must never enter a snapshot
  for (const [rel, data] of [
    ['state/watchdog.pid', '12345\n'], ['state/backup-worker.lock', 'locked\n'],
    ['state/panel-sessions.json', '{"session":"' + fakeSecret + '"}\n'],
    ['state/panel-login-codes.json', '{"code":"' + fakeSecret + '"}\n'],
    ['state/panel-auth-guard.json', '{"bucket":"transient"}\n'],
    ['state/scratch.tmp', 'temporary\n'], ['state/stop.flag', 'flag\n'],
    ['state/reminders.db-wal', 'fake sidecar should be classified transient\n'], ['state/reminders.db-shm', 'fake shm\n'],
  ]) writeAt(home, rel, data);
  // excluded cache/logs/backup-self
  writeAt(home, 'logs/app.log', 'log line\n');
  writeAt(home, 'characters/cetus/memory/memory-trash/deleted.jsonl', '{"deleted":true}\n');
  writeAt(home, 'backups/edits/old.bak', 'old in-home backup\n');
  // included cache-class files
  writeAt(home, 'bili/video-index/index.json', '{"synthetic":true}\n');
  writeAt(home, 'qzone/seen-pool/seen.json', '{"seen":[]}\n');
  writeAt(home, 'state/spill/long.txt', 'spilled text\n');
  return { home, writer, bin };
}

function makeTinyHome(name) {
  const home = path.join(root, 'tiny', name);
  fs.mkdirSync(home, { recursive: true });
  writeAt(home, 'notepad/notes/提醒.md', '合成提醒：仅测试。\n');
  writeAt(home, 'attachments/附件.bin', Buffer.from('tiny-binary-attachment-\u0000-\u0001-\u0002'));
  writeAt(home, 'media/readme.txt', 'tiny media readable\n');
  writeAt(home, 'state/autonomy.json', '{"synthetic":true}\n');
  writeAt(home, 'state/panel-sessions.json', '{"session":"transient"}\n');
  createDbAt(home, 'characters/cetus/memory/memory.db', { memories: 1 });
  createDbAt(home, 'state/reminders.db', { reminders: 3 });
  return home;
}

let baseline = null;
let baselineDest = null;
let baselineReport = null;
let baselineDir = null;
let baselineManifest = null;

async function main() {
  section('Environment / path safety');
  // Protect both designated formal homes without ever opening a machine's real registry.
  const configured = loadRegistryHomes();
  ok(configured.cetus === formalHomes.cetus && configured.vela === formalHomes.vela, 'configured synthetic registry supplies both formal role homes');
  const missingRegistry = path.join(root, 'missing-registry.json');
  process.env.STELLAR_LITE_REGISTRY = missingRegistry;
  try {
    await expectReject(() => loadRegistryHomes(), 'missing explicit registry fails closed without default fallback', 'ROLE_REGISTRY_UNAVAILABLE');
  } finally { process.env.STELLAR_LITE_REGISTRY = registryFixture; }
  console.log('synthetic temp root: ' + root);
  const aclRoot = inspectDirectoryAcl(root);
  ok(aclRoot.ok === true, 'temp root inherits restricted ACL (strict backup path can run)', aclRoot.reason);
  {
    const inheritedCmd = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', "Get-Command Get-Acl,Get-FileHash -ErrorAction Stop | ForEach-Object Name"], { env: process.env, encoding: 'utf8', windowsHide: true, timeout: 15000 });
    const inheritedResolved = inheritedCmd.status === 0 && /Get-Acl/.test(inheritedCmd.stdout) && /Get-FileHash/.test(inheritedCmd.stdout);
    const inheritedErrLine = String(inheritedCmd.stderr || '').split(/\r?\n/).map((x) => x.trim()).find(Boolean) || '';
    console.log('[DIAGNOSTIC] inherited raw PowerShell module resolution: ' + (inheritedResolved ? 'available' : 'unavailable') + '; host-only diagnostic, not a pass/fail gate' + (inheritedErrLine ? '; first stderr line: ' + inheritedErrLine.slice(0, 180) : ''));
    const trusted = trustedPowerShellEnv(process.env);
    ok(/WindowsPowerShell/i.test(trusted.exe) && trusted.env.PSModulePath.toLowerCase() === path.join(trusted.psHome, 'Modules').toLowerCase(), 'trusted PowerShell child environment contains only the system installation module directory');
    const beforeModulePath = process.env.PSModulePath;
    const pollutedPath = path.join(root, 'bad modules; hostile-only inherit');
    const polluted = withModulePath(process.env, pollutedPath);
    const aclChild = writeAclChildProbeScript();
    const weakProbeDir = path.join(root, 'acl-child-weak');
    fs.mkdirSync(weakProbeDir, { recursive: true });
    const weakGrant = spawnSync('icacls.exe', [weakProbeDir, '/grant', '*S-1-5-32-545:(OI)(CI)RX'], { encoding: 'utf8', windowsHide: true });
    ok(weakGrant.status === 0, 'icacls synthesizes weak temp ACL for real-child refusal probe');
    const probeEnv = [
      ['normal inherited environment', withModulePath(process.env, process.env.PSModulePath), process.env.PSModulePath],
      ['nonexistent temp PSModulePath', polluted, pollutedPath],
    ];
    for (const [label, childEnv, expected] of probeEnv) {
      const child = runNode([aclChild, 'probe', '', root, weakProbeDir, '', ''], { env: childEnv, timeout: 60000 });
      const childObj = parseOutput(child);
      const detail = childObj && !childObj.ok ? JSON.stringify(childObj.error) : (child.stderr || '').slice(-250);
      ok(child.status === 0 && childObj && childObj.ok === true && childObj.initial === expected, 'independent Node child (' + label + ') runs trusted ACL probe with exact inherited PSModulePath', detail);
      ok(childObj && childObj.status === 0 && /Get-Acl/.test(childObj.cmdOut || '') && /Get-FileHash/.test(childObj.cmdOut || ''), 'trusted PowerShell resolves system cmdlets inside independent Node child (' + label + ')', childObj && childObj.cmdErr);
      ok(childObj && childObj.hardened && childObj.hardened.ok === true && childObj.weak && childObj.weak.ok === false && childObj.weak.reason === 'broad_allow_ace', 'real trustedPowerShellEnv/inspectDirectoryAcl accepts hardened and rejects weak synthetic dir (' + label + ')', childObj ? JSON.stringify({ hardened: childObj.hardened, weak: childObj.weak }) : '');
      ok(childObj && childObj.sameAfter === true && childObj.after === childObj.initial && process.env.PSModulePath === beforeModulePath, 'independent Node child leaves its inherited PSModulePath and parent environment unchanged (' + label + ')');
    }
    const chainHome = makeTinyHome('acl-child-chain-home');
    const chainDest = path.join(root, 'acl-child-chain-dest');
    const chainTarget = path.join(root, 'acl-child-chain-restored');
    const chainChild = runNode([aclChild, 'chain', chainHome, '', '', chainDest, chainTarget], { env: polluted, timeout: 120000 });
    const chainObj = parseOutput(chainChild);
    const chainDetail = chainObj && !chainObj.ok ? JSON.stringify(chainObj.error) : (chainChild.stderr || '').slice(-300);
    ok(chainChild.status === 0 && chainObj && chainObj.ok === true && chainObj.backup && chainObj.backup.ok === true && chainObj.backup.acl === 'restricted', 'independent Node child under bad inherited PSModulePath runs strict backup without allowUnhardened', chainDetail);
    ok(chainObj && chainObj.verify && chainObj.verify.ok === true && chainObj.verify.files > 0, 'same bad-env child verifies completed backup hashes and manifest', chainDetail);
    ok(chainObj && chainObj.restore && chainObj.restore.ok === true && chainObj.restore.acl === 'restricted' && chainObj.restore.isolated === true && chainObj.restore.cleanup === 'kept' && chainObj.restore.checks && chainObj.restore.checks.hashes === 'sha256-verified-after-copy' && chainObj.restore.checks.rowCounts === true && chainObj.restore.checks.manifestAndComplete === true, 'same bad-env child runs strict restore-drill without allowUnhardened and verifies hashes/row counts', chainDetail);
    ok(chainObj && chainObj.restore && chainObj.restore.restored && chainObj.restore.restored.files === chainObj.verify.files && chainObj.restore.restored.sqliteIntegrity === 'ok' && chainObj.sameAfter === true && chainObj.after === pollutedPath, 'restore result matches verified manifest, SQLite integrity ok, child inherited env unchanged');
    ok(fs.existsSync(path.join(chainTarget, 'notepad', 'notes', '提醒.md')), 'real child restore drill extracted synthetic file into isolated temp target');
    const rescued = inspectDirectoryAcl(root, { env: polluted });
    ok(rescued.ok === true && process.env.PSModulePath === beforeModulePath, 'in-process ACL helper sanitizes child environment and never mutates parent module path');
    const fakeSpawn = (errorOrResult) => () => errorOrResult;
    const moduleFailure = inspectDirectoryAcl(root, { spawn: fakeSpawn({ status: 1, stderr: "Get-Acl : The term 'Get-Acl' is not recognized as the name of a cmdlet" }) });
    ok(moduleFailure.ok === false && moduleFailure.reason === 'acl_query_module_failed', 'module load/command resolution failure is classified separately');
    const timeoutFailure = inspectDirectoryAcl(root, { spawn: fakeSpawn({ status: null, error: Object.assign(new Error('spawnSync ETIMEDOUT'), { code: 'ETIMEDOUT' }) }) });
    ok(timeoutFailure.ok === false && timeoutFailure.reason === 'acl_query_timeout', 'ACL command timeout is classified separately');
    const unreadable = inspectDirectoryAcl(root, { spawn: fakeSpawn({ status: 1, stderr: 'Get-Acl : Cannot find path because it does not exist.' }) });
    ok(unreadable.ok === false && unreadable.reason === 'acl_path_unreadable', 'unreadable/missing path is classified separately');
    const missingHost = inspectDirectoryAcl(root, { spawn: fakeSpawn({ status: null, error: Object.assign(new Error('ENOENT'), { code: 'ENOENT' }) }) });
    ok(missingHost.ok === false && missingHost.reason === 'acl_query_unavailable', 'unavailable PowerShell host is classified separately');
    const failureDest = path.join(root, 'acl-query-failure-dest'); fs.mkdirSync(failureDest, { recursive: true });
    const failureHome = makeTinyHome('acl-query-failure-home');
    const denyInspect = () => ({ ok: false, reason: 'acl_query_module_failed' });
    await expectReject(() => backupRole('cetus', { home: failureHome, dest: failureDest, inspectAcl: denyInspect }), 'backup fails closed when ACL cmdlet query fails even on otherwise restricted temp dir', 'DEST_ACL_NOT_HARDENED');
    ok(!fs.existsSync(path.join(failureDest, 'cetus')), 'ACL query failure prevented any backup write or role directory creation');
    const drillFailureDest = path.join(root, 'acl-query-drill-dest');
    const genuine = await backupRole('cetus', { home: failureHome, dest: drillFailureDest });
    ok(genuine.ok === true && genuine.acl === 'restricted', 'real strict ACL backup used as source for restore failure test');
    const deniedTarget = path.join(root, 'acl-query-denied-target');
    await expectReject(() => restoreDrill('cetus', { backupDir: path.join(drillFailureDest, 'cetus', ...genuine.batch.split('/')), target: deniedTarget, keep: false, inspectAcl: denyInspect }), 'restore drill fails closed when target ACL cmdlet query fails', 'DRILL_TARGET_ACL_NOT_HARDENED');
    ok(!fs.existsSync(deniedTarget), 'restore ACL query failure left no extracted files or target');
  }
  ok(ROLES.join(',') === 'cetus,vela', 'known roles are cetus and vela');
  ok(!longRel.includes('\\') && longRel.length > 100, 'synthetic long Unicode path constructed');
  ok(validateArchiveRelPath(longRel, 'cetus') === longRel, 'valid long Chinese path accepted');
  for (const bad of ['../escape.txt', 'a/../b.txt', '/absolute.txt', 'C:/Windows/x.txt', 'a//b.txt', 'a/./b.txt', 'CON', 'dir/file.txt.', 'a/b:c.txt', 'a\\b.txt', 'a/b\u0000c']) {
    await expectReject(() => validateArchiveRelPath(bad, 'cetus'), 'unsafe archive path rejected: ' + JSON.stringify(bad), 'UNSAFE_ARCHIVE_PATH');
  }
  await expectReject(() => validateArchiveRelPath('characters/vela/persona.md', 'cetus'), 'cross-role archive path rejected', 'CROSS_ROLE_PATH');
  ok(validateArchiveRelPath('characters/cetus/persona.md', 'cetus') === 'characters/cetus/persona.md', 'own-role character path accepted');
  ok(validateArchiveRelPath('characters/deepseek/legacy.md', 'cetus') === 'characters/deepseek/legacy.md', 'legacy deepseek path under cetus accepted');
  await expectReject(() => validateArchiveRelPath('characters/vela/x.md', 'cetus'), 'role prefix guard rejects other role', 'CROSS_ROLE_PATH');
  const sid = currentUserSid();
  ok(/^S-1-5-/.test(sid), 'current user SID format valid (value not printed)');
  ok(isHardenedSddl('O:' + sid + 'G:' + sid + 'D:PAI(A;;FA;;;' + sid + ')(A;;FA;;;SY)(A;;FA;;;BA)', sid).ok === true, 'ACL parser accepts owner + restricted allow ACEs');
  ok(isHardenedSddl('O:' + sid + 'G:' + sid + 'D:AI(A;ID;FA;;;' + sid + ')(A;ID;FA;;;SY)(A;ID;FA;;;BA)(A;;FR;;;AU)', sid).ok === false, 'ACL parser rejects broad Everyone allow ACE');
  ok(isHardenedSddl('O:' + sid + 'G:' + sid + 'D:AI(A;ID;FA;;;WD)', sid).ok === false, 'ACL parser rejects broad World/Users allow ACE');
  ok(isHardenedSddl('O:' + sid + 'G:' + sid + 'D:AI(A;ID;FA;;;' + sid + ')(A;ID;FA;;;BU)', sid).ok === false, 'ACL parser rejects Builtin Users allow ACE');
  ok(isHardenedSddl('O:BG' + 'G:' + sid + 'D:AI(A;ID;FA;;;' + sid + ')', sid).ok === false, 'ACL parser rejects untrusted owner');
  ok(isHardenedSddl('O:' + sid + 'G:' + sid + 'D:NO_ACCESS_CONTROL', sid).ok === false, 'ACL parser fails closed on missing DACL');

  section('Baseline backup (strict ACL path, online WAL writer active)');
  const made = makeBaseline();
  baseline = { home: made.home, bin: made.bin, writer: made.writer };
  baselineDest = path.join(root, 'baseline-dest');
  baselineReport = await backupRole('cetus', { home: baseline.home, dest: baselineDest, now: Date.parse('2026-12-18T20:00:00+08:00') });
  ok(baselineReport.ok === true && baselineReport.role === 'cetus', 'baseline backup succeeds');
  ok(baselineReport.acl === 'restricted', 'baseline backup exercised strict ACL gate', baselineReport.acl);
  ok(baselineReport.latestUpdated === true && baselineReport.exclusions > 0 && baselineReport.files > 10, 'baseline report includes file/exclusion counts and latest update');
  baselineDir = resolveLatestBackupDir(baselineDest, 'cetus').dir;
  baselineManifest = realManifest(baselineDir);
  console.log('baseline: files=' + baselineReport.files + ' bytes=' + baselineReport.bytes + ' sqlite=' + baselineReport.sqliteDatabases + ' exclusions=' + baselineReport.exclusions + ' batch=' + baselineReport.batch);
  ok(baselineDir.includes(path.join('batches', '2026-12-18')) && fs.existsSync(path.join(baselineDir, 'COMPLETE.json')), 'batch lives under role/date directory with COMPLETE marker');
  ok(fs.existsSync(path.join(baselineDest, 'cetus', 'latest.json')) && !fs.existsSync(path.join(baselineDir, '.partial')), 'latest pointer exists and no partial marker');
  ok(!fs.existsSync(path.join(baselineDir, 'payload', 'state', 'watchdog.pid')), 'PID file not in payload');
  ok(!fs.existsSync(path.join(baselineDir, 'payload', 'state', 'panel-sessions.json')), 'console session file not in payload');
  ok(!fs.existsSync(path.join(baselineDir, 'payload', 'logs')) && !fs.existsSync(path.join(baselineDir, 'payload', 'backups')) && !fs.existsSync(path.join(baselineDir, 'payload', 'characters', 'cetus', 'memory', 'memory-trash')), 'logs, backup-self and memory-trash not copied');
  ok(!fs.existsSync(path.join(baselineDir, 'payload', 'state', 'reminders.db-wal')) && !fs.existsSync(path.join(baselineDir, 'payload', 'state', 'reminders.db-shm')), 'WAL/SHM sidecars not copied as loose files');
  ok(baselineManifest.format === 'stellar-local-backup' && baselineManifest.manifestVersion === 1 && baselineManifest.role === 'cetus', 'manifest header/version/role recorded');
  ok(/^[a-f0-9]{64}$/.test(baselineManifest.files.find((e) => e.path === 'notepad/notes/提醒.md').sha256), 'manifest has SHA-256 for regular files');
  const longEntry = baselineManifest.files.find((e) => e.path === longRel);
  ok(!!longEntry && longEntry.method === 'file-stable-read' && longEntry.size === Buffer.byteLength(longText), 'long Chinese path + filename recorded and preserved');
  ok(fs.readFileSync(payloadPath(baselineDir, longRel), 'utf8') === longText, 'long Chinese path payload readable and identical');
  ok(sha(fs.readFileSync(payloadPath(baselineDir, 'attachments/合成图片.bin'))) === sha(made.bin), 'binary attachment bytes identical in payload');
  const memEntry = baselineManifest.files.find((e) => e.path === 'characters/cetus/memory/memory.db');
  ok(memEntry && memEntry.method === 'sqlite-backup-api' && memEntry.sqlite && memEntry.sqlite.integrity === 'ok', 'SQLite DB recorded with online backup API + integrity ok');
  ok(memEntry.sqlite.tables.memories === 2, 'WAL online snapshot contains committed rows and excludes uncommitted writer row', JSON.stringify(memEntry.sqlite.tables));
  const workEntry = baselineManifest.files.find((e) => e.path === 'work/work-ledger.db');
  ok(workEntry && workEntry.sqlite.tables.ledger === 4, 'key table row count recorded (work-ledger ledger=4)');
  ok(baselineManifest.files.filter((e) => e.method === 'sqlite-backup-api').length === 7, 'all 7 synthetic SQLite databases use backup API');
  ok(baselineManifest.files.filter((e) => e.path.endsWith('.db')).every((e) => e.method === 'sqlite-backup-api'), 'every .db file has sqlite-backup-api method');
  for (const rel of credRels) {
    const e = baselineManifest.files.find((x) => x.path === rel);
    ok(!!e && e.class === 'credential', 'credential/login file included by default with credential class: ' + rel);
  }
  ok(baselineManifest.totals.byClass.credential.files === credRels.length, 'manifest byClass.credential count correct');
  ok(baselineManifest.files.find((e) => e.path === 'bili/video-index/index.json').class === 'cache' && baselineManifest.files.find((e) => e.path === 'qzone/seen-pool/seen.json').class === 'cache', 'cache-class files included with cache class');
  ok(baselineManifest.files.find((e) => e.path === 'notepad/notes/提醒.md').class === 'nonrenewable', 'ordinary notes classified nonrenewable');
  const excl = (p) => baselineManifest.exclusions.find((x) => x.path === p);
  ok(excl('state/watchdog.pid') && excl('state/watchdog.pid').category === 'transient', 'PID exclusion classified transient');
  ok(excl('state/panel-sessions.json') && excl('state/panel-sessions.json').category === 'transient' && excl('state/panel-login-codes.json') && excl('state/panel-auth-guard.json'), 'console session/login-code transient files excluded');
  ok(excl('state/reminders.db-wal') && excl('state/reminders.db-shm') && excl('state/backup-worker.lock') && excl('state/scratch.tmp') && excl('state/stop.flag'), 'lock/WAL/temp/flag transient files excluded');
  ok(excl('logs') && excl('logs').category === 'cache' && excl('characters/cetus/memory/memory-trash') && excl('backups') && excl('backups').category === 'backup', 'logs/trash/backup-self exclusions classified');
  ok(baselineManifest.totals.files === baselineManifest.files.length && baselineManifest.totals.bytes === baselineManifest.files.reduce((n, e) => n + e.size, 0), 'manifest totals match file entries');
  const baseText = JSON.stringify(baselineReport) + JSON.stringify(baselineManifest);
  ok(!baseText.includes(fakeSecret) && !baseText.includes(root), 'report and manifest contain no fake secret values or absolute temp paths');
  ok(baselineManifest.policy.credentialsIncluded === true && baselineManifest.policy.backupSelfExcluded === true, 'manifest credential/backup-self policy recorded');
  // release writer only after baseline assertions
  baseline.writer.exec('COMMIT');
  baseline.writer.close();
  baseline.writer = null;

  section('Verify baseline / manifest checks');
  const v = verifyBatch('cetus', baselineDir);
  ok(v.ok === true && v.files === baselineManifest.files.length && v.sqliteDatabases === 7 && v.credentialClassFiles === credRels.length, 'verifyBatch validates baseline manifest + files + SQLite');
  ok(v.sqlite.every((x) => x.integrity === 'ok') && v.sqlite.length === 7, 'verify reports per-database integrity ok');
  ok(v.sqlite.find((x) => x.path === 'work/work-ledger.db').tables.ledger === 4 && v.sqlite.find((x) => x.path === 'characters/cetus/memory/memory.db').tables.memories === 2, 'verify reconfirms key table row counts');
  await expectReject(() => verifyBatch('vela', baselineDir), 'verify rejects batch for other role', 'ARCHIVE_ROLE_MISMATCH');

  section('Verify fails closed on corrupt/tampered archives');
  {
    const d = cloneBatch(baselineDir, 'missing-complete');
    fs.unlinkSync(path.join(d, 'COMPLETE.json'));
    await expectReject(() => verifyBatch('cetus', d), 'missing COMPLETE marker is incomplete batch', 'INCOMPLETE_BATCH');
  }
  {
    const d = cloneBatch(baselineDir, 'missing-manifest');
    fs.unlinkSync(path.join(d, 'manifest.json'));
    await expectReject(() => verifyBatch('cetus', d), 'missing manifest rejected', 'ARCHIVE_MISSING_MANIFEST');
  }
  {
    const d = cloneBatch(baselineDir, 'tamper-hash');
    const p = payloadPath(d, 'notepad/notes/提醒.md');
    const buf = fs.readFileSync(p); buf[0] ^= 0xff; fs.writeFileSync(p, buf);
    await expectReject(() => verifyBatch('cetus', d), 'same-size payload tamper rejected by SHA-256', 'ARCHIVE_HASH_MISMATCH');
  }
  {
    const d = cloneBatch(baselineDir, 'truncate-file');
    fs.appendFileSync(payloadPath(d, 'attachments/合成图片.bin'), Buffer.from('extra'));
    await expectReject(() => verifyBatch('cetus', d), 'payload size change rejected', 'ARCHIVE_SIZE_MISMATCH');
  }
  {
    const d = cloneBatch(baselineDir, 'missing-file');
    fs.unlinkSync(payloadPath(d, 'media/附件.pdf'));
    await expectReject(() => verifyBatch('cetus', d), 'missing payload file rejected', 'ARCHIVE_MISSING_FILE');
  }
  {
    const d = cloneBatch(baselineDir, 'extra-file');
    writeAt(path.join(d, 'payload'), 'unexpected.txt', 'not in manifest');
    await expectReject(() => verifyBatch('cetus', d), 'extra payload file rejected', 'ARCHIVE_EXTRA_FILE');
  }
  {
    const d = cloneBatch(baselineDir, 'extra-top');
    writeAt(d, 'notes.txt', 'unexpected top-level');
    await expectReject(() => verifyBatch('cetus', d), 'unexpected top-level archive entry rejected', 'ARCHIVE_EXTRA_ENTRY');
  }
  {
    const d = cloneBatch(baselineDir, 'path-traversal');
    reseal(d, (m) => { m.files[0].path = '../escape.txt'; });
    await expectReject(() => verifyBatch('cetus', d), 'manifest traversal path rejected', 'UNSAFE_ARCHIVE_PATH');
  }
  {
    const d = cloneBatch(baselineDir, 'cross-role');
    reseal(d, (m) => { m.files[0].path = 'characters/vela/persona.md'; });
    await expectReject(() => verifyBatch('cetus', d), 'manifest cross-role path rejected', 'CROSS_ROLE_PATH');
  }
  {
    const d = cloneBatch(baselineDir, 'role-mismatch');
    reseal(d, (m) => { m.role = 'vela'; });
    await expectReject(() => verifyBatch('cetus', d), 'manifest role mismatch rejected', 'ARCHIVE_ROLE_MISMATCH');
  }
  {
    const d = cloneBatch(baselineDir, 'duplicate-case');
    reseal(d, (m) => { m.files[1].path = m.files[0].path.toUpperCase(); });
    await expectReject(() => verifyBatch('cetus', d), 'case-insensitive duplicate manifest path rejected', 'DUPLICATE_ARCHIVE_PATH');
  }
  {
    const d = cloneBatch(baselineDir, 'bad-complete');
    const cp = path.join(d, 'COMPLETE.json');
    const c = JSON.parse(fs.readFileSync(cp, 'utf8')); c.totalBytes += 1; fs.writeFileSync(cp, JSON.stringify(c, null, 2) + '\n');
    await expectReject(() => verifyBatch('cetus', d), 'completion summary mismatch rejected', 'COMPLETE_MISMATCH');
  }
  {
    const d = cloneBatch(baselineDir, 'totals-mismatch');
    reseal(d, (m) => { m.totals.bytes += 1; }, { recomputeCompleteTotals: false });
    await expectReject(() => verifyBatch('cetus', d), 'manifest totals mismatch rejected', 'MANIFEST_TOTALS_MISMATCH');
  }
  {
    const d = cloneBatch(baselineDir, 'corrupt-sqlite');
    reseal(d, (m) => {
      const e = m.files.find((x) => x.path === 'work/work-ledger.db');
      const pp = payloadPath(d, e.path);
      fs.truncateSync(pp, 100);
      e.size = 100; e.sha256 = sha(fs.readFileSync(pp));
      m.totals.bytes = m.files.reduce((n, x) => n + x.size, 0);
    });
    await expectReject(() => verifyBatch('cetus', d), 'corrupt archived SQLite database rejected (hash resealed)', 'SQLITE_INTEGRITY_FAILED');
  }
  {
    const d = cloneBatch(baselineDir, 'table-mismatch');
    reseal(d, (m) => { const e = m.files.find((x) => x.path === 'work/work-ledger.db'); e.sqlite.tables.ledger += 1; });
    await expectReject(() => verifyBatch('cetus', d), 'SQLite manifest row-count mismatch rejected', 'SQLITE_TABLE_MISMATCH');
  }
  {
    const d = cloneBatch(baselineDir, 'junction-link');
    const outside = path.join(root, 'outside-junction-target');
    fs.mkdirSync(outside, { recursive: true });
    writeAt(outside, 'outside.txt', 'must never be read or followed');
    fs.symlinkSync(outside, path.join(d, 'payload', 'linked-dir'), 'junction');
    await expectReject(() => verifyBatch('cetus', d), 'junction/reparse point inside payload rejected', 'ARCHIVE_LINK');
    ok(fs.existsSync(path.join(outside, 'outside.txt')), 'rejecting archive junction did not alter outside target');
    ok(safeRemoveTree(d) && fs.existsSync(path.join(outside, 'outside.txt')), 'safe cleanup removes archive junction link without following it');
  }

  section('Restore drill: isolated, verified, cleanup');
  {
    const target = path.join(root, 'restore-kept-cetus');
    const rr = restoreDrill('cetus', { backupDir: baselineDir, target, keep: true });
    ok(rr.ok === true && rr.cleanup === 'kept' && rr.target === target && rr.isolated === true, 'isolated restore drill keeps explicit target');
    ok(rr.checks.manifestAndComplete && rr.checks.hashes === 'sha256-verified-after-copy' && rr.checks.rowCounts && rr.restored.files === baselineManifest.files.length, 'restore checks hashes, row counts, manifest');
    ok(fs.readFileSync(path.join(target, ...longRel.split('/')), 'utf8') === longText, 'restored long Chinese path readable');
    ok(sha(fs.readFileSync(path.join(target, 'attachments', '合成图片.bin'))) === sha(baseline.bin), 'restored binary attachment bytes identical');
    ok(!fs.existsSync(path.join(target, 'logs')) && !fs.existsSync(path.join(target, 'state', 'panel-sessions.json')), 'restore drill omits excluded cache/transient paths');
    ok(safeRemoveTree(target) && !fs.existsSync(target), 'restore-drill test cleanup removes isolated target');
  }
  {
    const rr = restoreDrill('cetus', { backupDir: baselineDir, keep: false });
    ok(rr.ok === true && rr.cleanup === 'deleted' && rr.target === undefined && rr.restored.sqliteIntegrity === 'ok', 'restore drill default temp target auto-cleans after verification');
  }
  {
    const nonempty = path.join(root, 'restore-nonempty');
    writeAt(nonempty, 'existing.txt', 'keep me');
    await expectReject(() => restoreDrill('cetus', { backupDir: baselineDir, target: nonempty, keep: true }), 'restore drill refuses non-empty target', 'DRILL_TARGET_NOT_EMPTY');
    ok(fs.readFileSync(path.join(nonempty, 'existing.txt'), 'utf8') === 'keep me', 'non-empty target left untouched');
  }
  {
    const registry = loadRegistryHomes();
    const forbidden = path.join(registry.cetus, '__e_local_backup_forbidden_drill__');
    await expectReject(() => restoreDrill('cetus', { backupDir: baselineDir, target: forbidden, allowUnhardened: true }), 'restore drill refuses target inside formal role home', 'DRILL_TARGET_FORBIDDEN');
    ok(!fs.existsSync(forbidden), 'forbidden formal-home target was never created');
  }
  {
    const target = path.join(root, 'restore-crossrole-target');
    await expectReject(() => restoreDrill('vela', { backupDir: baselineDir, target, keep: true }), 'restore drill rejects cross-role batch before creating target', 'ARCHIVE_ROLE_MISMATCH');
    ok(!fs.existsSync(target), 'cross-role rejected restore target was not created');
  }

  section('Exclude credentials policy');
  {
    const dest = path.join(root, 'no-creds-dest');
    const r = await backupRole('cetus', { home: baseline.home, dest, now: Date.parse('2026-12-18T20:05:00+08:00'), allowUnhardened: true, excludeCredentials: true });
    const dir = resolveLatestBackupDir(dest, 'cetus').dir;
    const m = realManifest(dir);
    ok(r.ok === true && m.policy.credentialsIncluded === false && !m.files.some((e) => e.class === 'credential'), 'excludeCredentials omits all credential-class files');
    ok(!fs.existsSync(path.join(dir, 'payload', 'config.json')) && !fs.existsSync(path.join(dir, 'payload', 'bili', 'credentials.json')) && !fs.existsSync(path.join(dir, 'payload', 'state', 'tieba', 'browser-home')), 'excluded credential files absent from payload');
    const ex = m.exclusions.find((x) => x.path === 'config.json');
    ok(ex && ex.category === 'credential' && m.exclusions.some((x) => x.path === 'state/tieba/browser-home' && x.category === 'credential'), 'credential exclusions recorded with category');
    ok(verifyBatch('cetus', dir).ok === true, 'credential-excluded backup verifies cleanly');
    ok(r.credentialPolicy.credentialsIncluded === false && r.reloginNotice && Array.isArray(r.reloginNotice.mayRequireRelogin), 'backup report declares credential policy and relogin limitation notice');
  }

  {
    const home = makeTinyHome('weak-acl-cetus');
    const dest = path.join(root, 'weak-acl-dest');
    fs.mkdirSync(dest, { recursive: true });
    const grant = spawnSync('icacls.exe', [dest, '/grant', '*S-1-5-32-545:(OI)(CI)RX'], { encoding: 'utf8', windowsHide: true });
    ok(grant.status === 0, 'icacls grant used to synthesize a deliberately weak temp ACL');
    const weakAcl = inspectDirectoryAcl(dest);
    ok(weakAcl.ok === false && weakAcl.reason === 'broad_allow_ace', 'real weak destination ACL is classified unsafe', weakAcl.reason);
    await expectReject(() => backupRole('cetus', { home, dest }), 'backup fails closed on weak destination ACL', 'DEST_ACL_NOT_HARDENED');
    ok(!fs.existsSync(path.join(dest, 'cetus')), 'weak-ACL destination received no role directory before rejection');
    const allowed = await backupRole('cetus', { home, dest, allowUnhardened: true });
    ok(allowed.ok === true && allowed.acl === 'synthetic-unhardened', 'explicit synthetic bypass works only on synthetic weak-ACL temp destination');
  }

  section('Backup failure paths (visible errors, failed batch never latest)');
  {
    const home = makeTinyHome('space-cetus');
    const dest = path.join(root, 'space-dest');
    await expectReject(() => backupRole('cetus', { home, dest, allowUnhardened: true, reserveBytes: 1e15 }), 'short disk preflight fails', 'INSUFFICIENT_SPACE');
    ok(!fs.existsSync(path.join(dest, 'cetus', 'latest.json')) && completeBatchCount(path.join(dest, 'cetus')) === 0, 'preflight failure leaves no latest pointer/batch');
  }
  {
    const home = makeTinyHome('inside-dest-cetus');
    await expectReject(() => backupRole('cetus', { home, dest: path.join(home, 'backup-out'), allowUnhardened: true }), 'destination inside synthetic source home rejected by boundary', 'DEST_BOUNDARY_VIOLATION');
    ok(!fs.existsSync(path.join(home, 'backup-out')), 'boundary-rejected dest was not created');
  }
  {
    const registry = loadRegistryHomes();
    const dest = path.join(root, 'formal-guard-dest');
    await expectReject(() => backupRole('cetus', { home: registry.cetus, dest, allowUnhardened: true }), 'allowUnhardened refused for formal registered home', 'SYNTHETIC_GUARD');
    ok(!fs.existsSync(dest), 'formal guard ran before any destination creation');
  }
  {
    const home = makeTinyHome('enospc-cetus');
    const dest = path.join(root, 'enospc-dest');
    const first = await backupRole('cetus', { home, dest, allowUnhardened: true, fileRetryDelayMs: 0 });
    const latestBefore = fs.readFileSync(path.join(dest, 'cetus', 'latest.json'), 'utf8');
    let seenFailed = null;
    await expectReject(() => backupRole('cetus', {
      home, dest, allowUnhardened: true, fileRetryDelayMs: 0,
      hooks: { beforeFileCopy: (rel) => { if (rel === 'notepad/notes/提醒.md') throw Object.assign(new Error('simulated disk full'), { code: 'ENOSPC' }); } },
    }), 'ENOSPC during copy mapped to explicit backup error', 'INSUFFICIENT_SPACE_DURING_BACKUP');
    try {
      await backupRole('cetus', { home, dest, allowUnhardened: true, fileRetryDelayMs: 0, hooks: { beforeFileCopy: (rel) => { if (rel === 'notepad/notes/提醒.md') throw Object.assign(new Error('simulated disk full'), { code: 'ENOSPC' }); } } });
    } catch (err) { seenFailed = publicError(err); ok(!!err.failedBatch && err.failedBatch.startsWith('failed/'), 'failed batch moved under failed/ and returned in error', err.failedBatch); }
    ok(seenFailed && seenFailed.code === 'INSUFFICIENT_SPACE_DURING_BACKUP', 'mid-copy failure error visible');
    ok(fs.readFileSync(path.join(dest, 'cetus', 'latest.json'), 'utf8') === latestBefore, 'failed second batch did not replace latest pointer');
    ok(first.ok === true && fs.existsSync(path.join(dest, 'cetus', 'failed')), 'previous complete batch preserved and failed artifact retained for diagnosis');
  }
  {
    const home = makeTinyHome('busy-lock-cetus');
    const dest = path.join(root, 'busy-lock-dest');
    const first = await backupRole('cetus', { home, dest, allowUnhardened: true });
    const latestBefore = fs.readFileSync(path.join(dest, 'cetus', 'latest.json'), 'utf8');
    writeAt(path.join(dest, 'cetus'), '.lock', JSON.stringify({ version: 1, role: 'cetus', pid: process.pid, startedAt: new Date().toISOString(), token: 'live-other' }));
    await expectReject(() => backupRole('cetus', { home, dest, allowUnhardened: true }), 'concurrent backup blocked by live role lock', 'BACKUP_BUSY');
    ok(fs.readFileSync(path.join(dest, 'cetus', 'latest.json'), 'utf8') === latestBefore && completeBatchCount(path.join(dest, 'cetus')) === 1, 'BUSY rejection leaves latest/previous batches unchanged');
    fs.unlinkSync(path.join(dest, 'cetus', '.lock'));
    const dead = spawnSync(process.execPath, ['-e', '']).pid;
    writeAt(path.join(dest, 'cetus'), '.lock', JSON.stringify({ version: 1, role: 'cetus', pid: dead, startedAt: new Date().toISOString(), token: 'stale-other' }));
    const recovered = await backupRole('cetus', { home, dest, allowUnhardened: true, isPidAlive: (pid) => pid === process.pid });
    ok(recovered.ok === true && completeBatchCount(path.join(dest, 'cetus')) === 2, 'stale dead-PID role lock recovered on next backup');
    ok(!fs.existsSync(path.join(dest, 'cetus', '.lock')), 'lock file released after backup');
    ok(first.ok === true, 'prior complete batch survived busy/stale-lock sequence');
  }
  {
    const home = makeTinyHome('busy-sqlite-cetus');
    const dest = path.join(root, 'busy-sqlite-dest');
    const dbFile = path.join(home, 'state', 'reminders.db');
    const blocker = new DatabaseSync(dbFile);
    blocker.exec('PRAGMA busy_timeout=0; PRAGMA journal_mode=DELETE; BEGIN EXCLUSIVE;');
    try {
      await expectReject(() => backupRole('cetus', { home, dest, allowUnhardened: true, sqliteRetries: 2, sqliteRetryDelayMs: 5, fileRetryDelayMs: 0 }), 'exclusively locked SQLite source fails visibly (no silent partial success)', 'SQLITE_BACKUP_FAILED');
      ok(!fs.existsSync(path.join(dest, 'cetus', 'latest.json')), 'SQLite busy failure does not publish latest pointer');
      ok(fs.existsSync(path.join(dest, 'cetus', 'failed')), 'SQLite busy failure preserved under failed/');
    } finally { try { blocker.exec('ROLLBACK'); } catch {} blocker.close(); }
    const later = await backupRole('cetus', { home, dest, allowUnhardened: true, now: Date.now() + 2000, sqliteRetries: 2, sqliteRetryDelayMs: 5 });
    ok(later.ok === true && verifyBatch('cetus', resolveLatestBackupDir(dest, 'cetus').dir).ok === true, 'backup succeeds after SQLite lock released');
  }
  {
    const home = makeTinyHome('changing-cetus');
    const dest = path.join(root, 'changing-dest');
    const targetFile = path.join(home, 'notepad', 'notes', '提醒.md');
    await expectReject(() => backupRole('cetus', {
      home, dest, allowUnhardened: true, fileRetries: 2, fileRetryDelayMs: 0,
      hooks: { afterReadBeforeStat: (rel) => { if (rel === 'notepad/notes/提醒.md') { fs.appendFileSync(targetFile, 'changed-' + Date.now() + '\n'); fs.utimesSync(targetFile, new Date(), new Date(Date.now() + 2000)); } } },
    }), 'persistently changing source file fails with SOURCE_CHANGED', 'SOURCE_CHANGED');
    ok(!fs.existsSync(path.join(dest, 'cetus', 'latest.json')), 'source-change failure publishes no latest');
    fs.appendFileSync(targetFile, 'final stable content\n');
    const later = await backupRole('cetus', { home, dest, allowUnhardened: true, fileRetryDelayMs: 0 });
    ok(later.ok === true, 'backup succeeds once source stops changing');
  }
  {
    const src = path.join(root, 'stable-copy-source.txt');
    const dst = path.join(root, 'stable-copy-dest.txt');
    fs.writeFileSync(src, 'first version');
    const copy = copyStableFile(src, dst, { retries: 2, retryDelayMs: 0, rel: 'stable-copy-source.txt', hooks: { afterReadBeforeStat: (rel, attempt) => { if (attempt === 1) { fs.writeFileSync(src, 'second version after first read'); fs.utimesSync(src, new Date(), new Date(Date.now() + 3000)); } } } });
    ok(copy.attempts === 2 && fs.readFileSync(dst, 'utf8') === 'second version after first read' && sha(fs.readFileSync(dst)) === copy.sha256, 'stable-read retries changed source and archives retried content');
  }
  {
    // Interruption: a child process is killed after copying at least one file, leaving staging + lock.
    const home = makeTinyHome('interrupt-cetus');
    const dest = path.join(root, 'interrupt-dest');
    await backupRole('cetus', { home, dest, allowUnhardened: true, now: Date.parse('2026-12-18T20:10:00+08:00') });
    const ptrBefore = fs.readFileSync(path.join(dest, 'cetus', 'latest.json'), 'utf8');
    const childCode = [
      "import { backupRole } from " + JSON.stringify(pathToFileURL(script).href) + ";",
      "await backupRole('cetus', { home: process.env.SL_TEST_HOME, dest: process.env.SL_TEST_DEST, allowUnhardened: true, fileRetryDelayMs: 0, hooks: { afterFile: (rel) => { if (rel === process.env.SL_TEST_STOP_REL) process.kill(process.pid, 'SIGKILL'); } } });",
    ].join('\n');
    const child = spawnSync(process.execPath, ['--no-warnings', '--input-type=module', '-e', childCode], {
      encoding: 'utf8', windowsHide: true, timeout: 30000,
      env: Object.assign({}, process.env, { SL_TEST_HOME: home, SL_TEST_DEST: dest, SL_TEST_STOP_REL: 'notepad/notes/提醒.md' }),
    });
    ok(child.status !== 0 || child.signal, 'interruption child terminated abnormally (status=' + child.status + ', signal=' + child.signal + ')');
    const stagingRoot = path.join(dest, 'cetus', '.staging');
    const stagingDirs = fs.existsSync(stagingRoot) ? fs.readdirSync(stagingRoot, { withFileTypes: true }).filter((d) => d.isDirectory()) : [];
    ok(stagingDirs.length === 1 && !fs.existsSync(path.join(stagingRoot, stagingDirs[0].name, 'COMPLETE.json')), 'killed backup leaves only incomplete .staging content without COMPLETE');
    ok(fs.readFileSync(path.join(dest, 'cetus', 'latest.json'), 'utf8') === ptrBefore, 'killed backup never replaced latest pointer');
    ok(fs.existsSync(path.join(dest, 'cetus', '.lock')), 'killed backup left lock for stale recovery');
    const recovered = await backupRole('cetus', { home, dest, allowUnhardened: true, now: Date.parse('2026-12-18T20:11:00+08:00') });
    ok(recovered.ok === true && verifyBatch('cetus', resolveLatestBackupDir(dest, 'cetus').dir).ok === true, 'next run recovered stale lock and published verified batch');
    const ret = retentionReport({ dest, roles: ['cetus'], keep: 5 });
    ok(ret.roles.cetus.unpublished.staging === 1 && ret.roles.cetus.completeBatches === 2, 'retention reports leftover staging separately without treating it as complete');
  }

  section('Retention report only (no deletion)');
  {
    const dest = path.join(root, 'retention-dest');
    const home = makeTinyHome('retention-cetus');
    const b1 = await backupRole('cetus', { home, dest, allowUnhardened: true, now: Date.parse('2026-12-18T20:20:00+08:00') });
    const b2 = await backupRole('cetus', { home, dest, allowUnhardened: true, now: Date.parse('2026-12-18T20:21:00+08:00') });
    const b3 = await backupRole('cetus', { home, dest, allowUnhardened: true, now: Date.parse('2026-12-18T20:22:00+08:00') });
    const dirsBefore = fs.readdirSync(path.join(dest, 'cetus', 'batches'));
    const rep = retentionReport({ dest, roles: ['cetus'], keep: 2, warnFreeBytes: 1e18 });
    ok(b1.ok && b2.ok && b3.ok && rep.ok && rep.reportOnly === true && rep.deletePerformed === false, 'sequential backups keep distinct complete batches; retention is report-only');
    ok(rep.roles.cetus.completeBatches === 3 && rep.roles.cetus.keepNewest === 2 && rep.roles.cetus.candidates.length === 1, 'retention identifies one candidate beyond newest 2 without deleting');
    ok(rep.roles.cetus.candidates[0].batchId === b1.batchId, 'retention candidate is oldest batch', rep.roles.cetus.candidates[0].batchId);
    ok(fs.existsSync(path.join(dest, 'cetus', ...b1.batch.split('/'))) && completeBatchCount(path.join(dest, 'cetus')) === 3, 'retention report left all files on disk');
    ok(rep.capacity.warning !== null && /warning/.test(rep.capacity.warning), 'retention warns when free space is below warning threshold');
    const cold = path.join(dest, 'migration-cold-backup'); fs.mkdirSync(cold, { recursive: true }); fs.writeFileSync(path.join(cold, 'keep-cold.txt'), 'cold backup');
    const rep2 = retentionReport({ dest, roles: ['cetus'], keep: 0 });
    ok(rep2.roles.cetus.candidates.length === 3 && fs.existsSync(path.join(cold, 'keep-cold.txt')), 'retention keep=0 still deletes nothing and never scans migration cold backups');
    ok(dirsBefore.length === 1, 'batches are grouped under one UTC date directory');
  }

  section('Latest pointer binding against the indexed completed batch (adversarial synthetic only)');
  {
    const ptag = 'pointer-binding';
    const home = makeTinyHome(ptag);
    writeAt(home, 'demo.txt', 'old');
    const dest = path.join(root, 'adversarial-latest-dest');
    const roleDir = path.join(dest, 'cetus');
    const latest = path.join(roleDir, 'latest.json');
    const treeDigest = (dir) => {
      const h = crypto.createHash('sha256');
      const walk = (d, prefix) => {
        for (const name of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
          const p = path.join(d, name.name); const rel = prefix ? prefix + '/' + name.name : name.name;
          if (name.isDirectory()) walk(p, rel); else { h.update(rel + '\0'); h.update(fs.readFileSync(p)); }
        }
      };
      walk(dir, ''); return h.digest('hex');
    };
    const A = await backupRole('cetus', { home, dest, allowUnhardened: true, now: Date.parse('2026-12-18T10:00:00.000Z') });
    writeAt(home, 'demo.txt', 'new');
    const B = await backupRole('cetus', { home, dest, allowUnhardened: true, now: Date.parse('2026-12-18T10:00:02.000Z') });
    const adir = path.join(roleDir, ...A.batch.split('/'));
    const bdir = path.join(roleDir, ...B.batch.split('/'));
    ok(A.ok && B.ok && A.batchId !== B.batchId && adir !== bdir && fs.existsSync(latest), 'two distinct genuine synthetic batches A(old) and B(new) exist with latest pointer');
    const hashA = treeDigest(adir), hashB = treeDigest(bdir);
    const original = JSON.parse(fs.readFileSync(latest, 'utf8'));
    ok(original.batch === B.batch && original.batchId === B.batchId && original.role === 'cetus', 'fresh latest pointer initially names B');
    const writePtr = (p) => { fs.writeFileSync(latest, JSON.stringify(p, null, 2) + '\n'); };
    const verifyCli = () => runNode([script, 'verify', '--role', 'cetus', '--dest', dest, '--latest']);
    const drillCli = (target, extra = []) => runNode([script, 'restore-drill', '--role', 'cetus', '--dest', dest, '--latest', '--target', target, '--allow-unhardened', ...extra]);
    const expectCliError = (name, r, code) => {
      const o = parseOutput(r);
      ok(r.status === 1 && o && o.ok === false && o.error && o.error.code === code && typeof o.error.message === 'string' && !o.error.message.includes('\\'), name, 'exit=' + r.status + ' stdout=' + String(r.stdout || '').slice(0, 280));
    };
    {
      const r = runNode([script, 'verify', '--role', 'cetus', '--backup', adir]); const o = parseOutput(r);
      ok(r.status === 0 && o && o.ok === true && o.batchId === A.batchId, 'explicit --backup still verifies older A');
    }
    {
      const t = path.join(root, 'ptr-explicit-a-target');
      const r = runNode([script, 'restore-drill', '--role', 'cetus', '--backup', adir, '--target', t, '--allow-unhardened', '--cleanup']); const o = parseOutput(r);
      ok(r.status === 0 && o && o.ok === true && o.batchId === A.batchId && o.cleanup === 'deleted', 'explicit --backup still drills older A only');
    }
    const swapped = { ...original, batch: A.batch };
    writePtr(swapped);
    {
      const target = path.join(root, 'ptr-swapped-cli-target');
      const r = verifyCli();
      expectCliError('verify --latest rejects B pointer whose batch path points at A (no mixed read)', r, 'LATEST_BINDING_MISMATCH');
      ok(!String(r.stdout).includes(dest) && !String(r.stderr).includes('demo.txt'), 'binding error summary contains no absolute destination or payload content');
    }
    {
      const targetLib = path.join(root, 'ptr-swapped-lib-target');
      await expectReject(() => restoreDrill('cetus', { dest, target: targetLib, allowUnhardened: true, keep: false }), 'library restoreDrill rejects mismatched index before extraction', 'LATEST_BINDING_MISMATCH');
      ok(!fs.existsSync(targetLib), 'library restoreDrill wrote no target for mismatched index');
      const beforeEntries = fs.readdirSync(root).filter((n) => n.startsWith('ptr-swapped-cli-target')).length;
      writePtr(swapped);
      const r = drillCli(path.join(root, 'ptr-swapped-cli-target'));
      expectCliError('CLI restore-drill --latest rejects mismatched index', r, 'LATEST_BINDING_MISMATCH');
      ok(!fs.existsSync(path.join(root, 'ptr-swapped-cli-target')) && beforeEntries === 0, 'CLI restore-drill created no recovery files on mismatch');
    }
    writePtr(original);
    {
      const r = verifyCli(); const o = parseOutput(r);
      ok(r.status === 0 && o && o.ok === true && o.batchId === B.batchId, 'verify --latest succeeds after restoring original B pointer');
      const t = path.join(root, 'ptr-restored-b-target');
      const d = drillCli(t, ['--cleanup']); const o2 = parseOutput(d);
      ok(d.status === 0 && o2 && o2.ok === true && o2.batchId === B.batchId && o2.cleanup === 'deleted', 'restore-drill --latest uses B after restoring pointer');
    }
    const tbase = path.join(root, 'ptr-mutations');
    const expectBinding = async (name, mutate, expectedCode = 'LATEST_BINDING_MISMATCH') => { const p = JSON.parse(JSON.stringify(original)); mutate(p); writePtr(p); await expectReject(() => restoreDrill('cetus', { dest, target: tbase + '-' + name, allowUnhardened: true, keep: false }), name, expectedCode); ok(!fs.existsSync(tbase + '-' + name), name + ' wrote no target'); };
    await expectBinding('changed batchId rejected', (p) => { p.batchId = '20261218T100002000Z-abcdef'; });
    await expectBinding('changed manifestSha256 rejected', (p) => { p.manifestSha256 = '0'.repeat(64); });
    await expectBinding('changed completedAt rejected', (p) => { p.completedAt = '2026-12-18T10:00:03.000Z'; });
    await expectBinding('role-pointer mismatch rejected', (p) => { p.role = 'vela'; }, 'LATEST_POINTER_ROLE_MISMATCH');
    await expectBinding('invalid time-directory/date prefix rejected', (p) => {
      const src = bdir; const dst = path.join(roleDir, 'batches', '2026-12-19', B.batchId); fs.mkdirSync(path.dirname(dst), { recursive: true }); fs.cpSync(src, dst, { recursive: true }); p.batch = 'batches/2026-12-19/' + B.batchId;
    });
    await expectBinding('directory basename differs from batchId rejected', (p) => {
      const dst = path.join(roleDir, 'batches', '2026-12-18', 'renamed-batch-other'); fs.cpSync(bdir, dst, { recursive: true }); p.batch = 'batches/2026-12-18/renamed-batch-other';
    });
    await expectBinding('nonexistent batch directory rejected before extraction', (p) => { p.batch = 'batches/2026-12-18/other'; });
    for (const field of ['batchId', 'manifestSha256', 'completedAt', 'batch', 'role']) {
      const p = JSON.parse(JSON.stringify(original)); delete p[field]; writePtr(p);
      const r = verifyCli(); const o = parseOutput(r);
      const expectedMissingCode = field === 'role' ? 'LATEST_POINTER_ROLE_MISMATCH' : 'LATEST_POINTER_INVALID';
      ok(r.status === 1 && o && o.ok === false && o.error && o.error.code === expectedMissingCode && !String(r.stdout).includes(dest), 'missing latest pointer field ' + field + ' rejected with safe message', 'got ' + String(r.stdout || '').slice(0, 200));
    }
    writePtr(original);
    ok(treeDigest(adir) === hashA && treeDigest(bdir) === hashB, 'both original synthetic batches retain identical hash after pointer fault tests');
    const cleanVerify = verifyCli(); const cvo = parseOutput(cleanVerify);
    ok(cleanVerify.status === 0 && cvo && cvo.ok === true && cvo.batchId === B.batchId, 'latest pointer restored; next verify uses unchanged B');
  }

  section('CLI integration (child process, strict temp ACL default)');
  {
    const home = makeTinyHome('cli-cetus');
    writeAt(home, 'config.json', JSON.stringify({ apiKey: 'FAKE_CLI_SECRET_SENTINEL' }));
    writeAt(home, 'logs/app.log', 'excluded log\n');
    const dest = path.join(root, 'cli-dest');
    let r = runNode([script, 'backup', '--role', 'cetus', '--home', home, '--dest', dest]);
    let o = parseOutput(r);
    ok(r.status === 0 && o && o.ok === true && o.stage === 'backup' && o.acl === 'restricted', 'CLI backup succeeds via strict temp ACL', r.stderr.slice(-300));
    ok(o && !String(r.stdout).includes('FAKE_CLI_SECRET_SENTINEL'), 'CLI backup output contains no credential values');
    const firstDir = resolveLatestBackupDir(dest, 'cetus').dir;
    r = runNode([script, 'verify', '--role', 'cetus', '--dest', dest, '--latest']); o = parseOutput(r);
    ok(r.status === 0 && o && o.ok === true && o.stage === 'verify' && o.sqliteDatabases === 2, 'CLI verify --latest succeeds');
    const target = path.join(root, 'cli-restore-target');
    r = runNode([script, 'restore-drill', '--role', 'cetus', '--dest', dest, '--latest', '--target', target, '--cleanup']); o = parseOutput(r);
    ok(r.status === 0 && o && o.ok === true && o.cleanup === 'deleted' && !fs.existsSync(target), 'CLI restore-drill --target --cleanup succeeds and removes isolated target');
    r = runNode([script, 'retention', '--dest', dest, '--role', 'cetus', '--keep', '1', '--warn-free-bytes', '1000000000000000000']); o = parseOutput(r);
    ok(r.status === 0 && o && o.ok === true && o.deletePerformed === false && o.roles.cetus.completeBatches === 1, 'CLI retention JSON report works and deletes nothing');
    r = runNode([script, 'backup', '--role', 'cetus', '--home', home, '--dest', dest, '--reserve-bytes', '1000000000000000']); o = parseOutput(r);
    ok(r.status === 1 && o && o.ok === false && o.error.code === 'INSUFFICIENT_SPACE', 'CLI short-disk preflight exits 1 with explicit code');
    const noCredDest = path.join(root, 'cli-nocreds');
    r = runNode([script, 'backup', '--role', 'cetus', '--home', home, '--dest', noCredDest, '--exclude-credentials', '--allow-unhardened']); o = parseOutput(r);
    const noCredDir = resolveLatestBackupDir(noCredDest, 'cetus').dir;
    const nm = realManifest(noCredDir);
    ok(r.status === 0 && o && o.ok === true && nm.policy.credentialsIncluded === false && !nm.files.some((e) => e.path === 'config.json') && !String(r.stdout).includes('FAKE_CLI_SECRET_SENTINEL'), 'CLI --exclude-credentials omits credential files');
    // two more backups for retention candidate (all same batch date; timestamp+nonce unique)
    for (let i = 0; i < 2; i += 1) { r = runNode([script, 'backup', '--role', 'cetus', '--home', home, '--dest', dest, '--allow-unhardened']); ok(r.status === 0, 'CLI repeat backup ' + (i + 2) + ' succeeds'); }
    const bcount = completeBatchCount(path.join(dest, 'cetus'));
    r = runNode([script, 'retention', '--dest', dest, '--role', 'cetus', '--keep', '1']); o = parseOutput(r);
    ok(r.status === 0 && o.roles.cetus.candidates.length === bcount - 1 && completeBatchCount(path.join(dest, 'cetus')) === bcount, 'CLI retention candidate list accurate and files untouched');
    ok(fs.existsSync(firstDir), 'original first CLI batch still exists after retention report');
  }

  section('Scheduled task tool: preview/guards/backend injection/status');
  {
    const fakeCetus = path.join(root, 'fake-task-home-cetus');
    const fakeVela = path.join(root, 'fake-task-home-vela');
    const tdest = path.join(root, 'fake-task-dest');
    const now = new Date(2026, 11, 18, 12, 0, 0).getTime();
    const specs = buildTaskSpecs({ now, roles: ['cetus', 'vela'], homes: { cetus: fakeCetus, vela: fakeVela }, dest: tdest, repoRoot: LITE_ROOT });
    ok(specs.length === 2 && specs[0].name === DEFAULT_TASK_PREFIX + '-Cetus' && specs[1].name === DEFAULT_TASK_PREFIX + '-Vela', 'two role tasks with expected names');
    ok(specs[0].scheduleTime === DEFAULT_TIMES.cetus && specs[1].scheduleTime === DEFAULT_TIMES.vela, 'default daily times 03:15/03:45');
    ok(specs[0].schedule.offsetMinutes > 0 && specs[0].schedule.offsetMinutes <= 1440 && specs[1].schedule.offsetMinutes > 0 && specs[1].schedule.offsetMinutes <= 1440, 'next daily occurrences within 24h');
    ok(specs[1].schedule.offsetMinutes - specs[0].schedule.offsetMinutes === 30, 'role schedules staggered by 30 minutes');
    const scriptText = specs.map((s) => s.installScript).join('\n');
    ok(scriptText.includes('New-ScheduledTaskTrigger -Daily') && !scriptText.includes('-WakeToRun') && scriptText.includes('-MultipleInstances IgnoreNew') && scriptText.includes('-StartWhenAvailable'), 'install script: daily once, no wake flag, IgnoreNew mutex, StartWhenAvailable catch-up');
    ok(specs.every((s) => s.settings.wakeToRun === false && s.settings.multipleInstances === 'IgnoreNew' && s.settings.startWhenAvailable === true && s.settings.logonType === 'Interactive' && s.settings.runLevel === 'Limited'), 'spec settings record no-wake/mutex/catch-up/limited interactive');
    ok(specs.every((s) => s.action.execute === 'wscript.exe' && s.action.script === vbsPath && s.action.arguments.includes('local-backup-hidden.vbs') && s.action.arguments.includes('backup --role ' + s.role)), 'task action launches hidden wscript backup for its role');
    ok(specs.every((s) => s.installScript.includes('Register-ScheduledTask -TaskName $taskName') && s.uninstallScript.includes('Unregister-ScheduledTask -TaskName $taskName') && !s.installScript.includes('StellarLite-Cetus-Guard')), 'install/uninstall scripts touch only their task name');
    ok(specs.every((s) => s.schedule.missedRuns.startsWith('StartWhenAvailable')), 'schedule describes missed-run catch-up');
    await expectReject(() => buildTaskSpecs({ now, roles: ['cetus', 'vela'], homes: { cetus: fakeCetus, vela: fakeVela }, dest: tdest, times: { cetus: '03:15', vela: '03:15' } }), 'non-staggered schedule rejected', 'TASK_TIMES_NOT_STAGGERED');
    await expectReject(() => buildTaskSpecs({ now, roles: ['cetus', 'vela'], homes: { cetus: fakeCetus, vela: fakeVela }, dest: tdest, times: { cetus: '3:15', vela: '03:45' } }), 'invalid schedule time rejected', 'INVALID_SCHEDULE_TIME');
    await expectReject(() => buildTaskSpecs({ now, roles: ['cetus'], homes: { cetus: fakeCetus }, dest: tdest, prefix: 'bad prefix!' }), 'invalid task prefix rejected', 'INVALID_TASK_PREFIX');
    // near the first default time: wall-clock stagger check must not spuriously fail across midnight offset difference
    const early = new Date(2026, 11, 18, 3, 20, 0).getTime();
    const earlySpecs = buildTaskSpecs({ now: early, roles: ['cetus', 'vela'], homes: { cetus: fakeCetus, vela: fakeVela }, dest: tdest });
    ok(earlySpecs.length === 2 && Math.min(Math.abs(earlySpecs[0].schedule.offsetMinutes), Math.abs(earlySpecs[1].schedule.offsetMinutes)) > 0, 'preview near 03:20 still builds both staggered roles');
    // VBS: ASCII only + hidden run semantics
    const vbsBuf = fs.readFileSync(vbsPath);
    ok(vbsBuf.every((b) => b < 128), 'hidden VBS launcher is ASCII only');
    ok(String(vbsBuf).includes('sh.Run(cmd, 0, True)') && String(vbsBuf).includes('local-backup.mjs'), 'hidden VBS launcher runs node with hidden window style and waits for exit code');

    // fake backend proves preview/default install have no effects
    const calls = [];
    const installed = new Set();
    const fakeBackend = {
      register(spec) { calls.push(['register', spec.name]); installed.add(spec.name); },
      unregister(name) { calls.push(['unregister', name]); installed.delete(name); },
      query(names) { calls.push(['query', ...names]); return names.map((n) => ({ name: n, installed: installed.has(n) })); },
    };
    const baseOpts = { now, roles: ['cetus', 'vela'], homes: { cetus: fakeCetus, vela: fakeVela }, dest: tdest, repoRoot: LITE_ROOT, backend: fakeBackend };
    let tr = runTaskAction('preview', baseOpts);
    ok(tr.ok === true && tr.applied === false && tr.installed === false && tr.tasks.length === 2 && calls.length === 0, 'preview reports both tasks and performs no backend call');
    tr = runTaskAction('install', baseOpts);
    ok(tr.applied === false && tr.installed === false && tr.mode === 'preview' && tr.wouldInstall.length === 2 && calls.length === 0 && installed.size === 0, 'install without apply is preview-only (no register call)');
    tr = runTaskAction('install', Object.assign({}, baseOpts, { apply: true }));
    ok(tr.ok === true && tr.applied === true && tr.installed === true && calls.filter((c) => c[0] === 'register').length === 2 && installed.size === 2, 'install with apply registers only injected tasks and verifies query');
    tr = runTaskAction('status', baseOpts);
    ok(tr.ok === true && tr.applied === false && tr.tasks.length === 2 && tr.tasks.every((t) => t.installed === true && t.latestBackup && t.latestBackup.present === false), 'status is read-only and includes latest-backup summary');
    const callCountBefore = calls.length;
    tr = runTaskAction('uninstall', baseOpts);
    ok(tr.applied === false && tr.wouldUninstall.length === 2 && calls.length === callCountBefore && installed.size === 2, 'uninstall without apply is preview-only');
    tr = runTaskAction('uninstall', Object.assign({}, baseOpts, { apply: true }));
    ok(tr.ok === true && tr.applied === true && installed.size === 0 && calls.filter((c) => c[0] === 'unregister').length === 2, 'uninstall with apply removes only injected tasks and verifies status');
    await expectReject(() => runTaskAction('bogus', baseOpts), 'invalid task action rejected', 'INVALID_TASK_ACTION');

    // CLI no-argument default is also preview-only; the synthetic registry is read, no task or backup write happens.
    const defRun = runNode([taskScript]);
    const defOut = parseOutput(defRun);
    ok(defRun.status === 0 && defOut && defOut.ok === true && defOut.action === 'preview' && defOut.applied === false && defOut.tasks.length === 2, 'task CLI with no arguments defaults to preview without applying');
    // CLI preview default: no PowerShell/task writes
    const crea = path.join(root, 'task-cli-repo'); // nonexistent repoRoot is fine for preview (no execution)
    let cr = runNode([taskScript, 'preview', '--role', 'all', '--home-cetus', fakeCetus, '--home-vela', fakeVela, '--dest', tdest, '--prefix', 'StellarLite-LocalBackupTestPreview', '--cetus-time', '04:10', '--vela-time', '04:40']);
    let co = parseOutput(cr);
    ok(cr.status === 0 && co && co.ok === true && co.stage === 'task' && co.action === 'preview' && co.applied === false && co.tasks.length === 2, 'task CLI preview default succeeds without apply');
    ok(co && co.tasks[0].name === 'StellarLite-LocalBackupTestPreview-Cetus' && co.tasks[0].scheduleTime === '04:10' && co.tasks[1].scheduleTime === '04:40', 'task CLI custom prefix/times reflected in preview');
    cr = runNode([taskScript, 'install', '--role', 'all', '--home-cetus', fakeCetus, '--home-vela', fakeVela, '--dest', tdest, '--prefix', 'StellarLite-LocalBackupTestPreview']);
    co = parseOutput(cr);
    ok(cr.status === 0 && co.ok === true && co.mode === 'preview' && co.applied === false && co.wouldInstall.length === 2, 'task CLI install without --apply is preview-only');
    const realBackend = createWindowsTaskBackend();
    const probePrefix = 'StellarLite-LocalBackupTest-' + crypto.randomBytes(6).toString('hex');
    const rows = realBackend.query([probePrefix + '-Cetus', probePrefix + '-Vela']);
    ok(rows.length === 2 && rows[0].name === probePrefix + '-Cetus' && rows[1].name === probePrefix + '-Vela' && typeof rows[0].installed === 'boolean' && typeof rows[1].installed === 'boolean', 'real read-only Task Scheduler status query returns both role rows (installed=' + rows.map((r) => r.installed).join(',') + ')');
    // Optional hidden-launcher real execution on synthetic data via WSH.
    const whHome = makeTinyHome('wsh-cetus');
    const whDest = path.join(root, 'wsh-dest');
    const wsh = spawnSync('wscript.exe', ['//B', '//NoLogo', vbsPath, 'backup', '--role', 'cetus', '--home', whHome, '--dest', whDest], { encoding: 'utf8', timeout: 60000, windowsHide: true });
    const whOk = wsh.status === 0 && fs.existsSync(path.join(whDest, 'cetus', 'latest.json'));
    ok(whOk, 'hidden WSH launcher executes synthetic backup and returns exit code 0', 'status=' + wsh.status + (wsh.error ? ' error=' + wsh.error.code : ''));
    if (whOk) ok(verifyBatch('cetus', resolveLatestBackupDir(whDest, 'cetus').dir).ok === true, 'batch created through hidden WSH launcher verifies');
  }
}

let fatal = null;
try { await main(); }
catch (err) { fatal = err; failures.push('FATAL: ' + (err && err.stack || err)); console.error('\nFATAL: ' + (err && err.stack || err)); }
finally {
  if (baseline && baseline.writer) { try { baseline.writer.exec('ROLLBACK'); } catch {} try { baseline.writer.close(); } catch {} }
  safeRemoveTree(root);
  ok(!fs.existsSync(root), 'synthetic temp test root removed');
}
console.log('\n==== local backup offline tests: ' + passed + ' passed, ' + failures.length + ' failed ====');
if (failures.length) { console.log('FAILURES:\n' + failures.join('\n')); process.exitCode = 1; }
if (fatal) process.exitCode = 1;
