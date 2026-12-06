#!/usr/bin/env node
/**
 * 服务器端夜间作业（由 cron 调用）：把 inbox 里所有「已上传、还没跑」的包跑一遍。
 *
 * 用法（cron 里）：
 *   cd /opt/stellar-lite && STELLAR_LITE_HOME=/var/lib/stellar-lite node scripts/maint/server-nightly.mjs
 *
 * 每个包产出一份 out/<bundle>.db，并在旁边写 <bundle>.json（run-once 的完整返回），
 * 本地 pull 时把 .db 拿回去、把 .json 记进历史（用来看 usage/警告）。
 * 失败不删包、不写 out，日志里留 ok:false 与错误码，下次 cron 会重试。
 */
import fs from 'node:fs';
import path from 'node:path';
import { createPaths, ensureDataDirs } from '../../core/paths.js';
import { readConfig } from '../../core/config.js';
import { runMaintenanceOnce } from './run-once.mjs';

function log(line) {
  console.log('[' + new Date().toISOString() + '] ' + line);
}

async function main() {
  const maxBundles = Math.max(1, Number(process.argv[2] || process.env.STELLAR_MAINT_MAX || 3));
  const paths = ensureDataDirs(createPaths());
  const cfg = readConfig(paths);
  const rc = cfg?.memory?.remoteMaintenance && typeof cfg.memory.remoteMaintenance === 'object' ? cfg.memory.remoteMaintenance : {};
  const jobs = Array.isArray(rc.jobs) && rc.jobs.length ? rc.jobs.map(String) : ['dream', 'review', 'profile'];
  const base = path.join(paths.dataDir, 'maint');
  const inbox = path.join(base, 'inbox');
  const out = path.join(base, 'out');
  fs.mkdirSync(inbox, { recursive: true });
  fs.mkdirSync(out, { recursive: true });

  const bundles = fs.readdirSync(inbox, { withFileTypes: true })
    .filter((d) => d.isDirectory() && d.name.startsWith('bundle-'))
    .map((d) => d.name)
    .sort();

  const candidates = bundles.filter((name) => {
    const manifest = path.join(inbox, name, 'manifest.json');
    if (!fs.existsSync(manifest)) return false;
    return !fs.existsSync(path.join(out, name + '.db'));
  });

  log('待跑 ' + candidates.length + ' 个（共 ' + bundles.length + ' 个包），本次最多 ' + maxBundles + ' 个，jobs=' + jobs.join('/'));
  if (!candidates.length) {
    console.log(JSON.stringify({ ok: true, ran: 0, pending: 0 }));
    return 0;
  }

  let ran = 0;
  let failed = 0;
  for (const name of candidates.slice(0, maxBundles)) {
    const workDir = path.join(inbox, name);
    const outDb = path.join(out, name + '.db');
    const sidecar = path.join(out, name + '.json');
    log('开跑 ' + name);
    let res;
    try {
      res = await runMaintenanceOnce({ workDir, outDbFile: outDb, jobs, log: (line) => log('  ' + line) });
    } catch (err) {
      res = { ok: false, code: err?.code || 'maint.crash', error: String(err?.message ?? err), hint: err?.hint || '' };
    }
    if (res.ok) {
      fs.writeFileSync(sidecar, JSON.stringify(res, null, 2), 'utf8');
      ran += 1;
      log('完成 ' + name + ' → ' + outDb + '（' + Math.round((res.durationMs || 0) / 1000) + 's）');
    } else {
      failed += 1;
      log('失败 ' + name + ' · ' + (res.code || '') + ' · ' + (res.error || ''));
    }
    console.log(JSON.stringify({ ok: Boolean(res.ok), bundle: name, code: res.code || '', error: res.error || '', usage: res.usage || null, durationMs: res.durationMs || 0 }));
  }
  console.log(JSON.stringify({ ok: failed === 0, ran, failed, remaining: Math.max(0, candidates.length - ran - failed) }));
  return failed === 0 ? 0 : 2;
}

main()
  .then((code) => process.exit(code))
  .catch((err) => {
    log('崩溃 ' + (err?.code || '') + '：' + String(err?.message ?? err));
    process.exit(1);
  });
