#!/usr/bin/env node
// Local-only diagnostics. Never prints account, credentials, message contents or internal error strings.
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPaths } from '../core/paths.js';

export function backupTarget(role, paths = createPaths()) {
  if (!['cetus','vela'].includes(role)) throw new Error('未知角色');
  const suffix = role === 'vela' ? '-vela' : '';
  return {
    role, latest:path.join(paths.backupsDir,'cloud-sync'+suffix,'latest'),
    state:path.join(paths.stateDir,'cloud-backup-state'+suffix+'.json'),
    stores:{
      ['characters/'+role+'/memory/memory.db']:'topic',
      'work/work-ledger.db':'work_items',
      'initiative/initiative.db':'candidates',
      'state/reminders.db':'reminders',
    },
  };
}

export function backupCoverage(target, now = Date.now()) {
  let info = {};
  let status = 'ok';
  try { info = JSON.parse(fs.readFileSync(target.state,'utf8')) || {}; }
  catch { status = 'missing_or_invalid_state'; }
  const checked = Number(info.lastCheckedAt) || 0;
  const saved = Number(info.lastBackupAt) || 0;
  const stores = Object.keys(target.stores).map(rel => {
    const reported = Array.isArray(info.dbChecks) && info.dbChecks.find(d => d.rel === rel && d.integrity === 'ok');
    const st = fs.lstatSync(path.join(target.latest, rel),{throwIfNoEntry:false});
    const present = Boolean(st?.isFile() && st.size > 0);
    return { rel, present, verifiedAtBackup: !!(present && reported && Number(reported.bytes) === st.size) };
  });
  if (status === 'ok') {
    if (info.lastError) status = 'last_check_failed';
    else if (!saved || stores.some(x => !x.verifiedAtBackup)) status = 'coverage_gap';
    else if (!checked || now - checked > 45*60000) status = 'stale_check';
  }
  return { role:target.role, status, lastCheck:checked ? new Date(checked).toISOString() : null,
    lastSnapshot:saved ? new Date(saved).toISOString() : null, stores };
}
function portOpen(port) {
  return new Promise(resolve => {
    const socket = net.createConnection({host:'127.0.0.1',port});
    const finish = open => { socket.destroy(); resolve([port,open]); };
    socket.setTimeout(1500);
    socket.once('connect',()=>finish(true));
    socket.once('timeout',()=>finish(false));
    socket.once('error',()=>finish(false));
  });
}
export async function localReport(paths = createPaths()) {
  const ports = await Promise.all([3401,3411,3000,3001,3002,3003,8791,8792].map(portOpen));
  return {
    sampledAt:new Date().toISOString(), tcpListenersOnly:Object.fromEntries(ports),
    workerGuard:fs.existsSync(path.join(paths.stateDir,'enable-workers')),
    backups:['cetus','vela'].map(role=>backupCoverage(backupTarget(role,paths))),
  };
}
if (process.argv[1] && path.resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  const data = await localReport();
  console.log(JSON.stringify(data,null,2));
  if (data.backups.some(x=>x.status!=='ok') || Object.entries(data.tcpListenersOnly).some(([p,x]) => !x && (data.workerGuard || Number(p)<8791))) process.exitCode = 1;
}
