/**
 * SSH/SFTP 传输层（纯 Node 实现，不依赖系统 ssh.exe——本机没有装 OpenSSH 客户端）。
 *
 * 鉴权顺序：
 *   1) 密钥 <dataDir>/state/ssh/id_ed25519（首次用密码登录时装上去）
 *   2) 密码：环境变量 STELLAR_SSH_PASSWORD，或 <dataDir>/state/ssh/password（权限 600，绝不进日志）
 *
 * 密码只用于「第一次装密钥」，装好后所有自动化（含开机自启）都走密钥，不需要人守着。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import ssh2 from 'ssh2';

const { Client, utils: sshUtils } = ssh2;
import { codedError, readJson, writeJsonAtomic } from './lib.mjs';

const CONNECT_TIMEOUT_MS = 20_000;

export function parseTarget(sshTarget, { username = '', port = 22 } = {}) {
  const raw = String(sshTarget || '').trim();
  if (!raw) throw codedError('maint.no-target', '没有配置服务器地址', 'config.json → memory.remoteMaintenance.sshTarget = "root@192.0.2.10"');
  const at = raw.lastIndexOf('@');
  const hostPart = at >= 0 ? raw.slice(at + 1) : raw;
  const user = at >= 0 ? raw.slice(0, at) : (username || 'root');
  const colon = hostPart.lastIndexOf(':');
  const host = colon > 0 && /^\d+$/.test(hostPart.slice(colon + 1)) ? hostPart.slice(0, colon) : hostPart;
  const resolvedPort = colon > 0 && /^\d+$/.test(hostPart.slice(colon + 1)) ? Number(hostPart.slice(colon + 1)) : Number(port) || 22;
  if (!host) throw codedError('maint.no-target', '服务器地址为空：' + raw, '写成 "root@<公网IP>"');
  return { host, port: resolvedPort, username: user };
}

export function keyDirOf(paths) {
  return path.join(paths.stateDir, 'ssh');
}

export function keyFileOf(paths, custom = '') {
  if (custom) return path.resolve(custom);
  return path.join(keyDirOf(paths), 'id_ed25519');
}

export function knownHostsFileOf(paths) {
  return path.join(keyDirOf(paths), 'known_hosts.json');
}

function safeHexEqual(a, b) {
  const ba = Buffer.from(String(a || ''), 'utf8');
  const bb = Buffer.from(String(b || ''), 'utf8');
  if (!ba.length || ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

export function createHostVerifier({ paths, host, port = 22, expectedFingerprint = '', log = () => {} } = {}) {
  const targetKey = `${String(host || '').trim()}:${Number(port) || 22}`;
  const pinnedEnv = String(expectedFingerprint || process.env.ECS_SSH_FINGERPRINT || '')
    .trim()
    .toLowerCase()
    .replace(/^sha256:/, '');

  return (keyOrHash) => {
    const fp = Buffer.isBuffer(keyOrHash)
      ? crypto.createHash('sha256').update(keyOrHash).digest('hex')
      : String(keyOrHash || '').trim().toLowerCase().replace(/^sha256:/, '');
    if (!/^[0-9a-f]{64}$/.test(fp)) return false;

    if (pinnedEnv) {
      if (!/^[0-9a-f]{64}$/.test(pinnedEnv)) {
        try { log(`[ssh] ECS_SSH_FINGERPRINT 格式非法（应为 64 位 hex sha256），拒绝连接 ${targetKey}`); } catch {}
        return false;
      }
      const ok = safeHexEqual(fp, pinnedEnv);
      if (!ok) {
        try { log(`[ssh] 主机指纹不匹配（预期 ${pinnedEnv.slice(0, 16)}…，实际 ${fp.slice(0, 16)}…），已拒绝连接 ${targetKey}`); } catch {}
      }
      return ok;
    }

    if (!paths?.stateDir) return false;
    const khFile = knownHostsFileOf(paths);
    const db = readJson(khFile, {}) || {};
    const existing = db[targetKey];
    if (existing && typeof existing.sha256 === 'string') {
      const ok = safeHexEqual(fp, String(existing.sha256).trim().toLowerCase());
      if (!ok) {
        try { log(`[ssh] 主机指纹不匹配（疑似中间人攻击：${targetKey} 已记录 ${String(existing.sha256).slice(0, 16)}…，收到 ${fp.slice(0, 16)}…），已拒绝连接`); } catch {}
      }
      return ok;
    }

    db[targetKey] = { sha256: fp, firstSeenAt: Date.now() };
    try {
      writeJsonAtomic(khFile, db, { mode: 0o600 });
      log(`[ssh] 首次连接已固定主机指纹 ${targetKey} sha256:${fp.slice(0, 16)}…`);
    } catch {}
    return true;
  };
}

function readPassword(paths) {
  const fromEnv = String(process.env.STELLAR_SSH_PASSWORD || '');
  if (fromEnv) return fromEnv;
  const file = path.join(keyDirOf(paths), 'password');
  try {
    if (fs.existsSync(file)) {
      const text = fs.readFileSync(file, 'utf8').trim();
      if (text) return text;
    }
  } catch {}
  return '';
}

export function authState(paths, keyPath) {
  const key = keyFileOf(paths, keyPath);
  return {
    keyPath: key,
    hasKey: fs.existsSync(key),
    hasPassword: Boolean(readPassword(paths)),
    passwordFile: path.join(keyDirOf(paths), 'password'),
  };
}

function connectOnce(target, opts, { paths = null, expectedFingerprint = '' } = {}) {
  return new Promise((resolve, reject) => {
    const conn = new Client();
    let settled = false;
    const finish = (err) => {
      if (settled) return;
      settled = true;
      if (err) { try { conn.end(); } catch {} reject(err); } else resolve(conn);
    };
    const timer = setTimeout(() => finish(codedError('maint.ssh-timeout', '连接 ' + target.username + '@' + target.host + ':' + target.port + ' 超时', '确认服务器在运行、安全组放行 22、本机网络可用')), CONNECT_TIMEOUT_MS);
    conn.on('ready', () => { clearTimeout(timer); finish(); });
    conn.on('error', (err) => {
      clearTimeout(timer);
      const level = String(err?.level || '');
      const msg = String(err?.message || err || '');
      if (level === 'client-authentication') {
        finish(codedError('maint.ssh-auth', '服务器拒绝了登录（账号/密码或密钥不对）', '检查 sshTarget 的用户名；首次部署把 root 密码写进 ' + path.join('data', 'state', 'ssh', 'password') + '（或设 STELLAR_SSH_PASSWORD），程序会自己装密钥'));
      } else if (level === 'client-timeout') {
        finish(codedError('maint.ssh-timeout', '连接超时：' + msg, '确认服务器在运行、安全组放行 22'));
      } else if (/host denied|verification failed/i.test(msg)) {
        finish(codedError('maint.ssh-host-mismatch', 'SSH 主机指纹校验失败：' + msg, '若确认服务器重装过系统且更换了主机密钥，请核对后更新 data/state/ssh/known_hosts.json'));
      } else {
        finish(codedError('maint.ssh-failed', 'SSH 连接失败：' + msg, '先确认服务器 22 端口可达与账号密码'));
      }
    });
    try {
      conn.connect({
        host: target.host,
        port: target.port,
        username: target.username,
        readyTimeout: CONNECT_TIMEOUT_MS,
        keepaliveInterval: 15_000,
        hostHash: 'sha256',
        hostVerifier: createHostVerifier({
          paths,
          host: target.host,
          port: target.port,
          expectedFingerprint,
        }),
        ...opts,
      });
    } catch (err) {
      clearTimeout(timer);
      finish(codedError('maint.ssh-failed', 'SSH 连接异常：' + String(err?.message || err), '检查配置里的服务器地址'));
    }
  });
}

/** 用密钥连接；密钥不存在时抛 maint.ssh-no-key（由调用方决定是否用密码装密钥）。 */
export async function connect(remote, { paths, keyPath = '', expectedFingerprint = '' } = {}) {
  const target = parseTarget(remote.sshTarget, { port: remote.port });
  const key = keyFileOf(paths, keyPath || remote.keyPath);
  if (!fs.existsSync(key)) {
    throw codedError('maint.ssh-no-key', '还没有登录密钥：' + key, '先用密码登录一次（把 root 密码写进 data/state/ssh/password），程序会自动生成并安装密钥');
  }
  return await connectOnce(target, { privateKey: fs.readFileSync(key) }, { paths, expectedFingerprint });
}

/** 用密码连接一次，生成密钥并装到服务器的 authorized_keys，返回密钥路径。 */
export async function installKeyWithPassword(remote, { paths, keyPath = '', expectedFingerprint = '' } = {}) {
  const target = parseTarget(remote.sshTarget, { port: remote.port });
  const password = readPassword(paths);
  if (!password) {
    throw codedError('maint.ssh-no-password', '没有可用的登录凭据（既没有密钥，也没有密码）', '把服务器 root 密码写进 ' + path.join('data', 'state', 'ssh', 'password') + '（只读一次，装好密钥后可删除），或设环境变量 STELLAR_SSH_PASSWORD');
  }
  const key = keyFileOf(paths, keyPath || remote.keyPath);
  fs.mkdirSync(path.dirname(key), { recursive: true });
  let publicKey = '';
  if (!fs.existsSync(key)) {
    const pair = sshUtils.generateKeyPairSync('ed25519');
    fs.writeFileSync(key, pair.private, { mode: 0o600 });
    fs.writeFileSync(key + '.pub', pair.public, 'utf8');
    try { fs.chmodSync(key, 0o600); } catch {}
    publicKey = String(pair.public).trim();
  } else {
    const pubFile = key + '.pub';
    if (fs.existsSync(pubFile)) publicKey = String(fs.readFileSync(pubFile, 'utf8')).trim();
  }
  if (!publicKey) throw codedError('maint.ssh-key-unreadable', '已有密钥但读不到公钥：' + key, '删掉 ' + key + ' 与 ' + key + '.pub 后重跑，让它重新生成');

  const conn = await connectOnce(target, { password }, { paths, expectedFingerprint });
  try {
    const quoted = "'" + publicKey.replace(/'/g, "'\\''") + "'";
    const cmd = 'mkdir -p ~/.ssh && chmod 700 ~/.ssh && touch ~/.ssh/authorized_keys && chmod 600 ~/.ssh/authorized_keys'
      + ' && (grep -qF ' + quoted + ' ~/.ssh/authorized_keys || echo ' + quoted + ' >> ~/.ssh/authorized_keys)';
    const res = await execOn(conn, cmd, { timeoutMs: 20_000 });
    if (res.code !== 0) {
      throw codedError('maint.ssh-key-install', '把公钥写入服务器失败（退出码 ' + res.code + '）：' + String(res.stderr || '').slice(-200), '服务器可能禁止写入 ~/.ssh；用控制台手动把公钥追加到 /root/.ssh/authorized_keys');
    }
  } finally {
    try { conn.end(); } catch {}
  }
  // 验证密钥确实能登录，避免「装上了但连不上」到半夜才发现
  const probe = await connect(remote, { paths, keyPath: key });
  try { probe.end(); } catch {}
  return { keyPath: key, installed: true, publicKey };
}

export function execOn(conn, command, { timeoutMs = 120_000 } = {}) {
  return new Promise((resolve, reject) => {
    conn.exec(command, (err, stream) => {
      if (err) return reject(codedError('maint.ssh-exec', '远程执行失败：' + String(err.message || err), '确认账号有权限执行该命令'));
      let stdout = '';
      let stderr = '';
      let done = false;
      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        try { stream.close(); } catch {}
        reject(codedError('maint.ssh-timeout', '远程命令超时（' + Math.round(timeoutMs / 1000) + 's）：' + command.slice(0, 120), '把 memory.remoteMaintenance.timeoutMs 调大，或看服务器负载'));
      }, timeoutMs);
      stream.on('data', (chunk) => { stdout += chunk.toString('utf8'); });
      stream.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
      stream.on('close', (code) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve({ code: Number(code ?? 0), stdout, stderr });
      });
      stream.on('error', (e) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        reject(codedError('maint.ssh-exec', '远程执行中断：' + String(e.message || e), '重试一次；仍失败就看服务器磁盘与内存'));
      });
    });
  });
}

export function sftpPut(conn, localFile, remoteFile) {
  return new Promise((resolve, reject) => {
    conn.sftp((err, sftp) => {
      if (err) return reject(codedError('maint.sftp', '打不开 SFTP 会话：' + String(err.message || err), '确认服务器允许 sftp 子系统（默认 OpenSSH 都有）'));
      sftp.fastPut(localFile, remoteFile, (e) => {
        sftp.end();
        if (e) return reject(codedError('maint.sftp', '上传失败 ' + path.basename(localFile) + '：' + String(e.message || e), '检查服务器磁盘空间与目标目录权限'));
        resolve(true);
      });
    });
  });
}

export function sftpGet(conn, remoteFile, localFile) {
  return new Promise((resolve, reject) => {
    conn.sftp((err, sftp) => {
      if (err) return reject(codedError('maint.sftp', '打不开 SFTP 会话：' + String(err.message || err), '确认服务器允许 sftp 子系统'));
      sftp.fastGet(remoteFile, localFile, (e) => {
        sftp.end();
        if (e) return reject(codedError('maint.sftp', '下载失败 ' + remoteFile + '：' + String(e.message || e), '确认上一阶段真的产出了结果库（看服务器上的 out 目录）'));
        resolve(true);
      });
    });
  });
}
