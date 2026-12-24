import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { TiebaStore, TiebaError, localDayKey, normalizeSearchQuery } from '../core/tieba/store.js';
import { TiebaService, parseForumInput, parseThreadInput, buildForumThreadsView, buildThreadView, BOUND_OPEN, BOUND_CLOSE, isOwnerContext } from '../core/tieba/service.js';
import { buildReadRpc, normalizeForumResult, normalizeThreadsResult, normalizeFollowForumsResult, normalizeGetPostsResult, TIEBA_READ_ACTIONS, TIEBA_WRITE_ACTIONS } from '../core/tieba/bridge.js';
import { TIEBA_TOOL_SPEC, createTiebaTool } from '../tools/tieba/index.js';

const OWNER = Object.freeze({ sessionKey: 'test', conversationKey: 'test', category: 'other', audience: 'owner', isOwner: true, trusted: true });
const FID = '9782576';
const FNAME = '大肥鱼';
const SHARE_URL = 'https://tieba.baidu.com/wxf/9782576?kw=' + encodeURIComponent('大肥鱼') + '&fr=sharewise';
const THREAD_ID = '11228711653';

function threadsData(fid = FID, fname = FNAME) {
  return {
    forum: { fid, fname }, page: { current: 1, hasMore: false }, hasMore: false,
    threads: [{ threadId: THREAD_ID, fid, forum: fname, title: '鱼塘测试主题', author: '某条鱼', replyNum: 3, lastTime: 1797346984000, summary: '这是列表摘要', url: 'https://tieba.baidu.com/p/' + THREAD_ID }],
  };
}
function postsData(fid = FID, fname = FNAME, tid = THREAD_ID) {
  return {
    thread: { threadId: tid, title: '鱼塘测试主题', forum: fname, fid, replyNum: 2 },
    page: { current: 1, hasMore: false }, hasMore: false,
    posts: [{ floor: 1, postId: '1001', author: '某条鱼', isAuthor: true, agree: 2, replyNum: 0, text: '测试正文内容', commentsReturned: 0, comments: [] }],
  };
}

function makeWorld(tmpRoot) {
  let clock = new Date(2026, 11, 15, 12, 0, 0).getTime();
  const cfg = { tieba: { enabled: true, maxForums: 3, maxThreads: 20, searchTtlMs: 300000, maxSearchTtlMs: 1800000, cacheTtlMs: 300000, activityRetentionDays: 30, loginTimeoutMs: 300000, requestIntervalMs: 0, bridgeTimeoutMs: 30000, pythonPath: '', browserPath: '' } };
  const calls = { getForum: [], getThreads: [], getPosts: [], getSelfFollowForums: 0, signForum: [], searchGlobal: [] };
  const behavior = {
    forum: { fid: FID, fname: FNAME }, threads: threadsData(), posts: postsData(),
    follows: [{ fid: FID, fname: FNAME, isSigned: false }],
    forumError: null, threadsError: null, postsError: null, followError: null, signError: null, searchError: null,
    searchResults: [{ threadId: THREAD_ID, title: '搜索结果一', author: '甲', summary: '摘要一', url: 'https://tieba.baidu.com/p/' + THREAD_ID }],
  };
  const bridge = {
    async getForum(args) { calls.getForum.push(args); if (behavior.forumError) throw behavior.forumError; return { ...behavior.forum }; },
    async getThreads(args) { calls.getThreads.push(args); if (behavior.threadsError) throw behavior.threadsError; return behavior.threads; },
    async getPosts(args) { calls.getPosts.push(args); if (behavior.postsError) throw behavior.postsError; return behavior.posts; },
    async getSelfFollowForums() { calls.getSelfFollowForums += 1; if (behavior.followError) throw behavior.followError; return behavior.follows; },
    async signForum(args) { calls.signForum.push(args); if (behavior.signError) throw behavior.signError; return { ok: true }; },
    async searchGlobal(args) { calls.searchGlobal.push(args); if (behavior.searchError) throw behavior.searchError; return { results: behavior.searchResults, hasMore: false, currentPage: 1 }; },
    async getSelfInfo() { return { userId: '1', userName: 'tester', showName: 'tester' }; },
  };
  const stateDir = fs.mkdtempSync(path.join(tmpRoot, 'tieba-forum-'));
  const store = new TiebaStore({ filePath: ':memory:', now: () => clock });
  const svc = new TiebaService({ paths: { root: process.cwd(), stateDir: path.dirname(stateDir) }, stateDir, getConfig: () => cfg, logger: null, bridge, store, now: () => clock });
  fs.writeFileSync(svc.sessionFile, '{"BDUSS":"dummy-test"}');
  return {
    svc, cfg, store, bridge, calls, behavior, stateDir,
    now: () => clock,
    advance: (ms) => { clock += ms; },
    cleanup: () => { try { svc.close(); } catch {} try { fs.rmSync(stateDir, { recursive: true, force: true }); } catch {} },
  };
}

export async function runTiebaReadonlyTests({ testCase, app, tmpRoot, srv }) {
  await testCase('Test132: 贴吧吧级 — 吧链接解析、RPC白名单、响应归一化与列表边界', async () => {
    const enc = encodeURIComponent('大肥鱼');
    assert.deepEqual(parseForumInput('https://tieba.baidu.com/wxf/9782576?kw=' + enc + '&fr=sharewise'), { fid: FID, kw: FNAME });
    assert.deepEqual(parseForumInput('https://tieba.baidu.com/f?kw=' + enc), { kw: FNAME });
    assert.deepEqual(parseForumInput('大肥鱼'), { kw: FNAME });
    assert.deepEqual(parseForumInput('9782576'), { fid: '9782576', kw: '' });
    for (const bad of ['', 'javascript:alert(1)', 'https://example.com/f?kw=x', 'https://tieba.baidu.com/p/11288691300', 'https://tieba.baidu.com/f?kw=', 'ftp://tieba.baidu.com/f?kw=x']) {
      assert.throws(() => parseForumInput(bad), (e) => e.code === 'invalid_forum_input', 'bad forum input: ' + bad);
    }
    assert.deepEqual(parseThreadInput('https://tieba.baidu.com/p/11288691300'), { threadId: '11288691300', url: 'https://tieba.baidu.com/p/11288691300' });
    assert.deepEqual(buildReadRpc('get_forum', { fname: FNAME }), { action: 'get_forum', fname: FNAME });
    assert.deepEqual(buildReadRpc('get_threads', { fid: FID, page: 2 }), { action: 'get_threads', fid: FID, pn: 2, rn: 5 });
    assert.deepEqual(buildReadRpc('get_self_follow_forums', {}), { action: 'get_self_follow_forums' });
    assert.deepEqual(buildReadRpc('sign_forum', { fid: FID, fname: FNAME }), { action: 'sign_forum', fid: FID, fname: FNAME });
    for (const [act, p] of [['follow_forum', { fid: FID }], ['del_thread', { tid: '123' }], ['sign_forums', {}], ['get_threads', { fid: 'abc' }], ['sign_forum', { fid: FID, fname: '' }]]) {
      assert.throws(() => buildReadRpc(act, p), (e) => ['invalid_rpc', 'invalid_fid', 'invalid_forum_input'].includes(e.code), 'bad rpc ' + act);
    }
    assert.ok(TIEBA_READ_ACTIONS.includes('get_threads'));
    assert.deepEqual([...TIEBA_WRITE_ACTIONS], ['sign_forum']);
    const f = normalizeForumResult({ ok: true, forum: { fid: FID, fname: FNAME, threadNum: 1, postNum: 2, memberNum: 3 } });
    assert.equal(f.fid, FID); assert.equal(f.fname, FNAME); assert.equal(f.threadNum, 1);
    const nt = normalizeThreadsResult({ ok: true, forum: { fid: FID, fname: FNAME }, page: { current: 2, hasMore: true }, hasMore: true, threads: [{ threadId: THREAD_ID, title: 'T', author: 'A', replyNum: 3, lastTime: 1797346984000, summary: 'S' }] });
    assert.equal(nt.threads[0].url, 'https://tieba.baidu.com/p/' + THREAD_ID);
    assert.equal(nt.forum.fid, FID); assert.equal(nt.page.current, 2); assert.equal(nt.hasMore, true);
    assert.throws(() => normalizeThreadsResult({ ok: true, forum: { fid: 'x', fname: FNAME }, threads: [] }), (e) => e.code === 'upstream_invalid_response');
    assert.deepEqual(normalizeFollowForumsResult({ ok: true, forums: [{ fid: FID, fname: FNAME, isSigned: true }] }), [{ fid: FID, fname: FNAME, isSigned: true }]);
    assert.equal(normalizeGetPostsResult({ ok: true, thread: { threadId: THREAD_ID, title: 't', forum: FNAME, fid: FID }, posts: [] }).thread.fid, FID);
    const view = buildForumThreadsView(FNAME, nt, { maxChars: 400 });
    assert.ok(view.content.startsWith(BOUND_OPEN)); assert.ok(view.content.endsWith(BOUND_CLOSE)); assert.ok(view.content.length <= 400); assert.ok(view.threadsIncluded >= 1); assert.ok(view.truncated);
    const tv = buildThreadView(postsData(), { maxChars: 2000 });
    assert.ok(tv.content.startsWith(BOUND_OPEN)); assert.ok(tv.content.endsWith(BOUND_CLOSE)); assert.ok(tv.content.length <= 2000); assert.ok(tv.content.includes('测试正文内容'));
    assert.equal(isOwnerContext(OWNER), true); assert.equal(isOwnerContext({ ...OWNER, autonomySelf: true }), false);
  });

  await testCase('Test133: 贴吧吧级 — 新表与每日签到状态存储，旧主题白名单仅留历史', async () => {
    const store = new TiebaStore({ filePath: ':memory:', now: () => 1000 });
    try {
      store.insertWhitelist({ threadId: '11288691300', url: 'https://tieba.baidu.com/p/11288691300', title: '旧帖', addedAt: 1000 });
      assert.equal(store.listWhitelist().length, 1); assert.equal(store.listForums().length, 0);
      const f = store.insertForum({ fid: FID, kw: FNAME, name: FNAME, url: 'https://tieba.baidu.com/f?kw=' + encodeURIComponent(FNAME), addedAt: 1000 });
      assert.equal(f.fid, FID); assert.equal(f.name, FNAME); assert.equal(f.lastEnterAt, null); assert.equal(store.countForums(), 1);
      assert.throws(() => store.insertForum({ fid: FID, kw: FNAME, name: FNAME, url: 'u', addedAt: 1001 }), (e) => e.code === 'forum_exists');
      const marked = store.markForumEntered(FID, { at: 2000 }); assert.equal(marked.lastEnterAt, 2000);
      const day = '2026-12-15';
      let r = store.setForumSignNotFollowed(FID, day, '未关注'); assert.equal(r.state, 'not_followed'); assert.equal(r.attemptedAt, null);
      assert.equal(store.beginForumSignAttempt(FID, day, 3000), true);
      r = store.getForumSign(FID, day); assert.equal(r.state, 'unknown'); assert.equal(r.attemptedAt, 3000);
      assert.equal(store.beginForumSignAttempt(FID, day, 3001), false);
      r = store.finishForumSignAttempt(FID, day, { state: 'success', successAt: 3500, errorCode: '', message: '今日签到成功' });
      assert.equal(r.state, 'success'); assert.equal(r.successAt, 3500); assert.equal(r.attemptedAt, 3000);
      assert.equal(store.beginForumSignAttempt(FID, day, 3600), false);
      assert.equal(store.finishForumSignAttempt(FID, '2026-12-16', { state: 'failed', errorCode: 'x', message: 'x' }), null);
      store.addActivity({ at: 4000, day, kind: 'sign', target: FNAME, summary: '签到成功', code: 'ok' });
      store.addActivity({ at: 4001, day, kind: 'forum', target: FNAME, summary: '读吧', code: 'ok' });
      const st = store.statsForDay(day); assert.equal(st.sign, 1); assert.equal(st.forum, 1); assert.equal(st.okCount, 2);
      assert.equal(store.removeForum(FID), true); assert.equal(store.removeForum(FID), false); assert.equal(store.listForums().length, 0);
    } finally { store.close(); }
  });

  await testCase('Test134: 贴吧吧级 — 白名单验证、上限、主人上下文与删除', async () => {
    const w = makeWorld(tmpRoot);
    try {
      w.cfg.tieba.maxForums = 2;
      assert.throws(() => w.svc.listForums({}), (e) => e.code === 'tieba_owner_only');
      const e = await w.svc.addForum(SHARE_URL);
      assert.equal(e.fid, FID); assert.equal(e.name, FNAME); assert.equal(e.url, 'https://tieba.baidu.com/f?kw=' + encodeURIComponent(FNAME));
      assert.deepEqual(w.calls.getForum[0], { fname: FNAME });
      await assert.rejects(() => w.svc.addForum(FNAME), (err) => err.code === 'forum_exists');
      w.behavior.forum = { fid: '28145568', fname: 'deepseek' };
      const e2 = await w.svc.addForum('deepseek'); assert.equal(e2.fid, '28145568');
      w.behavior.forum = { fid: '12345678', fname: '第三个吧' };
      await assert.rejects(() => w.svc.addForum('第三个吧'), (err) => err.code === 'forum_limit');
      const listed = w.svc.listForums(OWNER); assert.equal(listed.ok, true); assert.equal(listed.count, 2); assert.equal(listed.maxForums, 2);
      const consoleList = w.svc.listForumsForConsole(); assert.equal(consoleList.length, 2); assert.equal(consoleList[0].todaySign, null);
      await assert.rejects(() => w.svc.listForumThreads({ fid: FID }, { autonomySelf: true }), (err) => err.code === 'tieba_owner_only');
      assert.throws(() => w.svc.removeForum('bad'), (err) => err.code === 'invalid_fid');
      const rem = w.svc.removeForum(FID); assert.equal(rem.removed, true); assert.equal(w.svc.listForums(OWNER).count, 1);
    } finally { w.cleanup(); }
  });

  await testCase('Test135: 贴吧吧级 — 首次进入未关注→关注后当天首次签到、当天不重试、次日再试', async () => {
    const w = makeWorld(tmpRoot);
    try {
      await w.svc.addForum(SHARE_URL);
      const day0 = localDayKey(w.now());
      w.behavior.follows = [];
      let r = await w.svc.listForumThreads({ fid: FID, page: 1 }, OWNER);
      assert.equal(r.ok, true); assert.equal(r.threads.length, 1); assert.equal(r.sign.state, 'not_followed'); assert.equal(r.sign.errorCode, 'not_followed');
      assert.equal(w.calls.signForum.length, 0); assert.equal(w.calls.getSelfFollowForums, 1); assert.equal(w.calls.getThreads.length, 1);
      assert.ok(r.content.startsWith(BOUND_OPEN)); assert.ok(r.content.includes('鱼塘测试主题'));
      w.behavior.follows = [{ fid: FID, fname: FNAME, isSigned: false }];
      r = await w.svc.listForumThreads({ fid: FID }, OWNER);
      assert.equal(r.sign.state, 'success'); assert.equal(w.calls.signForum.length, 1); assert.deepEqual(w.calls.signForum[0], { fid: FID, fname: FNAME });
      assert.equal(w.calls.getSelfFollowForums, 2); assert.equal(w.svc.getToday().sign, 2);
      r = await w.svc.listForumThreads({ fid: FID }, OWNER);
      assert.equal(r.sign.state, 'success'); assert.equal(w.calls.signForum.length, 1); assert.equal(w.calls.getSelfFollowForums, 2);
      w.advance(24 * 3600 * 1000); w.behavior.follows[0].isSigned = false;
      r = await w.svc.listForumThreads({ fid: FID }, OWNER);
      assert.equal(r.sign.state, 'success'); assert.equal(w.calls.signForum.length, 2);
      w.advance(24 * 3600 * 1000); w.behavior.follows[0].isSigned = true;
      r = await w.svc.listForumThreads({ fid: FID }, OWNER);
      assert.equal(r.sign.state, 'success'); assert.equal(w.calls.signForum.length, 2); assert.ok(r.sign.message.includes('关注列表'));
      assert.ok(w.store.listActivity(day0, 200).some((a) => a.kind === 'sign' && a.code === 'not_followed'));
    } finally { w.cleanup(); }
  });

  await testCase('Test136: 贴吧吧级 — 签到失败/未知不重试、次日重试、关注检查失败不消耗当天', async () => {
    const w = makeWorld(tmpRoot);
    try {
      await w.svc.addForum(SHARE_URL);
      w.behavior.followError = new TiebaError('rate_limited', '关注列表限流');
      let r = await w.svc.listForumThreads({ fid: FID }, OWNER);
      assert.equal(r.sign.state, 'unknown'); assert.equal(w.calls.signForum.length, 0); assert.equal(w.store.getForumSign(FID, localDayKey(w.now())), null);
      w.behavior.followError = null;
      r = await w.svc.listForumThreads({ fid: FID }, OWNER);
      assert.equal(r.sign.state, 'success'); assert.equal(w.calls.signForum.length, 1);
      w.advance(24 * 3600 * 1000); w.behavior.signError = new TiebaError('sign_failed', '贴吧签到失败：错误码 300004：加载数据失败');
      r = await w.svc.listForumThreads({ fid: FID }, OWNER);
      assert.equal(r.ok, true); assert.equal(r.threads.length, 1); assert.equal(r.sign.state, 'failed'); assert.equal(r.sign.errorCode, 'sign_failed'); assert.equal(w.calls.signForum.length, 2);
      r = await w.svc.listForumThreads({ fid: FID }, OWNER);
      assert.equal(r.sign.state, 'failed'); assert.equal(w.calls.signForum.length, 2);
      w.advance(24 * 3600 * 1000); w.behavior.signError = new TiebaError('timeout', '贴吧签到请求超时，结果未知');
      r = await w.svc.listForumThreads({ fid: FID }, OWNER);
      assert.equal(r.sign.state, 'unknown'); assert.equal(w.calls.signForum.length, 3);
      r = await w.svc.listForumThreads({ fid: FID }, OWNER);
      assert.equal(r.sign.state, 'unknown'); assert.equal(w.calls.signForum.length, 3);
      w.advance(24 * 3600 * 1000); w.behavior.signError = null;
      r = await w.svc.listForumThreads({ fid: FID }, OWNER);
      assert.equal(r.sign.state, 'success'); assert.equal(w.calls.signForum.length, 4);
    } finally { w.cleanup(); }
  });

  await testCase('Test137: 贴吧吧级 — 主题帖归属校验、缓存、移出白名单后拒绝与不暴露正文', async () => {
    const w = makeWorld(tmpRoot);
    try {
      await w.svc.addForum(SHARE_URL);
      w.behavior.follows = [{ fid: FID, fname: FNAME, isSigned: true }];
      let r = await w.svc.readThread({ threadId: THREAD_ID, page: 1 }, OWNER);
      assert.equal(r.ok, true); assert.equal(r.forumId, FID); assert.equal(r.forumName, FNAME); assert.equal(r.sign.state, 'success'); assert.equal(w.calls.signForum.length, 0);
      assert.equal(w.calls.getPosts.length, 1); assert.equal(w.calls.getSelfFollowForums, 1); assert.ok(r.content.includes('测试正文内容'));
      r = await w.svc.readThread({ threadId: THREAD_ID, page: 1 }, OWNER);
      assert.equal(r.cached, true); assert.equal(w.calls.getPosts.length, 1); assert.equal(w.calls.getSelfFollowForums, 1);
      w.behavior.posts = postsData('999999', '别的吧', '55555555');
      await assert.rejects(() => w.svc.readThread({ threadId: '55555555', page: 1 }, OWNER), (e) => e.code === 'thread_not_whitelisted');
      assert.equal(w.calls.getPosts.length, 2);
      assert.ok(!w.store.getWhitelist('55555555'));
      w.behavior.posts = postsData();
      const rem = w.svc.removeForum(FID); assert.equal(rem.removed, true);
      await assert.rejects(() => w.svc.readThread({ threadId: THREAD_ID, page: 1 }, OWNER), (e) => e.code === 'thread_not_whitelisted');
    } finally { w.cleanup(); }
  });

  await testCase('Test138: 贴吧吧级 — 搜索授权仍生效、工具动作面与未归属帖子拦截', async () => {
    const w = makeWorld(tmpRoot);
    try {
      await w.svc.addForum(SHARE_URL);
      w.behavior.follows = [{ fid: FID, fname: FNAME, isSigned: true }];
      w.behavior.searchResults.push({ threadId: '55555555', title: '别吧帖', author: '乙', summary: '摘要二', url: 'https://tieba.baidu.com/p/55555555' });
      const tool = createTiebaTool({ service: w.svc });
      assert.deepEqual(TIEBA_TOOL_SPEC.actions, ['forums', 'forum_threads', 'read_thread', 'search']);
      let r = await tool({ action: 'forums' }, OWNER); assert.equal(r.ok, true); assert.equal(r.count, 1); assert.equal(r.forums[0].fid, FID);
      r = await tool({ action: 'forum_threads', fid: FID }, OWNER); assert.equal(r.ok, true); assert.equal(r.forumId, FID); assert.equal(w.calls.signForum.length, 0);
      const g = w.svc.issueSearchGrant({ query: '大肥鱼' }); assert.equal(g.state, 'unused');
      r = await tool({ action: 'search', query: '大肥鱼' }, OWNER); assert.equal(r.ok, true); assert.equal(r.count, 2);
      r = await tool({ action: 'search', query: '大肥鱼' }, OWNER); assert.equal(r.ok, false); assert.equal(r.code, 'search_grant_used');
      w.behavior.posts = postsData('999999', '别的吧', '55555555');
      r = await tool({ action: 'read_thread', threadId: '55555555' }, OWNER); assert.equal(r.ok, false); assert.equal(r.code, 'thread_not_whitelisted'); assert.ok(!JSON.stringify(r).includes('测试正文内容'));
      await assert.rejects(() => tool({ action: 'sign', fid: FID }, OWNER), /未知 tieba 动作/);
      await assert.rejects(() => tool({ action: 'add_forum', fid: FID }, OWNER), /未知 tieba 动作/);
      r = await tool({ action: 'forums' }, { autonomySelf: true, isOwner: false, trusted: false }); assert.equal(r.ok, false); assert.equal(r.code, 'tieba_owner_only');
    } finally { w.cleanup(); }
  });

  await testCase('Test139: 贴吧吧级 — 控制台路由、本地写保护、吧级字段与今日签到显示', async () => {
    const w = makeWorld(tmpRoot);
    const cfg = app.getConfig();
    const svc = app.tiebaService;
    const saved = { tieba: cfg.tieba, toolsTieba: cfg.tools?.enabled?.tieba, bridge: svc.bridge, sessionExpired: svc._sessionExpired, hadSession: fs.existsSync(svc.sessionFile), sessionBuf: null };
    if (saved.hadSession) saved.sessionBuf = fs.readFileSync(svc.sessionFile);
    let cookie = '';
    try {
      let res = await fetch(srv.url + '/api/tieba'); assert.equal(res.status, 401);
      const loginRes = await fetch(srv.url + '/api/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code: srv.auth.passphrase }) });
      assert.equal(loginRes.status, 200); cookie = String(loginRes.headers.get('set-cookie') || '').split(';')[0]; assert.ok(cookie);
      res = await fetch(srv.url + '/api/tieba', { headers: { cookie } }); let body = await res.json();
      assert.equal(body.enabled, false); assert.ok(Array.isArray(body.forums)); assert.equal(app.registry.isToolEnabled('tieba'), false);
      cfg.tieba = { ...(saved.tieba || {}), enabled: true, maxForums: 2 }; cfg.tools.enabled.tieba = true; svc.bridge = w.bridge; svc._sessionExpired = false; fs.writeFileSync(svc.sessionFile, '{"BDUSS":"dummy-route"}');
      assert.equal(app.registry.isToolEnabled('tieba'), true);
      res = await fetch(srv.url + '/api/tieba', { headers: { cookie } }); body = await res.json();
      assert.equal(body.enabled, true); assert.deepEqual(body.forums, []); assert.equal(body.maxForums, 2);
      res = await fetch(srv.url + '/api/tieba/forums/add', { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ input: SHARE_URL }) });
      assert.equal(res.status, 200); body = await res.json(); assert.equal(body.ok, true); assert.equal(body.item.fid, FID); assert.equal(body.item.name, FNAME);
      res = await fetch(srv.url + '/api/tieba/forums/remove', { method: 'POST', headers: { cookie, 'content-type': 'application/json', 'x-forwarded-for': '203.0.113.9' }, body: JSON.stringify({ fid: FID }) });
      assert.equal(res.status, 403);
      res = await fetch(srv.url + '/api/tieba', { headers: { cookie } }); body = await res.json(); assert.equal(body.forums.length, 1);
      w.behavior.follows = [{ fid: FID, fname: FNAME, isSigned: true }];
      const rr = await svc.listForumThreads({ fid: FID, page: 1 }, OWNER); assert.equal(rr.ok, true); assert.equal(rr.sign.state, 'success');
      res = await fetch(srv.url + '/api/tieba', { headers: { cookie } }); body = await res.json();
      assert.equal(body.forums[0].todaySign.state, 'success'); assert.equal(body.forums[0].lastEnterAt > 0, true);
      res = await fetch(srv.url + '/api/tieba/forums/remove', { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ fid: FID }) });
      assert.equal(res.status, 200); body = await res.json(); assert.equal(body.removed, true);
      res = await fetch(srv.url + '/api/tieba/whitelist/add', { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ input: SHARE_URL }) });
      assert.equal(res.status, 404);
    } finally {
      try { cfg.tieba = saved.tieba; } catch {}
      try { cfg.tools.enabled.tieba = saved.toolsTieba; } catch {}
      try { svc.bridge = saved.bridge; } catch {}
      try { svc._sessionExpired = saved.sessionExpired; } catch {}
      try { svc._cache.clear(); } catch {}
      try { for (const f of svc.store.listForums()) svc.store.removeForum(f.fid); } catch {}
      try { if (saved.hadSession) fs.writeFileSync(svc.sessionFile, saved.sessionBuf); else fs.rmSync(svc.sessionFile, { force: true }); } catch {}
      w.cleanup();
    }
  });
}
