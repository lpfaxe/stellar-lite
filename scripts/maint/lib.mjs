import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export const MANIFEST_VERSION = 1;

export function codedError(code, message, hint = '') {
  return Object.assign(new Error(message), { code, hint });
}

export function stamp(at = Date.now()) {
  return new Date(at).toISOString().replace(/[:.]/g, '-');
}

export function sha256File(file) {
  const h = crypto.createHash('sha256');
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.allocUnsafe(1024 * 1024);
    let n = 0;
    // eslint-disable-next-line no-cond-assign
    while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) h.update(buf.subarray(0, n));
  } finally {
    fs.closeSync(fd);
  }
  return h.digest('hex');
}

export function fileSize(file) {
  try { return fs.statSync(file).size; } catch { return -1; }
}

export function readJson(file, fallback = null) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

export function writeJsonAtomic(file, data, { mode = 0o600 } = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp-' + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { encoding: 'utf8', mode });
  fs.renameSync(tmp, file);
  try { fs.chmodSync(file, mode); } catch {}
  return file;
}

/**
 * 用 SQLite 的 VACUUM INTO 生成一致性快照（WAL 模式下直接 copy 文件会拿到半个事务）。
 * 返回 { outFile, bytes, sha256 }。
 */
export function snapshotDb({ srcDbFile, outFile }) {
  if (!srcDbFile || !fs.existsSync(srcDbFile)) {
    throw codedError('maint.db-missing', '找不到记忆库：' + String(srcDbFile || '(空)'), '先正常启动一次服务，确认 data/characters/<角色>/memory/memory.db 存在');
  }
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  try { fs.rmSync(outFile, { force: true }); } catch {}
  const db = new DatabaseSync(srcDbFile);
  try {
    db.prepare('VACUUM INTO ?').run(outFile);
  } finally {
    db.close();
  }
  return { outFile, bytes: fileSize(outFile), sha256: sha256File(outFile) };
}

export function integrityCheck(file) {
  const db = new DatabaseSync(file);
  try {
    const row = db.prepare('PRAGMA integrity_check').get();
    const value = String(row?.integrity_check ?? Object.values(row || {})[0] ?? '');
    return { ok: value === 'ok', value };
  } finally {
    db.close();
  }
}

export function buildManifest({ baseHash, dbBytes, characterId, createdAt = Date.now(), jobNames = [], host = '', extra = {} }) {
  return {
    manifestVersion: MANIFEST_VERSION,
    baseHash,
    dbBytes,
    characterId: String(characterId || ''),
    createdAt,
    createdAtIso: new Date(createdAt).toISOString(),
    host: String(host || ''),
    jobNames: Array.isArray(jobNames) ? jobNames : [],
    ...extra,
  };
}

export function assertManifest(manifest) {
  if (!manifest || typeof manifest !== 'object') {
    throw codedError('maint.bad-manifest', '交接清单缺失或无法解析', '重新执行一次维护交接（sync pre-start）');
  }
  if (Number(manifest.manifestVersion) !== MANIFEST_VERSION) {
    throw codedError('maint.bad-manifest', '交接清单版本不符：' + manifest.manifestVersion, '两端代码版本需一致（服务器与本地都更新到同一提交）');
  }
  if (!/^[0-9a-f]{64}$/.test(String(manifest.baseHash || ''))) {
    throw codedError('maint.bad-manifest', '交接清单里的 baseHash 不合法', '重新生成快照');
  }
  return manifest;
}

/**
 * 把服务器算完的库装回来。expectHash 必须是「快照时本地库」的 sha256：
 * 对不上说明她在维护期间又聊了新内容，此时覆盖会丢数据，直接拒绝。
 */
export function installDb({ resultDbFile, targetDbFile, backupDir = '', expectHash = '', log = () => {} }) {
  if (!fs.existsSync(resultDbFile)) {
    throw codedError('maint.no-result', '没有拿到维护结果库：' + resultDbFile, '检查服务器上的 maint/out 目录与 ssh 权限');
  }
  const integrity = integrityCheck(resultDbFile);
  if (!integrity.ok) {
    throw codedError('maint.bad-result', '维护结果库完整性校验失败：' + integrity.value, '丢弃这次结果，保留本地库；检查服务器磁盘与 node 版本');
  }
  const actual = fs.existsSync(targetDbFile) ? sha256File(targetDbFile) : '';
  if (expectHash && actual !== expectHash) {
    throw codedError(
      'maint.local-changed',
      '本地记忆库在维护期间被写入过，拒绝覆盖（本地 ' + actual.slice(0, 12) + ' ≠ 快照 ' + String(expectHash).slice(0, 12) + '）',
      '这是保护不是故障：关掉正在聊的服务后重跑一次交接，或下次启动会自动重来',
    );
  }
  let backupFile = '';
  if (fs.existsSync(targetDbFile)) {
    const dir = backupDir || path.join(path.dirname(targetDbFile), 'backups');
    fs.mkdirSync(dir, { recursive: true });
    backupFile = path.join(dir, 'memory-' + stamp() + '.db');
    fs.copyFileSync(targetDbFile, backupFile);
  }
  for (const suffix of ['-wal', '-shm']) {
    try { fs.rmSync(targetDbFile + suffix, { force: true }); } catch {}
  }
  const tmp = targetDbFile + '.incoming-' + process.pid;
  fs.copyFileSync(resultDbFile, tmp);
  fs.renameSync(tmp, targetDbFile);
  try { fs.chmodSync(targetDbFile, 0o600); } catch {}
  log('[maint] 已装回维护结果库（备份 ' + (backupFile ? path.basename(backupFile) : '无') + '）');
  return { installed: true, backupFile, resultHash: sha256File(targetDbFile) };
}

export function pruneOldDirs(dir, keep = 3) {
  try {
    const entries = fs.readdirSync(dir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => ({ name: d.name, at: fs.statSync(path.join(dir, d.name)).mtimeMs }))
      .sort((a, b) => b.at - a.at);
    for (const entry of entries.slice(keep)) {
      fs.rmSync(path.join(dir, entry.name), { recursive: true, force: true });
    }
  } catch {}
}
