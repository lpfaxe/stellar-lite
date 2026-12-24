import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { TiebaError } from './store.js';

export const TIEBA_READ_ACTIONS = Object.freeze(['get_posts', 'search_global', 'get_self_info', 'get_forum', 'get_threads', 'get_self_follow_forums']);
export const TIEBA_WRITE_ACTIONS = Object.freeze(['sign_forum']);
const ALLOWED = new Set([...TIEBA_READ_ACTIONS, ...TIEBA_WRITE_ACTIONS]);
const MAX_OUTPUT_BYTES = 2 * 1024 * 1024;

function isRecord(v) { return Boolean(v) && typeof v === 'object' && !Array.isArray(v); }
function text(v, max = 4000) { return String(v ?? '').replace(/\u0000/g, '').slice(0, max); }
function integer(v, fallback = 0) { const n = Number(v); return Number.isFinite(n) ? Math.trunc(n) : fallback; }

/** 把内部动作限制为三个只读 RPC；绝不接受调用方给的脚本、方法名或 URL。 */
export function buildReadRpc(action, params = {}) {
  const act = String(action || '').trim();
  if (!ALLOWED.has(act)) throw new TiebaError('invalid_rpc', `不允许的贴吧只读 RPC：${act || '(空)'}`);
  if (!isRecord(params)) throw new TiebaError('invalid_rpc', '贴吧 RPC 参数必须是对象');
  if (act === 'get_self_info') return { action: 'get_self_info' };
  if (act === 'get_posts') {
    const tid = String(params.tid ?? params.threadId ?? '').trim();
    if (!/^\d{1,20}$/.test(tid)) throw new TiebaError('invalid_thread_id', '主题帖 ID 必须是数字');
    const pn = integer(params.pn ?? params.page ?? 1, 0);
    if (pn < 1 || pn > 10000) throw new TiebaError('invalid_page', '页码必须是 1 到 10000 之间的整数');
    return { action: 'get_posts', tid, pn, rn: 5, with_comments: true, comment_rn: 3 };
  }
  if (act === 'get_forum') {
    const fname = String(params.fname ?? params.kw ?? '').trim();
    const fid = String(params.fid ?? '').trim();
    if (fname) {
      if (fname.length > 80 || /[\u0000-\u001f\u007f]/.test(fname)) throw new TiebaError('invalid_forum_input', '贴吧名无效');
      return { action: 'get_forum', fname };
    }
    if (/^\d{1,20}$/.test(fid)) return { action: 'get_forum', fid };
    throw new TiebaError('invalid_forum_input', '需要贴吧名或数字 fid');
  }
  if (act === 'get_threads') {
    const fid = String(params.fid ?? '').trim();
    if (!/^\d{1,20}$/.test(fid)) throw new TiebaError('invalid_fid', '贴吧 fid 必须为数字');
    const pn = integer(params.pn ?? params.page ?? 1, 0);
    if (pn < 1 || pn > 10000) throw new TiebaError('invalid_page', '页码必须是 1 到 10000 之间的整数');
    return { action: 'get_threads', fid, pn, rn: 5 };
  }
  if (act === 'get_self_follow_forums') return { action: 'get_self_follow_forums' };
  if (act === 'sign_forum') {
    const fid = String(params.fid ?? '').trim();
    const fname = String(params.fname ?? '').trim();
    if (!/^\d{1,20}$/.test(fid)) throw new TiebaError('invalid_fid', '贴吧 fid 必须为数字');
    if (!fname || fname.length > 80 || /[\u0000-\u001f\u007f]/.test(fname)) throw new TiebaError('invalid_forum_input', '贴吧名无效');
    return { action: 'sign_forum', fid, fname };
  }
  if (act !== 'search_global') throw new TiebaError('invalid_rpc', '不允许的贴吧 RPC：' + act);
  const query = String(params.query ?? '').replace(/\s+/g, ' ').trim();
  if (!query || query.length > 100) throw new TiebaError('invalid_query', '搜索查询词必须是 1 到 100 个字符');
  return { action: 'search_global', query, pn: 1, rn: 5 };
}

function normalizeComment(raw) {
  const c = isRecord(raw) ? raw : {};
  return {
    author: text(c.author, 80),
    isAuthor: Boolean(c.isAuthor),
    text: text(c.text, 4000),
  };
}

export function normalizeGetPostsResult(raw) {
  if (!isRecord(raw) || raw.ok !== true) throw new TiebaError('upstream_invalid_response', '贴吧主题帖响应格式无效');
  if (!isRecord(raw.thread) || typeof raw.thread.title !== 'string' || !Array.isArray(raw.posts)) {
    throw new TiebaError('upstream_invalid_response', '贴吧主题帖响应缺少 thread/posts');
  }
  const threadId = String(raw.thread.threadId || raw.thread.tid || '');
  if (!/^\d{1,20}$/.test(threadId)) throw new TiebaError('upstream_invalid_response', '贴吧主题帖响应缺少有效主题 ID');
  const posts = raw.posts.filter(isRecord).map((p) => ({
    floor: integer(p.floor, 0),
    postId: String(p.postId ?? ''),
    author: text(p.author, 80),
    isAuthor: Boolean(p.isAuthor),
    agree: integer(p.agree, 0),
    replyNum: integer(p.replyNum, 0),
    text: text(p.text, 4000),
    commentsReturned: integer(p.commentsReturned, Array.isArray(p.comments) ? p.comments.length : 0),
    comments: (Array.isArray(p.comments) ? p.comments : []).slice(0, 3).map(normalizeComment),
  }));
  const page = isRecord(raw.page) ? raw.page : {};
  return {
    thread: {
      threadId,
      title: text(raw.thread.title, 200),
      forum: text(raw.thread.forum, 80),
      fid: /^\d{1,20}$/.test(String(raw.thread.fid ?? '')) ? String(raw.thread.fid) : '',
      replyNum: integer(raw.thread.replyNum, 0),
    },
    page: { current: integer(page.current, 1), hasMore: Boolean(raw.hasMore ?? page.hasMore) },
    hasMore: Boolean(raw.hasMore ?? page.hasMore),
    posts,
  };
}

export function normalizeSearchResult(raw) {
  if (!isRecord(raw) || raw.ok !== true || !Array.isArray(raw.results)) {
    throw new TiebaError('upstream_invalid_response', '贴吧搜索响应格式无效');
  }
  const results = raw.results.slice(0, 5).map((item) => {
    const it = isRecord(item) ? item : {};
    const threadId = String(it.threadId ?? '');
    if (!/^\d{1,20}$/.test(threadId)) throw new TiebaError('upstream_invalid_response', '贴吧搜索响应缺少有效主题 ID');
    return {
      title: text(it.title, 160).replace(/\s+/g, ' ').trim(),
      author: text(it.author, 80).replace(/\s+/g, ' ').trim(),
      threadId,
      summary: text(it.summary, 160).replace(/\s+/g, ' ').trim().slice(0, 160),
      url: `https://tieba.baidu.com/p/${threadId}`,
    };
  });
  return { results, hasMore: Boolean(raw.hasMore), currentPage: integer(raw.currentPage, 1) };
}

export function normalizeForumResult(raw) {
  if (!isRecord(raw) || raw.ok !== true || !isRecord(raw.forum)) throw new TiebaError('upstream_invalid_response', '贴吧吧信息响应格式无效');
  const f = raw.forum;
  const fid = String(f.fid ?? f.id ?? '').trim();
  const fname = text(f.fname ?? f.name, 80).trim();
  if (!/^\d{1,20}$/.test(fid) || !fname) throw new TiebaError('upstream_invalid_response', '贴吧吧信息缺少有效 fid/吧名');
  return { fid, fname, threadNum: integer(f.threadNum, 0), postNum: integer(f.postNum, 0), memberNum: integer(f.memberNum, 0) };
}

export function normalizeThreadsResult(raw) {
  if (!isRecord(raw) || raw.ok !== true || !Array.isArray(raw.threads) || !isRecord(raw.forum)) {
    throw new TiebaError('upstream_invalid_response', '贴吧吧内帖子列表响应格式无效');
  }
  const fid = String(raw.forum.fid ?? '').trim();
  const fname = text(raw.forum.fname, 80).trim();
  if (!/^\d{1,20}$/.test(fid) || !fname) throw new TiebaError('upstream_invalid_response', '贴吧吧内帖子列表缺少有效吧信息');
  const page = isRecord(raw.page) ? raw.page : {};
  const threads = raw.threads.slice(0, 5).map((item) => {
    const it = isRecord(item) ? item : {};
    const threadId = String(it.threadId ?? '').trim();
    if (!/^\d{1,20}$/.test(threadId)) throw new TiebaError('upstream_invalid_response', '贴吧吧内帖子列表包含无效主题 ID');
    return {
      threadId, fid, forum: fname,
      title: text(it.title, 160).replace(/\s+/g, ' ').trim(),
      author: text(it.author, 80).replace(/\s+/g, ' ').trim(),
      replyNum: integer(it.replyNum, 0),
      lastTime: integer(it.lastTime, 0),
      summary: text(it.summary, 160).replace(/\s+/g, ' ').trim().slice(0, 160),
      url: 'https://tieba.baidu.com/p/' + threadId,
    };
  });
  const hasMore = Boolean(raw.hasMore ?? page.hasMore);
  return { forum: { fid, fname }, page: { current: integer(page.current, 1), hasMore }, hasMore, threads };
}

export function normalizeFollowForumsResult(raw) {
  if (!isRecord(raw) || raw.ok !== true || !Array.isArray(raw.forums)) throw new TiebaError('upstream_invalid_response', '贴吧关注列表响应格式无效');
  const forums = [];
  for (const item of raw.forums) {
    if (!isRecord(item)) continue;
    const fid = String(item.fid ?? '').trim();
    if (!/^\d{1,20}$/.test(fid)) throw new TiebaError('upstream_invalid_response', '贴吧关注列表包含无效 fid');
    forums.push({ fid, fname: text(item.fname, 80).trim(), isSigned: Boolean(item.isSigned) });
  }
  return forums;
}

export function normalizeSignResult(raw) {
  if (!isRecord(raw) || raw.ok !== true) throw new TiebaError('upstream_invalid_response', '贴吧签到响应格式无效');
  return { ok: true };
}

export function normalizeSelfInfoResult(raw) {
  if (!isRecord(raw) || raw.ok !== true || !isRecord(raw.user)) {
    throw new TiebaError('login_verify_failed', '新登录会话验证失败，旧会话已保留');
  }
  const u = raw.user;
  const userId = String(u.userId ?? u.user_id ?? '').trim();
  if (!userId || userId === '0') throw new TiebaError('login_verify_failed', '新登录会话验证失败，旧会话已保留');
  return { userId, userName: text(u.userName, 100), showName: text(u.showName, 100) };
}

export function resolveTiebaPython({ paths, getConfig, fsImpl = fs, platform = process.platform } = {}) {
  const cfg = typeof getConfig === 'function' ? (getConfig() || {}) : {};
  const configured = String(cfg?.tieba?.pythonPath || '').trim();
  if (configured) return configured;
  const venvPython = path.join(paths.stateDir, 'tieba', 'venv', platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
  try { if (fsImpl.existsSync(venvPython)) return venvPython; } catch {}
  return platform === 'win32' ? 'python' : 'python3';
}

export class TiebaBridge {
  constructor({
    scriptPath,
    pythonPath,
    sessionFile,
    timeoutMs = 30000,
    requestIntervalMs = 1200,
    spawnImpl = spawn,
    fsImpl = null,
    env = process.env,
    now = () => Date.now(),
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  } = {}) {
    this.scriptPath = scriptPath;
    this.pythonPath = pythonPath;
    this.sessionFile = sessionFile;
    this.timeoutMs = Math.max(1000, Number(timeoutMs) || 30000);
    this.requestIntervalMs = Math.max(0, Number(requestIntervalMs) || 0);
    this.spawnImpl = spawnImpl;
    this.env = env;
    this.now = now;
    this.sleep = sleep;
    this._queue = Promise.resolve();
    this._lastStartedAt = 0;
  }

  call(action, params = {}, { sessionFile = null } = {}) {
    const rpc = buildReadRpc(action, params);
    const job = this._queue.then(async () => {
      const waitMs = this._lastStartedAt + this.requestIntervalMs - this.now();
      if (waitMs > 0) await this.sleep(waitMs);
      this._lastStartedAt = this.now();
      const raw = await this._runProcess(rpc, sessionFile || this.sessionFile);
      return raw;
    });
    this._queue = job.then(() => undefined, () => undefined);
    return job;
  }

  async getPosts({ tid, pn = 1 } = {}) {
    const raw = await this.call('get_posts', { tid, pn });
    return normalizeGetPostsResult(raw);
  }

  async searchGlobal({ query } = {}) {
    const raw = await this.call('search_global', { query });
    return normalizeSearchResult(raw);
  }

  async getSelfInfo({ sessionFile = null } = {}) {
    const raw = await this.call('get_self_info', {}, { sessionFile });
    return normalizeSelfInfoResult(raw);
  }

  async getForum({ fid = '', fname = '' } = {}) {
    const raw = await this.call('get_forum', fid ? { fid } : { fname });
    return normalizeForumResult(raw);
  }

  async getThreads({ fid, pn = 1 } = {}) {
    const raw = await this.call('get_threads', { fid, pn });
    return normalizeThreadsResult(raw);
  }

  async getSelfFollowForums() {
    const raw = await this.call('get_self_follow_forums', {});
    return normalizeFollowForumsResult(raw);
  }

  async signForum({ fid, fname } = {}) {
    const raw = await this.call('sign_forum', { fid, fname });
    return normalizeSignResult(raw);
  }

  _runProcess(rpc, sessionFile) {
    return new Promise((resolve, reject) => {
      if (!sessionFile) { reject(new TiebaError('login_required', '贴吧尚未登录，请先在控制台扫码登录')); return; }
      if (!this.scriptPath || !this.pythonPath) { reject(new TiebaError('tieba_bridge_unavailable', '贴吧只读桥接配置不完整')); return; }
      let child;
      try {
        child = this.spawnImpl(this.pythonPath, [this.scriptPath], {
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
          shell: false,
          env: { ...this.env, TIEBA_SESSION_FILE: String(sessionFile), PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
        });
      } catch (err) {
        reject(new TiebaError('tieba_bridge_unavailable', '无法启动贴吧只读进程'));
        return;
      }
      let stdout = '';
      let stderr = '';
      let settled = false;
      let timedOut = false;
      let stdoutBytes = 0;
      const finish = (fn, value) => { if (settled) return; settled = true; clearTimeout(timer); fn(value); };
      const timer = setTimeout(() => {
        timedOut = true;
        try { child.kill(); } catch {}
        finish(reject, new TiebaError('tieba_timeout', '贴吧只读请求超时，未自动重试'));
      }, this.timeoutMs);
      try { child.stdout?.setEncoding?.('utf8'); child.stderr?.setEncoding?.('utf8'); } catch {}
      child.stdout?.on?.('data', (chunk) => {
        stdoutBytes += Buffer.byteLength(String(chunk));
        if (stdoutBytes > MAX_OUTPUT_BYTES) {
          try { child.kill(); } catch {}
          finish(reject, new TiebaError('upstream_response_too_large', '贴吧只读响应超过大小上限'));
          return;
        }
        stdout += chunk;
      });
      child.stderr?.on?.('data', (chunk) => { if (stderr.length < 8000) stderr += String(chunk).slice(0, 8000 - stderr.length); });
      child.on?.('error', () => finish(reject, new TiebaError('tieba_bridge_unavailable', '无法启动贴吧只读进程')));
      child.on?.('close', (code) => {
        if (timedOut || settled) return;
        const raw = String(stdout || '').trim();
        let data = null;
        if (raw) { try { data = JSON.parse(raw); } catch { data = null; } }
        if (!isRecord(data)) {
          finish(reject, new TiebaError('upstream_invalid_response', `贴吧只读进程没有返回有效 JSON（exit=${code ?? 'null'}）`));
          return;
        }
        if (data.ok === false) {
          finish(reject, new TiebaError(String(data.code || 'upstream_error'), String(data.message || '贴吧上游返回错误')));
          return;
        }
        if (data.ok !== true) { finish(reject, new TiebaError('upstream_invalid_response', '贴吧只读响应格式无效')); return; }
        finish(resolve, data);
      });
      try { child.stdin.on?.('error', () => {}); child.stdin.end(JSON.stringify(rpc)); } catch { finish(reject, new TiebaError('tieba_bridge_unavailable', '无法向贴吧只读进程写入请求')); }
    });
  }
}

export function createTiebaBridge({ paths, getConfig, stateDir = null } = {}) {
  const cfg = (typeof getConfig === 'function' ? getConfig() : {}) || {};
  const tcfg = cfg.tieba || {};
  const dir = stateDir || path.join(paths.stateDir, 'tieba');
  return new TiebaBridge({
    scriptPath: path.join(paths.root, 'scripts', 'tieba', 'aiotieba_read.py'),
    pythonPath: resolveTiebaPython({ paths, getConfig }),
    sessionFile: path.join(dir, 'session.json'),
    timeoutMs: Number(tcfg.bridgeTimeoutMs) > 0 ? Number(tcfg.bridgeTimeoutMs) : 30000,
    requestIntervalMs: Number.isFinite(Number(tcfg.requestIntervalMs)) ? Math.max(0, Number(tcfg.requestIntervalMs)) : 1200,
  });
}
