import fs from 'node:fs';
import path from 'node:path';

export const FILE_READ_DENY_RE = /^(?:\.credentials.*|credentials\.json|owner-credentials\.json|panel-token.*|panel-sessions\.json|panel-login-codes\.json|panel-auth-guard\.json|cloudflare-tunnel-token\.txt|console-token|config\.json|bili\.config\.json|bili-credentials\.json|snowluma-webui\.pass|secrets\.json|maint-handoff\.json|password|known_hosts(?:\.json)?|settings\.json|sessions\.json|social-v2\.json|.*\.db(?:-wal|-shm|-journal)?|.*\.sqlite.*|.*\.pem|.*\.key|.*\.ppk|id_rsa.*|id_ed25519.*|\.env.*|.*\.env|(?:.*__)?(?:config\.json|panel-token[^/\\]*|console-token|bili-credentials\.json|snowluma-webui\.pass|credentials\.json|owner-credentials\.json|secrets\.json|remote-allow\.json)(?:\.[^/\\]+)?)$/i;

export const SECRET_TEXT_RE = /(sk-[A-Za-z0-9_-]{16,}|Bearer\s+[A-Za-z0-9._-]{16,}|fbo_[A-Za-z0-9_-]{16,}|AIza[0-9A-Za-z_-]{30,}|-----BEGIN [A-Z ]*PRIVATE KEY-----|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|SESSDATA=[A-Za-z0-9%,._-]{10,}|bili_jct=[A-Za-z0-9]{10,})/i;

export function findIdentityLeaks(text, { ids = [] } = {}) {
  const raw = String(text ?? '');
  if (!raw.trim()) return [];
  const hits = [];
  const seen = new Set();
  for (const value of ids ?? []) {
    const id = String(value ?? '').trim();
    if (!/^\d{4,15}$/.test(id) || seen.has(id)) continue;
    seen.add(id);
    const index = raw.indexOf(id);
    if (index >= 0) hits.push({ kind: 'known-id', value: id, index });
  }
  const explicit = /(?:QQ|qq|Q群|q群|群号|群\s*号|加群|企鹅号)\s*[：:=是为]?\s*(\d{5,12})/g;
  let match;
  while ((match = explicit.exec(raw)) !== null) {
    if (seen.has(`pattern:${match[1]}`)) continue;
    seen.add(`pattern:${match[1]}`);
    hits.push({ kind: 'qq-context', value: match[1], index: match.index });
  }
  return hits;
}

export function maskLeakValue(value) {
  const s = String(value ?? '');
  if (!/^\d{5,}$/.test(s)) return '***';
  if (s.length <= 6) return `${s.slice(0, 1)}****${s.slice(-1)}`;
  return `${s.slice(0, 3)}****${s.slice(-3)}`;
}

export function assertOutboundSafe(text, { protectedIds = [], surface = '对外内容', allowKnownIds = false } = {}) {
  const raw = String(text ?? '');
  if (!raw.trim()) return { ok: true };
  if (SECRET_TEXT_RE.test(raw)) {
    throw new Error(`${surface}命中敏感密钥/凭据格式，已拦截发送`);
  }
  if (!allowKnownIds) {
    const hits = findIdentityLeaks(raw, { ids: protectedIds });
    if (hits.length) {
      const masked = hits.map((h) => maskLeakValue(h.value)).join('、');
      throw new Error(`${surface}命中受保护账号标识（${masked}），不能对外泄露`);
    }
  }
  return { ok: true };
}

function resolveRealPath(absPath, depth = 0) {
  const abs = path.resolve(absPath);
  if (fs.existsSync(abs)) {
    try { return fs.realpathSync(abs); } catch { return abs; }
  }
  if (depth < 8) {
    try {
      const lst = fs.lstatSync(abs);
      if (lst.isSymbolicLink()) {
        const linkTarget = path.resolve(path.dirname(abs), fs.readlinkSync(abs));
        return resolveRealPath(linkTarget, depth + 1);
      }
    } catch {}
  }
  const suffix = [];
  let cur = abs;
  while (cur && !fs.existsSync(cur)) {
    const parent = path.dirname(cur);
    if (parent === cur) break;
    suffix.unshift(path.basename(cur));
    cur = parent;
  }
  let base = cur || abs;
  if (fs.existsSync(base)) {
    try { base = fs.realpathSync(base); } catch {}
  }
  return path.join(base, ...suffix);
}

export function assertPathInside(candidate, allowedRoots = []) {
  const raw = String(candidate || '').trim();
  if (!raw) throw new Error('路径不能为空');
  const abs = path.resolve(raw);
  const name = path.basename(abs);
  if (FILE_READ_DENY_RE.test(name)) {
    throw new Error('受保护的密钥/凭据/数据库文件不允许工具读取：' + name);
  }
  const realTarget = resolveRealPath(abs);
  const realName = path.basename(realTarget);
  if (FILE_READ_DENY_RE.test(realName)) {
    throw new Error('受保护的密钥/凭据/数据库文件不允许工具读取：' + realName);
  }
  for (const root of allowedRoots) {
    if (!root) continue;
    const realRoot = resolveRealPath(path.resolve(root));
    const rel = path.relative(realRoot, realTarget);
    if (rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))) {
      return realTarget;
    }
  }
  throw new Error('路径超出允许访问目录');
}

export function checkPermission(ctx = {}, required = 'public', { allowAutonomySelf = false } = {}) {
  if (allowAutonomySelf && ctx.autonomySelf) return true;
  const tier = ctx.isOwner ? 'owner' : (ctx.trusted ? 'trusted' : 'public');
  const rank = { public: 0, trusted: 1, owner: 2 };
  if ((rank[tier] ?? 0) < (rank[required] ?? 0)) {
    throw new Error(`权限不足：该操作仅限 ${required === 'owner' ? '主人（ownerQQ）' : '受信任会话'} 执行`);
  }
  return true;
}
