import fs from 'node:fs';
import path from 'node:path';
import { sendJson, readJsonBody } from '../http-util.js';
import { atomicWriteJson, stripRetiredChannelSettings } from '../../core/config.js';
import { mergeContacts, mergeGroups, normalizeFriends, normalizeGroups, toggleAllowGroup, toggleAllowPrivate } from '../../tools/qq/contacts.js';
import { listCabinetNames, saveToCabinet, readCabinetPreview, trashCabinetFile } from '../../tools/media/file-cabinet.js';
import { handleCabinetRoutes, commitCabinetTextFile, sendCabinetError } from './cabinet.js';
import { assertPathInside } from '../../core/security/guards.js';
import { cancelBiliQrLogin, pollBiliQrLogin, startBiliQrLogin, verifyBiliAccount } from '../../tools/bili/qr-login.js';
import {fetchBiliView,readBiliCredentials} from '../../tools/bili/api.js';
import {safeFetchBuffer} from '../../core/security/safe-fetch.js';
import { listToday, localDay, poolRoot, coverType, saveCover } from '../../tools/bili/watch-pool.mjs';
import { listToday as listSeenToday, localDay as seenDay, poolRoot as seenPoolRoot } from '../../tools/qzone/seen-pool.mjs';
import {
  findQqExecutable,
  getSnowLumaSnapshot,
  launchQqLoginWindow,
  loadQqProcess,
  refreshQqProcesses,
  saveWebuiPassword,
  unloadQqProcess,
  updateAccountOneBotPorts,
} from '../../tools/qq/snowluma-webui.js';

function readJson(file, fallback) {
  if (!fs.existsSync(file)) return fallback;
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

function readContactsStore(file) {
  const cur = readJson(file, { contacts: [], groups: [] });
  if (Array.isArray(cur)) {
    return { contacts: cur.filter((c) => c && String(c.uin || '').trim()), groups: [], syncedAt: 0 };
  }
  const contacts = Array.isArray(cur?.contacts) ? cur.contacts.filter((c) => c && String(c.uin || '').trim()) : [];
  const groups = Array.isArray(cur?.groups)
    ? cur.groups
        .map((g) => {
          const gid = String(g?.groupId ?? g?.group_id ?? g?.uin ?? '').trim();
          return gid ? { ...g, groupId: gid } : null;
        })
        .filter(Boolean)
    : [];
  return { contacts, groups, syncedAt: Number(cur?.syncedAt) || 0 };
}

function readContacts(file) {
  return readContactsStore(file).contacts;
}

function writeContactsStore(file, store, backupsDir) {
  const payload = {
    contacts: Array.isArray(store?.contacts) ? store.contacts : [],
    groups: Array.isArray(store?.groups) ? store.groups : [],
  };
  if (store?.syncedAt) payload.syncedAt = store.syncedAt;
  atomicWriteJson(file, payload, { backupsDir });
}

function whitelistOf(cfg) {
  const qq = cfg?.qq || {};
  return {
    allowAllWhenEmpty: Boolean(qq.allowAllWhenEmpty),
    allowPrivates: Array.isArray(qq.allowPrivates) ? qq.allowPrivates.map((v) => String(v)) : [],
    allowGroups: Array.isArray(qq.allowGroups) ? qq.allowGroups.map((v) => String(v)) : [],
    ownerQQ: String(cfg?.ownerQQ || ''),
  };
}

const pendingCovers=new Map();
function trustedCover(raw){
  try{
    const url=new URL(String(raw||'').replace(/^\/\//,'https://'));
    if(!/^https?:$/.test(url.protocol)||url.port||url.username||url.password||!/^i\d+\.hdslb\.com$/i.test(url.hostname))return '';
    url.protocol='https:';
    return url.href;
  }catch{return '';}
}

// Only resolve a known watch record. The browser never supplies a remote URL.
export async function resolveWatchedCover(paths,hit,day,{view=fetchBiliView,download=safeFetchBuffer}={}){
  if(!hit||day!==localDay()||!/^BV[a-zA-Z0-9]{10}$/.test(hit.bvid))return '';
  const key=JSON.stringify([paths.biliDir,day,hit.bvid]);
  if(pendingCovers.has(key))return pendingCovers.get(key);
  const job=(async()=>{
    let url=trustedCover(hit.cover);
    if(!url){
      const meta=await view(hit.bvid,{cookieHeader:readBiliCredentials(paths)?.cookieHeader||''});
      url=trustedCover(meta?.pic);
    }
    if(!url)return '';
    const {buffer}=await download(url,4*1024*1024,{timeoutMs:10000});
    const type=coverType(buffer);
    if(!type||day!==localDay())return '';
    return saveCover(paths,day,hit.bvid,buffer,type);
  })();
  pendingCovers.set(key,job);
  try{return await job;}finally{pendingCovers.delete(key);}
}

export async function handleChannelsRoutes({ req, res, url, app, auth }) {
  if (await handleCabinetRoutes({ req, res, url, app, auth }) || res.headersSent) return true;
  const { paths, getConfig, updateConfig, registry, stickers, slang, onebot } = app;

  if (url.pathname === '/api/capabilities' && req.method === 'GET') {
    const cfg = stripRetiredChannelSettings(getConfig());
    return sendJson(res, 200, {
      ok: true,
      capabilities: cfg.capabilities || {},
      toolsEnabled: cfg.tools?.enabled || {},
      qqEnabled: cfg.qq?.enabled !== false,
      biliEnabled: cfg.bili?.enabled !== false,
      qzoneEnabled: cfg.qzone?.enabled !== false,
      townEnabled: Boolean(cfg.town?.enabled),
      proactive: cfg.proactive || { enabled: false },
      qzone: cfg.qzone || { enabled: true, weeklyMin: 0, dailyLimit: 0 },
      rss: cfg.rss || { enabled: true },
      qqWake: cfg.qq?.wake || { preSleepWaitMs: 300000, replyQuietMs: 10000, probability: 0 },
      memory: cfg.memory || { worker: true, model: true, window: { hour: 6, minute: 35, days: 3 }, profile: { hour: 7, minute: 0 } },
    });
  }

  if (url.pathname === '/api/capabilities' && req.method === 'POST') {
    if (!auth.requireLocalOrAllowedWrite(req, res)) return true;
    const body = await readJsonBody(req);
    const patch = {};
    if (body.capabilities) patch.capabilities = body.capabilities;
    if (body.toolsEnabled) patch.tools = { enabled: body.toolsEnabled };
    if (body.bili) patch.bili = body.bili;
    if (body.qzone) patch.qzone = body.qzone;
    if (body.qq) patch.qq = body.qq;
    if (body.town) patch.town = body.town;
    if (body.proactive) patch.proactive = body.proactive;
    if (body.rss) patch.rss = body.rss;
    if (body.memory) patch.memory = body.memory;
    const next = stripRetiredChannelSettings(updateConfig(stripRetiredChannelSettings(patch)));
    app.logger.audit('capabilities.save', { keys: Object.keys(patch) });
    return sendJson(res, 200, { ok: true, capabilities: next.capabilities, toolsEnabled: next.tools?.enabled, proactive: next.proactive, qzone: next.qzone });
  }

  if (url.pathname === '/api/qq/summary' && req.method === 'GET') {
    const store = readContactsStore(path.join(paths.stateDir, 'contacts.json'));
    const todos = readJson(path.join(paths.stateDir, 'todos.json'), { items: [] });
    return sendJson(res, 200, {
      ok: true,
      conversations: app.socialStore.all().map((c) => ({
        key: c.key,
        unread: (c.unread || []).length,
        readThroughSeq: c.readThroughSeq,
        mode: c.wakeConfig?.mode || 'sleep',
        lastAiReplyAt: c.lastAiReplyAt,
      })),
      stickersCount: stickers.list().length,
      slangCount: slang.query('').length,
      contacts: store.contacts,
      groups: store.groups,
      whitelist: whitelistOf(getConfig()),
      todos: todos.items || [],
    });
  }

  if (url.pathname === '/api/qq/todo-add' && req.method === 'POST') {
    if (!auth.requireLocalOrAllowedWrite(req, res)) return true;
    const body = await readJsonBody(req);
    try {
      const r = await registry.execute('qq', { action: 'todo', actionMode: 'add', text: body.text, dueAt: body.dueAt, target: body.target }, { isOwner: true, trusted: true });
      return sendJson(res, 200, r);
    } catch (err) {
      return sendJson(res, 400, { ok: false, message: err?.message ?? String(err) });
    }
  }

  if (url.pathname === '/api/qq/todo-done' && req.method === 'POST') {
    if (!auth.requireLocalOrAllowedWrite(req, res)) return true;
    const body = await readJsonBody(req);
    const r = await registry.execute('qq', { action: 'todo', actionMode: 'done', id: body.id }, { isOwner: true, trusted: true });
    return sendJson(res, 200, r);
  }

  if (url.pathname === '/api/qq/todo-cancel' && req.method === 'POST') {
    if (!auth.requireLocalOrAllowedWrite(req, res)) return true;
    const body = await readJsonBody(req);
    const r = await registry.execute('qq', { action: 'todo', actionMode: 'cancel', id: body.id }, { isOwner: true, trusted: true });
    return sendJson(res, 200, r);
  }

  if (url.pathname === '/api/qq/contacts' && req.method === 'POST') {
    if (!auth.requireLocalOrAllowedWrite(req, res)) return true;
    const body = await readJsonBody(req);
    const file = path.join(paths.stateDir, 'contacts.json');
    const store = readContactsStore(file);
    const uin = String(body.uin || '').trim();
    if (!/^\d{4,15}$/.test(uin)) return sendJson(res, 400, { ok: false, message: '请输入合法 QQ 号' });
    const next = store.contacts.filter((c) => String(c.uin) !== uin);
    next.unshift({ uin, name: String(body.name || uin).slice(0, 40), relation: String(body.relation || '好友').slice(0, 20), allowPrivate: Boolean(body.allowPrivate) });
    writeContactsStore(file, { ...store, contacts: next }, paths.editBackupsDir);
    return sendJson(res, 200, { ok: true, contacts: next, groups: store.groups });
  }

  if (url.pathname === '/api/qq/contacts/delete' && req.method === 'POST') {
    if (!auth.requireLocalOrAllowedWrite(req, res)) return true;
    const body = await readJsonBody(req);
    const uin = String(body.uin || '').trim();
    const file = path.join(paths.stateDir, 'contacts.json');
    const store = readContactsStore(file);
    const next = store.contacts.filter((c) => String(c.uin) !== uin);
    writeContactsStore(file, { ...store, contacts: next }, paths.editBackupsDir);
    return sendJson(res, 200, { ok: true, contacts: next, groups: store.groups });
  }

  if (url.pathname === '/api/qq/contacts/sync' && req.method === 'POST') {
    if (!auth.requireLocalOrAllowedWrite(req, res)) return true;
    const file = path.join(paths.stateDir, 'contacts.json');
    let rawFriends;
    try {
      rawFriends = await onebot.getFriendList();
    } catch (err) {
      app.logger.audit('qq.contacts_sync_failed', { error: String(err?.message || err).slice(0, 200) });
      return sendJson(res, 502, {
        ok: false,
        code: 'onebot.friend_list_failed',
        message: `拉取 QQ 好友列表失败：${err?.message || err}`,
        hint: '确认 SnowLuma 已登录、3002 端口可访问，再点一次「一键同步通讯录」；这一步只读，不会给任何人发消息。',
      });
    }
    let rawGroups = [];
    let groupError = '';
    if (typeof onebot.getGroupList === 'function') {
      try {
        rawGroups = await onebot.getGroupList();
      } catch (err) {
        groupError = String(err?.message || err).slice(0, 200);
        app.logger.audit('qq.groups_sync_failed', { error: groupError });
      }
    }
    const store = readContactsStore(file);
    const wl = whitelistOf(getConfig());
    const normalized = normalizeFriends(rawFriends);
    const merged = mergeContacts(store.contacts, normalized.friends, { allowPrivates: wl.allowPrivates });

    let mergedGroups = { groups: store.groups, added: 0, updated: 0, unchanged: store.groups.length };
    let groupSkipped = 0;
    if (!groupError) {
      const normalizedGroups = normalizeGroups(rawGroups);
      groupSkipped = normalizedGroups.skipped;
      mergedGroups = mergeGroups(store.groups, normalizedGroups.groups, { allowGroups: wl.allowGroups });
    }

    const syncedAt = Date.now();
    writeContactsStore(file, { contacts: merged.contacts, groups: mergedGroups.groups, syncedAt }, paths.editBackupsDir);
    app.logger.audit('qq.contacts_sync', {
      added: merged.added,
      updated: merged.updated,
      skipped: normalized.skipped,
      total: merged.contacts.length,
      groupAdded: mergedGroups.added,
      groupUpdated: mergedGroups.updated,
      groupTotal: mergedGroups.groups.length,
      ...(groupError ? { groupError } : {}),
    });
    return sendJson(res, 200, {
      ok: true,
      added: merged.added,
      updated: merged.updated,
      unchanged: merged.unchanged,
      skipped: normalized.skipped,
      total: merged.contacts.length,
      groupAdded: mergedGroups.added,
      groupUpdated: mergedGroups.updated,
      groupUnchanged: mergedGroups.unchanged,
      groupSkipped,
      groupTotal: mergedGroups.groups.length,
      ...(groupError ? { groupError } : {}),
      syncedAt,
      contacts: merged.contacts,
      groups: mergedGroups.groups,
      whitelist: wl,
    });
  }

  if (url.pathname === '/api/qq/contacts/whitelist' && req.method === 'POST') {
    if (!auth.requireLocalOrAllowedWrite(req, res)) return true;
    const body = await readJsonBody(req);
    const uin = String(body.uin || '').trim();
    const enabled = Boolean(body.enabled);
    if (!/^\d{4,15}$/.test(uin)) {
      return sendJson(res, 400, { ok: false, code: 'whitelist.invalid_uin', message: 'QQ 号格式不对', hint: '用 4~15 位数字的 QQ 号重试。' });
    }
    const wl = whitelistOf(getConfig());
    if (wl.ownerQQ && uin === wl.ownerQQ) {
      return sendJson(res, 400, { ok: false, code: 'whitelist.owner_locked', message: '主人始终放行，不需要加入或移出白名单', hint: '主人身份由 config.ownerQQ 决定；这里只控制其他人的私聊白名单。' });
    }
    const nextAllow = toggleAllowPrivate(wl.allowPrivates, uin, enabled);
    const nextCfg = updateConfig({ qq: { allowPrivates: nextAllow } });
    const file = path.join(paths.stateDir, 'contacts.json');
    const store = readContactsStore(file);
    const nextList = store.contacts.map((c) => (String(c.uin) === uin ? { ...c, allowPrivate: enabled } : c));
    if (nextList.length || store.groups.length) writeContactsStore(file, { ...store, contacts: nextList }, paths.editBackupsDir);
    const nextWl = whitelistOf(nextCfg);
    app.logger.audit('qq.contacts_whitelist', { uin, enabled, count: nextWl.allowPrivates.length });
    return sendJson(res, 200, { ok: true, uin, enabled, contacts: nextList, groups: store.groups, whitelist: nextWl });
  }

  if (url.pathname === '/api/qq/groups' && req.method === 'POST') {
    if (!auth.requireLocalOrAllowedWrite(req, res)) return true;
    const body = await readJsonBody(req);
    const groupId = String(body.groupId ?? body.group_id ?? '').trim();
    if (!/^\d{4,15}$/.test(groupId)) return sendJson(res, 400, { ok: false, message: '请输入合法 QQ 群号（4~15 位数字）' });
    const file = path.join(paths.stateDir, 'contacts.json');
    const store = readContactsStore(file);
    const prev = store.groups.find((g) => String(g.groupId) === groupId);
    const wl = whitelistOf(getConfig());
    const nextGroups = store.groups.filter((g) => String(g.groupId) !== groupId);
    nextGroups.unshift({
      groupId,
      name: String(body.name || prev?.name || groupId).slice(0, 40),
      memberCount: Number(prev?.memberCount) || 0,
      relation: String(body.relation || prev?.relation || '群聊').slice(0, 20),
      allowGroup: body.allowGroup !== undefined ? Boolean(body.allowGroup) : (prev ? Boolean(prev.allowGroup) : wl.allowGroups.includes(groupId)),
      source: prev?.source || 'manual',
    });
    writeContactsStore(file, { ...store, groups: nextGroups }, paths.editBackupsDir);
    return sendJson(res, 200, { ok: true, groups: nextGroups, contacts: store.contacts });
  }

  if (url.pathname === '/api/qq/groups/delete' && req.method === 'POST') {
    if (!auth.requireLocalOrAllowedWrite(req, res)) return true;
    const body = await readJsonBody(req);
    const groupId = String(body.groupId ?? body.group_id ?? '').trim();
    const file = path.join(paths.stateDir, 'contacts.json');
    const store = readContactsStore(file);
    const nextGroups = store.groups.filter((g) => String(g.groupId) !== groupId);
    writeContactsStore(file, { ...store, groups: nextGroups }, paths.editBackupsDir);
    return sendJson(res, 200, { ok: true, groups: nextGroups, contacts: store.contacts });
  }

  if (url.pathname === '/api/qq/groups/whitelist' && req.method === 'POST') {
    if (!auth.requireLocalOrAllowedWrite(req, res)) return true;
    const body = await readJsonBody(req);
    const groupId = String(body.groupId ?? body.group_id ?? '').trim();
    const enabled = Boolean(body.enabled);
    if (!/^\d{4,15}$/.test(groupId)) {
      return sendJson(res, 400, { ok: false, code: 'whitelist.invalid_group_id', message: 'QQ 群号格式不对', hint: '用 4~15 位数字的 QQ 群号重试。' });
    }
    const wl = whitelistOf(getConfig());
    const nextAllowGroups = toggleAllowGroup(wl.allowGroups, groupId, enabled);
    const nextCfg = updateConfig({ qq: { allowGroups: nextAllowGroups } });
    const file = path.join(paths.stateDir, 'contacts.json');
    const store = readContactsStore(file);
    const nextGroups = store.groups.map((g) => (String(g.groupId) === groupId ? { ...g, allowGroup: enabled } : g));
    if (store.contacts.length || nextGroups.length) writeContactsStore(file, { ...store, groups: nextGroups }, paths.editBackupsDir);
    const nextWl = whitelistOf(nextCfg);
    app.logger.audit('qq.groups_whitelist', { groupId, enabled, count: nextWl.allowGroups.length });
    return sendJson(res, 200, { ok: true, groupId, enabled, groups: nextGroups, whitelist: nextWl });
  }

  if (url.pathname === '/api/qq/send-manual' && req.method === 'POST') {
    if (!auth.requireLocalOrAllowedWrite(req, res)) return true;
    const body = await readJsonBody(req);
    const key = String(body.key || '').trim();
    const text = String(body.text || '').trim();
    if (!key || !text) return sendJson(res, 400, { ok: false, message: '需要会话 key（如 private:123 或 group:456）和消息正文' });
    const st = app.socialStore.get(key);
    try {
      const r = await registry.execute('qq', {
        action: 'send',
        key,
        token: st.agentToken,
        messages: [text],
      }, { isOwner: true, trusted: true, conversationKey: key });
      app.logger.audit('qq.send_manual', { key, chars: text.length });
      return sendJson(res, 200, { ok: true, result: r });
    } catch (err) {
      return sendJson(res, 400, { ok: false, message: err?.message ?? String(err) });
    }
  }

  if (url.pathname === '/api/qq/session-mode' && req.method === 'POST') {
    if (!auth.requireLocalOrAllowedWrite(req, res)) return true;
    const body = await readJsonBody(req);
    const key = String(body.key || '').trim();
    if (!key) return sendJson(res, 400, { ok: false, message: '缺少会话 key' });
    const patch = {};
    if (body.mode === 'active' || body.mode === 'sleep') patch.mode = body.mode;
    const wc = Object.keys(patch).length ? app.socialStore.setWakeConfig(key, patch) : app.socialStore.get(key).wakeConfig;
    if (body.clearUnread === true) app.socialStore.markRead(key);
    return sendJson(res, 200, { ok: true, key, wakeConfig: wc, unread: (app.socialStore.get(key).unread || []).length });
  }

  if (url.pathname === '/api/qq/stickers' && req.method === 'GET') {
    return sendJson(res, 200, { ok: true, stickers: stickers.list() });
  }

  if (url.pathname === '/api/qq/stickers/delete' && req.method === 'POST') {
    if (!auth.requireLocalOrAllowedWrite(req, res)) return true;
    const body = await readJsonBody(req);
    const id = String(body.id || '').trim();
    const next = stickers.list().filter((s) => String(s.id) !== id);
    atomicWriteJson(stickers.file, { version: 1, entries: next });
    return sendJson(res, 200, { ok: true, deleted: id, count: next.length });
  }

  if (url.pathname === '/api/bili/today' && req.method === 'GET') {
    const day = String(url.searchParams.get('day') || '').trim() || localDay();
    const items = listToday(paths, { day });
    return sendJson(res, 200, {
      ok: true,
      day,
      count: items.length,
      items: items.map((x) => ({
        bvid: x.bvid,
        title: x.title || '',
        author: x.author || '',
        url: x.url || ('https://www.bilibili.com/video/' + x.bvid),
        at: x.watchedAt || x.at || 0,
        action: x.action || 'debrief',
        liked: Boolean(x.liked),
        commented: Boolean(x.commented),
        commentText: x.commentText || '',
        hasCover: Boolean(x.coverFile),
        coverUrl: x.coverFile || (day===localDay() && /^BV[a-zA-Z0-9]{10}$/.test(x.bvid)) ? '/api/bili/cover?day=' + encodeURIComponent(day) + '&bvid=' + encodeURIComponent(x.bvid) : '',
      })),
    });
  }

  if (url.pathname === '/api/bili/cover' && req.method === 'GET') {
    const day = String(url.searchParams.get('day') || '').trim() || localDay();
    const bvid = String(url.searchParams.get('bvid') || '').trim();
    const hit = listToday(paths, { day }).find((x) => String(x.bvid) === bvid);
    if(hit&&!hit.coverFile&&getConfig()?.bili?.enabled!==false){
      try{hit.coverFile=await resolveWatchedCover(paths,hit,day);}
      catch{return sendJson(res,502,{ok:false,error:'封面暂时不可用，请稍后刷新'});}
    }
    if (!hit?.coverFile) return sendJson(res, 404, { ok: false, error: '没有这张封面（可能已跨天清空）' });
    try {
      assertPathInside(hit.coverFile, [poolRoot(paths)]);
    } catch {
      return sendJson(res, 400, { ok: false, error: '封面路径不合法' });
    }
    let buf;
    try { buf = fs.readFileSync(hit.coverFile); } catch { return sendJson(res, 404, { ok: false, error: '封面文件读取失败' }); }
    const type=coverType(buf);
    if(!type)return sendJson(res,404,{ok:false,error:'封面文件无效'});
    res.writeHead(200, {
      'Content-Type': type,
      'Content-Length': String(buf.length),
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(buf);
    return true;
  }

  if (url.pathname === '/api/bili/summary' && req.method === 'GET') {
    const status = await registry.execute('bili', { action: 'status' }, { isOwner: true, trusted: true }).catch((e) => ({ error: e.message }));
    const history = readJson(path.join(paths.biliDir, 'watch-history.json'), { items: [] });
    const reports = readJson(path.join(paths.biliDir, 'reports.json'), { items: [] });
    const focus = readJson(path.join(paths.biliDir, 'focus-picks.json'), {});
    return sendJson(res, 200, {
      ok: true,
      status,
      watchHistory: (history.items || []).slice(0, 15),
      reports: (reports.items || []).slice(0, 10),
      focus,
    });
  }

  if (url.pathname === '/api/bili/login/verify' && req.method === 'POST') {
    const resVerify = await verifyBiliAccount(paths);
    return sendJson(res, 200, resVerify);
  }

  if (url.pathname === '/api/bili/login/start' && req.method === 'POST') {
    if (!auth.requireLocalOrAllowedWrite(req, res)) return true;
    const qr = await startBiliQrLogin();
    return sendJson(res, 200, { ok: true, sessionId: qr.sessionId, svg: qr.svg, expiresAt: qr.expiresAt });
  }

  if (url.pathname === '/api/bili/login/poll' && req.method === 'GET') {
    const sid = url.searchParams.get('sessionId') || '';
    const r = await pollBiliQrLogin(sid, paths);
    return sendJson(res, 200, r);
  }

  if (url.pathname === '/api/bili/login/cancel' && req.method === 'POST') {
    if (!auth.requireLocalOrAllowedWrite(req, res)) return true;
    const body = await readJsonBody(req);
    return sendJson(res, 200, cancelBiliQrLogin(body.sessionId));
  }

  if (url.pathname === '/api/rss/summary' && req.method === 'GET') {
    const st = app.rssStore ? app.rssStore.load() : { feeds: [], itemsCache: [] };
    return sendJson(res, 200, { ok: true, feeds: st.feeds, items: st.itemsCache.slice(0, 25) });
  }

  if (url.pathname === '/api/rss/add' && req.method === 'POST') {
    if (!auth.requireLocalOrAllowedWrite(req, res)) return true;
    const body = await readJsonBody(req);
    const feed = app.rssStore.addFeed({ url: body.url, name: body.name, category: body.category });
    return sendJson(res, 200, { ok: true, feed });
  }

  if (url.pathname === '/api/rss/remove' && req.method === 'POST') {
    if (!auth.requireLocalOrAllowedWrite(req, res)) return true;
    const body = await readJsonBody(req);
    return sendJson(res, 200, app.rssStore.removeFeed(body.id || body.url));
  }

  if (url.pathname === '/api/rss/fetch' && req.method === 'POST') {
    if (!auth.requireLocalOrAllowedWrite(req, res)) return true;
    const r = await app.rssStore.pollAll({ limitPerFeed: 6 });
    return sendJson(res, 200, { ok: true, ...r });
  }

  if (url.pathname === '/api/qzone/summary' && req.method === 'GET') {
    const posts = readJson(path.join(paths.stateDir, 'qzone-posts.json'), { items: [] });
    return sendJson(res, 200, { ok: true, posts: (posts.items || []).slice(0, 20) });
  }

  if (url.pathname === '/api/qzone/post' && req.method === 'POST') {
    if (!auth.requireLocalOrAllowedWrite(req, res)) return true;
    const body = await readJsonBody(req);
    try {
      const r = await registry.execute('qzone', {
        action: 'post',
        text: body.text,
        right: Number(body.right) || 4,
        go: Boolean(body.go),
      }, { isOwner: true, trusted: true });
      return sendJson(res, 200, r);
    } catch (err) {
      return sendJson(res, 400, { ok: false, message: err?.message ?? String(err) });
    }
  }

  if (url.pathname === '/api/qzone/today' && req.method === 'GET') {
    const day = String(url.searchParams.get('day') || '').trim() || seenDay();
    const items = listSeenToday(paths, { day });
    return sendJson(res, 200, {
      ok: true,
      day,
      count: items.length,
      items: items.map((x) => ({
        tid: x.tid,
        nick: x.nick || '',
        uin: x.uin || '',
        content: x.content || '',
        time: x.time || 0,
        at: x.at || 0,
        likeCount: x.likeCount || 0,
        commentCount: x.commentCount || 0,
        liked: Boolean(x.liked),
        commented: Boolean(x.commented),
        commentText: x.commentText || '',
        images: (x.images || []).map((f, i) => '/api/qzone/seen-image?tid=' + encodeURIComponent(x.tid) + '&i=' + i),
        imageCount: (x.images || []).length,
      })),
    });
  }

  if (url.pathname === '/api/qzone/seen-image' && req.method === 'GET') {
    const day = String(url.searchParams.get('day') || '').trim() || seenDay();
    const tid = String(url.searchParams.get('tid') || '').trim();
    const idx = Math.max(0, Number(url.searchParams.get('i')) || 0);
    const hit = listSeenToday(paths, { day }).find((x) => String(x.tid) === tid);
    const file = hit?.images?.[idx];
    if (!file) return sendJson(res, 404, { ok: false, error: '没有这张图（可能已跨天清空）' });
    try {
      assertPathInside(file, [seenPoolRoot(paths)]);
    } catch {
      return sendJson(res, 400, { ok: false, error: '图片路径不合法' });
    }
    let buf;
    try { buf = fs.readFileSync(file); } catch { return sendJson(res, 404, { ok: false, error: '图片读取失败' }); }
    const ext = path.extname(file).toLowerCase();
    res.writeHead(200, {
      'Content-Type': ext === '.png' ? 'image/png' : ext === '.webp' ? 'image/webp' : 'image/jpeg',
      'Content-Length': String(buf.length),
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });
    res.end(buf);
    return true;
  }

  if (url.pathname === '/api/qzone/thread' && req.method === 'GET') {
    const tid = String(url.searchParams.get('tid') || '').trim();
    if (!tid) return sendJson(res, 400, { ok: false, error: '需要 tid' });
    try {
      const detail = await registry.execute('qzone', { action: 'detail', tid, withImages: false }, { isOwner: true, trusted: true });
      const item = detail?.item || {};
      return sendJson(res, 200, { ok: true, tid, comments: item.comments || [], commentCount: item.commentCount || 0, content: item.content || '' });
    } catch (err) {
      return sendJson(res, 400, { ok: false, message: err?.message ?? String(err) });
    }
  }

  if (url.pathname === '/api/qzone/live' && req.method === 'GET') {
    const scope = String(url.searchParams.get('scope') || 'mine');
    const num = Math.max(1, Math.min(20, Number(url.searchParams.get('num')) || 10));
    try {
      const r = await registry.execute('qzone', { action: 'list', scope, num }, { isOwner: true, trusted: true });
      return sendJson(res, 200, { ok: true, ...r });
    } catch (err) {
      return sendJson(res, 400, { ok: false, message: err?.message ?? String(err) });
    }
  }

  if (url.pathname === '/api/qzone/delete' && req.method === 'POST') {
    if (!auth.requireLocalOrAllowedWrite(req, res)) return true;
    const body = await readJsonBody(req);
    try {
      const r = await registry.execute('qzone', { action: 'delete', tid: body.tid, go: true }, { isOwner: true, trusted: true });
      return sendJson(res, 200, r);
    } catch (err) {
      return sendJson(res, 400, { ok: false, message: err?.message ?? String(err) });
    }
  }

  if (url.pathname === '/api/qzone/react' && req.method === 'POST') {
    if (!auth.requireLocalOrAllowedWrite(req, res)) return true;
    const body = await readJsonBody(req);
    try {
      const r = await registry.execute('qzone', {
        action: 'react',
        tid: body.tid,
        type: body.type || 'like',
        text: body.text || '',
        uin: body.uin || '',
        go: true,
      }, { isOwner: true, trusted: true });
      return sendJson(res, 200, r);
    } catch (err) {
      return sendJson(res, 400, { ok: false, message: err?.message ?? String(err) });
    }
  }

  if (url.pathname === '/api/media/files' && req.method === 'GET') {
    return sendJson(res, 200, { ok: true, files: listCabinetNames(paths.filesDir) });
  }

  if (url.pathname === '/api/media/files/read' && req.method === 'GET') {
    if (!url.searchParams.has('name')) {
      return sendJson(res, 400, { ok: false, code: 'cabinet_bad_name', message: '缺少文件名参数 name' });
    }
    try {
      const preview = readCabinetPreview(paths.filesDir, url.searchParams.get('name'));
      return sendJson(res, 200, {
        ok: true,
        name: preview.name,
        bytes: preview.bytes,
        sha256: preview.sha256,
        encoding: preview.encoding,
        text: preview.text,
        truncated: false,
      });
    } catch (err) {
      return sendCabinetError(res, err, paths);
    }
  }

  if (url.pathname === '/api/media/files' && req.method === 'POST') {
    if (!auth.requireLocalOrAllowedWrite(req, res)) return true;
    const body = await readJsonBody(req, 8 * 1024 * 1024);
    if (body.overwrite === true) {
      try {
        const expectedSha256 = body.expectedSha256 === undefined || body.expectedSha256 === null
          ? ''
          : String(body.expectedSha256).trim();
        const saved = await commitCabinetTextFile(paths.filesDir, body.name, String(body.text ?? ''), {
          allowOverwrite: true,
          expectedSha256,
          requireExpectedOnOverwrite: false,
          by: 'owner',
        });
        return sendJson(res, 200, saved);
      } catch (err) {
        return sendCabinetError(res, err, paths);
      }
    }
    const saved = saveToCabinet(paths.filesDir, body.name, Buffer.from(String(body.text || ''), 'utf8'), { by: 'owner' });
    return sendJson(res, saved.ok ? 200 : 400, saved);
  }

  if (url.pathname === '/api/media/files/delete' && req.method === 'POST') {
    if (!auth.requireLocalOrAllowedWrite(req, res)) return true;
    const body = await readJsonBody(req, 16 * 1024);
    if (body.confirmed !== true) {
      return sendJson(res, 400, {
        ok: false,
        code: 'cabinet_confirm_required',
        error: '删除文件必须先确认（confirmed: true），且仅移入可恢复回收站',
        message: '删除文件必须先确认（confirmed: true），且仅移入可恢复回收站',
      });
    }
    try {
      const trashed = trashCabinetFile(paths.filesDir, body.name, { by: 'owner' });
      return sendJson(res, 200, {
        ok: true,
        deleted: trashed.name,
        trashed: true,
        recoverable: true,
        id: trashed.id,
        name: trashed.name,
        bytes: trashed.bytes,
        trashedAt: trashed.trashedAt,
      });
    } catch (err) {
      return sendCabinetError(res, err, paths);
    }
  }

  if (url.pathname === '/api/onebot/probe' && req.method === 'POST') {
    if (!auth.requireLocalOrAllowedWrite(req, res)) return true;
    onebot.cachedAt = 0;
    onebot.lastStatusAt = 0;
    const ep = await onebot.resolveEndpoint({ fresh: true });
    return sendJson(res, 200, { ok: true, endpoint: { httpUrl: ep.httpUrl, uin: ep.uin, nickname: ep.nickname, tokenSet: Boolean(ep.token) } });
  }

  async function buildQqLoginPayload({ fresh = false } = {}) {
    const cfg = getConfig();
    const [login, webui] = await Promise.all([
      onebot.checkLoginStatus({ fresh }),
      getSnowLumaSnapshot(cfg, paths).catch((err) => ({ ok: false, error: err?.message ?? String(err), processes: [], accounts: [] })),
    ]);
    const qqExePath = findQqExecutable(cfg);
    return {
      ok: true,
      login,
      ws: app.qqWs.status(),
      webui,
      config: {
        enabled: cfg.qq?.enabled !== false,
        snowlumaEnabled: Boolean(cfg.snowluma?.enabled),
        selfName: String(cfg.selfName || ''),
        ownerQQ: String(cfg.ownerQQ || ''),
        targetUin: String(cfg.snowluma?.targetUin || ''),
        httpUrl: String(cfg.snowluma?.httpUrl || ''),
        wsUrl: String(cfg.snowluma?.wsUrl || ''),
        homeDir: String(cfg.snowluma?.homeDir || ''),
        webuiUrl: String(webui?.webuiUrl || cfg.snowluma?.webuiUrl || 'http://127.0.0.1:5099'),
        qqExeFound: Boolean(qqExePath),
        qqExePath,
        allowAllWhenEmpty: cfg.qq?.allowAllWhenEmpty === true,
        allowPrivates: Array.isArray(cfg.qq?.allowPrivates) ? cfg.qq.allowPrivates.map(String) : [],
        allowGroups: Array.isArray(cfg.qq?.allowGroups) ? cfg.qq.allowGroups.map(String) : [],
      },
    };
  }

  if (url.pathname === '/api/qq/login/status' && req.method === 'GET') {
    const fresh = url.searchParams.get('fresh') === '1';
    return sendJson(res, 200, await buildQqLoginPayload({ fresh }));
  }

  if (url.pathname === '/api/qq/login/launch-qq' && req.method === 'POST') {
    if (!auth.requireLocalOrAllowedWrite(req, res)) return true;
    try {
      const r = launchQqLoginWindow(getConfig());
      app.logger.audit('qq.launch_window', { pid: r.pid });
      return sendJson(res, 200, { ok: true, message: '已拉起 PC QQ 登录窗口，请用手机 QQ 扫码登录', pid: r.pid });
    } catch (err) {
      return sendJson(res, 400, { ok: false, message: err?.message ?? String(err) });
    }
  }

  if (url.pathname === '/api/qq/login/webui-auth' && req.method === 'POST') {
    if (!auth.requireLocalOrAllowedWrite(req, res)) return true;
    const body = await readJsonBody(req);
    const password = String(body.password || '').trim();
    if (!password) return sendJson(res, 400, { ok: false, message: '请输入 SnowLuma 控制台密码' });
    const cfg = getConfig();
    const snap = await getSnowLumaSnapshot(cfg, paths, { password });
    if (!snap.ok) {
      return sendJson(res, 400, { ok: false, message: snap.error || 'SnowLuma 验证失败', webui: snap });
    }
    saveWebuiPassword(paths, password);
    app.logger.audit('qq.snowluma_webui_auth', { ok: true });
    return sendJson(res, 200, await buildQqLoginPayload({ fresh: true }));
  }

  if (url.pathname === '/api/qq/login/refresh' && req.method === 'POST') {
    if (!auth.requireLocalOrAllowedWrite(req, res)) return true;
    const cfg = getConfig();
    await refreshQqProcesses(cfg, paths).catch(() => null);
    return sendJson(res, 200, await buildQqLoginPayload({ fresh: true }));
  }

  if (url.pathname === '/api/qq/login/load' && req.method === 'POST') {
    if (!auth.requireLocalOrAllowedWrite(req, res)) return true;
    const body = await readJsonBody(req);
    try {
      const r = await loadQqProcess(getConfig(), paths, body.pid);
      app.logger.audit('qq.snowluma_load', { pid: body.pid });
      return sendJson(res, 200, { ...(await buildQqLoginPayload({ fresh: true })), loaded: r.process });
    } catch (err) {
      return sendJson(res, 400, { ok: false, message: err?.message ?? String(err) });
    }
  }

  if (url.pathname === '/api/qq/login/unload' && req.method === 'POST') {
    if (!auth.requireLocalOrAllowedWrite(req, res)) return true;
    const body = await readJsonBody(req);
    try {
      const r = await unloadQqProcess(getConfig(), paths, body.pid);
      app.logger.audit('qq.snowluma_unload', { pid: body.pid });
      return sendJson(res, 200, { ...(await buildQqLoginPayload({ fresh: true })), unloaded: r.process });
    } catch (err) {
      return sendJson(res, 400, { ok: false, message: err?.message ?? String(err) });
    }
  }

  if (url.pathname === '/api/qq/login/sync-ports' && req.method === 'POST') {
    if (!auth.requireLocalOrAllowedWrite(req, res)) return true;
    const cfg = getConfig();
    const targetUin = String(cfg.snowluma?.targetUin || '').trim();
    if (!targetUin) return sendJson(res, 400, { ok: false, message: '请先绑定目标 QQ 号（targetUin）' });
    let httpPort = 3002;
    let wsPort = 3003;
    try { httpPort = Number(new URL(cfg.snowluma?.httpUrl || 'http://127.0.0.1:3002').port) || 3002; } catch {}
    try { wsPort = Number(new URL(cfg.snowluma?.wsUrl || 'ws://127.0.0.1:3003').port) || 3003; } catch {}
    try {
      await updateAccountOneBotPorts(cfg, paths, targetUin, { httpPort, wsPort });
      onebot.cachedAt = 0;
      onebot.lastStatusAt = 0;
      app.qqWs.restart();
      app.logger.audit('qq.snowluma_sync_ports', { targetUin, httpPort, wsPort });
      return sendJson(res, 200, await buildQqLoginPayload({ fresh: true }));
    } catch (err) {
      return sendJson(res, 400, { ok: false, message: err?.message ?? String(err) });
    }
  }

  if (url.pathname === '/api/qq/login/reconnect' && req.method === 'POST') {
    if (!auth.requireLocalOrAllowedWrite(req, res)) return true;
    onebot.cachedAt = 0;
    onebot.lastStatusAt = 0;
    app.qqWs.restart();
    app.logger.audit('qq.ws_reconnect', {});
    return sendJson(res, 200, await buildQqLoginPayload({ fresh: true }));
  }

  if (url.pathname === '/api/qq/login/config' && req.method === 'POST') {
    if (!auth.requireLocalOrAllowedWrite(req, res)) return true;
    const body = await readJsonBody(req);
    const parseList = (v) => (Array.isArray(v) ? v : String(v || '').split(/[,\s]+/))
      .map((x) => String(x || '').replace(/\D/g, '').trim())
      .filter(Boolean);
    const patch = {};
    if (body.selfName !== undefined) patch.selfName = String(body.selfName).trim() || 'Cetus';
    if (body.ownerQQ !== undefined) patch.ownerQQ = String(body.ownerQQ).replace(/\D/g, '').trim();
    const slPatch = {};
    if (body.snowlumaEnabled !== undefined) slPatch.enabled = Boolean(body.snowlumaEnabled);
    if (body.targetUin !== undefined) slPatch.targetUin = String(body.targetUin).replace(/\D/g, '').trim();
    if (body.httpUrl !== undefined) slPatch.httpUrl = String(body.httpUrl).trim();
    if (body.wsUrl !== undefined) slPatch.wsUrl = String(body.wsUrl).trim();
    if (body.homeDir !== undefined) slPatch.homeDir = String(body.homeDir).trim();
    if (body.webuiUrl !== undefined) {
      const wurl = String(body.webuiUrl).trim();
      if (wurl) {
        let parsed;
        try { parsed = new URL(wurl); } catch { parsed = null; }
        const h = parsed ? String(parsed.hostname || '').toLowerCase().replace(/^\[|\]$/g, '') : '';
        if (!parsed || !['http:', 'https:'].includes(parsed.protocol) || !['127.0.0.1', 'localhost', '::1'].includes(h)) {
          return sendJson(res, 400, { ok: false, message: 'SnowLuma WebUI 地址仅允许本机回环地址' });
        }
      }
      slPatch.webuiUrl = wurl;
    }
    if (body.qqExePath !== undefined) slPatch.qqExePath = String(body.qqExePath).trim();
    if (Object.keys(slPatch).length) patch.snowluma = slPatch;
    const qqPatch = {};
    if (body.qqEnabled !== undefined) qqPatch.enabled = Boolean(body.qqEnabled);
    if (body.allowAllWhenEmpty !== undefined) qqPatch.allowAllWhenEmpty = Boolean(body.allowAllWhenEmpty);
    if (body.allowPrivates !== undefined) qqPatch.allowPrivates = parseList(body.allowPrivates);
    if (body.allowGroups !== undefined) qqPatch.allowGroups = parseList(body.allowGroups);
    if (Object.keys(qqPatch).length) patch.qq = qqPatch;
    updateConfig(patch);
    app.logger.audit('qq.login_config_save', { keys: Object.keys(patch) });
    return sendJson(res, 200, await buildQqLoginPayload({ fresh: true }));
  }

  return false;
}
