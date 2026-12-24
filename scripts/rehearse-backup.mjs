#!/usr/bin/env node
// Verify an isolated, read-only working copy. No production service or message sender is initialized.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { verifyExtractedBackups } from './cloud-backup.mjs';
import { backupTarget } from './health-local.mjs';

function sha(file) {
  const hash = createHash('sha256');
  const fd = fs.openSync(file,'r');
  try {
    const buf = Buffer.alloc(128*1024);
    let n;
    while ((n = fs.readSync(fd,buf,0,buf.length,null))) hash.update(buf.subarray(0,n));
    return hash.digest('hex');
  } finally { fs.closeSync(fd); }
}

function verifyLayout(root, rel) {
  let file = root;
  for (const part of ['', ...rel.split('/')]) {
    file = path.join(file,part);
    const stat = fs.lstatSync(file,{throwIfNoEntry:false});
    if (!stat || stat.isSymbolicLink()) return false;
  }
  return fs.statSync(file).isFile() && !fs.existsSync(file+'-wal');
}
export function rehearseBackup(role,paths,now = Date.now()) {
  const { latest, stores } = backupTarget(role, paths);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),'sl-drill-'));
  const report = { role, ok:false, checked:[], missingOrUnsafe:[], reminders:null };
  try {
    for (const rel of Object.keys(stores)) {
      if (!verifyLayout(latest,rel)) { report.missingOrUnsafe.push(rel); continue; }
      const src = path.join(latest,rel), dst = path.join(dir,rel);
      fs.mkdirSync(path.dirname(dst), {recursive:true});
      fs.copyFileSync(src,dst,fs.constants.COPYFILE_EXCL);
      if (sha(src) !== sha(dst)) throw new Error('快照在演练过程中变化，请重试');
    }
    const verified = verifyExtractedBackups(dir);
    for (const {rel} of verified) {
      const db = new DatabaseSync(path.join(dir,rel),{readOnly:true});
      try {
        const rows = db.prepare('SELECT COUNT(*) AS n FROM '+stores[rel]).get().n;
        if (rel === 'state/reminders.db') {
          const review = db.prepare("SELECT COUNT(*) AS n FROM reminders WHERE status IN ('unknown','sending','needs_review') OR (status='pending' AND due_at<=?)").get(now);
          const totals = {};
          for (const row of db.prepare('SELECT status, COUNT(*) AS n FROM reminders GROUP BY status').all()) {
            if (['sending','unknown','needs_review','done','sent','failed','pending','cancelled'].includes(row.status)) totals[row.status] = row.n;
          }
          report.reminders = { totals, reviewBeforeRestoring:review.n, automaticDelivery:false };
        }
        report.checked.push({rel,rows,integrity:'ok'});
      } finally { db.close(); }
    }
    report.ok = report.checked.length === Object.keys(stores).length && !report.missingOrUnsafe.length;
    return report;
  } catch (err) {
    report.error = typeof err.code === 'string' ? err.code : 'snapshot_verification_failed';
    return report;
  } finally {
    // Only clean the private directory created above, never the source snapshot.
    fs.rmSync(dir,{recursive:true,force:true,maxRetries:3});
  }
}

if (process.argv[1] && path.resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  const reports = ['cetus','vela'].map(role=>rehearseBackup(role));
  if (process.argv.includes('--record')) {
    for (const report of reports) {
      const root = path.dirname(backupTarget(report.role).latest);
      if (!fs.existsSync(root)) continue;
      const dest = path.join(root,'rehearsal.json');
      const tmp = dest + '.' + process.pid + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify({at:Date.now(),ok:report.ok}), {flag:'wx',mode:0o600});
      fs.renameSync(tmp,dest);
    }
  }
  console.log(JSON.stringify(reports,null,2));
  if (reports.some(r=>!r.ok)) process.exitCode = 1;
}
