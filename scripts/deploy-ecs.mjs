#!/usr/bin/env node
/**
 * 统一 ECS 部署脚本：校验清单 → 本地语法检查 → 远端备份 → 建全父目录并上传 →
 * 保留属主权限覆盖安装 → 远端 syntax/test-all 校验 → 可选重启。
 *
 * 用法示例：
 *   node scripts/deploy-ecs.mjs --files core/mind/engine.js,core/autonomy/engine.js --dry-run
 *   node scripts/deploy-ecs.mjs --files core/mind/engine.js --data-files safety-boundary.md --tag mind --restart
 *   node scripts/deploy-ecs.mjs --all-code --tag full-sync
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { connect, execOn, sftpPut } from './maint/transport.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_APP_DIR = '/opt/stellar-lite';
const DEFAULT_DATA_DIR = '/var/lib/stellar-lite';
const CODE_DIRS = ['core', 'tools', 'triggers', 'console', 'scripts'];
const ROOT_CODE_FILES = ['index.js', 'package.json', 'config.example.json'];

export const SECRET_PATH_RE = /(?:^|\/)(?:config\.json|console-token|panel-token(?:\.txt)?|bili-credentials\.json|bili\/credentials\.json|ssh|id_ed25519(?:\.pub)?|password|\.env(?:\.[^/]*)?|.*\.(?:key|pem))$/i;

function q(value) {
  return "'" + String(value ?? '').replace(/'/g, "'\\''") + "'";
}

function normalizeRel(raw) {
  let s = String(raw ?? '').trim().replace(/\\/g, '/');
  while (s.startsWith('./')) s = s.slice(2);
  s = s.replace(/\/+/g, '/').replace(/\/$/, '');
  return s;
}

export function validateRelativeFiles(files = [], { kind = 'code' } = {}) {
  const list = Array.isArray(files) ? files : [files];
  const out = [];
  const seen = new Set();
  for (const raw of list) {
    let rel = normalizeRel(raw);
    if (!rel) throw new Error('文件路径不能为空');
    if (rel.startsWith('/') || /^[A-Za-z]:/.test(rel)) {
      throw new Error(`禁止使用绝对路径：${raw}`);
    }
    const parts = rel.split('/');
    if (parts.some((p) => !p || p === '.' || p === '..')) {
      throw new Error(`非法路径片段：${raw}`);
    }
    if (kind === 'data' && rel.startsWith('data/')) {
      rel = rel.slice('data/'.length);
    }
    if (!rel) throw new Error(`文件路径不能为空：${raw}`);
    if (kind === 'code' && (rel === 'data' || rel.startsWith('data/'))) {
      throw new Error(`代码清单不允许包含 data 目录文件（请用 --data-files）：${raw}`);
    }
    if (SECRET_PATH_RE.test(rel)) {
      throw new Error(`禁止上传敏感/凭据文件：${raw}`);
    }
    if (!seen.has(rel)) {
      seen.add(rel);
      out.push(rel);
    }
  }
  return out;
}

export function collectParentDirs(baseDir, files = []) {
  const cleanBase = String(baseDir ?? '').replace(/\\/g, '/').replace(/\/+$/, '');
  if (!cleanBase || !cleanBase.startsWith('/')) {
    throw new Error(`远端基础目录必须以 / 开头：${baseDir}`);
  }
  const dirs = new Set();
  for (const raw of files) {
    const rel = normalizeRel(raw);
    if (!rel) continue;
    const parent = path.posix.dirname(path.posix.join(cleanBase, rel));
    dirs.add(parent);
  }
  return [...dirs].sort();
}

export function buildInstallCommand(
  tmpDir,
  targetRoot,
  files = [],
  { existingPreserveOwner = true, defaultOwner = 'root:root', defaultMode = '666' } = {},
) {
  const cleanTmp = String(tmpDir ?? '').replace(/\\/g, '/').replace(/\/+$/, '');
  const cleanTarget = String(targetRoot ?? '').replace(/\\/g, '/').replace(/\/+$/, '');
  const [defUser, defGroup] = String(defaultOwner || 'root:root').split(':');
  const user = defUser || 'root';
  const group = defGroup || user;
  const mode = String(defaultMode || '666');
  const cmds = [];

  for (const raw of files) {
    const rel = normalizeRel(raw);
    if (!rel) continue;
    const src = path.posix.join(cleanTmp, rel);
    const dst = path.posix.join(cleanTarget, rel);
    const dstDir = path.posix.dirname(dst);
    if (existingPreserveOwner) {
      cmds.push(
        `mkdir -p ${q(dstDir)} && if [ -e ${q(dst)} ]; then install -o $(stat -c %U ${q(dst)}) -g $(stat -c %G ${q(dst)}) -m $(stat -c %a ${q(dst)}) ${q(src)} ${q(dst)}; else install -o ${q(user)} -g ${q(group)} -m ${q(mode)} ${q(src)} ${q(dst)}; fi`,
      );
    } else {
      cmds.push(`mkdir -p ${q(dstDir)} && install -o ${q(user)} -g ${q(group)} -m ${q(mode)} ${q(src)} ${q(dst)}`);
    }
  }
  return cmds.join(' && ');
}

function collectAllCodeFiles(repoDir) {
  const out = [];
  for (const f of ROOT_CODE_FILES) {
    if (fs.existsSync(path.join(repoDir, f))) out.push(f);
  }
  const walk = (dirRel) => {
    const abs = path.join(repoDir, dirRel);
    if (!fs.existsSync(abs)) return;
    for (const ent of fs.readdirSync(abs, { withFileTypes: true })) {
      if (ent.name === 'node_modules' || ent.name === '.tmp' || ent.name.startsWith('.')) continue;
      const nextRel = path.posix.join(dirRel.replace(/\\/g, '/'), ent.name);
      if (ent.isDirectory()) {
        walk(nextRel);
      } else if (ent.isFile() && /\.(?:js|mjs|json|html|css|svg|ico|md|txt)$/i.test(ent.name)) {
        if (!SECRET_PATH_RE.test(nextRel)) out.push(nextRel);
      }
    }
  };
  for (const d of CODE_DIRS) walk(d);
  return validateRelativeFiles(out, { kind: 'code' });
}

function parseCsvArg(value) {
  return String(value || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

export function parseCliArgs(argv = []) {
  const opts = {
    files: [],
    dataFiles: [],
    allCode: false,
    tag: 'sync',
    dryRun: false,
    restart: false,
    skipTests: false,
    target: '',
    appDir: DEFAULT_APP_DIR,
    dataDir: DEFAULT_DATA_DIR,
    unit: 'stellar-lite',
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--files') opts.files.push(...parseCsvArg(argv[++i]));
    else if (arg === '--data-files') opts.dataFiles.push(...parseCsvArg(argv[++i]));
    else if (arg === '--all-code') opts.allCode = true;
    else if (arg === '--tag') opts.tag = String(argv[++i] || 'sync').replace(/[^a-zA-Z0-9_-]/g, '-').slice(0, 40) || 'sync';
    else if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--restart') opts.restart = true;
    else if (arg === '--skip-tests') opts.skipTests = true;
    else if (arg === '--target') opts.target = String(argv[++i] || '').trim();
    else if (arg === '--app-dir') opts.appDir = String(argv[++i] || DEFAULT_APP_DIR).trim();
    else if (arg === '--data-dir') opts.dataDir = String(argv[++i] || DEFAULT_DATA_DIR).trim();
    else if (arg === '--unit') {
      const unit = String(argv[++i] || '').trim();
      if (!/^[a-zA-Z0-9_.@-]+$/.test(unit)) {
        throw new Error(`非法 systemd unit 名称：${unit}`);
      }
      opts.unit = unit;
    }
  }
  return opts;
}

function resolveSshTarget(explicitTarget = '') {
  if (explicitTarget) return explicitTarget;
  if (process.env.STELLAR_ECS_TARGET) return String(process.env.STELLAR_ECS_TARGET).trim();
  const cfgPath = path.join(REPO, 'data', 'config.json');
  try {
    if (fs.existsSync(cfgPath)) {
      const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
      const target = String(cfg?.memory?.remoteMaintenance?.sshTarget || '').trim();
      if (target) return target;
    }
  } catch {}
  return '';
}

function stampNow() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function checkLocalSyntax(absFiles) {
  for (const abs of absFiles) {
    if (!/\.(?:js|mjs)$/i.test(abs)) continue;
    const res = spawnSync(process.execPath, ['--check', abs], { encoding: 'utf8', windowsHide: true });
    if (res.status !== 0) {
      throw new Error(`本地语法检查失败 (${abs})：${(res.stderr || res.stdout || '').trim()}`);
    }
  }
}

async function runCmd(conn, cmd, label, timeoutMs = 120_000) {
  const res = await execOn(conn, cmd, { timeoutMs });
  if (res.code !== 0) {
    const out = String(res.stderr || res.stdout || '').trim().slice(-800);
    throw new Error(`${label}失败 (exit=${res.code}): ${out}`);
  }
  return res;
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  const rawCode = opts.allCode ? collectAllCodeFiles(REPO) : opts.files;
  const codeFiles = validateRelativeFiles(rawCode, { kind: 'code' });
  const dataFiles = validateRelativeFiles(opts.dataFiles, { kind: 'data' });

  if (!codeFiles.length && !dataFiles.length) {
    throw new Error('请传 --files、--data-files 或 --all-code');
  }

  for (const f of codeFiles) {
    const abs = path.join(REPO, f);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
      throw new Error(`本地代码文件不存在：${f}`);
    }
  }
  for (const f of dataFiles) {
    const abs = path.join(REPO, 'data', f);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
      throw new Error(`本地数据文件不存在：data/${f}`);
    }
  }

  checkLocalSyntax(codeFiles.map((f) => path.join(REPO, f)));

  const sshTarget = resolveSshTarget(opts.target);
  const stamp = stampNow();
  const tmpRoot = `/tmp/stellar-deploy-${stamp}-${opts.tag}`;
  const tmpCode = `${tmpRoot}/code`;
  const tmpData = `${tmpRoot}/data`;
  const parentDirs = [
    ...collectParentDirs(tmpCode, codeFiles),
    ...collectParentDirs(tmpData, dataFiles),
  ];

  const plan = {
    ok: true,
    dryRun: opts.dryRun,
    sshTarget: sshTarget || '(未配置，需传 --target 或设 STELLAR_ECS_TARGET)',
    appDir: opts.appDir,
    dataDir: opts.dataDir,
    unit: opts.unit,
    tag: opts.tag,
    codeFiles,
    dataFiles,
    parentDirs,
    restart: opts.restart,
    skipTests: opts.skipTests,
  };

  if (opts.dryRun) {
    console.log(JSON.stringify(plan, null, 2));
    return plan;
  }
  if (!sshTarget) {
    throw new Error('未找到 ECS 目标地址：请传 --target root@<ip>、设 STELLAR_ECS_TARGET 或在 data/config.json 配置 memory.remoteMaintenance.sshTarget');
  }

  const paths = { stateDir: path.join(REPO, 'data', 'state') };
  const conn = await connect({ sshTarget, port: 22 }, { paths });
  try {
    if (codeFiles.length) {
      const codeBk = `/root/stellar-lite-pre-${stamp}-${opts.tag}-code.tgz`;
      await runCmd(conn, `tar -czf ${q(codeBk)} -C ${q(opts.appDir)} core tools console triggers scripts index.js package.json config.example.json 2>/dev/null || true; ls -l ${q(codeBk)}`, '远端代码备份', 240_000);
    }
    if (dataFiles.length) {
      const dataBk = `/root/stellar-lite-pre-${stamp}-${opts.tag}-data.tgz`;
      await runCmd(conn, `tar -czf ${q(dataBk)} -C ${q(opts.dataDir)} safety-boundary.md characters 2>/dev/null || true; ls -l ${q(dataBk)}`, '远端数据备份', 120_000);
    }

    if (parentDirs.length) {
      await runCmd(conn, `rm -rf ${q(tmpRoot)} && mkdir -p ${parentDirs.map(q).join(' ')}`, '创建远端临时目录', 30_000);
    }

    for (const f of codeFiles) {
      await sftpPut(conn, path.join(REPO, f), path.posix.join(tmpCode, f));
      console.log(`[deploy] uploaded code: ${f}`);
    }
    for (const f of dataFiles) {
      await sftpPut(conn, path.join(REPO, 'data', f), path.posix.join(tmpData, f));
      console.log(`[deploy] uploaded data: ${f}`);
    }

    if (codeFiles.length) {
      const cmd = buildInstallCommand(tmpCode, opts.appDir, codeFiles, {
        existingPreserveOwner: true,
        defaultOwner: 'root:root',
        defaultMode: '666',
      });
      await runCmd(conn, cmd, '安装代码文件', 90_000);
      const jsFiles = codeFiles.filter((f) => /\.(?:js|mjs)$/i.test(f));
      if (jsFiles.length) {
        const checkCmd = `cd ${q(opts.appDir)} && ` + jsFiles.map((f) => `node --check ${q(f)}`).join(' && ');
        await runCmd(conn, checkCmd, '远端语法校验', 120_000);
      }
    }

    if (dataFiles.length) {
      const cmd = buildInstallCommand(tmpData, opts.dataDir, dataFiles, {
        existingPreserveOwner: false,
        defaultOwner: 'stellar:stellar',
        defaultMode: '666',
      });
      await runCmd(conn, cmd, '安装数据文件', 60_000);
    }

    if (!opts.skipTests) {
      const testRes = await runCmd(conn, `cd ${q(opts.appDir)} && out=$(node scripts/test-all.mjs 2>&1); rc=$?; printf '%s\\n' "$out" | tail -n 10; exit $rc`, '远端全量测试', 480_000);
      console.log(String(testRes.stdout || '').trim());
    }

    if (opts.restart) {
      const unitQ = q(opts.unit);
      const restartRes = await runCmd(
        conn,
        `systemctl restart ${unitQ} && sleep 5 && systemctl is-active ${unitQ} && systemctl show -p NRestarts -p ActiveEnterTimestamp ${unitQ}`,
        '重启服务并核验',
        90_000,
      );
      console.log(String(restartRes.stdout || '').trim());
    }

    await execOn(conn, `rm -rf ${q(tmpRoot)}`, { timeoutMs: 15_000 }).catch(() => {});
    return { ...plan, deployed: true };
  } finally {
    try { conn.end(); } catch {}
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main()
    .then(() => process.exit(0))
    .catch((err) => {
      console.error('[deploy-ecs] 失败：' + (err?.message ?? String(err)));
      process.exit(1);
    });
}
