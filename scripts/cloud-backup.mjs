#!/usr/bin/env node
/**
 * 云端记忆与核心数据增量拉回备份（ECS -> 本地 data/backups/cloud-sync/）。
 *
 * 特点：
 *  1) 复用 scripts/maint/transport.mjs（带 SSH SHA-256 主机指纹固定），零额外依赖；
 *  2) 先扫描远端白名单文件指纹（含 memory.db-wal），无变化时秒级跳过；
 *  3) 有变化时以 stellar 身份在 ECS 上对 SQLite 执行 VACUUM INTO（WAL 热一致快照，不改文件属主）；
 *  4) 拉回后严格校对 SHA-256 与 SQLite PRAGMA integrity_check；
 *  5) 严密排除 config.json、token、cookie、密码、memory-trash 等敏感与冗余文件。
 */
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { readConfig } from '../core/config.js';
import { createPaths, ensureDataDirs } from '../core/paths.js';
import { codedError, readJson, sha256File, writeJsonAtomic } from './maint/lib.mjs';
import { connect, execOn, parseTarget, sftpGet } from './maint/transport.mjs';

const DEFAULT_KEEP_SNAPSHOTS = 14;
const ALLOWED_STATE_RE = /^(?:life\.json|contacts\.json|stickers\.json|slang\.json|todos\.json|social-v2\.json|qzone-posts\.json|qzone-watch\.json|qzone-public-day\.json|town-state\.json|mind\.json|token-usage(?:-[0-9]{4}-[0-9]{2})?\.jsonl)$/;
const FORBIDDEN_SEGMENT_RE = /(?:^|\/)(?:\.\.?|config\.json|console-token|panel-token(?:\.txt)?|panel-sessions\.json|panel-login-codes\.json|panel-auth-guard\.json|bili-credentials\.json|snowluma-webui\.pass|remote-allow\.json|secrets\.json|maint-handoff\.json|known_hosts(?:\.json)?|id_ed25519(?:\.pub)?|password|memory-trash|logs|backups|ssh)(?:\/|$)/i;
const STALE_SWAP_DIR_RE = /^latest\.(?:old|tmp)-\d+$/;
const INTEGRITY_DB_PATHS = new Set(['work/work-ledger.db', 'initiative/initiative.db', 'state/reminders.db']);

export function normalizeBackupRelPath(relPath) {
  const s = String(relPath || '').replace(/\\/g, '/').replace(/^\/+/, '').trim();
  if (!s || s.includes('\0') || /^[A-Za-z]:/.test(s)) return '';
  const parts = s.split('/');
  if (parts.some((p) => !p || p === '.' || p === '..')) return '';
  return parts.join('/');
}

/**
 * 严格白名单判定哪些远端数据相对路径允许被计入指纹/拉回备份。
 */
export function isAllowedBackupRelPath(relPath, { includeWalInFingerprint = false } = {}) {
  const norm = normalizeBackupRelPath(relPath);
  if (!norm || FORBIDDEN_SEGMENT_RE.test(norm)) return false;

  if (norm === 'safety-boundary.md') return true;
  if (/^(?:inbox|sessions)\/[^/]+$/.test(norm)) return true;
  if (/^(?:cetus-notes|artifacts|notepad)\/.+$/.test(norm)) return true;
  if (INTEGRITY_DB_PATHS.has(norm)) return true;
  if (includeWalInFingerprint && norm.endsWith('-wal') && INTEGRITY_DB_PATHS.has(norm.slice(0, -4))) return true;
  if (/^state\/sticker-pack\/.+$/.test(norm)) return true;
  if (norm.startsWith('state/')) {
    const rest = norm.slice('state/'.length);
    return ALLOWED_STATE_RE.test(rest);
  }
  if (/^characters\/[A-Za-z0-9._-]+\/persona\.md$/.test(norm)) return true;
  if (/^characters\/[A-Za-z0-9._-]+\/images\/[^/]+$/.test(norm)) return true;
  if (/^characters\/[A-Za-z0-9._-]+\/memory\/memory\.db$/.test(norm)) return true;
  if (includeWalInFingerprint && /^characters\/[A-Za-z0-9._-]+\/memory\/memory\.db-wal$/.test(norm)) {
    return true;
  }
  return false;
}

export function computeManifestFingerprint(entries = []) {
  const lines = (Array.isArray(entries) ? entries : [])
    .map((e) => `${normalizeBackupRelPath(e?.path)}|${Number(e?.size) || 0}|${Math.round(Number(e?.mtimeMs) || 0)}`)
    .sort();
  return crypto.createHash('sha256').update(lines.join('\n')).digest('hex');
}

export function pruneOldSnapshots(snapshotsDir, keep = DEFAULT_KEEP_SNAPSHOTS) {
  if (!fs.existsSync(snapshotsDir)) return { kept: 0, removed: [] };
  const limit = Math.max(1, Number(keep) || DEFAULT_KEEP_SNAPSHOTS);
  const files = fs.readdirSync(snapshotsDir)
    .filter((n) => /^cloud-backup-\d{8}-\d{6}\.tar\.gz$/.test(n))
    .sort()
    .reverse();
  const removed = [];
  for (const name of files.slice(limit)) {
    const full = path.join(snapshotsDir, name);
    try {
      fs.unlinkSync(full);
      removed.push(name);
    } catch {}
  }
  return { kept: Math.min(files.length, limit), removed };
}

function formatStamp(d = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return (
    d.getFullYear()
    + pad(d.getMonth() + 1)
    + pad(d.getDate())
    + '-'
    + pad(d.getHours())
    + pad(d.getMinutes())
    + pad(d.getSeconds())
  );
}

function resolveRemoteTarget({ host = '', port = 22, user = '', remoteDataDir = '' } = {}, cfg = {}) {
  const rm = cfg?.memory?.remoteMaintenance && typeof cfg.memory.remoteMaintenance === 'object'
    ? cfg.memory.remoteMaintenance
    : {};
  let parsed = { host: '', port: 22, username: 'root' };
  if (rm.sshTarget) {
    try { parsed = parseTarget(rm.sshTarget, { port: rm.port || 22 }); } catch {}
  }
  const finalHost = String(host || process.env.ECS_HOST || parsed.host || '').trim();
  if (!finalHost) {
    throw codedError(
      'cloud-backup.no-host',
      '缺少云服务器地址',
      '传入 --host <服务器IP>、设置 ECS_HOST 环境变量，或配置 memory.remoteMaintenance.sshTarget',
    );
  }
  return {
    sshTarget: `${String(user || process.env.ECS_USER || parsed.username || 'root')}@${finalHost}`,
    port: Number(port || process.env.ECS_PORT || parsed.port || 22) || 22,
    keyPath: String(rm.keyPath || ''),
    remoteDataDir: String(remoteDataDir || process.env.STELLAR_REMOTE_DATA_DIR || rm.dataDir || '/var/lib/stellar-lite').trim(),
  };
}

// Report only timestamps, status and verified DB labels. Never send paths to local files,
// credentials, the full backup state or command output to the production console.
export function backupHealthPayload(state, latestDir, drill = {}) {
  const checked = [];
  for (const entry of Array.isArray(state?.dbChecks) ? state.dbChecks : []) {
    const rel = String(entry?.rel || '');
    if (!INTEGRITY_DB_PATHS.has(rel) && !/^characters\/[a-zA-Z0-9_-]+\/memory\/memory\.db$/.test(rel)) continue;
    const stat = fs.lstatSync(path.join(latestDir,rel),{throwIfNoEntry:false});
    if (entry.integrity === 'ok' && stat?.isFile() && stat.size > 0 && stat.size === Number(entry.bytes)) checked.push(rel);
  }
  return { checked, checkedAt:Number(state.lastCheckedAt)||0, savedAt:Number(state.lastBackupAt)||0,
    failed:!!state.lastError, rehearsalAt:Number(drill?.at)||0, rehearsalOk:drill?.ok === true };
}

async function publishBackupHealth(conn, remoteDataDir, state, latestDir, log) {
  try {
    const drill = readJson(path.join(path.dirname(latestDir),'rehearsal.json'),{}) || {};
    const payload = backupHealthPayload(state,latestDir,drill);
    const script = [
      "const fs = require('node:fs'), path = require('node:path');",
      "const file = path.join(" + JSON.stringify(remoteDataDir) + ", 'state', 'backup-health.json');",
      "const tmp = file + '.' + process.pid + '.tmp';",
      "fs.writeFileSync(tmp, " + JSON.stringify(JSON.stringify(payload)) + ", {flag:'wx',mode:0o600});",
      "fs.renameSync(tmp,file);",
    ].join('\n');
    const cmd = 'echo ' + Buffer.from(script).toString('base64') + ' | base64 -d | runuser -u stellar -- /usr/bin/node -';
    const res = await execOn(conn,cmd,{timeoutMs:10000});
    if (res.code !== 0) throw new Error('report_failed');
    return true;
  } catch {
    log('[backup] 回传状态摘要写入失败，控制台将显示上次记录；下次检查时重试');
    return false;
  }
}

export function buildRemoteFingerprintScript(remoteDataDir) {
  return [
    "const crypto = require('node:crypto');",
    "const fs = require('node:fs');",
    "const path = require('node:path');",
    `const ROOT = ${JSON.stringify(remoteDataDir)};`,
    `const ALLOWED_STATE_RE = ${ALLOWED_STATE_RE.toString()};`,
    `const FORBIDDEN_RE = ${FORBIDDEN_SEGMENT_RE.toString()};`,
    'function allow(rel) {',
    '  if (!rel || FORBIDDEN_RE.test(rel)) return false;',
    "  if (rel === 'safety-boundary.md') return true;",
    "  if (/^(?:inbox|sessions)\\/[^/]+$/.test(rel)) return true;",
    "  if (/^(?:cetus-notes|artifacts|notepad)\\/.+$/.test(rel)) return true;",
    `  if (${JSON.stringify([...INTEGRITY_DB_PATHS])}.includes(rel.replace(/-wal$/, ''))) return true;`,
    "  if (/^state\\/sticker-pack\\/.+$/.test(rel)) return true;",
    "  if (rel.startsWith('state/')) return ALLOWED_STATE_RE.test(rel.slice(6));",
    "  if (/^characters\\/[A-Za-z0-9._-]+\\/persona\\.md$/.test(rel)) return true;",
    "  if (/^characters\\/[A-Za-z0-9._-]+\\/images\\/[^/]+$/.test(rel)) return true;",
    "  if (/^characters\\/[A-Za-z0-9._-]+\\/memory\\/memory\\.db(?:-wal)?$/.test(rel)) return true;",
    '  return false;',
    '}',
    'const entries = [];',
    'function walk(abs, relPrefix) {',
    '  let list = [];',
    '  try { list = fs.readdirSync(abs, { withFileTypes: true }); } catch { return; }',
    '  for (const d of list) {',
    '    const full = path.join(abs, d.name);',
    "    const rel = relPrefix ? relPrefix + '/' + d.name : d.name;",
    '    if (FORBIDDEN_RE.test(rel)) continue;',
    '    if (d.isDirectory()) { walk(full, rel); continue; }',
    '    if (!d.isFile() || !allow(rel)) continue;',
    '    try {',
    '      const st = fs.statSync(full);',
    '      entries.push({ path: rel, size: st.size, mtimeMs: Math.round(st.mtimeMs) });',
    '    } catch {}',
    '  }',
    '}',
    'walk(ROOT, "");',
    "const lines = entries.map((e) => `${e.path}|${e.size}|${e.mtimeMs}`).sort();",
    "const fingerprint = crypto.createHash('sha256').update(lines.join('\\n')).digest('hex');",
    'console.log(JSON.stringify({ ok: true, count: entries.length, databases: entries.map(e => e.path).filter(p => p.endsWith(".db")), fingerprint }));',
  ].join('\n');
}

export function buildRemoteSnapshotScript(remoteDataDir, stampTag) {
  return [
    "const crypto = require('node:crypto');",
    "const { spawnSync } = require('node:child_process');",
    "const fs = require('node:fs');",
    "const path = require('node:path');",
    "const { DatabaseSync } = require('node:sqlite');",
    `const ROOT = ${JSON.stringify(remoteDataDir)};`,
    `const STAMP = ${JSON.stringify(stampTag)};`,
    `const ALLOWED_STATE_RE = ${ALLOWED_STATE_RE.toString()};`,
    `const FORBIDDEN_RE = ${FORBIDDEN_SEGMENT_RE.toString()};`,
    "const stage = fs.mkdtempSync('/tmp/sl-cloud-bk-' + STAMP + '-');",
    "const outTar = '/tmp/sl-cloud-bk-' + STAMP + '-' + process.pid + '.tar.gz';",
    'const dbChecks = [];',
    'let copied = 0;',
    'function copyFileSafe(src, dst) {',
    '  if (!fs.existsSync(src)) return;',
    '  const st = fs.statSync(src);',
    '  if (!st.isFile()) return;',
    '  fs.mkdirSync(path.dirname(dst), { recursive: true });',
    '  fs.copyFileSync(src, dst);',
    '  copied += 1;',
    '}',
    'function copyDirFiles(srcDir, dstDir, filterFn = null) {',
    '  if (!fs.existsSync(srcDir)) return;',
    '  for (const d of fs.readdirSync(srcDir, { withFileTypes: true })) {',
    '    if (!d.isFile()) continue;',
    '    if (filterFn && !filterFn(d.name)) continue;',
    '    copyFileSafe(path.join(srcDir, d.name), path.join(dstDir, d.name));',
    '  }',
    '}',
    'function copyDirRecursive(srcDir, dstDir, relPrefix) {',
    '  if (!fs.existsSync(srcDir)) return;',
    '  for (const d of fs.readdirSync(srcDir, { withFileTypes: true })) {',
    '    const rel = relPrefix ? relPrefix + "/" + d.name : d.name;',
    '    if (FORBIDDEN_RE.test(rel)) continue;',
    '    const src = path.join(srcDir, d.name);',
    '    const dst = path.join(dstDir, d.name);',
    '    if (d.isDirectory()) { copyDirRecursive(src, dst, rel); continue; }',
    '    if (d.isFile()) copyFileSafe(src, dst);',
    '  }',
    '}',
    'function vacuumSqliteSafe(srcDb, dstDb, label) {',
    '  if (!fs.existsSync(srcDb)) return;',
    '  fs.mkdirSync(path.dirname(dstDb), { recursive: true });',
    '  const db = new DatabaseSync(srcDb);',
    '  try {',
    "    db.exec('PRAGMA busy_timeout = 5000');",
    "    db.prepare('VACUUM INTO ?').run(dstDb);",
    '  } finally { db.close(); }',
    '  const chkDb = new DatabaseSync(dstDb);',
    '  let chk = "";',
    '  try {',
    "    const row = chkDb.prepare('PRAGMA integrity_check').get();",
    "    chk = String(row?.integrity_check ?? Object.values(row || {})[0] ?? '');",
    '  } finally { chkDb.close(); }',
    "  if (chk !== 'ok') throw new Error('remote integrity_check failed for ' + label + ': ' + chk);",
    '  dbChecks.push({ label, integrity: chk, bytes: fs.statSync(dstDb).size });',
    '  copied += 1;',
    '}',
    'try {',
    "  copyFileSafe(path.join(ROOT, 'safety-boundary.md'), path.join(stage, 'safety-boundary.md'));",
    "  for (const dir of ['inbox', 'sessions']) {",
    '    copyDirFiles(path.join(ROOT, dir), path.join(stage, dir));',
    '  }',
    "  for (const dir of ['cetus-notes', 'artifacts', 'notepad']) {",
    '    copyDirRecursive(path.join(ROOT, dir), path.join(stage, dir), dir);',
    '  }',
    ...[...INTEGRITY_DB_PATHS].map((rel) => "  vacuumSqliteSafe(path.join(ROOT, '" + rel + "'), path.join(stage, '" + rel + "'), '" + rel + "');"),
    "  copyDirFiles(path.join(ROOT, 'state'), path.join(stage, 'state'), (name) => ALLOWED_STATE_RE.test(name));",
    "  copyDirRecursive(path.join(ROOT, 'state', 'sticker-pack'), path.join(stage, 'state', 'sticker-pack'), 'state/sticker-pack');",
    "  const charsRoot = path.join(ROOT, 'characters');",
    '  if (fs.existsSync(charsRoot)) {',
    '    for (const ch of fs.readdirSync(charsRoot, { withFileTypes: true })) {',
    '      if (!ch.isDirectory() || !/^[A-Za-z0-9._-]+$/.test(ch.name)) continue;',
    '      const srcCh = path.join(charsRoot, ch.name);',
    "      const dstCh = path.join(stage, 'characters', ch.name);",
    "      copyFileSafe(path.join(srcCh, 'persona.md'), path.join(dstCh, 'persona.md'));",
    "      copyDirFiles(path.join(srcCh, 'images'), path.join(dstCh, 'images'));",
    "      vacuumSqliteSafe(path.join(srcCh, 'memory', 'memory.db'), path.join(dstCh, 'memory', 'memory.db'), ch.name);",
    '    }',
    '  }',
    "  const t = spawnSync('tar', ['-czf', outTar, '-C', stage, '.'], { encoding: 'utf8' });",
    "  if (t.status !== 0) throw new Error('tar failed: ' + (t.stderr || t.status));",
    '  fs.chmodSync(outTar, 0o644);',
    "  const h = crypto.createHash('sha256').update(fs.readFileSync(outTar)).digest('hex');",
    '  console.log(JSON.stringify({ ok: true, archive: outTar, sha256: h, bytes: fs.statSync(outTar).size, copied, dbChecks }));',
    '} finally {',
    '  try { fs.rmSync(stage, { recursive: true, force: true }); } catch {}',
    '}',
  ].join('\n');
}

export function verifyExtractedBackups(extractDir) {
  const checked = [];
  const forbiddenHits = [];
  function walk(abs, relPrefix) {
    for (const d of fs.readdirSync(abs, { withFileTypes: true })) {
      const full = path.join(abs, d.name);
      const rel = relPrefix ? `${relPrefix}/${d.name}` : d.name;
      if (d.isDirectory()) {
        walk(full, rel);
        continue;
      }
      if (!d.isFile() || !isAllowedBackupRelPath(rel, { includeWalInFingerprint: false })) {
        forbiddenHits.push(rel);
        continue;
      }
      if (/^characters\/[A-Za-z0-9._-]+\/memory\/memory\.db$/.test(rel) || INTEGRITY_DB_PATHS.has(rel)) {
        const db = new DatabaseSync(full);
        let chk = '';
        try {
          const row = db.prepare('PRAGMA integrity_check').get();
          chk = String(row?.integrity_check ?? Object.values(row || {})[0] ?? '');
        } finally {
          db.close();
        }
        if (chk !== 'ok') {
          throw codedError('cloud-backup.bad-db', `本地 SQLite 完整性校验失败 (${rel}): ${chk}`);
        }
        checked.push({ rel, integrity: chk, bytes: fs.statSync(full).size });
      }
    }
  }
  walk(extractDir, '');
  if (forbiddenHits.length) {
    throw codedError('cloud-backup.forbidden-file', `备份包包含不允许的文件：${forbiddenHits.join(', ')}`);
  }
  return checked;
}

function removeDirTreeSync(target) {
  if (!target || !fs.existsSync(target)) return true;
  const st = fs.lstatSync(target);
  if (!st.isDirectory()) {
    fs.unlinkSync(target);
    return !fs.existsSync(target);
  }
  for (const e of fs.readdirSync(target, { withFileTypes: true })) {
    const child = path.join(target, e.name);
    if (e.isDirectory()) removeDirTreeSync(child);
    else fs.unlinkSync(child);
  }
  fs.rmdirSync(target);
  return !fs.existsSync(target);
}

export function sweepStaleSwapDirs(syncRoot, { minAgeMs = 60_000, now = Date.now() } = {}) {
  const removed = [];
  const failed = [];
  if (!syncRoot || !fs.existsSync(syncRoot)) return { removed, failed };
  for (const d of fs.readdirSync(syncRoot, { withFileTypes: true })) {
    if (!d.isDirectory() || !STALE_SWAP_DIR_RE.test(d.name)) continue;
    const full = path.join(syncRoot, d.name);
    try {
      const st = fs.statSync(full);
      if (minAgeMs > 0 && now - st.mtimeMs < minAgeMs) continue;
      if (removeDirTreeSync(full)) removed.push(d.name);
      else failed.push({ name: d.name, error: 'directory still exists after removal' });
    } catch (err) {
      failed.push({ name: d.name, error: err?.message || String(err) });
    }
  }
  return { removed, failed };
}

function swapDirAtomic(tmpDir, finalDir) {
  const oldDir = `${finalDir}.old-${process.pid}`;
  if (fs.existsSync(oldDir)) removeDirTreeSync(oldDir);
  if (fs.existsSync(finalDir)) {
    fs.renameSync(finalDir, oldDir);
  }
  try {
    fs.renameSync(tmpDir, finalDir);
  } catch (err) {
    if (fs.existsSync(oldDir) && !fs.existsSync(finalDir)) {
      try { fs.renameSync(oldDir, finalDir); } catch {}
    }
    throw err;
  }
  if (fs.existsSync(oldDir)) {
    try { removeDirTreeSync(oldDir); } catch {}
  }
}

export async function runCloudBackup({
  host = '',
  port = 22,
  user = '',
  remoteDataDir = '',
  syncDirName = 'cloud-sync',
  stateFileName = 'cloud-backup-state.json',
  keep = DEFAULT_KEEP_SNAPSHOTS,
  force = false,
  log = () => {},
} = {}) {
  const paths = ensureDataDirs(createPaths());
  const cfg = readConfig(paths);
  const target = resolveRemoteTarget({ host, port, user, remoteDataDir }, cfg);
  const safeStateName = String(stateFileName || 'cloud-backup-state.json').replace(/[^a-zA-Z0-9._-]/g, '') || 'cloud-backup-state.json';
  const safeSyncDir = String(syncDirName || 'cloud-sync').replace(/[^a-zA-Z0-9_-]/g, '') || 'cloud-sync';
  const stateFile = path.join(paths.stateDir, safeStateName);
  const prevState = readJson(stateFile, {}) || {};

  const syncRoot = path.join(paths.backupsDir, safeSyncDir);
  const snapshotsDir = path.join(syncRoot, 'snapshots');
  const latestDir = path.join(syncRoot, 'latest');
  fs.mkdirSync(snapshotsDir, { recursive: true });

  const conn = await connect({ sshTarget: target.sshTarget, port: target.port, keyPath: target.keyPath }, { paths });
  let remoteArchivePath = '';
  try {
    const fpB64 = Buffer.from(buildRemoteFingerprintScript(target.remoteDataDir), 'utf8').toString('base64');
    const fpRes = await execOn(conn, `echo ${JSON.stringify(fpB64)} | base64 -d | /usr/bin/node -`, { timeoutMs: 30_000 });
    if (fpRes.code !== 0) {
      throw codedError('cloud-backup.fp-failed', `远端指纹扫描失败: ${fpRes.stderr || fpRes.stdout}`);
    }
    const fpInfo = JSON.parse(fpRes.stdout.trim());

    if (!force && prevState.lastRemoteFingerprint === fpInfo.fingerprint && fs.existsSync(latestDir)
        && backupHealthPayload(prevState,latestDir).checked.length === (prevState.dbChecks || []).length) {
      sweepStaleSwapDirs(syncRoot);
      const checkedAt = Date.now();
      const checkedState = {
        ...prevState,
        lastCheckedAt: checkedAt,
        lastFileCount: fpInfo.count,
        lastError: null,
      };
      writeJsonAtomic(stateFile,checkedState);
      const reported = await publishBackupHealth(conn,target.remoteDataDir,checkedState,latestDir,log);
      log(`[backup] 云端记忆与数据无更新（${fpInfo.count} 文件，指纹 ${fpInfo.fingerprint.slice(0, 12)}…），跳过拉取`);
      return {
        ok: true,
        skipped: true,
        reported,
        reason: 'no-changes',
        remoteFingerprint: fpInfo.fingerprint,
        fileCount: fpInfo.count,
        checkedAt,
      };
    }

    const stampTag = formatStamp();
    const snapB64 = Buffer.from(buildRemoteSnapshotScript(target.remoteDataDir, stampTag), 'utf8').toString('base64');
    const snapRes = await execOn(
      conn,
      `echo ${JSON.stringify(snapB64)} | base64 -d | runuser -u stellar -- /usr/bin/node -`,
      { timeoutMs: 120_000 },
    );
    if (snapRes.code !== 0) {
      throw codedError('cloud-backup.snapshot-failed', `远端快照失败: ${snapRes.stderr || snapRes.stdout}`);
    }
    const snapInfo = JSON.parse(snapRes.stdout.trim());
    remoteArchivePath = String(snapInfo.archive || '');
    if (!remoteArchivePath || !remoteArchivePath.startsWith('/tmp/sl-cloud-bk-')) {
      throw codedError('cloud-backup.bad-remote-archive', `非法远端归档路径: ${remoteArchivePath}`);
    }

    const archiveName = `cloud-backup-${stampTag}.tar.gz`;
    const localArchive = path.join(snapshotsDir, archiveName);
    const localTmp = `${localArchive}.tmp-${process.pid}`;
    try { fs.rmSync(localTmp, { force: true }); } catch {}

    await sftpGet(conn, remoteArchivePath, localTmp);
    const actualSha256 = sha256File(localTmp);
    if (actualSha256 !== snapInfo.sha256) {
      try { fs.rmSync(localTmp, { force: true }); } catch {}
      throw codedError('cloud-backup.sha-mismatch', `下载校验失败：本地 ${actualSha256.slice(0, 12)} ≠ 远端 ${String(snapInfo.sha256).slice(0, 12)}`);
    }
    fs.renameSync(localTmp, localArchive);

    const latestTmp = `${latestDir}.tmp-${process.pid}`;
    removeDirTreeSync(latestTmp);
    fs.mkdirSync(latestTmp, { recursive: true });
    const untar = spawnSync('tar', ['-xzf', localArchive, '-C', latestTmp], {
      encoding: 'utf8',
      windowsHide: true,
    });
    if (untar.error || untar.status !== 0) {
      removeDirTreeSync(latestTmp);
      throw codedError('cloud-backup.untar-failed', `本地解包失败: ${untar.error?.message || untar.stderr || untar.status}`);
    }

    let localChecks;
    try {
      localChecks = verifyExtractedBackups(latestTmp);
      const required = new Set([...(fpInfo.databases || []), ...(prevState.dbChecks || []).map(x => x.rel)]);
      for (const rel of required) {
        if ((INTEGRITY_DB_PATHS.has(rel) || rel.endsWith('/memory/memory.db')) && !localChecks.some(x => x.rel === rel)) {
          throw codedError('cloud-backup.missing-db', '快照缺少已登记的数据库 ' + rel);
        }
      }
    } catch (err) {
      removeDirTreeSync(latestTmp);
      throw err;
    }
    swapDirAtomic(latestTmp, latestDir);
    sweepStaleSwapDirs(syncRoot);

    const prune = pruneOldSnapshots(snapshotsDir, keep);
    // 快照/VACUUM 可能触发一次 SQLite checkpoint 改变 mtime/wal 状态，复算稳定态指纹避免紧接着的下轮多拉一次
    let finalFingerprint = fpInfo.fingerprint;
    let finalCount = fpInfo.count;
    try {
      const fpAfterRes = await execOn(conn, `echo ${JSON.stringify(fpB64)} | base64 -d | /usr/bin/node -`, { timeoutMs: 20_000 });
      if (fpAfterRes.code === 0) {
        const afterInfo = JSON.parse(fpAfterRes.stdout.trim());
        if (afterInfo?.fingerprint) {
          finalFingerprint = afterInfo.fingerprint;
          finalCount = afterInfo.count ?? finalCount;
        }
      }
    } catch {}

    const now = Date.now();
    const nextState = {
      lastBackupAt: now,
      lastCheckedAt: now,
      lastRemoteFingerprint: finalFingerprint,
      lastFileCount: finalCount,
      lastArchive: archiveName,
      lastArchivePath: localArchive,
      lastArchiveSha256: actualSha256,
      lastArchiveBytes: fs.statSync(localArchive).size,
      dbChecks: localChecks,
      keptSnapshots: prune.kept,
      lastError: null,
    };
    writeJsonAtomic(stateFile, nextState);
    const reported = await publishBackupHealth(conn,target.remoteDataDir,nextState,latestDir,log);
    log(`[backup] 已完成云端回传备份 -> ${archiveName} (${nextState.lastArchiveBytes} B, ${localChecks.length} 个 SQLite 库校验 ok)`);
    return { ok: true, skipped: false, reported, ...nextState, pruned: prune.removed };
  } catch (err) {
    await publishBackupHealth(conn,target.remoteDataDir,{...prevState,lastError:true,lastCheckedAt:Date.now()},latestDir,log);
    try {
      writeJsonAtomic(stateFile, {
        ...prevState,
        lastCheckedAt: Date.now(),
        lastError: { at: Date.now(), code: err?.code || 'cloud-backup.error', message: err?.message || String(err) },
      });
    } catch {}
    throw err;
  } finally {
    if (remoteArchivePath && remoteArchivePath.startsWith('/tmp/sl-cloud-bk-')) {
      try {
        await execOn(conn, `rm -f ${JSON.stringify(remoteArchivePath)}`, { timeoutMs: 10_000 });
      } catch {}
    }
    try { conn.end(); } catch {}
  }
}

function parseArg(name, fallback = '') {
  const i = process.argv.indexOf(`--${name}`);
  if (i >= 0 && process.argv[i + 1] !== undefined) return process.argv[i + 1];
  return fallback;
}

const isMain = Boolean(
  process.argv[1]
    && path.resolve(process.argv[1]).toLowerCase() === path.resolve(fileURLToPath(import.meta.url)).toLowerCase(),
);
if (isMain) {
  runCloudBackup({
    host: parseArg('host', ''),
    port: Number(parseArg('port', 0)) || 22,
    user: parseArg('user', ''),
    remoteDataDir: parseArg('remote-data', ''),
    syncDirName: parseArg('sync-dir', 'cloud-sync'),
    stateFileName: parseArg('state-name', 'cloud-backup-state.json'),
    keep: Number(parseArg('keep', DEFAULT_KEEP_SNAPSHOTS)) || DEFAULT_KEEP_SNAPSHOTS,
    force: process.argv.includes('--force'),
    log: (line) => console.error(line),
  })
    .then((res) => {
      console.log(JSON.stringify(res, null, 2));
    })
    .catch((err) => {
      console.error('[cloud-backup]', err?.message || err);
      if (err?.hint) console.error('[hint]', err.hint);
      process.exit(1);
    });
}
