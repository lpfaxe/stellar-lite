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
