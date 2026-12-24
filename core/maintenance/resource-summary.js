// Batch4 resource snapshot: bounded metadata reads only. Never hashes payloads, deletes files or scans the backup tree.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
const DAY = 24 * 3600_000;
export const DEFAULT_ROLES = ['cetus', 'vela'];
export const DEFAULT_KEEP = 14;
export const PLANNING_DAILY_BYTES_HINT = 304 * 1024 * 1024;
export const PLANNING_MONTHLY_GB_HINT = 9.1;
const MAX_MANIFEST_BYTES = 32 * 1024 * 1024;
const MAX_COMPLETE_BYTES = 1024 * 1024;
const MAX_INSPECT_PER_ROLE = 80;
const cache = new Map();
const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const finiteDate = (v) => { const ms = Date.parse(String(v || '')); return Number.isFinite(ms) ? ms : null; };
const safeInt = (v) => Number.isSafeInteger(v) && v >= 0 ? v : null;

export function clearResourceSummaryCache() { cache.clear(); }
export function resolveResourceRoot({ root = '', dataDir = '', env = process.env } = {}) {
  if (root) return path.resolve(String(root));
  if (env?.STELLAR_LITE_LOCAL_BACKUP_ROOT) return path.resolve(String(env.STELLAR_LITE_LOCAL_BACKUP_ROOT));
  if (dataDir) { const sibling = path.resolve(String(dataDir), '..', 'local-backups'); if (fs.existsSync(sibling)) return sibling; }
  const defaultRoot = path.join(os.homedir(), 'StellarLiteBackups');
  if (fs.existsSync(defaultRoot)) return defaultRoot;
  return dataDir ? path.resolve(String(dataDir), '..', 'local-backups') : defaultRoot;
}

function readBoundedJson(file, maxBytes) {
  try { const st = fs.lstatSync(file); if (!st.isFile() || st.isSymbolicLink() || st.size > maxBytes) return null; const raw = fs.readFileSync(file); if (raw.length > maxBytes) return null; return { raw, json: JSON.parse(raw.toString('utf8')) }; } catch { return null; }
}
function roleInventory(root, role, { keep, now, windowDays }) {
  const base = path.join(root, role); const batchesDir = path.join(base, 'batches'); let dates = [];
  try { dates = fs.readdirSync(batchesDir, { withFileTypes: true }); } catch { return null; }
  const found = [];
  for (const dd of dates) {
    if (!dd.isDirectory() || dd.isSymbolicLink() || !/^\d{4}-\d{2}-\d{2}$/.test(dd.name)) continue;
    let children = []; try { children = fs.readdirSync(path.join(batchesDir, dd.name), { withFileTypes: true }); } catch { continue; }
    for (const bd of children) {
      if (!bd.isDirectory() || bd.isSymbolicLink()) continue; const dir = path.join(batchesDir, dd.name, bd.name); const completePath = path.join(dir, 'COMPLETE.json');
      try { const cs = fs.lstatSync(completePath); if (!cs.isFile() || cs.isSymbolicLink() || cs.size > MAX_COMPLETE_BYTES) continue; } catch { continue; }
      found.push({ dir, date: dd.name, batchId: bd.name });
    }
  }
  found.sort((a, b) => String(b.date + b.batchId).localeCompare(String(a.date + a.batchId)));
  const inspected = found.slice(0, MAX_INSPECT_PER_ROLE); let valid = 0, invalid = 0, lastBackupAt = null, growth = 0; let latestValidAt = null; let sawInvalidInWindow = false; const from = now - Math.max(1, Number(windowDays) || 7) * DAY;
  const details = [];
  for (const item of inspected) {
    const completeFile = readBoundedJson(path.join(item.dir, 'COMPLETE.json'), MAX_COMPLETE_BYTES); const c = completeFile?.json || null; const completeMs = c ? finiteDate(c.completedAt) : null;
    if (completeMs !== null) { if (lastBackupAt === null || completeMs > lastBackupAt) lastBackupAt = completeMs; }
    let why = ''; let manifestBytes = null; let totalsBytes = null;
    if (!c) why = 'complete_unreadable';
    else if (c.format !== 'stellar-local-backup-complete' || c.version !== 1 || c.role !== role || c.batchId !== item.batchId || completeMs === null) why = 'complete_invalid';
    else {
      const mf = readBoundedJson(path.join(item.dir, 'manifest.json'), MAX_MANIFEST_BYTES); const m = mf?.json || null; manifestBytes = mf?.raw?.length ?? null;
      if (!m) why = 'manifest_unreadable';
      else if (m.format !== 'stellar-local-backup' || m.manifestVersion !== 1 || m.role !== role || m.batchId !== item.batchId || finiteDate(m.createdAt) === null || !Array.isArray(m.files) || !Array.isArray(m.exclusions) || safeInt(m?.totals?.bytes) === null) why = 'manifest_invalid';
      else if (manifestBytes !== c.manifestBytes || sha256(mf.raw) !== c.manifestSha256) why = 'complete_mismatch';
      else totalsBytes = m.totals.bytes;
    }
    const ok = !why;
    if (ok) { valid += 1; latestValidAt = latestValidAt === null ? completeMs : Math.max(latestValidAt, completeMs); if (completeMs >= from && completeMs <= now) growth += totalsBytes; }
    else { invalid += 1; if (completeMs !== null && completeMs >= from && completeMs <= now) sawInvalidInWindow = true; }
    details.push({ batchId: item.batchId, dir: 'batches/' + item.date + '/' + item.batchId, completedAt: completeMs, bytes: totalsBytes, valid: ok, reason: why || undefined });
  }
  const truncated = found.length > inspected.length; const completeMarkers = found.length;
  return { role, completeMarkers, inspected: inspected.length, recoverableBatches: valid, invalidBatches: invalid, truncated, lastBackupAt, lastValidBackupAt: latestValidAt, growthBytes: growth, growthKnown: !truncated && !sawInvalidInWindow,
    candidateBatches: Math.max(0, valid - Math.max(1, Number(keep) || DEFAULT_KEEP)), newest: details[0] ? { batchId: details[0].batchId, completedAt: details[0].completedAt, bytes: details[0].bytes, valid: details[0].valid } : null };
}

function readDiskSpace(root) {
  try { let cur = path.resolve(root); for (let i = 0; i < 10 && !fs.existsSync(cur); i += 1) { const up = path.dirname(cur); if (up === cur) break; cur = up; } const st = fs.statfsSync(cur); const totalBytes = Number(st.bsize) * Number(st.blocks); const freeBytes = Number(st.bsize) * Number(st.bavail); if (!Number.isFinite(totalBytes) || !Number.isFinite(freeBytes)) return null; return { freeBytes, totalBytes, drive: path.parse(path.resolve(root)).root.replace(/[\\/]+$/, '') }; } catch { return null; }
}

export function summarizeResources(options = {}) {
  const now = Number(options.now) || Date.now(); const roles = Array.isArray(options.roles) && options.roles.length ? [...new Set(options.roles.map(String))] : DEFAULT_ROLES;
  const keep = Math.max(0, Math.floor(Number(options.keep ?? DEFAULT_KEEP) || 0)) || DEFAULT_KEEP; const windowDays = Math.max(1, Math.min(30, Number(options.windowDays) || 7));
  const ttl = Math.max(0, Number(options.cacheTtlMs ?? 60000) || 0); const useCache = options.cache !== false && ttl > 0;
  const rawRoot = String(options.root || resolveResourceRoot({ dataDir: options.dataDir || '', env: options.env })); const root = path.resolve(rawRoot);
  const key = JSON.stringify([root, roles, keep, windowDays]);
  if (useCache) { const hit = cache.get(key); if (hit && now >= hit.cachedAt && now - hit.cachedAt < ttl) return { ...hit.value, cached: true, cacheAgeMs: now - hit.cachedAt }; }
  const roleReports = []; let anyRoleDir = false;
  for (const role of roles) { try { if (fs.lstatSync(path.join(root, role)).isDirectory()) anyRoleDir = true; } catch {} const r = roleInventory(root, role, { keep, now, windowDays }); if (r) roleReports.push(r); }
  const available = anyRoleDir && roleReports.some(r => r.completeMarkers > 0);
  const disk = available ? readDiskSpace(root) : null;
  let lastBackupAt = null; const growthKnown = roleReports.every(r => r.growthKnown);
  for (const r of roleReports) if (r.lastBackupAt !== null && (lastBackupAt === null || r.lastBackupAt > lastBackupAt)) lastBackupAt = r.lastBackupAt;
  const value = { ok: true, available, generatedAt: now, readOnly: true, deletePerformed: false, root, drive: disk?.drive || path.parse(root).root.replace(/[\\/]+$/, ''), freeBytes: disk?.freeBytes ?? null, totalBytes: disk?.totalBytes ?? null,
    lastBackupAt, lastBackupIso: lastBackupAt ? new Date(lastBackupAt).toISOString() : null,
    recoverableBatches: roleReports.reduce((s, r) => s + r.recoverableBatches, 0), retentionCandidateBatches: roleReports.reduce((s, r) => s + r.candidateBatches, 0),
    sevenDayGrowthBytes: roleReports.reduce((s, r) => s + r.growthBytes, 0), sevenDayGrowthKnown: growthKnown, windowDays, keep,
    roles: roleReports.map(r => ({ role: r.role, completeMarkers: r.completeMarkers, recoverableBatches: r.recoverableBatches, invalidBatches: r.invalidBatches, candidateBatches: r.candidateBatches, growthBytes: r.growthBytes, growthKnown: r.growthKnown, lastBackupAt: r.lastBackupAt, lastValidBackupAt: r.lastValidBackupAt, newest: r.newest })),
    retention: { readOnly: true, keepPerRole: keep, candidateBatches: roleReports.reduce((s, r) => s + r.candidateBatches, 0), note: '只读候选数；不会自动删除。永久删除须另行确认。' },
    planningHint: { bytesPerDay: PLANNING_DAILY_BYTES_HINT, monthlyGb: PLANNING_MONTHLY_GB_HINT, label: '规划参考（非本轮实测）：两角色一天全备约 304 MB，按当前规模约 9.1 GB/月；只提示，不自动删除。' },
    cached: false };
  if (useCache) { cache.set(key, { cachedAt: now, value }); if (cache.size > 24) { for (const k of cache.keys()) { cache.delete(k); if (cache.size <= 24) break; } } }
  return value;
}
