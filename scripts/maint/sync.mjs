#!/usr/bin/env node
/**
 * 维护交接（handoff）：把本地记忆库快照送到服务器，在服务器上跑记忆维护，再把结果库装回来。
 *
 * 为什么不是「服务器常驻一份库、本地实时读写」：
 *   同一个 SQLite 只能有一个写者；跨机共享文件锁（SMB/NFS）会写坏库。
 *   所以采用「单写者交接」：交接期间本地服务必须停着，服务器算完、校验哈希、再整体换回。
 *
 * 三段时间线（真正的「夜里在服务器跑」）：
 *   push  关机/收工前：快照上传，记一条 pending（此时本地库再不参与）
 *   （服务器 cron 半夜跑 run-once，产出 out/<bundle>.db）
 *   pull  开机时：本地库哈希仍等于 pending.baseSourceHash → 下载结果、校验、装回
 *
 * 命令：
 *   node scripts/maint/sync.mjs status        看开关、上次交接、pending、本地库哈希
 *   node scripts/maint/sync.mjs push          只上传快照，等服务器半夜跑
 *   node scripts/maint/sync.mjs pull          只取结果（服务器还没跑完就返回 waiting）
 *   node scripts/maint/sync.mjs pre-start     一次性交接（push + 立即在服务器跑 + pull）
 *   node scripts/maint/sync.mjs plan          只打印将要做什么，不传文件
 *   node scripts/maint/sync.mjs local-run     [-s] 不连服务器，在本机跑一次同样的维护（演练/自检）
 */
import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { fileURLToPath } from 'node:url';
import { characterPaths, createPaths, ensureDataDirs } from '../../core/paths.js';
import { readConfig } from '../../core/config.js';
import {
  assertManifest,
  buildManifest,
  codedError,
  installDb,
  integrityCheck,
  pruneOldDirs,
  readJson,
  sha256File,
  snapshotDb,
  stamp,
  writeJsonAtomic,
} from './lib.mjs';
import { runMaintenanceOnce } from './run-once.mjs';
import { authState, connect, execOn, installKeyWithPassword, sftpGet, sftpPut } from './transport.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const DEFAULT_APP_DIR = '/opt/stellar-lite';
const DEFAULT_DATA_DIR = '/var/lib/stellar-lite';
const STATE_KEEP = 20;

function q(value) {
  return "'" + String(value).replace(/'/g, "'\\''") + "'";
}

export function resolveLocalDbFile(paths, cfg) {
  const custom = String(cfg?.memory?.dbFile || '').trim();
  if (custom) {
    const resolved = path.resolve(paths.dataDir, custom);
    const root = path.resolve(paths.dataDir);
    if (resolved !== root && resolved.startsWith(root + path.sep)) return resolved;
  }
  return characterPaths(paths, cfg?.characterId || 'deepseek').memoryDbFile;
}

export function readHandoffConfig() {
  const paths = ensureDataDirs(createPaths());
  const cfg = readConfig(paths);
  const rc = cfg?.memory?.remoteMaintenance && typeof cfg.memory.remoteMaintenance === 'object' ? cfg.memory.remoteMaintenance : {};
  return {
    paths,
    cfg,
    dbFile: resolveLocalDbFile(paths, cfg),
    remote: {
      enabled: rc.enabled === true,
      sshTarget: String(rc.sshTarget || '').trim(),
      keyPath: String(rc.keyPath || '').trim(),
      appDir: String(rc.appDir || DEFAULT_APP_DIR).replace(/\/+$/, ''),
      dataDir: String(rc.dataDir || DEFAULT_DATA_DIR).replace(/\/+$/, ''),
      jobs: Array.isArray(rc.jobs) && rc.jobs.length ? rc.jobs.map(String) : ['dream', 'review', 'profile'],
      timeoutMs: Math.max(60_000, Number(rc.timeoutMs) || 900_000),
      keepSnapshots: Math.max(1, Number(rc.keepSnapshots) || 3),
    },
  };
}

function stateFileOf(paths) {
  return path.join(paths.stateDir, 'maint-handoff.json');
}

export function readHandoffState(paths) {
  return readJson(stateFileOf(paths), { version: 1, lastResultHash: '', lastBaseHash: '', lastInstalledAt: 0, lastRemote: '', pending: null, history: [] }) || {};
}

function saveHandoffState(paths, state) {
  const clean = { ...state, version: 1, history: Array.isArray(state.history) ? state.history.slice(0, STATE_KEEP) : [] };
  writeJsonAtomic(stateFileOf(paths), clean);
  return clean;
}

function pidAlive(pid) {
  try { process.kill(Number(pid), 0); return true; } catch { return false; }
}

function consoleListening(host, port) {
  return new Promise((resolve) => {
    const sock = net.connect({ host, port });
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      try { sock.destroy(); } catch {}
      resolve(value);
    };
    sock.setTimeout(400);
    sock.once('connect', () => finish(true));
    sock.once('timeout', () => finish(false));
    sock.once('error', () => finish(false));
  });
}

/** 本地服务是否还开着；交接必须单写者（库文件只有一个写者）。 */
export async function serviceRunningReason(paths, cfg) {
  const pidFile = path.join(paths.stateDir, 'watchdog.pid');
  if (fs.existsSync(pidFile)) {
    const pid = Number(String(fs.readFileSync(pidFile, 'utf8')).trim());
    if (Number.isFinite(pid) && pidAlive(pid)) return 'watchdog 仍在运行（pid ' + pid + '）';
  }
  // 只有默认数据目录才去探本机控制台；STELLAR_LITE_HOME 指向别处时（演练/测试）不相关
  if (path.resolve(paths.dataDir) !== path.join(REPO_ROOT, 'data')) return '';
  const host = String(cfg?.console?.host || '127.0.0.1');
  const port = Number(process.env.STELLAR_LITE_PORT || cfg?.console?.port || 3400);
  if (await consoleListening(host, port)) return '控制台 ' + host + ':' + port + ' 仍在监听（有进程在用这个记忆库）';
  return '';
}

/** 连服务器；没有密钥但有密码时，先用密码装一次密钥，后续全走密钥（开机自启不需要人守着）。 */
async function connectForHandoff(remote, { paths, log = () => {} }) {
  const auth = authState(paths, remote.keyPath);
  if (!auth.hasKey && auth.hasPassword) {
    log('[maint] 首次登录：用密码装密钥（只此一次，之后全用密钥）…');
    const installed = await installKeyWithPassword(remote, { paths, keyPath: remote.keyPath });
    log('[maint] 密钥已安装：' + installed.keyPath);
  } else if (!auth.hasKey && !auth.hasPassword) {
    throw codedError('maint.ssh-no-key', '既没有登录密钥，也没有密码，无法连服务器',
      '把服务器 root 密码写进 ' + auth.passwordFile + '（权限 600，装好密钥后可删），或设环境变量 STELLAR_SSH_PASSWORD');
  }
  return await connect(remote, { paths, keyPath: remote.keyPath });
}

async function uploadFile(conn, remote, localFile, remoteFile) {
  const dir = path.posix.dirname(remoteFile);
  const mk = await execOn(conn, 'mkdir -p ' + q(dir), { timeoutMs: 30_000 });
  if (mk.code !== 0) throw codedError('maint.remote-failed', '在服务器上建目录失败：' + String(mk.stderr || '').slice(-200), '检查 ' + dir + ' 的权限');
  await sftpPut(conn, localFile, remoteFile);
}

async function downloadFile(conn, remoteFile, localFile) {
  fs.mkdirSync(path.dirname(localFile), { recursive: true });
  await sftpGet(conn, remoteFile, localFile);
  const size = fs.existsSync(localFile) ? fs.statSync(localFile).size : 0;
  if (!size) throw codedError('maint.empty-download', '从服务器拿到的文件是空的：' + remoteFile, '检查服务器磁盘与上一步输出');
  return size;
}

function parseRemoteJson(stdout) {
  const text = Buffer.isBuffer(stdout) ? stdout.toString('utf8') : String(stdout || '');
  const lines = text.trim().split(/\r?\n/).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i].trim();
    if (!line.startsWith('{')) continue;
    try { return JSON.parse(line); } catch {}
  }
  throw codedError('maint.remote-no-json', '服务器没有返回可解析的结果（stdout 尾部：' + text.slice(-200) + '）', '在服务器上手动跑一次 node scripts/maint/run-once.mjs 看真实报错');
}

/** 生成一份待上传的包（快照 + 联系人 + 配置 + 清单），返回本地路径与远端路径。 */
function prepareBundle({ paths, cfg, dbFile, remote, log }) {
  const stagingRoot = path.join(paths.backupsDir, 'maint-handoff');
  const stagingDir = path.join(stagingRoot, 'bundle-' + stamp());
  fs.mkdirSync(stagingDir, { recursive: true });
  log('[maint] 生成本地快照…');
  const snap = snapshotDb({ srcDbFile: dbFile, outFile: path.join(stagingDir, 'memory.db') });
  // 快照之后再算本地库指纹：VACUUM 可能触发 checkpoint，先算会误判「维护期间被改过」
  const baseSourceHash = sha256File(dbFile);

  const bundle = {
    dbFile: path.join(stagingDir, 'memory.db'),
    contactsFile: path.join(stagingDir, 'contacts.json'),
    configFile: path.join(stagingDir, 'config.json'),
    manifestFile: path.join(stagingDir, 'manifest.json'),
  };
  const contactsSrc = path.join(paths.dataDir, 'state', 'contacts.json');
  if (fs.existsSync(contactsSrc)) fs.copyFileSync(contactsSrc, bundle.contactsFile);
  const configSrc = path.join(paths.dataDir, 'config.json');
  if (fs.existsSync(configSrc)) {
    const minimalCfg = {
      characterId: cfg.characterId || 'deepseek',
      selfName: cfg.selfName || 'Cetus',
      ownerQQ: cfg.ownerQQ || '',
      model: cfg.model || {},
      memory: cfg.memory || {},
    };
    writeJsonAtomic(bundle.configFile, minimalCfg, { mode: 0o600 });
  }

  const manifest = buildManifest({
    baseHash: snap.sha256,
    dbBytes: snap.bytes,
    characterId: String(cfg.characterId || 'deepseek'),
    createdAt: Date.now(),
    jobNames: remote.jobs,
    host: String(process.env.COMPUTERNAME || process.env.HOSTNAME || ''),
    extra: { baseSourceHash, hasContacts: fs.existsSync(bundle.contactsFile) },
  });
  writeJsonAtomic(bundle.manifestFile, manifest);
  log('[maint] 快照 ' + snap.bytes + ' B · ' + snap.sha256.slice(0, 12) + ' · 本地指纹 ' + baseSourceHash.slice(0, 12));

  const base = remote.dataDir + '/maint';
  const name = path.basename(stagingDir);
  return {
    stagingRoot,
    stagingDir,
    bundle,
    snap,
    baseSourceHash,
    manifest,
    name,
    remoteDir: base + '/inbox/' + name,
    remoteOut: base + '/out/' + name + '.db',
  };
}

/** 把包传成「数据目录形状」：characters/<id>/memory/memory.db + state/contacts.json + manifest.json。 */
async function uploadBundle(conn, remote, cfg, prepared) {
  const { bundle, remoteDir } = prepared;
  await uploadFile(conn, remote, bundle.dbFile, remoteDir + '/memory.db');
  if (fs.existsSync(bundle.contactsFile)) await uploadFile(conn, remote, bundle.contactsFile, remoteDir + '/contacts.json');
  if (fs.existsSync(bundle.configFile)) await uploadFile(conn, remote, bundle.configFile, remoteDir + '/config.json');
  await uploadFile(conn, remote, bundle.manifestFile, remoteDir + '/manifest.json');
  const charId = String(cfg.characterId || 'deepseek');
  const remoteDb = remoteDir + '/characters/' + charId + '/memory/memory.db';
  const remoteContacts = remoteDir + '/state/contacts.json';
  const cmd = [
    'mkdir -p ' + q(path.posix.dirname(remoteDb)) + ' ' + q(path.posix.dirname(remoteContacts)) + ' ' + q(path.posix.dirname(prepared.remoteOut)),
    'mv -f ' + q(remoteDir + '/memory.db') + ' ' + q(remoteDb),
    fs.existsSync(bundle.contactsFile) ? 'mv -f ' + q(remoteDir + '/contacts.json') + ' ' + q(remoteContacts) : 'true',
  ].join(' && ');
  const res = await execOn(conn, cmd, { timeoutMs: 60_000 });
  if (res.code !== 0) throw codedError('maint.remote-failed', '在服务器上摆数据目录失败：' + String(res.stderr || '').slice(-200), '检查 ' + remoteDir + ' 的权限');
  return { remoteDir, remoteOut: prepared.remoteOut, remoteDb, remoteContacts };
}

export function getHandoffStatus() {
  const { paths, cfg, dbFile, remote } = readHandoffConfig();
  const state = readHandoffState(paths);
  const exists = fs.existsSync(dbFile);
  const currentHash = exists ? sha256File(dbFile) : '';
  const pending = state.pending && typeof state.pending === 'object' ? state.pending : null;
  return {
    ok: true,
    enabled: remote.enabled,
    sshTarget: remote.sshTarget,
    appDir: remote.appDir,
    dataDir: remote.dataDir,
    jobs: remote.jobs,
    characterId: String(cfg.characterId || 'deepseek'),
    dbFile,
    dbExists: exists,
    dbBytes: exists ? fs.statSync(dbFile).size : 0,
    currentHash,
    upToDate: Boolean(currentHash && state.lastResultHash === currentHash),
    pending: pending ? { bundle: pending.bundle, pushedAt: pending.pushedAt, valid: Boolean(currentHash && pending.baseSourceHash === currentHash) } : null,
    lastBaseHash: state.lastBaseHash || '',
    lastResultHash: state.lastResultHash || '',
    lastInstalledAt: state.lastInstalledAt || 0,
    lastRemote: state.lastRemote || '',
    history: Array.isArray(state.history) ? state.history.slice(0, 5) : [],
  };
}

/** 关卡：开关、库存在、单写者、目标。返回 {paths,cfg,dbFile,remote,state} 或一个 ok:false 结果。 */
async function preflight({ allowLocalRun = false } = {}) {
  const { paths, cfg, dbFile, remote } = readHandoffConfig();
  const state = readHandoffState(paths);
  const startedAt = Date.now();
  const fail = (code, error, hint) => ({ ok: false, code, error, hint, durationMs: Date.now() - startedAt });
  if (!remote.enabled && !allowLocalRun) {
    return { skipped: { ok: true, skipped: 'disabled', hint: '要启用：config.json → memory.remoteMaintenance.enabled=true（并填 sshTarget）' } };
  }
  if (!fs.existsSync(dbFile)) {
    return { fail: fail('maint.db-missing', '本地记忆库不存在：' + dbFile, '先正常启动一次本地服务，让它生成记忆库') };
  }
  const runningReason = await serviceRunningReason(paths, cfg);
  if (runningReason) {
    return { fail: fail('maint.service-running', '本地服务还在运行，交接会写坏库：' + runningReason, '先 node scripts/service-ctl.mjs stop，再执行交接') };
  }
  if (!allowLocalRun && !remote.sshTarget) {
    return { fail: fail('maint.no-target', '没有配置 sshTarget', 'config.json → memory.remoteMaintenance.sshTarget = "root@<服务器IP>"') };
  }
  return { paths, cfg, dbFile, remote, state, startedAt };
}

/**
 * push：关机/收工前上传快照，记 pending。服务器半夜由 cron 跑。
 */
export async function runPush({ log = () => {} } = {}) {
  const pre = await preflight();
  if (pre.skipped) return pre.skipped;
  if (pre.fail) return pre.fail;
  const { paths, cfg, dbFile, remote, state, startedAt } = pre;
  try {
    const prepared = prepareBundle({ paths, cfg, dbFile, remote, log });
    log('[maint] 连接 ' + remote.sshTarget + ' …');
    const conn = await connectForHandoff(remote, { paths, log });
    try {
      log('[maint] 上传快照到 ' + prepared.remoteDir + ' …');
      await uploadBundle(conn, remote, cfg, prepared);
    } finally {
      try { conn.end(); } catch {}
    }
    const pending = {
      bundle: prepared.name,
      baseSourceHash: prepared.baseSourceHash,
      snapshotHash: prepared.snap.sha256,
      remoteInbox: prepared.remoteDir,
      remoteOut: prepared.remoteOut,
      pushedAt: Date.now(),
    };
    saveHandoffState(paths, { ...state, pending });
    pruneOldDirs(prepared.stagingRoot, remote.keepSnapshots);
    try { fs.rmSync(prepared.stagingDir, { recursive: true, force: true }); } catch {}
    return {
      ok: true,
      mode: 'push',
      pushedAt: pending.pushedAt,
      bundle: pending.bundle,
      baseHash: pending.baseSourceHash,
      snapshotHash: pending.snapshotHash,
      remoteInbox: pending.remoteInbox,
      remoteOut: pending.remoteOut,
      note: '服务器半夜由 cron 跑；下次启动自动 pull。本地库现在可以安全地再改动（改了会作废这次 pending）。',
      durationMs: Date.now() - startedAt,
    };
  } catch (error) {
    return {
      ok: false,
      code: error?.code || 'maint.push-failed',
      error: String(error?.message ?? error),
      hint: error?.hint || '本地记忆库未改动；修好原因后重跑 push',
      durationMs: Date.now() - startedAt,
    };
  }
}

/**
 * pull：取服务器结果装回。没 pending、本地库变了、服务器还没跑完，都返回 ok:true + 说明。
 */
export async function runPull({ log = () => {} } = {}) {
  const pre = await preflight();
  if (pre.skipped) return pre.skipped;
  if (pre.fail) return pre.fail;
  const { paths, cfg, dbFile, remote, state, startedAt } = pre;
  const pending = state.pending && typeof state.pending === 'object' ? state.pending : null;
  if (!pending) return { ok: true, skipped: 'no-pending', hint: '没有待装回的结果（先 push 或 pre-start）' };

  const actual = sha256File(dbFile);
  if (actual !== pending.baseSourceHash) {
    saveHandoffState(paths, { ...state, pending: null, lastDroppedReason: 'local-changed' });
    return {
      ok: true,
      skipped: 'local-changed',
      baseHash: pending.baseSourceHash,
      currentHash: actual,
      hint: '本地库在 push 之后又变过（聊天了），这次结果作废；下次 push 会用新快照重新跑',
      durationMs: Date.now() - startedAt,
    };
  }

  try {
    log('[maint] 连接 ' + remote.sshTarget + ' …');
    const conn = await connectForHandoff(remote, { paths, log });
    let remoteResultText = '';
    let resultDbLocal = '';
    try {
      const probe = await execOn(conn, 'test -s ' + q(pending.remoteOut), { timeoutMs: 30_000 });
      if (probe.code !== 0) {
        return {
          ok: true,
          pending: 'waiting',
          bundle: pending.bundle,
          pushedAt: pending.pushedAt,
          hint: '服务器还没跑完（或 cron 还没到点）；保持 pending，下次启动再取',
          durationMs: Date.now() - startedAt,
        };
      }
      const sidecar = pending.remoteOut.replace(/\.db$/, '.json');
      const side = await execOn(conn, 'test -s ' + q(sidecar) + ' && cat ' + q(sidecar) + ' || true', { timeoutMs: 30_000 });
      remoteResultText = String(side.stdout || '').trim();
      resultDbLocal = path.join(path.dirname(pending.remoteInbox), 'result-' + pending.bundle + '.db');
      log('[maint] 下载结果库…');
      await downloadFile(conn, pending.remoteOut, resultDbLocal);
    } finally {
      try { conn.end(); } catch {}
    }

    const resultIntegrity = integrityCheck(resultDbLocal);
    if (!resultIntegrity.ok) {
      saveHandoffState(paths, { ...state, pending: null });
      return { ok: false, code: 'maint.bad-result', error: '结果库完整性校验失败：' + resultIntegrity.value, hint: '丢弃本次结果；检查服务器磁盘', durationMs: Date.now() - startedAt };
    }
    log('[maint] 装回本地记忆库…');
    const installed = installDb({
      resultDbFile: resultDbLocal,
      targetDbFile: dbFile,
      backupDir: path.join(paths.backupsDir, 'maint-handoff', 'prev-' + stamp()),
      expectHash: pending.baseSourceHash,
      log,
    });
    let remoteResult = null;
    try { remoteResult = remoteResultText ? JSON.parse(remoteResultText) : null; } catch {}
    const historyEntry = {
      at: Date.now(),
      mode: 'pull',
      baseHash: pending.baseSourceHash,
      snapshotHash: pending.snapshotHash,
      resultHash: installed.resultHash,
      remote: remote.sshTarget,
      jobs: remoteResult?.jobs || remote.jobs,
      usage: remoteResult?.usage || { in: 0, out: 0, calls: 0 },
      warnings: Array.isArray(remoteResult?.warnings) ? remoteResult.warnings : [],
    };
    saveHandoffState(paths, {
      ...state,
      pending: null,
      lastBaseHash: pending.baseSourceHash,
      lastResultHash: installed.resultHash,
      lastInstalledAt: Date.now(),
      lastRemote: remote.sshTarget,
      history: [historyEntry, ...(Array.isArray(state.history) ? state.history : [])].slice(0, STATE_KEEP),
    });
    try { fs.rmSync(resultDbLocal, { force: true }); } catch {}
    return {
      ok: true,
      mode: 'pull',
      installedAt: Date.now(),
      dbFile,
      dbBytes: fs.statSync(dbFile).size,
      baseHash: pending.baseSourceHash,
      resultHash: installed.resultHash,
      backupFile: installed.backupFile,
      usage: historyEntry.usage,
      warnings: historyEntry.warnings,
      result: remoteResult?.result || null,
      durationMs: Date.now() - startedAt,
    };
  } catch (error) {
    return {
      ok: false,
      code: error?.code || 'maint.pull-failed',
      error: String(error?.message ?? error),
      hint: error?.hint || '本地记忆库未改动；pending 仍在，修好后重跑 pull',
      durationMs: Date.now() - startedAt,
    };
  }
}

/**
 * 一次性交接。mode:
 *   'pre-start' 默认：有 pending 先尝试 pull；否则 快照 → 上传 → 服务器跑 → 下载 → 校验 → 装回
 *   'plan'      只返回计划
 *   'local-run' 不连服务器，本机跑 run-once（演练；需要本地服务已停）
 */
export async function runHandoff({ mode = 'pre-start', log = () => {} } = {}) {
  const startedAt = Date.now();
  const { paths, cfg, dbFile, remote } = readHandoffConfig();
  const state = readHandoffState(paths);

  if (mode === 'plan') {
    const exists = fs.existsSync(dbFile);
    return {
      ok: true,
      mode,
      plan: {
        dbFile,
        dbBytes: exists ? fs.statSync(dbFile).size : 0,
        currentHash: exists ? sha256File(dbFile) : '',
        upToDate: Boolean(exists && state.lastResultHash === sha256File(dbFile)),
        pending: state.pending || null,
        remote,
      },
    };
  }

  if (mode === 'pre-start' && state.pending && fs.existsSync(dbFile) && sha256File(dbFile) === state.pending.baseSourceHash) {
    log('[maint] 发现待装回的结果（' + state.pending.bundle + '），先尝试 pull…');
    const pulled = await runPull({ log });
    if (pulled.ok && pulled.mode === 'pull') return pulled;
    if (pulled.ok && pulled.skipped === 'local-changed') log('[maint] 结果作废（本地库变过），改走一次性交接。');
    else if (pulled.ok && pulled.pending === 'waiting') log('[maint] 服务器还没跑完；这次启动直接跑一次性交接。');
    else if (pulled.ok === false) log('[maint] pull 失败（' + (pulled.code || '') + '），改走一次性交接。');
  }

  const pre = await preflight({ allowLocalRun: mode === 'local-run' });
  if (pre.skipped) return pre.skipped;
  if (pre.fail) return pre.fail;
  const active = { paths, cfg, dbFile, remote, state };

  try {
    const prepared = prepareBundle({ paths, cfg, dbFile: active.dbFile, remote, log });
    const { stagingRoot, stagingDir, baseSourceHash, snap, bundle } = prepared;
    let resultDbLocal = '';
    let remoteResult = null;
    if (mode === 'local-run') {
      resultDbLocal = path.join(stagingDir, 'result.db');
      log('[maint] local-run：在本机跑同样的作业…');
      remoteResult = await runMaintenanceOnce({ workDir: stagingDir, outDbFile: resultDbLocal, jobs: remote.jobs, log: (line) => log(line) });
    } else {
      log('[maint] 连接 ' + remote.sshTarget + ' …');
      const conn = await connectForHandoff(remote, { paths, log });
      try {
        log('[maint] 上传快照到 ' + prepared.remoteDir + ' …');
        const placed = await uploadBundle(conn, remote, cfg, prepared);
        const remoteCmd = [
          'cd ' + q(remote.appDir),
          'STELLAR_LITE_HOME=' + q(remote.dataDir) + ' node scripts/maint/run-once.mjs --work ' + q(prepared.remoteDir)
            + ' --out ' + q(placed.remoteOut) + ' --jobs ' + q(remote.jobs.join(',')) + ' --json',
        ].join(' && ');
        log('[maint] 服务器上执行维护作业（' + remote.jobs.join('/') + '）…');
        const res = await execOn(conn, remoteCmd, { timeoutMs: remote.timeoutMs });
        if (res.code !== 0) {
          throw codedError('maint.remote-failed',
            '服务器维护作业退出码 ' + res.code + (res.stderr ? '：' + String(res.stderr).trim().slice(-300) : ''),
            '本地库未改动；在服务器上手动跑 node scripts/maint/run-once.mjs --work <目录> 看真实报错');
        }
        remoteResult = parseRemoteJson(res.stdout);
        if (!remoteResult.ok) {
          return {
            ok: false,
            code: remoteResult.code || 'maint.remote-job-failed',
            error: String(remoteResult.error || '服务器维护作业失败'),
            hint: remoteResult.hint || '在服务器上手动重跑 run-once.mjs 看细节；本地库未改动',
            remoteResult,
            durationMs: Date.now() - startedAt,
          };
        }
        resultDbLocal = path.join(stagingDir, 'result.db');
        log('[maint] 下载结果库…');
        await downloadFile(conn, placed.remoteOut, resultDbLocal);
      } finally {
        try { conn.end(); } catch {}
      }
    }

    const actual = sha256File(active.dbFile);
    if (actual !== baseSourceHash) {
      return {
        ok: false,
        code: 'maint.local-changed',
        error: '本地记忆库在交接期间被写入过，拒绝覆盖',
        hint: '有进程在写库（通常是把服务又开了）。停掉服务后重跑；本地库保持原样',
        durationMs: Date.now() - startedAt,
      };
    }
    const resultIntegrity = integrityCheck(resultDbLocal);
    if (!resultIntegrity.ok) {
      return { ok: false, code: 'maint.bad-result', error: '结果库完整性校验失败：' + resultIntegrity.value, hint: '丢弃本次结果；检查服务器磁盘', durationMs: Date.now() - startedAt };
    }
    log('[maint] 装回本地记忆库…');
    const installed = installDb({
      resultDbFile: resultDbLocal,
      targetDbFile: active.dbFile,
      backupDir: path.join(stagingRoot, 'prev-' + stamp()),
      expectHash: baseSourceHash,
      log,
    });

    const historyEntry = {
      at: Date.now(),
      mode,
      baseHash: baseSourceHash,
      snapshotHash: snap.sha256,
      resultHash: installed.resultHash,
      remote: mode === 'local-run' ? 'local' : remote.sshTarget,
      jobs: remote.jobs,
      usage: remoteResult?.usage || { in: 0, out: 0, calls: 0 },
      warnings: Array.isArray(remoteResult?.warnings) ? remoteResult.warnings : [],
    };
    saveHandoffState(paths, {
      ...active.state,
      pending: null,
      lastBaseHash: baseSourceHash,
      lastResultHash: installed.resultHash,
      lastInstalledAt: Date.now(),
      lastRemote: historyEntry.remote,
      history: [historyEntry, ...(Array.isArray(active.state.history) ? active.state.history : [])].slice(0, STATE_KEEP),
    });
    pruneOldDirs(stagingRoot, remote.keepSnapshots);
    try { fs.rmSync(stagingDir, { recursive: true, force: true }); } catch {}
    return {
      ok: true,
      mode,
      installedAt: Date.now(),
      dbFile: active.dbFile,
      dbBytes: fs.existsSync(active.dbFile) ? fs.statSync(active.dbFile).size : 0,
      baseHash: baseSourceHash,
      resultHash: installed.resultHash,
      backupFile: installed.backupFile,
      usage: remoteResult?.usage || { in: 0, out: 0, calls: 0 },
      warnings: Array.isArray(remoteResult?.warnings) ? remoteResult.warnings : [],
      result: remoteResult?.result || null,
      durationMs: Date.now() - startedAt,
    };
  } catch (error) {
    return {
      ok: false,
      code: error?.code || 'maint.handoff-failed',
      error: String(error?.message ?? error),
      hint: error?.hint || '本地记忆库未改动；修好原因后重跑',
      durationMs: Date.now() - startedAt,
    };
  }
}

const isMain = Boolean(process.argv[1] && path.resolve(process.argv[1]).toLowerCase().endsWith(path.join('scripts', 'maint', 'sync.mjs').toLowerCase()));
if (isMain) {
  const cmd = String(process.argv[2] || 'status').trim().toLowerCase();
  const json = process.argv.includes('--json');
  const print = (res) => {
    if (json) return console.log(JSON.stringify(res));
    if (res.ok === false) {
      console.error('[maint] 失败 ' + (res.code || '') + ' · ' + (res.error || ''));
      if (res.hint) console.error('[maint] 下一步：' + res.hint);
    } else if (res.skipped || res.pending === 'waiting') {
      console.log('[maint] 跳过：' + (res.skipped || res.pending) + (res.hint ? '（' + res.hint + '）' : ''));
    } else {
      console.log(JSON.stringify(res, null, 2));
    }
  };
  const run = async () => {
    if (cmd === 'status') return getHandoffStatus();
    if (cmd === 'plan') return await runHandoff({ mode: 'plan' });
    if (cmd === 'push') return await runPush({ log: json ? () => {} : (line) => console.log(line) });
    if (cmd === 'pull') return await runPull({ log: json ? () => {} : (line) => console.log(line) });
    if (cmd === 'pre-start') return await runHandoff({ mode: 'pre-start', log: json ? () => {} : (line) => console.log(line) });
    if (cmd === 'local-run') return await runHandoff({ mode: 'local-run', log: json ? () => {} : (line) => console.log(line) });
    throw codedError('maint.unknown-command', '未知命令：' + cmd, '支持 status | plan | push | pull | pre-start | local-run');
  };
  run()
    .then((res) => {
      print(res);
      process.exit(res.ok === false ? 2 : 0);
    })
    .catch((err) => {
      print({ ok: false, code: err?.code || 'maint.crash', error: String(err?.message ?? err), hint: err?.hint || '' });
      process.exit(1);
    });
}

export { parseRemoteJson };
