import fs from 'node:fs';
import path from 'node:path';
import { pruneEditBackups } from './config.js';

const PROTECTED_SESSION_KEYS = new Set([
  'owner:private',
  'console:main',
  'bili:main',
  'autonomy:free',
  'town:main',
]);

const PROTECTED_SESSION_BASES = new Set([
  'owner_private.json',
  'console_main.json',
  'bili_main.json',
  'autonomy_free.json',
  'town_main.json',
]);

/**
 * 安全自底向上删除目录树（避开 Windows Node 24 非 ASCII 路径下 fs.rmSync 静默失效问题）。
 */
export function removeDirTreeSync(targetPath) {
  if (!targetPath || !fs.existsSync(targetPath)) return false;
  const st = fs.lstatSync(targetPath);
  if (!st.isDirectory() || st.isSymbolicLink()) {
    fs.unlinkSync(targetPath);
    return true;
  }
  for (const name of fs.readdirSync(targetPath)) {
    removeDirTreeSync(path.join(targetPath, name));
  }
  fs.rmdirSync(targetPath);
  return true;
}

function fileSizeSafe(p) {
  try {
    return fs.existsSync(p) ? Number(fs.statSync(p).size) || 0 : 0;
  } catch {
    return 0;
  }
}

function dbFootprint(dbFile) {
  if (!dbFile) return { mainBytes: 0, walBytes: 0, shmBytes: 0, totalBytes: 0 };
  const mainBytes = fileSizeSafe(dbFile);
  const walBytes = fileSizeSafe(`${dbFile}-wal`);
  const shmBytes = fileSizeSafe(`${dbFile}-shm`);
  return {
    mainBytes,
    walBytes,
    shmBytes,
    totalBytes: mainBytes + walBytes + shmBytes,
  };
}

function previewExcessEditBackups(backupsDir, keepPerBase = 30) {
  if (!backupsDir || !fs.existsSync(backupsDir)) return { candidates: 0, bytes: 0 };
  const cap = Math.max(1, Number(keepPerBase) || 30);
  const groups = new Map();
  for (const name of fs.readdirSync(backupsDir)) {
    const m = /^(.+?)\.\d{4}-\d{2}-\d{2}T[\d-]+Z\.bak$/.exec(name);
    if (!m) continue;
    if (!groups.has(m[1])) groups.set(m[1], []);
    groups.get(m[1]).push(name);
  }
  let candidates = 0;
  let bytes = 0;
  for (const names of groups.values()) {
    if (names.length <= cap) continue;
    names.sort();
    for (const name of names.slice(0, names.length - cap)) {
      candidates += 1;
      bytes += fileSizeSafe(path.join(backupsDir, name));
    }
  }
  return { candidates, bytes };
}

function isProtectedSession(fileName, parsedKey = '') {
  const lower = String(fileName || '').toLowerCase();
  if (PROTECTED_SESSION_BASES.has(lower) || lower.startsWith('owner_')) return true;
  const key = String(parsedKey || '').trim();
  if (PROTECTED_SESSION_KEYS.has(key) || key.startsWith('owner:')) return true;
  return false;
}

/**
 * 系统可持续体检与瘦身：
 * - 对 memory.db / work-ledger.db / initiative.db 执行 PRAGMA wal_checkpoint(TRUNCATE) + PRAGMA optimize
 * - 清理超期不活跃的非核心会话（默认 >30 天，严格保护 owner:* / console:main / bili:main / autonomy:free / town:main）
 * - 裁剪 edit-backups 超量历史备份
 */
export function runHousekeeping({
  paths,
  memoryService = null,
  workLedger = null,
  initiativeStore = null,
  logger = null,
  dryRun = false,
  staleSessionDays = 30,
  keepEditBackupsPerBase = 30,
  now = Date.now(),
} = {}) {
  const isDry = Boolean(dryRun);
  const errors = [];
  const dbs = [];
  let dbReclaimedBytes = 0;

  const dbTargets = [];
  if (memoryService) {
    dbTargets.push({
      name: 'memory.db',
      filePath: memoryService.dbFile,
      getConn: () => (typeof memoryService.db === 'function' ? memoryService.db() : null),
    });
  }
  if (workLedger?.db) {
    dbTargets.push({
      name: 'work-ledger.db',
      filePath: workLedger.filePath,
      getConn: () => workLedger.db,
    });
  }
  if (initiativeStore?.db) {
    dbTargets.push({
      name: 'initiative.db',
      filePath: initiativeStore.filePath,
      getConn: () => initiativeStore.db,
    });
  }

  for (const t of dbTargets) {
    const before = dbFootprint(t.filePath);
    let checkpointed = false;
    let optimized = false;
    let error = '';
    if (!isDry) {
      try {
        const conn = t.getConn();
        if (conn && typeof conn.exec === 'function') {
          conn.exec('PRAGMA wal_checkpoint(TRUNCATE); PRAGMA optimize;');
          checkpointed = true;
          optimized = true;
        }
      } catch (err) {
        error = err?.message ?? String(err);
        errors.push(`${t.name}: ${error}`);
      }
    }
    const after = isDry ? before : dbFootprint(t.filePath);
    const reclaimedBytes = Math.max(0, before.totalBytes - after.totalBytes);
    dbReclaimedBytes += reclaimedBytes;
    dbs.push({
      name: t.name,
      beforeBytes: before.totalBytes,
      afterBytes: after.totalBytes,
      walBeforeBytes: before.walBytes,
      walAfterBytes: after.walBytes,
      reclaimedBytes,
      checkpointed,
      optimized,
      ...(error ? { error } : {}),
    });
  }

  const staleMs = Math.max(1, Number(staleSessionDays) || 30) * 86_400_000;
  const sessions = {
    scanned: 0,
    protected: 0,
    pruned: 0,
    reclaimedBytes: 0,
    candidates: [],
  };
  if (paths?.sessionsDir && fs.existsSync(paths.sessionsDir)) {
    for (const name of fs.readdirSync(paths.sessionsDir)) {
      if (!name.endsWith('.json')) continue;
      sessions.scanned += 1;
      const fullPath = path.join(paths.sessionsDir, name);
      try {
        const st = fs.statSync(fullPath);
        let parsed = null;
        try { parsed = JSON.parse(fs.readFileSync(fullPath, 'utf8')); } catch {}
        const sessionKey = String(parsed?.sessionKey || '');
        if (isProtectedSession(name, sessionKey)) {
          sessions.protected += 1;
          continue;
        }
        const lastAt = Number(parsed?.updatedAt) || Number(st.mtimeMs) || 0;
        if (lastAt > 0 && now - lastAt >= staleMs) {
          const sz = Number(st.size) || 0;
          sessions.candidates.push(sessionKey || name);
          sessions.reclaimedBytes += sz;
          sessions.pruned += 1;
          if (!isDry) fs.unlinkSync(fullPath);
        }
      } catch (err) {
        errors.push(`session ${name}: ${err?.message ?? String(err)}`);
      }
    }
  }

  let editBackups = { pruned: 0, reclaimedBytes: 0 };
  if (paths?.editBackupsDir && fs.existsSync(paths.editBackupsDir)) {
    if (isDry) {
      const prev = previewExcessEditBackups(paths.editBackupsDir, keepEditBackupsPerBase);
      editBackups = { pruned: prev.candidates, reclaimedBytes: prev.bytes };
    } else {
      editBackups = pruneEditBackups(paths.editBackupsDir, { keepPerBase: keepEditBackupsPerBase });
    }
  }

  const mem = process.memoryUsage();
  const totalReclaimedBytes = dbReclaimedBytes + sessions.reclaimedBytes + editBackups.reclaimedBytes;
  const report = {
    ok: errors.length === 0,
    at: now,
    dryRun: isDry,
    memory: {
      rssMb: Math.round(mem.rss / 1048576),
      heapUsedMb: Math.round(mem.heapUsed / 1048576),
    },
    dbs,
    sessions,
    editBackups,
    totalReclaimedBytes,
    errors,
  };

  if (errors.length) {
    logger?.warn?.('system', 'housekeeping.partial_error', { dryRun: isDry, errors });
  } else if (!isDry && (totalReclaimedBytes > 0 || sessions.pruned > 0 || editBackups.pruned > 0)) {
    logger?.info?.('system', 'housekeeping.done', {
      totalReclaimedBytes,
      prunedSessions: sessions.pruned,
      prunedEditBackups: editBackups.pruned,
    });
  }
  return report;
}
