import fs from 'node:fs';
import path from 'node:path';
import { sendJson, readJsonBody } from '../http-util.js';
import { redactConfig } from '../../core/config.js';
import { removeDirTreeSync } from '../../core/maintenance.js';
import { importFromOldStellar } from '../../scripts/import-from-stellar.mjs';
import { getAutostartStatus, installAutostart, uninstallAutostart } from '../../scripts/service-ctl.mjs';

const SAFE_BACKUP_NAME_RE = /^snapshot-[0-9T-]{10,30}$/;

function createSnapshotArchive({ paths, memoryService, workLedger = null, initiativeStore = null, cfg, stampOffsetMs = 0 }) {
  const stamp = new Date(Date.now() + stampOffsetMs).toISOString().replace(/[:.]/g, '-').slice(0, 19);
  let name = `snapshot-${stamp}`;
  let suffix = 1;
  while (fs.existsSync(path.join(paths.dbBackupsDir, name)) && suffix < 50) {
    name = `snapshot-${stamp}-${suffix++}`;
  }
  const dst = path.join(paths.dbBackupsDir, name);
  fs.mkdirSync(dst, { recursive: true });
  if (fs.existsSync(paths.configFile)) fs.copyFileSync(paths.configFile, path.join(dst, 'config.json'));
  if (fs.existsSync(paths.safetyFile)) fs.copyFileSync(paths.safetyFile, path.join(dst, 'safety-boundary.md'));
  const dbFile = memoryService.dbFile;
  if (fs.existsSync(dbFile)) {
    memoryService.db().exec(`VACUUM INTO '${path.join(dst, 'memory.db').replace(/'/g, "''")}'`);
  }
  if (workLedger?.db && fs.existsSync(workLedger.filePath)) {
    workLedger.db.exec(`VACUUM INTO '${path.join(dst, 'work-ledger.db').replace(/'/g, "''")}'`);
  }
  if (initiativeStore?.db && fs.existsSync(initiativeStore.filePath)) {
    initiativeStore.db.exec(`VACUUM INTO '${path.join(dst, 'initiative.db').replace(/'/g, "''")}'`);
  }
  return { name, dst, characterId: cfg.characterId };
}

export async function handleOpsRoutes({ req, res, url, app, auth }) {
  const { paths, logger, memoryService } = app;
  if (url.pathname === '/api/ops/deepseek-balance' && req.method === 'GET') {
    res.setHeader('Cache-Control','private, no-store');
    if (!auth?.isAuthed?.(req)) return sendJson(res,401,{ok:false,code:'unauthorized'});
    const balance = await app.deepseekBalance?.status?.();
    return sendJson(res,200,balance || {status:'unknown',amountText:null,low:null,reason:'unavailable'});
  }


  if (url.pathname === '/api/ops/service' && req.method === 'GET') {
    const cfg = app.getConfig();
    return sendJson(res, 200, {
      ok: true,
      pid: process.pid,
      uptimeSec: Math.round(process.uptime()),
      memoryMb: Math.round(process.memoryUsage().rss / 1048576),
      managedByWatchdog: Boolean(app.managedByWatchdog),
      watchdogPid: app.watchdogPid || null,
      autostart: getAutostartStatus(),
      port: app.consolePort || Number(cfg.console?.port) || 3400,
      startedAt: app.startedAt || 0,
    });
  }

  if (url.pathname === '/api/ops/service/restart' && req.method === 'POST') {
    if (!auth.requireLocalOrAllowedWrite(req, res)) return true;
    logger.audit('service.restart', { pid: process.pid, managedByWatchdog: Boolean(app.managedByWatchdog) });
    sendJson(res, 200, { ok: true, restarting: true, managedByWatchdog: Boolean(app.managedByWatchdog) });
    setTimeout(() => {
      if (typeof app.requestRestart === 'function') {
        app.requestRestart().catch(() => {});
      }
    }, 300);
    return true;
  }

  if (url.pathname === '/api/ops/service/reload' && req.method === 'POST') {
    if (!auth.requireLocalOrAllowedWrite(req, res)) return true;
    const next = app.reloadConfig();
    logger.audit('service.reload_config', { characterId: next.characterId });
    return sendJson(res, 200, { ok: true, characterId: next.characterId, model: next.model?.model, config: redactConfig(next) });
  }

  if (url.pathname === '/api/ops/service/autostart' && req.method === 'POST') {
    if (!auth.requireLocalOrAllowedWrite(req, res)) return true;
    const body = await readJsonBody(req);
    const enabled = Boolean(body.enabled);
    const info = enabled ? installAutostart() : uninstallAutostart();
    logger.audit('service.autostart', { enabled, installed: info.installed });
    return sendJson(res, 200, { ok: true, autostart: info });
  }

  if (url.pathname === '/api/ops/raw-config' && req.method === 'GET') {
    return sendJson(res, 200, { ok: true, config: redactConfig(app.getConfig()) });
  }

  if (url.pathname === '/api/ops/raw-config' && req.method === 'POST') {
    if (!auth.requireLocalOrAllowedWrite(req, res)) return true;
    const body = await readJsonBody(req, 512 * 1024);
    const patch = body.config && typeof body.config === 'object' && !Array.isArray(body.config)
      ? body.config
      : (body && typeof body === 'object' && !Array.isArray(body) ? body : null);
    if (!patch) return sendJson(res, 400, { ok: false, message: '请提供合法的 JSON 配置对象' });
    const next = app.updateConfig(patch);
    logger.audit('config.raw_save', { keys: Object.keys(patch) });
    return sendJson(res, 200, { ok: true, config: redactConfig(next) });
  }

  if (url.pathname === '/api/logs' && req.method === 'GET') {
    const channel = url.searchParams.get('channel') || 'brain';
    const q = String(url.searchParams.get('q') || '').toLowerCase();
    const limit = Math.max(10, Math.min(300, Number(url.searchParams.get('limit')) || 100));
    let rows = logger.readRecent(channel, limit);
    if (q) rows = rows.filter((r) => JSON.stringify(r).toLowerCase().includes(q));
    return sendJson(res, 200, { ok: true, channel, rows });
  }

  if (url.pathname === '/api/backups' && req.method === 'GET') {
    fs.mkdirSync(paths.dbBackupsDir, { recursive: true });
    const snapshots = fs.readdirSync(paths.dbBackupsDir, { withFileTypes: true })
      .filter((d) => d.isDirectory() && SAFE_BACKUP_NAME_RE.test(d.name))
      .map((d) => {
        const dir = path.join(paths.dbBackupsDir, d.name);
        const st = fs.statSync(dir);
        return { name: d.name, at: st.mtimeMs, files: fs.readdirSync(dir) };
      })
      .sort((a, b) => b.at - a.at);
    const edits = fs.existsSync(paths.editBackupsDir)
      ? fs.readdirSync(paths.editBackupsDir).slice(-20).reverse()
      : [];
    return sendJson(res, 200, { ok: true, snapshots, recentEditBackups: edits });
  }

  if (url.pathname === '/api/backups/create' && req.method === 'POST') {
    if (!auth.requireLocalOrAllowedWrite(req, res)) return true;
    const created = createSnapshotArchive({
      paths,
      memoryService,
      workLedger: app.workLedger,
      initiativeStore: app.initiativeStore,
      cfg: app.getConfig(),
    });
    logger.audit('backup.create', { name: created.name, characterId: created.characterId });
    return sendJson(res, 200, { ok: true, name: created.name });
  }

  if (url.pathname === '/api/backups/restore' && req.method === 'POST') {
    if (!auth.requireLocalOrAllowedWrite(req, res)) return true;
    const body = await readJsonBody(req);
    const name = String(body.name || '');
    const confirm = String(body.confirm || '');
    if (!SAFE_BACKUP_NAME_RE.test(name) || confirm !== name) {
      return sendJson(res, 400, { ok: false, message: '恢复快照需提供合法快照名且 confirm 与之完全一致' });
    }
    const srcDir = path.join(paths.dbBackupsDir, name);
    if (!fs.existsSync(srcDir)) return sendJson(res, 404, { ok: false, message: '快照不存在' });

    const pre = createSnapshotArchive({
      paths,
      memoryService,
      workLedger: app.workLedger,
      initiativeStore: app.initiativeStore,
      cfg: app.getConfig(),
      stampOffsetMs: -1000,
    });
    const restored = [];

    const cfgSrc = path.join(srcDir, 'config.json');
    if (fs.existsSync(cfgSrc)) {
      fs.copyFileSync(cfgSrc, paths.configFile);
      restored.push('config.json');
    }
    const safetySrc = path.join(srcDir, 'safety-boundary.md');
    if (fs.existsSync(safetySrc)) {
      fs.copyFileSync(safetySrc, paths.safetyFile);
      restored.push('safety-boundary.md');
    }

    const nextCfg = app.reloadConfig();
    const dbSrc = path.join(srcDir, 'memory.db');
    if (fs.existsSync(dbSrc)) {
      memoryService.close();
      const dbDst = memoryService.dbFile;
      fs.mkdirSync(path.dirname(dbDst), { recursive: true });
      for (const suf of ['-wal', '-shm']) {
        if (fs.existsSync(dbDst + suf)) fs.rmSync(dbDst + suf, { force: true });
      }
      fs.copyFileSync(dbSrc, dbDst);
      memoryService.syncConfig(nextCfg);
      restored.push('memory.db');
    }

    logger.audit('backup.restore', { name, preBackup: pre.name, restored });
    return sendJson(res, 200, { ok: true, restoredName: name, preBackup: pre.name, restored });
  }

  if (url.pathname === '/api/backups/delete' && req.method === 'POST') {
    if (!auth.requireLocalOrAllowedWrite(req, res)) return true;
    const body = await readJsonBody(req);
    const name = String(body.name || '');
    const confirm = String(body.confirm || '');
    if (!SAFE_BACKUP_NAME_RE.test(name) || confirm !== name) {
      return sendJson(res, 400, { ok: false, message: '删除备份需提供合法快照名且 confirm 与之完全一致' });
    }
    const target = path.join(paths.dbBackupsDir, name);
    if (!fs.existsSync(target)) return sendJson(res, 404, { ok: false, message: '快照不存在' });
    removeDirTreeSync(target);
    logger.audit('backup.delete', { name });
    return sendJson(res, 200, { ok: true, deleted: name });
  }

  if (url.pathname === '/api/ops/housekeeping' && req.method === 'POST') {
    if (!auth.requireLocalOrAllowedWrite(req, res)) return true;
    if (typeof app.runHousekeeping !== 'function') {
      return sendJson(res, 501, { ok: false, message: '系统维护模块不可用' });
    }
    const body = await readJsonBody(req);
    const report = await app.runHousekeeping({ dryRun: Boolean(body?.dryRun) });
    logger.audit('ops.housekeeping', {
      dryRun: report.dryRun,
      totalReclaimedBytes: report.totalReclaimedBytes,
      prunedSessions: report.sessions?.pruned || 0,
      prunedEditBackups: report.editBackups?.pruned || 0,
    });
    return sendJson(res, 200, report);
  }

  if (url.pathname === '/api/import-stellar' && req.method === 'POST') {
    if (!auth.requireLocalOrAllowedWrite(req, res)) return true;
    const resImport = importFromOldStellar({ targetDataDir: paths.dataDir });
    app.reloadConfig();
    logger.audit('import.old-stellar', { imported: resImport.imported.length });
    return sendJson(res, 200, { ok: true, ...resImport });
  }

  return false;
}
