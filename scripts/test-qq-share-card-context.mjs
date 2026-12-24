/**
 * QQ 分享卡片（issue 1）上下文隔离红绿回归。
 * 直接运行：node scripts/test-qq-share-card-context.mjs
 * 走真实入站：parseOneBotMessage → QqWsTrigger._handleFrame/ingestEvent → task →
 * AgentLoop 同形 ctx → ToolRegistry.execute → createWebTool/createBiliTool → resolver。
 * 仅离线临时目录 + mock pageFetcher/global fetch，不连接任何正式服务。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { shareCardRegistry } from '../core/qq/share-card-registry.js';
import { parseOneBotMessage, QqWsTrigger } from '../triggers/qq-ws.js';
import { SocialV2Store } from '../core/social-v2/store.js';
import { createWebTool } from '../tools/web/index.js';
import { createBiliTool } from '../tools/bili/index.js';
import { ToolRegistry } from '../tools/registry.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const jsonSeg = (obj) => ({ type: 'json', data: { data: JSON.stringify(obj) } });
const resp = (obj) => new Response(JSON.stringify(obj), { status: 200, headers: { 'content-type': 'application/json' } });
const BILI_BVID = 'BV1xx411c7mD';
const BILI_PAGE2 = `https://www.bilibili.com/video/${BILI_BVID}?p=2&t=90&vd_source=CTX-TRACK-NOT-LEAK`;

function scanFilesFor(dir, needle) {
  const hits = [];
  const walk = (d) => {
    if (!fs.existsSync(d)) return;
    for (const name of fs.readdirSync(d)) {
      const full = path.join(d, name);
      const st = fs.statSync(full);
      if (st.isDirectory()) walk(full);
      else if (st.isFile() && fs.readFileSync(full).includes(Buffer.from(needle))) hits.push(full);
    }
  };
  walk(dir);
  return hits;
}

function assertDeniedNoSecret(err, secrets) {
  assert.match(String(err?.message || err), /临时引用无效|当前会话|上下文/, '拒绝必须明确指向引用无效/当前可信上下文');
  const blob = String(err?.stack || err);
  for (const s of secrets) assert.ok(!blob.includes(s), '拒绝错误不得回显签名 URL/token');
  assert.ok(!blob.includes('token='), '拒绝错误不得回显 token 参数');
}

function makeRole(root, name, { ownerQQ = '10001', selfName = 'Cetus', debounceMs = 0 } = {}) {
  const dataDir = path.join(root, name);
  const paths = { dataDir, stateDir: path.join(dataDir, 'state'), biliDir: path.join(dataDir, 'bili') };
  fs.mkdirSync(paths.stateDir, { recursive: true });
  fs.mkdirSync(paths.biliDir, { recursive: true });
  const cfg = {
    ownerQQ, selfName, characterId: name, snowluma: { enabled: false },
    qq: { enabled: true, debounceMs, allowAllWhenEmpty: false, allowGroups: ['20001'], allowPrivates: ['10001', '40001', '30001'], wake: { probability: 0 } },
    bili: { enabled: true }, context: { memoryIndexMaxChars: 30 }, mind: { enabled: false },
  };
  const socialStore = new SocialV2Store(paths.stateDir);
  const wake = socialStore.setWakeConfig('group:20001', { triggers: { probability: 0 } });
  assert.equal(wake.triggers.probability, 0);
  const memoryTexts = [];
  const logs = [];
  const tasks = [];
  const trigger = new QqWsTrigger({
    paths, getConfig: () => cfg, socialStore,
    waitQueue: { notifyInbound() {}, resetTurn() {} },
    memoryService: { appendMessage: (m) => memoryTexts.push(m), buildLightIndex: () => '' },
    inboxStore: null,
    eventBus: { enqueue: async (task) => { tasks.push(task); return { ok: true }; }, isStopped: () => false },
    logger: { info: (...a) => logs.push(a), warn: (...a) => logs.push(a), error: (...a) => logs.push(a) },
    onebot: null,
  });
  return { name, paths, cfg, socialStore, memoryTexts, logs, tasks, trigger };
}

function installMockFetch() {
  const hits = [];
  const real = globalThis.fetch;
  globalThis.fetch = async (url) => {
    const u = String(url);
    hits.push(u);
    if (u.includes('/x/frontend/finger/spi')) return resp({ code: 0, data: { b_3: 'b3value', b_4: 'b4value' } });
    if (u.includes('/x/web-interface/nav')) return resp({ code: 0, data: { wbi_img: { img_url: 'https://i0.hdslb.com/bfs/wbi/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.png', sub_url: 'https://i0.hdslb.com/bfs/wbi/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.png' } } });
    if (u.includes('/x/web-interface/wbi/view')) return resp({ code: 0, data: { bvid: BILI_BVID, aid: 12345, cid: 111, title: '分P证据视频', owner: { name: '测试UP', mid: 1 }, duration: 200, pubdate: 1, desc: '合成视频描述', pic: '', pages: [{ page: 1, cid: 111, part: '第一P', duration: 100 }, { page: 2, cid: 222, part: '第二P', duration: 90 }], stat: { view: 10, like: 1, coin: 0, favorite: 0 } } });
    if (u.includes('/x/v2/reply/main')) return resp({ code: 0, data: { replies: [] } });
    if (u.includes('/x/player/wbi/v2')) return resp({ code: 0, data: { subtitle: { subtitles: [] } } });
    if (u.includes('/x/v2/subtitle/web/view')) return resp({ code: 0, data: { subtitle: { subtitles: [] } } });
    return resp({ code: 0, data: {} });
  };
  return { hits, restore() { globalThis.fetch = real; } };
}

async function withRoles(names, fn) {
  shareCardRegistry.reset();
  const originalNow = shareCardRegistry._now;
  const clock = { now: Date.now() };
  shareCardRegistry._now = () => clock.now;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-share-context-'));
  const roles = {};
  try {
    for (const name of names) roles[name] = makeRole(root, name);
    await fn({ roles, root, clock });
  } finally {
    shareCardRegistry._now = originalNow;
    shareCardRegistry.reset();
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function makeTools(role, { approvalsStore = null, inboxStore = null, notifyOwner = null, pageFetcher = null } = {}) {
  const fetched = [];
  const webExec = createWebTool({
    paths: role.paths, getConfig: () => role.cfg,
    pageFetcher: async (url) => {
      fetched.push(String(url));
      if (typeof pageFetcher === 'function') return pageFetcher(url);
      return { ok: true, url: String(url), statusCode: 200, contentType: 'text/html', title: '上下文取证页', text: '仅离线合成页面证据', links: [], outline: [], warnings: [] };
    },
  });
  const biliExec = createBiliTool({
    paths: role.paths, getConfig: () => role.cfg, qqToolExec: async () => ({}), memoryService: null, socialStore: role.socialStore,
    ...(approvalsStore ? { approvalsStore } : {}), ...(inboxStore ? { inboxStore } : {}), ...(notifyOwner ? { notifyOwner } : {}),
  });
  const registry = new ToolRegistry({ getConfig: () => role.cfg, handlers: { web: webExec, bili: biliExec } });
  return { registry, fetched, webExec, biliExec };
}

function ctxFromTask(task) {
  // 与 core/brain/agent-loop.js 传入 ToolRegistry.execute 的安全上下文同形。会话/消息只从这里来。
  return {
    sessionKey: task.sessionKey, conversationKey: task.conversationKey, requestMessageId: task.requestMessageId,
    category: task.category, audience: task.audience, isOwner: task.isOwner, trusted: task.trusted,
    autonomySelf: false, executionSource: '', peerId: task.peerId, eventType: task.eventType,
  };
}

function taskFor(role, messageId) {
  const task = role.tasks.find((t) => t.requestMessageId === messageId);
  assert.ok(task, `入站消息 ${messageId} 必须真实入队形成 task`);
  return task;
}

function cardByTitle(task, title) {
  const card = (task.cards || []).find((c) => c.title === title);
  assert.ok(card, `task 必须包含卡片「${title}」`);
  assert.match(card.ref || '', /^qqcard:/, 'task 只暴露临时引用，不暴露原始签名 URL');
  return card;
}

async function sendPrivate(role, { userId = '10001', messageId, text = '', cards = [], replyTo = '' } = {}) {
  const message = [];
  if (replyTo) message.push({ type: 'reply', data: { id: String(replyTo) } });
  if (text) message.push({ type: 'text', data: { text } });
  for (const card of cards) message.push(card);
  return role.trigger._handleFrame(JSON.stringify({
    post_type: 'message', message_type: 'private', self_id: '99999', user_id: userId, message_id: messageId,
    sender: { nickname: userId === '10001' ? '主人' : '另一位私聊用户' }, message,
  }));
}

async function sendGroup(role, { userId = '30001', messageId, text = '', cards = [], atSelf = true } = {}) {
  const message = [];
  if (atSelf) message.push({ type: 'at', data: { qq: '99999' } });
  if (text) message.push({ type: 'text', data: { text } });
  for (const card of cards) message.push(card);
  return role.trigger._handleFrame(JSON.stringify({
    post_type: 'message', message_type: 'group', group_id: '20001', self_id: '99999', user_id: userId, message_id: messageId,
    sender: { nickname: '群友', card: '群友' }, message,
  }));
}

const signedWeb = (title, secret, extra = '') => jsonSeg({ prompt: '签名网页', meta: { news: { title, desc: '仅合成摘要', jumpUrl: `https://example.org/context-article?id=7&token=${secret}${extra}&utm_source=qq` } } });
const biliCard = (title = 'bili分P卡') => jsonSeg({ meta: { detail_1: { title, desc: '分P摘要', qqdocurl: BILI_PAGE2 } } });
const WEB_TITLE = '签名网页卡';
const BILI_TITLE = 'bili分P卡';

async function assertToolDenials(role, refWeb, refBili, ctx, secrets, { biliOnly = false } = {}) {
  const tools = makeTools(role);
  const mock = installMockFetch();
  try {
    if (!biliOnly) {
      await assert.rejects(() => tools.registry.execute('web', { action: 'fetch', url: refWeb }, ctx), (err) => { assertDeniedNoSecret(err, secrets); return true; });
      assert.equal(tools.fetched.length, 0, 'web 拒绝必须发生在 pageFetcher 之前');
    }
    const before = mock.hits.length;
    await assert.rejects(() => tools.registry.execute('bili', { action: 'debrief', url: refBili }, ctx), (err) => { assertDeniedNoSecret(err, secrets); return true; });
    assert.equal(mock.hits.length, before, 'bili 拒绝必须发生在任何网络请求之前');
  } finally { mock.restore(); }
}

async function assertAllowed(role, refWeb, refBili, ctx, secret) {
  const tools = makeTools(role);
  const mock = installMockFetch();
  try {
    const webRes = await tools.registry.execute('web', { action: 'fetch', url: refWeb, sessionKey: 'private:attacker', conversationKey: 'group:attacker', requestMessageId: 'forged-model-message' }, ctx);
    assert.equal(webRes.ok, true, '合法作用域 web 应成功：' + (webRes.error || ''));
    assert.equal(tools.fetched.length, 1, '合法 web 引用应真实到达 pageFetcher 一次');
    assert.ok(tools.fetched[0].includes(secret), 'mock pageFetcher 收到了注册表内存中的原始 URL');
    assert.ok(!JSON.stringify(webRes).includes(secret) && !JSON.stringify(webRes).includes('token='), '成功返回/落盘视图不回显签名 URL');
    const biliRes = await tools.registry.execute('bili', { action: 'debrief', url: refBili, sessionKey: 'private:attacker', conversationKey: 'group:attacker', requestMessageId: 'forged-model-message' }, ctx);
    assert.equal(biliRes.bvid, BILI_BVID, '合法作用域 bili debrief 应成功');
    assert.equal(biliRes.cid, '222');
    assert.equal(biliRes.page, 2);
    assert.ok(mock.hits.some((u) => u.includes('/x/web-interface/wbi/view')), '合法 bili 引用进入了真实工具的 mock 网络');
    assert.ok(!JSON.stringify(biliRes).includes('CTX-TRACK-NOT-LEAK'), 'bili 返回不回显跟踪链接');
  } finally { mock.restore(); }
}

async function registerSignedCards(role, messageId = 'ctx-msg-1', secret = 'CTX-A-WEB-SECRET') {
  await sendPrivate(role, { messageId, text: '请帮我读这两个分享', cards: [signedWeb(WEB_TITLE, secret), biliCard()] });
  const task = taskFor(role, messageId);
  return { task, web: cardByTitle(task, WEB_TITLE), bili: cardByTitle(task, BILI_TITLE) };
}

export async function runQqShareCardContextTests(testCase) {
  if (typeof testCase !== 'function') throw new Error('runQqShareCardContextTests requires testCase');

  await testCase('QQ分享卡片(6a)：可信 ctx 下 A→A（owner 私有）web+bili 成功；模型伪造 args 会话无效', async () => {
    await withRoles(['cetus'], async ({ roles }) => {
      const A = roles.cetus;
      const { task, web, bili } = await registerSignedCards(A);
      assert.equal(task.sessionKey, 'owner:private');
      assert.equal(task.conversationKey, 'private:10001');
      await assertAllowed(A, web.ref, bili.ref, ctxFromTask(task), 'CTX-A-WEB-SECRET');
      // 输入是会话态 sessionKey=owner:private 且没有 conversationKey：用可信 peerId 归一到 private:10001。
      const alias = { ...ctxFromTask(task), conversationKey: '', sessionKey: 'owner:private', peerId: '10001' };
      await assertAllowed(A, web.ref, bili.ref, alias, 'CTX-A-WEB-SECRET');
    });
  });

  await testCase('QQ分享卡片(6b)：同角色 A私有→B私有（即使消息 id 相同）web+bili 零网络拒绝', async () => {
    await withRoles(['cetus'], async ({ roles }) => {
      const A = roles.cetus;
      const { task, web, bili } = await registerSignedCards(A, 'ctx-private-a', 'CTX-A-TO-B-SECRET');
      await sendPrivate(A, { userId: '40001', messageId: 'ctx-private-b', text: '我是另一个私聊会话' });
      const taskB = taskFor(A, 'ctx-private-b');
      assert.equal(taskB.conversationKey, 'private:40001');
      const ctxB = { ...ctxFromTask(taskB), requestMessageId: task.requestMessageId }; // 仅会话不同
      await assertToolDenials(A, web.ref, bili.ref, ctxB, ['CTX-A-TO-B-SECRET']);
    });
  });

  await testCase('QQ分享卡片(6c)：同角色 private→group / group→private web+bili 均零网络拒绝', async () => {
    await withRoles(['cetus'], async ({ roles }) => {
      const A = roles.cetus;
      const { task, web, bili } = await registerSignedCards(A, 'ctx-private-for-group', 'CTX-PRIVATE-TO-GROUP');
      await sendGroup(A, { messageId: 'ctx-group-1', text: '请群友帮看这个' });
      const groupTask = taskFor(A, 'ctx-group-1');
      assert.equal(groupTask.conversationKey, 'group:20001');
      await assertToolDenials(A, web.ref, bili.ref, ctxFromTask(groupTask), ['CTX-PRIVATE-TO-GROUP']);
      const groupCards = await sendGroup(A, { messageId: 'ctx-group-card', text: '群里自己的卡片', cards: [signedWeb('群签名网页', 'CTX-GROUP-OWN-SECRET'), biliCard('群分P卡')] });
      void groupCards;
      const groupCardTask = taskFor(A, 'ctx-group-card');
      const groupWeb = cardByTitle(groupCardTask, '群签名网页');
      const groupBili = cardByTitle(groupCardTask, '群分P卡');
      // 群→私聊：另一 key 不得借用群卡。
      await assertToolDenials(A, groupWeb.ref, groupBili.ref, ctxFromTask(task), ['CTX-GROUP-OWN-SECRET']);
      // 群自己的可信 ctx 正例（conversationKey=group:20001）；也验 sessionKey 的 qq: 前缀归一。
      await assertAllowed(A, groupWeb.ref, groupBili.ref, ctxFromTask(groupCardTask), 'CTX-GROUP-OWN-SECRET');
      const alias = { ...ctxFromTask(groupCardTask), conversationKey: '' };
      await assertAllowed(A, groupWeb.ref, groupBili.ref, alias, 'CTX-GROUP-OWN-SECRET');
    });
  });

  await testCase('QQ分享卡片(6d)：跨角色即使 session/message 完全一样 web+bili 均零网络拒绝', async () => {
    await withRoles(['cetus', 'vela'], async ({ roles }) => {
      const A = roles.cetus, B = roles.vela;
      const { task, web, bili } = await registerSignedCards(A, 'ctx-shared-msg', 'CTX-CROSS-ROLE-SECRET');
      await assertToolDenials(B, web.ref, bili.ref, ctxFromTask(task), ['CTX-CROSS-ROLE-SECRET']);
    });
  });

  await testCase('QQ分享卡片(6e)：无 ctx/缺可信 session/缺可信消息/仅模型自报会话 web+bili 均零网络拒绝', async () => {
    await withRoles(['cetus'], async ({ roles }) => {
      const A = roles.cetus;
      const { task, web, bili } = await registerSignedCards(A, 'ctx-trust-only', 'CTX-NO-CONTEXT-SECRET');
      const valid = ctxFromTask(task);
      const claims = { sessionKey: valid.sessionKey, conversationKey: valid.conversationKey, requestMessageId: valid.requestMessageId, peerId: valid.peerId, isOwner: true, trusted: true };
      const secrets = ['CTX-NO-CONTEXT-SECRET'];
      const tools = makeTools(A);
      const mock = installMockFetch();
      try {
        for (const [label, ctx, argsExtra] of [
          ['完全无ctx', undefined, {}],
          ['空ctx+模型伪造会话', {}, claims],
          ['有可信ctx但缺消息id', { ...valid, requestMessageId: '' }, { requestMessageId: valid.requestMessageId }],
          ['有可信ctx但缺会话', { ...valid, conversationKey: '', sessionKey: '', peerId: '' }, { sessionKey: valid.sessionKey, conversationKey: valid.conversationKey }],
        ]) {
          await assert.rejects(() => tools.registry.execute('web', { action: 'fetch', url: web.ref, ...argsExtra }, ctx), (err) => { assertDeniedNoSecret(err, secrets); return true; }, label + ' web');
          assert.equal(tools.fetched.length, 0, label + ' web 不得触网');
          const before = mock.hits.length;
          await assert.rejects(() => tools.registry.execute('bili', { action: 'debrief', url: bili.ref, ...argsExtra }, ctx), (err) => { assertDeniedNoSecret(err, secrets); return true; }, label + ' bili');
          assert.equal(mock.hits.length, before, label + ' bili 不得触网');
        }
      } finally { mock.restore(); }
    });
  });

  await testCase('QQ分享卡片(6f)：过期引用即使 ctx 是原消息 web+bili 均零网络拒绝', async () => {
    await withRoles(['cetus'], async ({ roles, clock }) => {
      const A = roles.cetus;
      const { task, web, bili } = await registerSignedCards(A, 'ctx-expiry', 'CTX-EXPIRED-SECRET');
      const ttl = Number(shareCardRegistry.ttlMs);
      assert.ok(ttl > 0 && ttl <= 600000, '默认/实例 TTL 必须是有界正值');
      clock.now += ttl + 1;
      await assertToolDenials(A, web.ref, bili.ref, ctxFromTask(task), ['CTX-EXPIRED-SECRET']);
    });
  });

  await testCase('QQ分享卡片(6g)：同会话真实 reply 经引用绑定后，原 ref 在新消息 ctx 下 web+bili 成功', async () => {
    await withRoles(['cetus'], async ({ roles }) => {
      const A = roles.cetus;
      const original = await registerSignedCards(A, 'ctx-reply-origin', 'CTX-REPLY-SECRET');
      await sendPrivate(A, { messageId: 'ctx-reply-current', text: '请帮我把刚才这两个看完', replyTo: 'ctx-reply-origin' });
      const replyTask = taskFor(A, 'ctx-reply-current');
      assert.equal(replyTask.requestMessageId, 'ctx-reply-current');
      assert.notEqual(replyTask.requestMessageId, original.task.requestMessageId);
      const replyWeb = cardByTitle(replyTask, WEB_TITLE);
      const replyBili = cardByTitle(replyTask, BILI_TITLE);
      assert.equal(replyWeb.ref, original.web.ref, '回复应保留原临时引用，而不是重新签发');
      assert.equal(replyBili.ref, original.bili.ref);
      await assertAllowed(A, replyWeb.ref, replyBili.ref, ctxFromTask(replyTask), 'CTX-REPLY-SECRET');
    });
  });

  await testCase('QQ分享卡片(6h)：防抖合并沿用首卡→最新消息ctx可读，timer路径 task不丢cards', async () => {
    await withRoles(['cetus'], async ({ roles, root }) => {
      const A = makeRole(root, 'debounced', { debounceMs: 30 });
      const p1 = sendPrivate(A, { messageId: 'ctx-merge-1', text: '先发卡', cards: [signedWeb('合并签名网页', 'CTX-MERGE-SECRET'), biliCard('合并分P卡')] });
      const p2 = sendPrivate(A, { messageId: 'ctx-merge-2', text: '帮我看完这个' });
      await Promise.all([p1, p2]);
      assert.equal(A.tasks.length, 1, '合并窗口应只入队一task');
      const merged = A.tasks[0];
      assert.equal(merged.requestMessageId, 'ctx-merge-2', 'requestMessageId 指最新消息');
      assert.equal((merged.cards || []).length, 2, '默认 timer 路径必须保留合并的 cards');
      await assertAllowed(A, cardByTitle(merged, '合并签名网页').ref, cardByTitle(merged, '合并分P卡').ref, ctxFromTask(merged), 'CTX-MERGE-SECRET');
      // 单独一条走默认 timer 的路径也必须带 cards（当前 line802 漏 cards）。
      await sleep(40);
      const solo = makeRole(root, 'debounce-solo', { debounceMs: 20 });
      const p = sendPrivate(solo, { messageId: 'ctx-timer-solo', text: '单条防抖', cards: [signedWeb('单条防抖网页', 'CTX-SOLO-TIMER-SECRET'), biliCard('单条防抖分P卡')] });
      await p;
      assert.equal(solo.tasks.length, 1);
      assert.equal((solo.tasks[0].cards || []).length, 2, '单条默认 timer 路径必须保留 cards');
      await assertAllowed(solo, cardByTitle(solo.tasks[0], '单条防抖网页').ref, cardByTitle(solo.tasks[0], '单条防抖分P卡').ref, ctxFromTask(solo.tasks[0]), 'CTX-SOLO-TIMER-SECRET');
    });
  });

  await testCase('QQ分享卡片(6i)：web 低层 deny 需要 role+session+message；错误结果和抛错均脱敏签名 URL，磁盘日志无原文', async () => {
    await withRoles(['cetus'], async ({ roles, root }) => {
      const A = roles.cetus;
      const secret = 'CTX-WEB-FAIL-LEAK-SECRET';
      const { task, web } = await registerSignedCards(A, 'ctx-web-fail', secret);
      const ctx = ctxFromTask(task);
      const raw = `https://example.org/context-article?id=7&token=${secret}&utm_source=qq`;
      const tools = makeTools(A, { pageFetcher: async (url) => ({ ok: false, url: String(url), finalUrl: String(url), code: 'synthetic_http_error', error: '抓取失败: ' + url, hint: '请重试 ' + url }) });
      const failed = await tools.registry.execute('web', { action: 'fetch', url: web.ref }, ctx);
      assert.equal(failed.ok, false);
      const failedBlob = JSON.stringify(failed);
      assert.ok(!failedBlob.includes(secret) && !failedBlob.includes('token=') && !failedBlob.includes(raw), '失败返回不得含签名 URL/token');
      const rawHits = scanFilesFor(root, secret);
      assert.deepEqual(rawHits, [], '失败路径不得把原始 URL 写入任何临时状态/日志文件');
      const throwing = makeTools(A, { pageFetcher: async (url) => { throw new Error('模拟读取异常: ' + url); } });
      await assert.rejects(() => throwing.registry.execute('web', { action: 'fetch', url: web.ref }, ctx), (err) => { assertDeniedNoSecret(err, [secret]); assert.ok(!String(err?.stack).includes(raw)); return true; });
      assert.deepEqual(scanFilesFor(root, secret), []);
      assert.deepEqual(scanFilesFor(root, 'CTX-WEB-FAIL-LEAK-SECRET'), []);
      assert.ok(!JSON.stringify(A.logs).includes(secret));
    });
  });

  await testCase('QQ分享卡片(6j)：bili 审批/通知/错误只留原 ref，签名 URL 不入审批与收件；拒绝不触网', async () => {
    await withRoles(['cetus'], async ({ roles }) => {
      const A = roles.cetus;
      const secret = 'CTX-BILI-APPROVAL-SECRET';
      const { task, web } = await registerSignedCards(A, 'ctx-bili-approval', secret);
      const baseCtx = ctxFromTask(task);
      const captured = []; const inbox = []; const notices = [];
      const approvalsStore = { isEnabled: () => true, submit: (rec) => { captured.push(JSON.parse(JSON.stringify(rec))); return { ...JSON.parse(JSON.stringify(rec)), id: 'CTX-APPROVAL-1' }; } };
      const inboxStore = { ingest: (rec) => { inbox.push(rec); return { id: 'CTX-INBOX-1' }; } };
      const tools = makeTools(A, { approvalsStore, inboxStore, notifyOwner: async (m) => { notices.push(m); } });
      const mock = installMockFetch();
      try {
        const res = await tools.registry.execute('bili', { action: 'comment_post', url: web.ref, text: '仅审批演练', go: true }, { ...baseCtx, isOwner: false, trusted: false });
        assert.equal(res.pendingApproval, true, JSON.stringify(res));
        assert.equal(captured.length, 1);
        assert.equal(captured[0].args.url, web.ref, '审批必须只持有原 opaque ref，不能保存解析后的签名 URL');
        const blob = JSON.stringify({ captured, inbox, notices, res });
        assert.ok(!blob.includes(secret) && !blob.includes('token=') && !blob.includes('example.org/context-article'), '审批、通知、工具返回绝不泄露签名 URL');
        assert.equal(mock.hits.length, 0, '审批演练路径不得触网');
        // 允许的引用在真正读取阶段失败时也必须明确报错，且不能把签名 URL 回显到错误/结果里。
        const failingTools = makeTools(A);
        const mockFetch = globalThis.fetch;
        globalThis.fetch = async (url) => { throw new Error('模拟B站读取失败 ' + String(url)); };
        let thrown = null; let failedResult = null;
        try { failedResult = await failingTools.registry.execute('bili', { action: 'debrief', url: web.ref }, baseCtx); }
        catch (err) { thrown = err; }
        finally { globalThis.fetch = mockFetch; }
        assert.ok(thrown || failedResult?.ok === false, 'B站允许的引用读取失败必须显式报错');
        const failureBlob = JSON.stringify({ message: thrown?.message, stack: thrown?.stack, result: failedResult });
        assert.ok(!failureBlob.includes(secret) && !failureBlob.includes('token=') && !failureBlob.includes('example.org/context-article'), 'B站读取错误/结果绝不回显签名 URL');
        assert.deepEqual(scanFilesFor(A.paths.dataDir, secret), [], 'B站读取失败不得把原始签名 URL/token 写入状态或日志文件');
        assert.ok(!JSON.stringify(A.logs).includes(secret), 'B站读取失败不得把原始签名 URL/token 写入日志');
      } finally { mock.restore(); }
    });
  });

  await testCase('QQ分享卡片(6k)：低层 resolve/bind 对 role+session+message 的拒绝矩阵（不是只靠工具层）', async () => {
    await withRoles(['cetus'], async ({ roles, clock }) => {
      const A = roles.cetus;
      const { task, web } = await registerSignedCards(A, 'ctx-low-level', 'CTX-LOW-LEVEL-SECRET');
      const { resolveShareCardInput, shareCardRegistry: reg, shareCardRoleKey } = await import('../core/qq/share-card-registry.js');
      const roleKey = shareCardRoleKey(A.paths, A.cfg);
      const ok = resolveShareCardInput(web.ref, { roleKey, context: ctxFromTask(task) });
      assert.equal(ok.isRef, true); assert.equal(ok.card.title, WEB_TITLE);
      assert.throws(() => resolveShareCardInput(web.ref, roleKey), /临时引用无效|当前会话|上下文/, '旧字符串第二参必须 fail closed');
      assert.throws(() => resolveShareCardInput(web.ref, { roleKey }), /临时引用无效|当前会话|上下文/);
      assert.throws(() => resolveShareCardInput(web.ref, { roleKey, context: { ...ctxFromTask(task), conversationKey: 'private:40001', sessionKey: 'qq:private:40001' } }), /临时引用无效|当前会话|上下文/);
      assert.throws(() => resolveShareCardInput(web.ref, { roleKey, context: { ...ctxFromTask(task), requestMessageId: 'other-msg' } }), /临时引用无效|当前会话|上下文/);
      assert.equal(typeof reg.bindMessage, 'function', '需提供受信 session 范围内的现有引用绑定给回复/合并消息');
      const bound = reg.bindMessage({ roleKey, sessionKey: task.conversationKey, messageId: 'reply-msg-low', refs: [web.ref] });
      assert.equal(bound.length, 1);
      const okReply = resolveShareCardInput(web.ref, { roleKey, context: { ...ctxFromTask(task), requestMessageId: 'reply-msg-low' } });
      assert.equal(okReply.card.title, WEB_TITLE);
      assert.equal(reg.bindMessage({ roleKey, sessionKey: 'private:40001', messageId: 'hijack', refs: [web.ref] }).length, 0, '另一 session 不得绑定现成 ref');
      clock.now += Number(reg.ttlMs) + 1;
      assert.throws(() => resolveShareCardInput(web.ref, { roleKey, context: { ...ctxFromTask(task), requestMessageId: 'reply-msg-low' } }), /临时引用无效|当前会话|上下文/);
    });
  });
}

async function main() {
  let passed = 0, failed = 0;
  const testCase = async (name, fn) => {
    try { await fn(); passed += 1; console.log('PASS ' + name); }
    catch (err) { failed += 1; console.log('FAIL ' + name); console.log(err?.stack || String(err)); }
  };
  const realFetch = globalThis.fetch;
  try { await runQqShareCardContextTests(testCase); }
  finally { globalThis.fetch = realFetch; shareCardRegistry.reset(); }
  console.log(`\nQQ_SHARE_CONTEXT_RESULT passed=${passed} failed=${failed} total=${passed + failed}`);
  if (failed > 0) process.exitCode = 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
