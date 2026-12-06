import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import crypto from 'node:crypto';
import { atomicWriteJson } from '../core/config.js';
import { sendHtml, sendJson, readJsonBody } from './http-util.js';

const COOKIE_NAME = 'sl_sess';
const PASSPHRASE_RE = /^[A-Za-z0-9._-]{8,64}$/;
const CODE_LOCK_WINDOW_MS = 10 * 60 * 1000;
const CODE_LOCK_MAX_IP = 8;
const CODE_LOCK_MAX_GLOBAL = 24;

function safeEqualString(a, b) {
  const ba = Buffer.from(String(a ?? ''), 'utf8');
  const bb = Buffer.from(String(b ?? ''), 'utf8');
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function parseCookies(req) {
  const raw = String(req.headers.cookie || '');
  const out = {};
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    try {
      out[k] = decodeURIComponent(v);
    } catch {
      out[k] = v;
    }
  }
  return out;
}

export function isLoopbackIp(ip) {
  const s = String(ip || '').toLowerCase().replace(/^::ffff:/, '');
  return s === '127.0.0.1' || s === '::1' || s === 'localhost';
}

export function matchIpPrefix(ip, rule) {
  const actual = String(ip || '').trim();
  const pat = String(rule || '').trim();
  if (!actual || !pat) return false;
  if (actual === pat) return true;
  if (pat.endsWith('.') || pat.endsWith(':')) return actual.startsWith(pat);
  return actual.startsWith(`${pat}.`) || actual.startsWith(`${pat}:`);
}

export function clientIp(req) {
  const remote = String(req.socket?.remoteAddress || '');
  if (isLoopbackIp(remote)) {
    const cf = String(req.headers['cf-connecting-ip'] || '').trim();
    if (cf && net.isIP(cf) > 0) return cf;
    const xff = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
    if (xff && net.isIP(xff) > 0) return xff;
  }
  return remote || 'unknown';
}

export function requestScope(req) {
  const remote = String(req.socket?.remoteAddress || '');
  if (!isLoopbackIp(remote)) return 'lan_or_public';
  const host = String(req.headers.host || '').split(':')[0].toLowerCase();
  const hasForwarded = Boolean(req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for']);
  if (!hasForwarded && (host === '127.0.0.1' || host === 'localhost' || host === '[::1]')) {
    return 'local';
  }
  return 'public';
}

export function isSecureRequest(req) {
  if (!req) return false;
  if (req.socket?.encrypted) return true;
  const remote = String(req.socket?.remoteAddress || '');
  if (!isLoopbackIp(remote)) return false;
  const proto = String(req.headers?.['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  return proto === 'https';
}

export function crossSite(req) {
  const origin = String(req.headers.origin || '');
  const host = String(req.headers.host || '');
  if (origin && host) {
    try {
      const u = new URL(origin);
      if (u.host.toLowerCase() !== host.toLowerCase()) {
        return `跨站请求被拦截（Origin=${u.host} vs Host=${host}）`;
      }
    } catch {
      return '非法 Origin 头';
    }
  }
  const sfs = String(req.headers['sec-fetch-site'] || '').toLowerCase();
  if (sfs === 'cross-site') return '拦截跨站写入请求（Sec-Fetch-Site=cross-site）';
  return '';
}

function renderLoginHtml(errMsg = '') {
  const safeErr = String(errMsg || '').replace(/[<>&"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' }[c]));
  return `<!doctype html>
<html lang="zh-Hans">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<title>Stellar Lite 控制台 · 验证口令</title>
<link rel="icon" href="/icon.svg" type="image/svg+xml">
<link rel="stylesheet" href="/login.css">
</head>
<body>
<main class="login-shell">
  <section class="login-card">
    <div class="login-brand">
      <div class="mark" aria-hidden="true">
        <svg viewBox="0 0 64 64" fill="none">
          <rect width="64" height="64" rx="14" fill="#14171c"/>
          <rect x="0.75" y="0.75" width="62.5" height="62.5" rx="13.25" stroke="#eceff4" stroke-opacity="0.14" stroke-width="1.5"/>
          <circle cx="32" cy="32" r="18" stroke="#eceff4" stroke-opacity="0.24" stroke-width="1.5"/>
          <circle cx="32" cy="32" r="5" fill="#eceff4"/>
          <circle cx="44.7" cy="19.3" r="3.5" fill="#3694e0"/>
        </svg>
      </div>
      <div>
        <h1>Stellar Lite</h1>
        <p>Cetus 云端值守控制台</p>
      </div>
    </div>
    ${safeErr ? `<div class="login-err" role="alert">${safeErr}</div>` : ''}
    <form id="loginForm" autocomplete="off">
      <label for="code">访问口令</label>
      <div class="field">
        <input id="code" name="code" type="password" maxlength="64" placeholder="输入 8~64 位访问口令" autofocus required>
        <button id="toggleCode" class="reveal" type="button" aria-label="显示口令" aria-pressed="false">显示</button>
      </div>
      <button id="submitBtn" class="submit" type="submit">进入控制台</button>
    </form>
    <p class="login-tip" id="loginMsg"></p>
  </section>
</main>
<script src="/login.js" type="module"></script>
</body>
</html>`;
}

export class ConsoleAuth {
  constructor({ paths, getConfig, logger }) {
    this.paths = paths;
    this.getConfig = getConfig;
    this.logger = logger;
    this.tokenFile = path.join(paths.stateDir, 'panel-token.txt');
    this.sessionsFile = path.join(paths.stateDir, 'panel-sessions.json');
    this.codesFile = path.join(paths.stateDir, 'panel-login-codes.json');
    this.remoteAllowFile = path.join(paths.stateDir, 'remote-allow.json');
    this.consoleTokenFile = path.join(paths.stateDir, 'console-token');
    this.attempts = new Map();
    this.globalAttempts = [];
    this.passphrase = this._initPassphrase();
    this.consoleToken = this._initConsoleToken();
  }

  _initPassphrase() {
    const cfgPass = String(this.getConfig()?.console?.passphrase || '').trim();
    if (PASSPHRASE_RE.test(cfgPass)) return cfgPass;
    if (fs.existsSync(this.tokenFile)) {
      const saved = fs.readFileSync(this.tokenFile, 'utf8').trim();
      if (PASSPHRASE_RE.test(saved)) return saved;
    }
    const generated = crypto.randomBytes(6).toString('hex');
    fs.mkdirSync(path.dirname(this.tokenFile), { recursive: true });
    fs.writeFileSync(this.tokenFile, generated + '\n', { encoding: 'utf8', mode: 0o600 });
    return generated;
  }

  _initConsoleToken() {
    if (fs.existsSync(this.consoleTokenFile)) {
      const s = fs.readFileSync(this.consoleTokenFile, 'utf8').trim();
      if (s.length >= 16) return s;
    }
    const tk = crypto.randomBytes(24).toString('hex');
    fs.mkdirSync(path.dirname(this.consoleTokenFile), { recursive: true });
    fs.writeFileSync(this.consoleTokenFile, tk + '\n', { encoding: 'utf8', mode: 0o600 });
    return tk;
  }

  validConsoleToken(req) {
    const hdr = String(req.headers['x-console-token'] || '').trim();
    if (!hdr) return false;
    return safeEqualString(hdr, this.consoleToken);
  }

  _loadSessions() {
    if (!fs.existsSync(this.sessionsFile)) return {};
    try { return JSON.parse(fs.readFileSync(this.sessionsFile, 'utf8')) || {}; } catch { return {}; }
  }

  _saveSessions(map) {
    const now = Date.now();
    const clean = {};
    for (const [k, v] of Object.entries(map || {})) {
      if (v && v.expiresAt > now) clean[k] = v;
    }
    atomicWriteJson(this.sessionsFile, clean);
  }

  _loadCodes() {
    if (!fs.existsSync(this.codesFile)) return {};
    try { return JSON.parse(fs.readFileSync(this.codesFile, 'utf8')) || {}; } catch { return {}; }
  }

  _saveCodes(map) {
    const now = Date.now();
    const clean = {};
    for (const [k, v] of Object.entries(map || {})) {
      if (v && v.expiresAt > now) clean[k] = v;
    }
    atomicWriteJson(this.codesFile, clean);
  }

  _pruneAttempts(now = Date.now()) {
    if (this.attempts.size <= 500) return;
    for (const [k, list] of this.attempts.entries()) {
      const fresh = (list || []).filter((t) => now - t < CODE_LOCK_WINDOW_MS);
      if (fresh.length) this.attempts.set(k, fresh);
      else this.attempts.delete(k);
    }
  }

  _recordFailAndCheckLock(ip) {
    const now = Date.now();
    this._pruneAttempts(now);
    this.globalAttempts = this.globalAttempts.filter((t) => now - t < CODE_LOCK_WINDOW_MS);
    this.globalAttempts.push(now);
    const list = (this.attempts.get(ip) || []).filter((t) => now - t < CODE_LOCK_WINDOW_MS);
    list.push(now);
    this.attempts.set(ip, list);
    return list.length >= CODE_LOCK_MAX_IP || this.globalAttempts.length >= CODE_LOCK_MAX_GLOBAL;
  }

  _isLocked(ip) {
    const now = Date.now();
    this._pruneAttempts(now);
    const list = (this.attempts.get(ip) || []).filter((t) => now - t < CODE_LOCK_WINDOW_MS);
    if (list.length) this.attempts.set(ip, list);
    else this.attempts.delete(ip);
    this.globalAttempts = this.globalAttempts.filter((t) => now - t < CODE_LOCK_WINDOW_MS);
    return list.length >= CODE_LOCK_MAX_IP || this.globalAttempts.length >= CODE_LOCK_MAX_GLOBAL;
  }

  isAuthed(req) {
    const sid = parseCookies(req)[COOKIE_NAME];
    if (!sid) return false;
    const map = this._loadSessions();
    const rec = map[sid];
    return Boolean(rec && rec.expiresAt > Date.now());
  }

  createSessionCookie(res, ip, req = null) {
    const sid = crypto.randomBytes(24).toString('hex');
    const map = this._loadSessions();
    map[sid] = { ip, createdAt: Date.now(), expiresAt: Date.now() + 7 * 24 * 3600 * 1000 };
    this._saveSessions(map);
    const secureAttr = isSecureRequest(req) ? '; Secure' : '';
    res.setHeader('Set-Cookie', `${COOKIE_NAME}=${sid}; Path=/; HttpOnly; SameSite=Lax${secureAttr}; Max-Age=${7 * 24 * 3600}`);
    return sid;
  }

  issueOneTimeCode(ttlMs = 10 * 60 * 1000) {
    const code = crypto.randomBytes(9).toString('hex'); // 72-bit hex entropy
    const codes = this._loadCodes();
    codes[code] = { createdAt: Date.now(), expiresAt: Date.now() + ttlMs };
    this._saveCodes(codes);
    return { code, expiresAt: codes[code].expiresAt };
  }

  consumeOneTimeCode(code) {
    const codes = this._loadCodes();
    const rec = codes[String(code || '')];
    if (!rec || rec.expiresAt <= Date.now()) return false;
    delete codes[code];
    this._saveCodes(codes);
    return true;
  }

  setPassphrase(nextPass) {
    const s = String(nextPass || '').trim();
    if (!PASSPHRASE_RE.test(s)) {
      throw new Error('口令须为 8~64 位字母、数字或 . _ - 符号');
    }
    this.passphrase = s;
    fs.writeFileSync(this.tokenFile, s + '\n', { encoding: 'utf8', mode: 0o600 });
    return true;
  }

  isRemoteWriteAllowed(ip) {
    if (isLoopbackIp(ip)) return true;
    if (!fs.existsSync(this.remoteAllowFile)) return false;
    try {
      const list = JSON.parse(fs.readFileSync(this.remoteAllowFile, 'utf8'));
      return Array.isArray(list) && list.some((prefix) => matchIpPrefix(ip, prefix));
    } catch {
      return false;
    }
  }

  readRemoteAllow() {
    if (!fs.existsSync(this.remoteAllowFile)) return [];
    try { return JSON.parse(fs.readFileSync(this.remoteAllowFile, 'utf8')) || []; } catch { return []; }
  }

  saveRemoteAllow(prefixes) {
    atomicWriteJson(this.remoteAllowFile, [...new Set((prefixes || []).map(String).filter(Boolean))], {
      backupsDir: this.paths.editBackupsDir,
    });
  }

  addRemoteAllow(prefix) {
    const p = String(prefix || '').trim();
    if (!p) return this.readRemoteAllow();
    const next = [...new Set([...this.readRemoteAllow(), p])];
    this.saveRemoteAllow(next);
    return next;
  }

  listSessions(currentReq = null) {
    const currentSid = currentReq ? (parseCookies(currentReq)[COOKIE_NAME] || '') : '';
    const map = this._loadSessions();
    return Object.entries(map)
      .map(([sid, rec]) => ({
        idPrefix: sid.slice(0, 8),
        ip: String(rec?.ip || 'unknown'),
        createdAt: Number(rec?.createdAt) || 0,
        expiresAt: Number(rec?.expiresAt) || 0,
        current: Boolean(currentSid && sid === currentSid),
      }))
      .sort((a, b) => b.createdAt - a.createdAt);
  }

  revokeSessions({ idPrefix = '', allOthers = false, currentReq = null } = {}) {
    const currentSid = currentReq ? (parseCookies(currentReq)[COOKIE_NAME] || '') : '';
    const map = this._loadSessions();
    let removed = 0;
    for (const sid of Object.keys(map)) {
      if (allOthers) {
        if (sid !== currentSid) {
          delete map[sid];
          removed += 1;
        }
      } else if (idPrefix && sid.startsWith(String(idPrefix))) {
        delete map[sid];
        removed += 1;
      }
    }
    this._saveSessions(map);
    return { ok: true, removed };
  }

  async handleLogin(req, res) {
    const ip = clientIp(req);
    if (this._isLocked(ip)) {
      return sendJson(res, 429, { ok: false, message: '尝试次数过多，请 10 分钟后再试' });
    }
    const body = await readJsonBody(req, 16 * 1024);
    const code = String(body.code || '').trim();
    const match = Boolean(code) && safeEqualString(code, this.passphrase);
    if (!match) {
      const locked = this._recordFailAndCheckLock(ip);
      this.logger?.audit('auth.login.fail', { ip, locked });
      return sendJson(res, locked ? 429 : 401, { ok: false, message: locked ? '失败过多，已暂时锁定' : '口令错误' });
    }
    this.createSessionCookie(res, ip, req);
    this.logger?.audit('auth.login.ok', { ip });
    return sendJson(res, 200, { ok: true });
  }

  handleLogout(req, res) {
    const sid = parseCookies(req)[COOKIE_NAME];
    if (sid) {
      const map = this._loadSessions();
      delete map[sid];
      this._saveSessions(map);
    }
    const secureAttr = isSecureRequest(req) ? '; Secure' : '';
    res.setHeader('Set-Cookie', `${COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax${secureAttr}; Max-Age=0`);
    return sendJson(res, 200, { ok: true });
  }

  gate(req, res, url) {
    const ip = clientIp(req);
    // 一次性登录码兑换
    const oneTime = url.searchParams.get('code');
    if (oneTime !== null) {
      if (this._isLocked(ip)) {
        sendHtml(res, 429, renderLoginHtml('登录尝试过于频繁，请稍后再试'));
        return false;
      }
      if (this.consumeOneTimeCode(oneTime)) {
        this.createSessionCookie(res, ip, req);
        this.logger?.audit('auth.code.ok', { ip });
        res.writeHead(302, { Location: '/' });
        res.end();
        return false;
      }
      this._recordFailAndCheckLock(ip);
      this.logger?.audit('auth.code.fail', { ip });
      sendHtml(res, 401, renderLoginHtml('一次性登录码无效或已过期'));
      return false;
    }

    if (this.isAuthed(req)) return true;

    if (url.pathname.startsWith('/api/')) {
      sendJson(res, 401, { ok: false, code: 'unauthorized', message: '请先登录控制台' });
      return false;
    }
    sendHtml(res, 401, renderLoginHtml());
    return false;
  }

  requireLocalOrAllowedWrite(req, res) {
    const scope = requestScope(req);
    const ip = clientIp(req);
    if (scope === 'local' || this.isRemoteWriteAllowed(ip)) return true;
    sendJson(res, 403, { ok: false, message: '公网来源默认只读，请在本地控制台或白名单网段操作' });
    return false;
  }
}
