#!/usr/bin/env node
/**
 * 维护交接的离线测试：不连服务器、不花模型钱、不碰本地正式数据（全部在系统临时目录里做）。
 *
 * 覆盖：
 *   1) VACUUM INTO 快照 + 完整性校验
 *   2) 交接清单版本/哈希校验（坏清单必须报 maint.bad-manifest）
 *   3) 本地库在交接期间被改过 → 拒绝装回（maint.local-changed），且原库不被破坏
 *   4) 正常装回：备份旧库、写新库、chmod、结果哈希一致
 *   5) 快照轮转只保留最近的 N 份
 *   6) 单写者守卫：watchdog.pid 还活着 → 拒绝交接（maint.service-running）
 *   7) run-once 在库副本上跑通（jobs=[] 时不调模型）
 *   8) 端到端 local-run：快照 → 跑维护 → 校验 → 装回 → 写交接状态
 *   9) 开关关闭时 pre-start 必须跳过而不是报错
 *  10) 本地库不存在时报 maint.db-missing（并给下一步）
 *
 * 用法：node scripts/test-maint-handoff.mjs [--keep]
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import {
  assertManifest,
  buildManifest,
  integrityCheck,
  installDb,
  pruneOldDirs,
  sha256File,
  snapshotDb,
  writeJsonAtomic,
} from './maint/lib.mjs';
import { runMaintenanceOnce } from './maint/run-once.mjs';
import { serviceRunningReason } from './maint/sync.mjs';

const KEEP = process.argv.includes('--keep');
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REAL_DB = path.join(REPO, 'data', 'characters', 'cetus', 'memory', 'memory.db');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'stellar-maint-test-'));
const results = [];
let step = 0;

async function testCase(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log('✅ [PASS] ' + name);
  } catch (err) {
    results.push({ name, ok: false, error: err?.stack || err?.message || String(err) });
    console.error('❌ [FAIL] ' + name + '\n' + (err?.stack || err));
  }
}

/** 造一份可用的记忆库：优先复制真实库（只读），没有就用最小 schema 新建。 */
function makeSampleDb(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (fs.existsSync(REAL_DB)) {
    fs.copyFileSync(REAL_DB, file);
    return 'copy';
  }
  const db = new DatabaseSync(file);
  db.exec('CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT)');
  db.prepare('INSERT OR REPLACE INTO kv (k, v) VALUES (?, ?)').run('smoke', 'yes');
  db.close();
  return 'created';
}

function dirOf(name) {
  step += 1;
  const dir = path.join(TMP, String(step).padStart(2, '0') + '-' + name);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

const sampleDir = dirOf('sample');
const sampleDb = path.join(sampleDir, 'memory.db');
const sampleKind = makeSampleDb(sampleDb);
console.log('[setup] 临时目录：' + TMP);
console.log('[setup] 样本记忆库：' + (sampleKind === 'copy' ? '复制自 ' + REAL_DB : '新建最小库') + ' · ' + fs.statSync(sampleDb).size + ' B');

await testCase('1. VACUUM INTO 快照 + 完整性校验', async () => {
  const out = path.join(dirOf('snap'), 'memory.db');
  const snap = snapshotDb({ srcDbFile: sampleDb, outFile: out });
  assert.equal(fs.existsSync(out), true, '快照文件必须存在');
  assert.ok(snap.bytes > 0, '快照字节数必须 > 0');
  assert.match(snap.sha256, /^[0-9a-f]{64}$/, '快照必须有 sha256');
  const check = integrityCheck(out);
  assert.equal(check.ok, true, '快照 integrity_check 必须 ok：' + check.value);
  const db = new DatabaseSync(out, { readOnly: true });
  const tables = db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type = 'table'").get();
  db.close();
  assert.ok(Number(tables.n) > 0, '快照里必须有表');
  assert.throws(() => snapshotDb({ srcDbFile: path.join(TMP, 'nope.db'), outFile: out }), /找不到记忆库/, '缺库必须报错');
});

await testCase('2. 交接清单：版本与哈希校验（坏清单必须拒绝）', async () => {
  const manifest = buildManifest({
    baseHash: 'a'.repeat(64),
    dbBytes: 1234,
    characterId: 'cetus',
    createdAt: Date.now(),
    jobNames: ['dream'],
    host: 'test',
    extra: { baseSourceHash: 'b'.repeat(64) },
  });
  assert.equal(assertManifest(manifest).manifestVersion, 1);
  assert.throws(() => assertManifest({ ...manifest, manifestVersion: 99 }), /版本不符/, '版本不符必须报错');
  assert.throws(() => assertManifest({ ...manifest, baseHash: 'xyz' }), /baseHash 不合法/, '坏哈希必须报错');
  assert.throws(() => assertManifest(null), /清单缺失/, '空清单必须报错');
});

await testCase('3. 本地库在交接期间被改 → 拒绝装回且不破坏原库', async () => {
  const work = dirOf('stale');
  const target = path.join(work, 'memory.db');
  fs.copyFileSync(sampleDb, target);
  const result = path.join(work, 'result.db');
  snapshotDb({ srcDbFile: sampleDb, outFile: result });
  const staleHash = 'f'.repeat(64);
  assert.throws(() => installDb({ resultDbFile: result, targetDbFile: target, backupDir: path.join(work, 'bak'), expectHash: staleHash }), /拒绝覆盖/, '哈希不符必须拒绝');
  const err = (() => { try { installDb({ resultDbFile: result, targetDbFile: target, backupDir: path.join(work, 'bak'), expectHash: staleHash }); } catch (e) { return e; } })();
  assert.equal(err.code, 'maint.local-changed');
  assert.ok(String(err.hint || '').length > 0, '失败必须带 hint（给下一步）');
  assert.equal(sha256File(target), sha256File(sampleDb), '被拒绝時原库必须一字不动');
});

await testCase('4. 正常装回：备份旧库 + 写新库 + 结果哈希一致', async () => {
  const work = dirOf('install');
  const target = path.join(work, 'memory.db');
  fs.copyFileSync(sampleDb, target);
  const result = path.join(work, 'result.db');
  snapshotDb({ srcDbFile: sampleDb, outFile: result });
  // 让结果库与原库内容不同（改一个表里的值再快照，确保装回的是新内容）
  const mut = path.join(work, 'mut.db');
  fs.copyFileSync(sampleDb, mut);
  const db = new DatabaseSync(mut);
  db.exec("CREATE TABLE IF NOT EXISTS maint_probe (k TEXT PRIMARY KEY, v TEXT)");
  db.prepare('INSERT OR REPLACE INTO maint_probe (k, v) VALUES (?, ?)').run('mark', String(Date.now()));
  db.close();
  snapshotDb({ srcDbFile: mut, outFile: result });
  const before = sha256File(target);
  const installed = installDb({ resultDbFile: result, targetDbFile: target, backupDir: path.join(work, 'bak'), expectHash: before });
  assert.equal(installed.installed, true);
  assert.equal(installed.resultHash, sha256File(result), '装回后哈希必须等于结果库');
  assert.equal(sha256File(target), sha256File(result));
  assert.equal(fs.existsSync(installed.backupFile), true, '必须留有旧库备份');
  assert.equal(sha256File(installed.backupFile), before, '备份内容必须是旧库');
  const probe = new DatabaseSync(target, { readOnly: true });
  const row = probe.prepare("SELECT v FROM maint_probe WHERE k = 'mark'").get();
  probe.close();
  assert.ok(row && row.v, '装回的库必须包含维护产生的新内容');
});

await testCase('5. 快照轮转只保留最近 N 份', async () => {
  const root = dirOf('prune');
  for (let i = 0; i < 4; i += 1) {
    const d = path.join(root, 'bundle-' + i);
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, 'x'), 'y');
    const t = Date.now() - (4 - i) * 1000;
    fs.utimesSync(d, new Date(t), new Date(t));
  }
  pruneOldDirs(root, 2);
  const left = fs.readdirSync(root).filter((n) => n.startsWith('bundle-'));
  assert.equal(left.length, 2, '只留 2 份，实际 ' + left.length);
  assert.ok(left.includes('bundle-3') && left.includes('bundle-2'), '保留的必须是最新的两份：' + left.join(','));
});

await testCase('6. 单写者守卫：watchdog 活着时拒绝交接', async () => {
  const dataDir = dirOf('guard');
  const paths = { stateDir: path.join(dataDir, 'state'), dataDir };
  fs.mkdirSync(paths.stateDir, { recursive: true });
  const pidFile = path.join(paths.stateDir, 'watchdog.pid');
  fs.writeFileSync(pidFile, String(process.pid), 'utf8');
  const alive = await serviceRunningReason(paths, { console: { host: '127.0.0.1', port: 6553 } });
  assert.match(String(alive), /watchdog/, 'pid 活着时必须判定为运行中，实际：' + alive);
  fs.writeFileSync(pidFile, '999999', 'utf8');
  const dead = await serviceRunningReason(paths, { console: { host: '127.0.0.1', port: 6553 } });
  assert.equal(dead, '', 'pid 不存在时不应误报：' + dead);
});

await testCase('7. run-once 在库副本上跑通（jobs=[] 不花钱）', async () => {
  const work = dirOf('run-once');
  const charId = 'cetus';
  fs.mkdirSync(path.join(work, 'characters', charId, 'memory'), { recursive: true });
  fs.mkdirSync(path.join(work, 'state'), { recursive: true });
  fs.copyFileSync(sampleDb, path.join(work, 'characters', charId, 'memory', 'memory.db'));
  writeJsonAtomic(path.join(work, 'config.json'), { characterId: charId, model: { apiKey: '' } });
  const res = await runMaintenanceOnce({ workDir: work, outDbFile: path.join(work, 'out.db'), jobs: [] });
  assert.equal(res.ok, true, 'run-once 必须成功：' + (res.code || '') + ' ' + (res.error || ''));
  assert.equal(res.usage.calls, 0, 'jobs=[] 不应调用模型');
  assert.match(String(res.outHash || ''), /^[0-9a-f]{64}$/);
  assert.equal(integrityCheck(res.outDbFile).ok, true, '输出库必须完整');
  assert.equal(res.result.dream, null);
  assert.equal(res.result.review, null);
});

await testCase('8. 端到端 local-run：快照→维护→校验→装回→写状态', async () => {
  const dataDir = dirOf('e2e');
  const charId = 'cetus';
  const dbFile = path.join(dataDir, 'characters', charId, 'memory', 'memory.db');
  makeSampleDb(dbFile);
  fs.mkdirSync(path.join(dataDir, 'state'), { recursive: true });
  writeJsonAtomic(path.join(dataDir, 'config.json'), {
    characterId: charId,
    model: { apiKey: '' },
    memory: { remoteMaintenance: { enabled: true, jobs: [], keepSnapshots: 2 } },
  });
  const before = sha256File(dbFile);
  const prevHome = process.env.STELLAR_LITE_HOME;
  process.env.STELLAR_LITE_HOME = dataDir;
  let res;
  try {
    const { runHandoff } = await import('./maint/sync.mjs?e2e=' + Date.now());
    res = await runHandoff({ mode: 'local-run' });
  } finally {
    if (prevHome === undefined) delete process.env.STELLAR_LITE_HOME;
    else process.env.STELLAR_LITE_HOME = prevHome;
  }
  assert.equal(res.ok, true, 'local-run 必须成功：' + (res.code || '') + ' ' + (res.error || '') + ' hint=' + (res.hint || ''));
  assert.equal(res.mode, 'local-run');
  assert.equal(res.usage.calls, 0, 'jobs=[] 不应调用模型');
  assert.equal(integrityCheck(dbFile).ok, true, '装回后本地库必须完整');
  assert.equal(sha256File(dbFile), res.resultHash, '装回后哈希必须等于结果哈希');
  assert.notEqual(sha256File(dbFile), before, '装回的库应是 VACUUM 后的新文件');
  assert.equal(fs.existsSync(res.backupFile), true, '必须留有旧库备份');
  const stateFile = path.join(dataDir, 'state', 'maint-handoff.json');
  assert.equal(fs.existsSync(stateFile), true, '必须写下交接状态');
  const state = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  assert.equal(state.lastResultHash, res.resultHash, '状态里必须记住结果哈希（用于下次判断是否已同步）');
  assert.equal(state.lastBaseHash, before);
  assert.ok(Array.isArray(state.history) && state.history.length === 1);
  assert.equal(state.history[0].mode, 'local-run');
  assert.ok(!fs.existsSync(path.join(dataDir, 'state', 'stop-service.flag')), '交接不得留下停止标记');
});

await testCase('9. 开关关闭时 pre-start 跳过而不是报错', async () => {
  const dataDir = dirOf('disabled');
  writeJsonAtomic(path.join(dataDir, 'config.json'), { characterId: 'cetus', memory: { remoteMaintenance: { enabled: false } } });
  fs.mkdirSync(path.join(dataDir, 'characters', 'cetus', 'memory'), { recursive: true });
  makeSampleDb(path.join(dataDir, 'characters', 'cetus', 'memory', 'memory.db'));
  const prevHome = process.env.STELLAR_LITE_HOME;
  process.env.STELLAR_LITE_HOME = dataDir;
  let res;
  try {
    const { runHandoff } = await import('./maint/sync.mjs?disabled=' + Date.now());
    res = await runHandoff({ mode: 'pre-start' });
  } finally {
    if (prevHome === undefined) delete process.env.STELLAR_LITE_HOME;
    else process.env.STELLAR_LITE_HOME = prevHome;
  }
  assert.equal(res.ok, true);
  assert.equal(res.skipped, 'disabled');
  assert.ok(String(res.hint || '').includes('remoteMaintenance'), '跳过时必须告诉用户怎么开');
});

await testCase('10. 本地库不存在 → maint.db-missing（不静默新建）', async () => {
  const dataDir = dirOf('missing-db');
  writeJsonAtomic(path.join(dataDir, 'config.json'), { characterId: 'cetus', memory: { remoteMaintenance: { enabled: true, sshTarget: 'root@127.0.0.1', jobs: [] } } });
  const prevHome = process.env.STELLAR_LITE_HOME;
  process.env.STELLAR_LITE_HOME = dataDir;
  let res;
  try {
    const { runHandoff } = await import('./maint/sync.mjs?missing=' + Date.now());
    res = await runHandoff({ mode: 'pre-start' });
  } finally {
    if (prevHome === undefined) delete process.env.STELLAR_LITE_HOME;
    else process.env.STELLAR_LITE_HOME = prevHome;
  }
  assert.equal(res.ok, false);
  assert.equal(res.code, 'maint.db-missing');
  assert.ok(String(res.hint || '').length > 0, '必须给下一步');
});

await testCase('11. 没有 pending 时 pull 什么都不做', async () => {
  const dataDir = dirOf('pull-none');
  writeJsonAtomic(path.join(dataDir, 'config.json'), { characterId: 'cetus', memory: { remoteMaintenance: { enabled: true, sshTarget: 'root@127.0.0.1', jobs: [] } } });
  fs.mkdirSync(path.join(dataDir, 'characters', 'cetus', 'memory'), { recursive: true });
  makeSampleDb(path.join(dataDir, 'characters', 'cetus', 'memory', 'memory.db'));
  const prevHome = process.env.STELLAR_LITE_HOME;
  process.env.STELLAR_LITE_HOME = dataDir;
  let res;
  try {
    const { runPull } = await import('./maint/sync.mjs?pullnone=' + Date.now());
    res = await runPull({});
  } finally {
    if (prevHome === undefined) delete process.env.STELLAR_LITE_HOME;
    else process.env.STELLAR_LITE_HOME = prevHome;
  }
  assert.equal(res.ok, true);
  assert.equal(res.skipped, 'no-pending');
});

await testCase('12. push 之后本地库又变了 → pull 作废并清掉 pending', async () => {
  const dataDir = dirOf('pull-stale');
  writeJsonAtomic(path.join(dataDir, 'config.json'), { characterId: 'cetus', memory: { remoteMaintenance: { enabled: true, sshTarget: 'root@127.0.0.1', jobs: [] } } });
  const dbFile = path.join(dataDir, 'characters', 'cetus', 'memory', 'memory.db');
  fs.mkdirSync(path.dirname(dbFile), { recursive: true });
  makeSampleDb(dbFile);
  const stateFile = path.join(dataDir, 'state', 'maint-handoff.json');
  writeJsonAtomic(stateFile, { version: 1, pending: { bundle: 'bundle-test', baseSourceHash: 'deadbeef'.repeat(8), snapshotHash: 'x', remoteInbox: '/tmp/x', remoteOut: '/tmp/x.db', pushedAt: Date.now() } });
  const prevHome = process.env.STELLAR_LITE_HOME;
  process.env.STELLAR_LITE_HOME = dataDir;
  let res;
  try {
    const { runPull } = await import('./maint/sync.mjs?pullstale=' + Date.now());
    res = await runPull({});
  } finally {
    if (prevHome === undefined) delete process.env.STELLAR_LITE_HOME;
    else process.env.STELLAR_LITE_HOME = prevHome;
  }
  assert.equal(res.ok, true);
  assert.equal(res.skipped, 'local-changed');
  assert.ok(String(res.hint || '').length > 0, '必须说明结果为什么作废');
  const after = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  assert.equal(after.pending, null, '作废后必须清掉 pending，否则每次启动都白试一次');
});

await testCase('13. 云端备份路径白名单与指纹变更灵敏度', async () => {
  const { isAllowedBackupRelPath, computeManifestFingerprint } = await import('./cloud-backup.mjs');
  for (const okPath of [
    'characters/cetus/memory/memory.db',
    'characters/cetus/persona.md',
    'characters/cetus/images/photo.png',
    'inbox/2026-12-06.jsonl',
    'sessions/owner-1.json',
    'notepad/notes.md',
    'safety-boundary.md',
    'state/contacts.json',
    'state/token-usage-2026-12.jsonl',
  ]) {
    assert.equal(isAllowedBackupRelPath(okPath), true, `应当放行备份路径: ${okPath}`);
  }
  assert.equal(isAllowedBackupRelPath('characters/cetus/memory/memory.db-wal', { includeWalInFingerprint: true }), true);
  assert.equal(isAllowedBackupRelPath('characters/cetus/memory/memory.db-wal', { includeWalInFingerprint: false }), false);

  for (const badPath of [
    'config.json',
    'state/panel-token.txt',
    'state/console-token',
    'state/panel-sessions.json',
    'state/panel-login-codes.json',
    'state/bili-credentials.json',
    'state/snowluma-webui.pass',
    'state/remote-allow.json',
    'characters/cetus/memory/memory-trash/2026-12-06.jsonl',
    'logs/brain.jsonl',
    '../etc/passwd',
    'characters/../config.json',
  ]) {
    assert.equal(isAllowedBackupRelPath(badPath, { includeWalInFingerprint: true }), false, `必须拦截敏感或越权路径: ${badPath}`);
  }

  const f1 = computeManifestFingerprint([
    { path: 'b.txt', size: 20, mtimeMs: 200 },
    { path: 'a.txt', size: 10, mtimeMs: 100 },
  ]);
  const f2 = computeManifestFingerprint([
    { path: 'a.txt', size: 10, mtimeMs: 100 },
    { path: 'b.txt', size: 20, mtimeMs: 200 },
  ]);
  const f3 = computeManifestFingerprint([
    { path: 'a.txt', size: 11, mtimeMs: 100 },
    { path: 'b.txt', size: 20, mtimeMs: 200 },
  ]);
  assert.equal(f1, f2, '不同顺序同一清单应得到同一指纹');
  assert.notEqual(f1, f3, '文件大小或时间变化必须改变指纹');
});

await testCase('14. 云端快照滚动轮转只保留最新 N 份', async () => {
  const { pruneOldSnapshots } = await import('./cloud-backup.mjs');
  const snapDir = dirOf('cloud-prune');
  const names = [
    'cloud-backup-20261201-010000.tar.gz',
    'cloud-backup-20261202-010000.tar.gz',
    'cloud-backup-20261203-010000.tar.gz',
    'cloud-backup-20261204-010000.tar.gz',
  ];
  for (const n of names) fs.writeFileSync(path.join(snapDir, n), 'x', 'utf8');
  fs.writeFileSync(path.join(snapDir, 'unrelated.txt'), 'keep', 'utf8');

  const res = pruneOldSnapshots(snapDir, 2);
  assert.equal(res.kept, 2);
  assert.deepEqual(res.removed, ['cloud-backup-20261202-010000.tar.gz', 'cloud-backup-20261201-010000.tar.gz']);
  assert.equal(fs.existsSync(path.join(snapDir, 'cloud-backup-20261204-010000.tar.gz')), true);
  assert.equal(fs.existsSync(path.join(snapDir, 'cloud-backup-20261203-010000.tar.gz')), true);
  assert.equal(fs.existsSync(path.join(snapDir, 'unrelated.txt')), true);
});

const failed = results.filter((r) => !r.ok);
console.log('');
console.log('结果：' + (results.length - failed.length) + '/' + results.length + ' 通过');
if (KEEP) console.log('保留临时目录：' + TMP);
else { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch {} }
if (failed.length) {
  console.error('失败用例：');
  for (const f of failed) console.error('- ' + f.name + '\n' + f.error);
  process.exit(1);
}
process.exit(0);
