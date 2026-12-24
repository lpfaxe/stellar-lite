import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { once } from 'node:events';
import crypto from 'node:crypto';
import { discoverSnowLumaConnection } from './snowluma-conn.js';

export class OneBotClient {
  constructor(getConfig) {
    this.getConfig = getConfig;
    this.cached = null;
    this.cachedAt = 0;
    this.lastStatus = null;
    this.lastStatusAt = 0;
  }

  async resolveEndpoint({ fresh = false } = {}) {
    const cfg = this.getConfig();
    const sl = cfg.snowluma || {};
    const now = Date.now();
    if (!fresh && this.cached && now - this.cachedAt < 30_000) return this.cached;

    let httpUrl = String(sl.httpUrl || 'http://127.0.0.1:3000').replace(/\/+$/, '');
    let token = String(sl.httpToken || '');
    const targetUin = String(sl.targetUin || '').trim();
    let uin = '';
    let nickname = '';
    let error = '';

    if (sl.enabled || sl.homeDir || token) {
      try {
        const res = await discoverSnowLumaConnection({
          cfg,
          baseUrl: httpUrl,
          token,
          targetUin,
          timeoutMs: 2500,
        });
        if (res && res.ok) {
          httpUrl = String(res.baseUrl || httpUrl).replace(/\/+$/, '');
          token = String(res.token ?? token);
          uin = String(res.self?.user_id || res.uin || '');
          nickname = String(res.self?.nickname || res.nickname || '');
        } else if (res?.error) {
          error = res.error;
        }
      } catch (err) {
        error = err?.message ?? String(err);
      }
    }

    this.cached = { httpUrl, token, uin, nickname, targetUin, error };
    this.cachedAt = now;
    return this.cached;
  }

  async checkLoginStatus({ fresh = false } = {}) {
    const cfg = this.getConfig();
    const sl = cfg.snowluma || {};
    const now = Date.now();
    if (!fresh && this.lastStatus && now - this.lastStatusAt < 4000) {
      return this.lastStatus;
    }
    const targetUin = String(sl.targetUin || '').trim();
    if (!sl.enabled) {
      this.lastStatus = {
        ok: true,
        enabled: false,
        loggedIn: false,
        online: false,
        good: false,
        uin: '',
        nickname: '',
        targetUin,
        httpUrl: String(sl.httpUrl || ''),
        error: 'SnowLuma 通道未启用',
        checkedAt: now,
      };
      this.lastStatusAt = now;
      return this.lastStatus;
    }

    const ep = await this.resolveEndpoint({ fresh }).catch((err) => ({
      httpUrl: String(sl.httpUrl || ''),
      token: '',
      uin: '',
      nickname: '',
      error: err?.message ?? String(err),
    }));

    if (!ep.uin) {
      this.lastStatus = {
        ok: false,
        enabled: true,
        loggedIn: false,
        online: false,
        good: false,
        uin: '',
        nickname: '',
        targetUin,
        httpUrl: ep.httpUrl || String(sl.httpUrl || ''),
        error: ep.error || 'OneBot HTTP 暂未连上或未登录',
        checkedAt: now,
      };
      this.lastStatusAt = now;
      return this.lastStatus;
    }

    let online = true;
    let good = true;
    try {
      const headers = { 'content-type': 'application/json' };
      if (ep.token) headers.authorization = `Bearer ${ep.token}`;
      const stRes = await fetch(`${ep.httpUrl}/get_status`, {
        method: 'POST',
        headers,
        body: '{}',
        signal: AbortSignal.timeout(2500),
      });
      if (stRes.ok) {
        const stBody = await stRes.json().catch(() => null);
        if (stBody?.data && typeof stBody.data === 'object') {
          if (stBody.data.online !== undefined) online = Boolean(stBody.data.online);
          if (stBody.data.good !== undefined) good = Boolean(stBody.data.good);
        }
      }
    } catch {}

    const matchedTarget = !targetUin || ep.uin === targetUin;
    this.lastStatus = {
      ok: true,
      enabled: true,
      loggedIn: matchedTarget,
      online: matchedTarget && online,
      good: matchedTarget && good,
      uin: ep.uin,
      nickname: ep.nickname || '',
      targetUin,
      httpUrl: ep.httpUrl,
      error: matchedTarget ? '' : `当前端点账号为 ${ep.uin}，与绑定目标 ${targetUin} 不一致`,
      checkedAt: now,
    };
    this.lastStatusAt = now;
    return this.lastStatus;
  }

  async call(action, params = {}) {
    const ep = await this.resolveEndpoint();
    const headers = { 'content-type': 'application/json' };
    if (ep.token) headers.authorization = `Bearer ${ep.token}`;
    const res = await fetch(`${ep.httpUrl}/${String(action).replace(/^\/+/, '')}`, {
      method: 'POST',
      headers,
      body: JSON.stringify(params || {}),
      signal: AbortSignal.timeout(15000),
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}
    if (!res.ok || (json && json.retcode && json.retcode !== 0 && json.status === 'failed')) {
      throw new Error(`OneBot(${action}) 失败: ${json?.wording || json?.message || text.slice(0, 200)}`);
    }
    return json?.data ?? json ?? { ok: true };
  }

  async sendPrivateMsg(userId, message) {
    return this.call('send_private_msg', { user_id: Number(userId) || String(userId), message });
  }

  async sendGroupMsg(groupId, message) {
    return this.call('send_group_msg', { group_id: Number(groupId) || String(groupId), message });
  }

  // SnowLuma upload_private_file：base64:// 由接收端落盘并上传，默认 upload_file=true 时发送 file 段。
  // 回执仅保证 file_id（不等同于客户端已读）；超时/网络异常不得由本方法自动重试。
  async uploadPrivateFile(userId, { file, name = 'artifact.xlsx' } = {}) {
    return this.call('upload_private_file', {
      user_id: Number(userId) || String(userId),
      file: String(file || ''),
      name: String(name || 'artifact.xlsx'),
      upload_file: true,
    });
  }

  // 可选流式私聊文件上传：沿用既有受信 endpoint/token 与完全一致的 JSON 格式，
  // 边读文件边按 3 字节边界流式编码 base64 直写 HTTP 请求体，避免整文件多份内存复制与 15s 默认超时。
  // 注：尚需针对真实 SnowLuma 大文件（如 128 MiB）单独完成活体核验；超时/网络异常绝不自动重试。
  async uploadPrivateFileStream(userId, {
    filePath,
    name = 'artifact.xlsx',
    expectedBytes = null,
    expectedSha256 = '',
    timeoutMs = 10 * 60 * 1000,
    maxBytes = 128 * 1024 * 1024,
  } = {}) {
    const preErr = (message, code) => {
      const err = new Error(message);
      err.code = code;
      err.notSent = true;
      return err;
    };
    const targetPath = String(filePath || '');
    if (!targetPath) throw preErr('流式上传缺少文件路径', 'cabinet_bad_path');
    const maxAllowed = Number.isFinite(Number(maxBytes)) && Number(maxBytes) > 0 ? Number(maxBytes) : 128 * 1024 * 1024;
    const effTimeout = Math.max(1000, Math.min(30 * 60 * 1000, Number(timeoutMs) || 10 * 60 * 1000));

    const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
    let fd;
    try {
      fd = fs.openSync(targetPath, openFlags);
    } catch (err) {
      if (err?.code === 'ELOOP') throw preErr('禁止流式上传符号链接或目录联接', 'cabinet_symlink_denied');
      if (err?.code === 'ENOENT') throw preErr('待上传文件不存在', 'cabinet_not_found');
      err.notSent = true;
      throw err;
    }

    let st;
    try {
      st = fs.fstatSync(fd);
      if (!st.isFile()) throw preErr('待上传目标不是普通文件', 'cabinet_not_regular_file');
      if (st.size <= 0) throw preErr('待上传文件为空（0 字节）', 'cabinet_file_empty');
      if (st.size > maxAllowed) throw preErr(`待上传文件超出上限（${maxAllowed} 字节）`, 'cabinet_file_too_large');
      if (expectedBytes !== null && expectedBytes !== undefined && st.size !== Number(expectedBytes)) {
        throw preErr('待上传文件大小已变化', 'cabinet_file_changed');
      }
    } catch (err) {
      try { fs.closeSync(fd); } catch {}
      throw err;
    }

    let ep;
    let url;
    try {
      ep = await this.resolveEndpoint();
      url = new URL(`${ep.httpUrl}/upload_private_file`);
      if (url.protocol !== 'http:' && url.protocol !== 'https:') {
        throw preErr('OneBot 上传端点协议不支持', 'onebot_bad_endpoint');
      }
    } catch (err) {
      try { fs.closeSync(fd); } catch {}
      err.notSent = true;
      throw err;
    }

    const uid = Number(userId) || String(userId);
    const safeFileName = String(name || 'artifact.xlsx');
    const prefix = Buffer.from(`{"user_id":${JSON.stringify(uid)},"file":"base64://`, 'utf8');
    const suffix = Buffer.from(`","name":${JSON.stringify(safeFileName)},"upload_file":true}`, 'utf8');
    const b64Len = Math.ceil(st.size / 3) * 4;
    const contentLength = prefix.length + b64Len + suffix.length;
    const headers = {
      'content-type': 'application/json',
      'content-length': String(contentLength),
    };
    if (ep.token) headers.authorization = `Bearer ${ep.token}`;

    const transport = url.protocol === 'https:' ? https : http;
    const maxResponseBytes = 2 * 1024 * 1024;
    const srcStream = fs.createReadStream(targetPath, { fd, autoClose: true, highWaterMark: 3 * 64 * 1024 });

    return await new Promise((resolve, reject) => {
      let settled = false;
      let timer = null;
      let req = null;

      const finishErr = (err) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        srcStream.destroy();
        if (req && !req.destroyed) req.destroy();
        reject(err);
      };
      const finishOk = (val) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        srcStream.destroy();
        resolve(val);
      };

      timer = setTimeout(() => {
        const err = new Error(`OneBot(upload_private_file) 流式上传超时（${effTimeout}ms）`);
        err.code = 'ETIMEDOUT';
        err.name = 'TimeoutError';
        finishErr(err);
      }, effTimeout);

      srcStream.on('error', (err) => finishErr(err));

      req = transport.request(url, { method: 'POST', headers }, (res) => {
        const chunks = [];
        let respBytes = 0;
        res.on('data', (chunk) => {
          respBytes += chunk.length;
          if (respBytes > maxResponseBytes) {
            const err = new Error('OneBot(upload_private_file) 响应体超出上限');
            err.code = 'onebot_response_too_large';
            res.destroy(err);
            finishErr(err);
            return;
          }
          chunks.push(chunk);
        });
        res.on('error', (err) => finishErr(err));
        res.on('end', () => {
          if (settled) return;
          const text = Buffer.concat(chunks).toString('utf8');
          let json = null;
          try { json = JSON.parse(text); } catch {}
          const statusCode = Number(res.statusCode) || 0;
          if (statusCode < 200 || statusCode >= 300 || (json && ((json.retcode !== undefined && Number(json.retcode) !== 0) || String(json.status || '').toLowerCase() === 'failed'))) {
            const err = new Error(`OneBot(upload_private_file) 失败 (HTTP ${statusCode})`);
            err.statusCode = statusCode;
            finishErr(err);
            return;
          }
          finishOk(json?.data ?? json ?? { ok: true });
        });
      });

      req.on('error', (err) => finishErr(err));

      (async () => {
        try {
          if (!req.write(prefix)) await once(req, 'drain');
          const hash = expectedSha256 ? crypto.createHash('sha256') : null;
          let carry = Buffer.alloc(0);
          let bytesRead = 0;

          for await (const chunk of srcStream) {
            if (settled || req.destroyed) return;
            bytesRead += chunk.length;
            if (bytesRead > maxAllowed || bytesRead > st.size) {
              throw new Error('待上传文件在读取过程中大小异常变化');
            }
            if (hash) hash.update(chunk);
            const combined = carry.length ? Buffer.concat([carry, chunk]) : chunk;
            const rem = combined.length % 3;
            const encodeEnd = combined.length - rem;
            if (encodeEnd > 0) {
              const out = combined.subarray(0, encodeEnd).toString('base64');
              if (!req.write(out)) await once(req, 'drain');
            }
            carry = rem > 0 ? Buffer.from(combined.subarray(encodeEnd)) : Buffer.alloc(0);
          }

          if (settled || req.destroyed) return;
          if (bytesRead !== st.size) {
            throw new Error('待上传文件在读取过程中发生截断或变化');
          }
          if (hash && hash.digest('hex') !== String(expectedSha256).toLowerCase()) {
            throw new Error('待上传文件校验摘要不匹配，已中止发送');
          }
          if (carry.length > 0) {
            if (!req.write(carry.toString('base64'))) await once(req, 'drain');
          }
          if (settled || req.destroyed) return;
          req.end(suffix);
        } catch (err) {
          finishErr(err);
        }
      })();
    });
  }

  async getMsg(messageId) {
    return this.call('get_msg', { message_id: Number(messageId) || String(messageId) });
  }

  async getForwardMsg(id) {
    return this.call('get_forward_msg', { id: String(id), message_id: String(id) });
  }

  async sendPoke(targetUserId, groupId = '') {
    if (groupId) return this.call('group_poke', { group_id: Number(groupId) || String(groupId), user_id: Number(targetUserId) || String(targetUserId) });
    return this.call('friend_poke', { user_id: Number(targetUserId) || String(targetUserId) });
  }

  async getLoginInfo() {
    return this.call('get_login_info', {});
  }

  async getFriendList() {
    return this.call('get_friend_list', {});
  }

  async getGroupList() {
    return this.call('get_group_list', {});
  }

  async getRecord(file, outFormat = 'wav') {
    return this.call('get_record', { file: String(file || ''), out_format: String(outFormat || 'wav') });
  }

  async getRecordText(messageId) {
    return this.call('get_record_text', { message_id: Number(messageId) || String(messageId) });
  }

  async getPrivateFileUrl(userId, fileId, fileHash = '') {
    const params = { user_id: Number(userId) || String(userId), file_id: String(fileId || '') };
    if (fileHash) params.file_hash = String(fileHash);
    return this.call('get_private_file_url', params);
  }

  async getGroupFileUrl(groupId, fileId, busid = undefined) {
    const params = { group_id: Number(groupId) || String(groupId), file_id: String(fileId || '') };
    if (busid !== undefined && busid !== '') params.busid = Number(busid) || busid;
    return this.call('get_group_file_url', params);
  }
}
