#!/usr/bin/env node
/**
 * 把「维护用的那部分代码」部署到云服务器（Ubuntu）。
 *
 * 只上传维护真正需要的东西：core/ + scripts/ + package.json + config.example.json + index.js。
 * 不上传 data/（记忆库由交接流程每次带过去）、不上传 node_modules（维护链路零第三方依赖，
 * 已用「拷到无 node_modules 的目录里跑 run-once」验证过）。
 *
 * 用法：
 *   node scripts/maint/deploy-server.mjs            部署（缺 Node 22 会自己装）
 *   node scripts/maint/deploy-server.mjs --check    只体检，不上传
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { codedError } from './lib.mjs';
import { readHandoffConfig } from './sync.mjs';
import { connect, execOn, installKeyWithPassword, sftpPut } from './transport.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const CODE_ENTRIES = ['core', 'scripts', 'package.json', 'config.example.json', 'index.js'];
const NODE_MIRROR = 'https://npmmirror.com/mirrors/node';
const NODE_MAJOR_MIN = 22;

function log(line) { console.log(line); }

function q(value) { return "'" + String(value).replace(/'/g, "'\\''") + "'"; }

export function validateRemoteDir(dir, label = '目录') {
  const s = String(dir ?? '');
  if (!s || !/^\/[A-Za-z0-9/_.-]{1,200}$/.test(s) || s.includes('..')) {
    throw codedError('maint.bad-remote-dir', `${label}路径不合法：${JSON.stringify(s)}`, '必须是以 / 开头的安全 POSIX 路径（仅允许字母、数字、/ _ . -，且不含 ..）');
  }
  return s;
}

async function sh(conn, command, { timeoutMs = 180_000 } = {}) {
  const res = await execOn(conn, command, { timeoutMs });
  return res;
}

async function must(conn, command, what, { timeoutMs = 180_000 } = {}) {
  const res = await sh(conn, command, { timeoutMs });
  if (res.code !== 0) {
    throw codedError('maint.deploy-failed', what + '失败（退出码 ' + res.code + '）：' + String(res.stderr || res.stdout || '').trim().slice(-300),
      '在服务器上手动执行这条命令看完整输出：' + command.slice(0, 200));
  }
  return res;
}

function localNodeVersion() {
  return process.versions.node;
}

function makeBundle() {
  const distDir = path.join(REPO, '.tmp');
  fs.mkdirSync(distDir, { recursive: true });
  const out = path.join(distDir, 'stellar-lite-maint.tgz');
  try { fs.rmSync(out, { force: true }); } catch {}
  const args = ['-czf', out, '--exclude=.tmp', '--exclude=node_modules', ...CODE_ENTRIES];
  const res = spawnSync('tar', args, { cwd: REPO, windowsHide: true });
  if (res.error || res.status !== 0) {
    throw codedError('maint.deploy-tar', '打包失败：' + String(res.error?.message || res.stderr || res.status), '确认系统有 tar（Windows 10+ 自带）');
  }
  return { file: out, bytes: fs.statSync(out).size };
}

async function ensureNode(conn, { allowInstall = true } = {}) {
  const probe = await sh(conn, 'command -v node >/dev/null 2>&1 && node -v || echo NONE', { timeoutMs: 30_000 });
  const raw = String(probe.stdout || '').trim();
  const m = raw.match(/^v(\d+)\./);
  if (m && Number(m[1]) >= NODE_MAJOR_MIN) return { ok: true, version: raw, installed: false };
  if (!allowInstall) {
    throw codedError('maint.deploy-node', '服务器上的 Node 不可用或版本过低（当前：' + (raw || '无') + '）', '去掉 --check 让脚本自动安装 Node 22，或自行安装后重跑');
  }
  log('[deploy] 服务器 Node 不可用（' + (raw || '无') + '），开始安装 Node ' + NODE_MAJOR_MIN + ' …');
  const pick = await sh(conn, "curl -fsSL " + NODE_MIRROR + "/index.json | python3 -c \"import json,sys;d=json.load(sys.stdin);v=[x['version'] for x in d if x['version'].startswith('v" + NODE_MAJOR_MIN + ".')];print(sorted(v,key=lambda s:[int(p) for p in s[1:].split('.')])[-1])\"", { timeoutMs: 60_000 });
  const ver = String(pick.stdout || '').trim();
  if (!/^v22\.\d+\.\d+$/.test(ver)) {
    throw codedError('maint.deploy-node-version', '没能从镜像问到 Node 22 的最新版本：' + (ver || pick.stderr || '').slice(-200), '改用官方源：curl -fsSL https://deb.nodesource.com/setup_22.x | bash - && apt-get install -y nodejs');
  }
  const file = 'node-' + ver + '-linux-x64.tar.xz';
  log('[deploy] 安装 ' + ver + '（从 npmmirror 下载，国内较快）…');
  await must(conn, 'mkdir -p /opt/node' + NODE_MAJOR_MIN + ' /tmp/stellar-deploy', '建 Node 目录', { timeoutMs: 30_000 });
  await must(conn, 'curl -fsSL --retry 3 -o /tmp/stellar-deploy/' + file + ' ' + NODE_MIRROR + '/' + ver + '/' + file, '下载 Node 安装包', { timeoutMs: 600_000 });
  await must(conn, 'tar -xJf /tmp/stellar-deploy/' + file + ' -C /opt/node' + NODE_MAJOR_MIN + ' --strip-components=1', '解压 Node', { timeoutMs: 180_000 });
  await must(conn, 'ln -sf /opt/node' + NODE_MAJOR_MIN + '/bin/node /usr/local/bin/node && ln -sf /opt/node' + NODE_MAJOR_MIN + '/bin/npm /usr/local/bin/npm', '建立 node 软链', { timeoutMs: 30_000 });
  const after = await sh(conn, 'node -v', { timeoutMs: 30_000 });
  const ver2 = String(after.stdout || '').trim();
  if (!/^v22\./.test(ver2)) throw codedError('maint.deploy-node', 'Node 安装后仍不可用：' + (ver2 || after.stderr), '检查 /opt/node22/bin/node 是否存在、/usr/local/bin 是否在 PATH');
  return { ok: true, version: ver2, installed: true };
}

async function main() {
  const checkOnly = process.argv.includes('--check');
  const { paths, cfg, remote } = readHandoffConfig();
  if (!remote.enabled) {
    throw codedError('maint.disabled', '维护交接开关没开', '先在 config.json 里设 memory.remoteMaintenance.enabled=true 并填 sshTarget');
  }
  validateRemoteDir(remote.appDir, 'appDir');
  validateRemoteDir(remote.dataDir, 'dataDir');
  log('[deploy] 目标：' + remote.sshTarget + ' · 代码 → ' + remote.appDir + ' · 数据 → ' + remote.dataDir);
  log('[deploy] 本机 Node ' + localNodeVersion());

  let conn;
  try {
    conn = await connect(remote, { paths, keyPath: remote.keyPath });
  } catch (err) {
    if (err?.code === 'maint.ssh-no-key') {
      log('[deploy] 没有密钥，尝试用密码装密钥…');
      const installed = await installKeyWithPassword(remote, { paths, keyPath: remote.keyPath });
      log('[deploy] 密钥已安装：' + installed.keyPath);
      conn = await connect(remote, { paths, keyPath: remote.keyPath });
    } else {
      throw err;
    }
  }

  try {
    const nodeState = await ensureNode(conn, { allowInstall: !checkOnly });
    log('[deploy] 服务器 Node：' + nodeState.version + (nodeState.installed ? '（本次安装）' : ''));
    const osr = await sh(conn, 'cat /etc/os-release | head -2; uname -m; df -h / | tail -1', { timeoutMs: 30_000 });
    log('[deploy] 系统：' + String(osr.stdout || '').trim().replace(/\n/g, ' | '));
    if (checkOnly) {
      log('[deploy] --check 完成：没有上传任何文件。');
      return { ok: true, checkOnly: true, node: nodeState.version };
    }

    await must(conn, 'mkdir -p ' + q(remote.appDir) + ' ' + q(remote.dataDir) + '/maint/inbox ' + q(remote.dataDir) + '/maint/out', '建目录', { timeoutMs: 30_000 });

    const bundle = makeBundle();
    log('[deploy] 上传代码包 ' + (bundle.bytes / 1024 / 1024).toFixed(1) + ' MB …');
    await must(conn, 'mkdir -p /tmp/stellar-deploy', '建临时目录', { timeoutMs: 30_000 });
    await sftpPut(conn, bundle.file, '/tmp/stellar-deploy/code.tgz');
    await must(conn, 'tar -xzf /tmp/stellar-deploy/code.tgz -C ' + q(remote.appDir), '解压代码', { timeoutMs: 120_000 });
    await must(conn, 'rm -f /tmp/stellar-deploy/code.tgz', '清理临时包', { timeoutMs: 30_000 });

    const importCheck = await must(conn, 'cd ' + q(remote.appDir) + ' && node -e "import(\'./core/memory/service.js\').then(()=>{console.log(\'IMPORT_OK\')})"', '验证维护链路能加载', { timeoutMs: 60_000 });
    if (!String(importCheck.stdout).includes('IMPORT_OK')) {
      throw codedError('maint.deploy-import', '服务器上加载 core/memory/service.js 失败：' + String(importCheck.stderr || importCheck.stdout).slice(-300), '看服务器上 node 版本与文件权限');
    }
    // 夜间定时作业：服务器 cron 半夜跑 inbox 里没跑完的包（本地关机也能跑完）
    const cronLine = `30 1 * * * root cd ${q(remote.appDir)} && STELLAR_LITE_HOME=${q(remote.dataDir)} node scripts/maint/server-nightly.mjs >> ${q(remote.dataDir + '/maint/nightly.log')} 2>&1`;
    const cronFile = 'SHELL=/bin/bash\nPATH=/usr/local/bin:/usr/bin:/bin\n' + cronLine + '\n';
    await must(conn, 'printf %s ' + q(cronFile) + ' > /etc/cron.d/stellar-maint && chmod 644 /etc/cron.d/stellar-maint', '写入夜间 cron', { timeoutMs: 30_000 });
    const cronCheck = await sh(conn, 'cat /etc/cron.d/stellar-maint', { timeoutMs: 30_000 });
    log('[deploy] 夜间 cron：' + String(cronCheck.stdout || '').trim().split('\n').slice(-1)[0]);

    const files = await sh(conn, 'ls -1 ' + q(remote.appDir) + ' | head -20', { timeoutMs: 30_000 });
    log('[deploy] 服务器代码目录：' + String(files.stdout || '').trim().split('\n').join(' / '));
    log('[deploy] 完成。下一步：node scripts/maint/sync.mjs pre-start（真正跑一次交接）');
    return { ok: true, appDir: remote.appDir, dataDir: remote.dataDir, node: nodeState.version, codeBytes: bundle.bytes };
  } finally {
    try { conn.end(); } catch {}
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main()
    .then((res) => { console.log(JSON.stringify(res, null, 2)); process.exit(res.ok === false ? 2 : 0); })
    .catch((err) => {
      console.error('[deploy] 失败 ' + (err?.code || '') + '：' + String(err?.message ?? err));
      if (err?.hint) console.error('[deploy] 下一步：' + err.hint);
      process.exit(1);
    });
}
