import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { createStellarLiteApp } from '../core/app.js';
import { buildStaticSystemPrompt, buildEventUserTurn } from '../core/brain/context-assembler.js';
import { prepareHistoryForModel } from '../core/brain/session-store.js';
import { validateSafetyBoundary } from '../core/security/safety-policy.js';
import { shouldWakeConversation } from '../core/social-v2/index.js';
import { ChatGuard, normalizeChatGuard, evaluateChatGuard } from '../core/social-v2/chat-guard.js';
import { startConsoleServer } from '../console/server.mjs';
import { isPrivateIp } from '../core/security/safe-fetch.js';
import { buildSubtitleOutline, searchSubtitleBody } from '../tools/bili/subtitles.js';
import { encodeQrMatrix, renderQrSvg } from '../tools/bili/qr-svg.js';
import { parseFeedXml, RssStore } from '../tools/rss/index.js';
import { OneBotClient } from '../tools/qq/onebot.js';
import { QqWsTrigger } from '../triggers/qq-ws.js';
import { isTunFakeIp, isLikelyPublicDomain, resolveSafeAddresses } from '../core/security/safe-fetch.js';

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'stellar-lite-test-'));
const results = [];

async function testCase(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`✅ [PASS] ${name}`);
  } catch (err) {
    results.push({ name, ok: false, error: err?.stack || err?.message || String(err) });
    console.error(`❌ [FAIL] ${name}\n${err?.stack || err}`);
  }
}

const app = createStellarLiteApp({ dataDir: tmpRoot });

// 准备测试图片与收藏表情供多模态/复合发送测试使用
const samplePng = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);
const testImgPath = path.join(app.paths.mediaDir, 'sample-test.png');
fs.writeFileSync(testImgPath, samplePng);
app.stickers.add({ filePath: testImgPath, remark: '乖巧', emotion: '卖萌', content: '测试表情' });

let mockCalls = [];
const mockLlmServer = http.createServer(async (req, res) => {
  if (req.url === '/v1/chat/completions' && req.method === 'POST') {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    mockCalls.push(body);
    const msgs = body.messages || [];
    const hasToolReply = msgs.some((m) => m.role === 'tool');
    const hasVisionMsg = msgs.some((m) => m.role === 'user' && Array.isArray(m.content) && m.content.some((p) => p.type === 'image_url'));
    const lastMsg = msgs[msgs.length - 1];
    const triggerText = Array.isArray(lastMsg?.content)
      ? lastMsg.content.map((p) => p.text || '').join(' ')
      : String(lastMsg?.content || '');

    res.writeHead(200, { 'content-type': 'application/json' });
    if (!hasToolReply && triggerText.includes('看图测试')) {
      res.end(JSON.stringify({
        id: 'mock-vis-1',
        model: body.model,
        choices: [{
          index: 0,
          finish_reason: 'tool_calls',
          message: {
            role: 'assistant',
            content: null,
            tool_calls: [{ id: 'call_img', type: 'function', function: { name: 'qq', arguments: JSON.stringify({ action: 'images', key: 'group:888999', token: app.socialStore.get('group:888999').agentToken, messageId: 'mid-vis-1' }) } }],
          },
        }],
        usage: { prompt_tokens: 1000, prompt_cache_hit_tokens: 800, prompt_cache_miss_tokens: 200, completion_tokens: 25 },
      }));
    } else if (hasVisionMsg) {
      res.end(JSON.stringify({
        id: 'mock-vis-2',
        model: body.model,
        choices: [{
          index: 0,
          finish_reason: 'stop',
          message: { role: 'assistant', content: '我看到这张红点测试图了！' },
        }],
        usage: { prompt_tokens: 1400, prompt_cache_hit_tokens: 1100, prompt_cache_miss_tokens: 300, completion_tokens: 18 },
      }));
    } else if (!hasToolReply && triggerText.includes('B站状态')) {
      res.end(JSON.stringify({
        id: 'mock-1',
        model: body.model,
        choices: [{
          index: 0,
          finish_reason: 'tool_calls',
          message: {
            role: 'assistant',
            content: null,
            tool_calls: [
              { id: 'call_1', type: 'function', function: { name: 'tool_help', arguments: JSON.stringify({ topic: 'bili' }) } },
              { id: 'call_2', type: 'function', function: { name: 'bili', arguments: JSON.stringify({ action: 'status' }) } },
            ],
          },
        }],
        usage: { prompt_tokens: 1200, prompt_cache_hit_tokens: 900, prompt_cache_miss_tokens: 300, completion_tokens: 45 },
      }));
    } else {
      res.end(JSON.stringify({
        id: 'mock-2',
        model: body.model,
        choices: [{
          index: 0,
          finish_reason: 'stop',
          message: { role: 'assistant', content: '一切已核对完成。' },
        }],
        usage: { prompt_tokens: 1500, prompt_cache_hit_tokens: 1200, prompt_cache_miss_tokens: 300, completion_tokens: 30 },
      }));
    }
    return;
  }
  res.writeHead(404);
  res.end();
});

await new Promise((r) => mockLlmServer.listen(0, '127.0.0.1', r));
const mockPort = mockLlmServer.address().port;

app.updateConfig({
  ownerQQ: '10001',
  selfName: '星织Lite',
  model: {
    baseUrl: `http://127.0.0.1:${mockPort}/v1`,
    model: 'dsv4.1',
    apiKey: 'sk-test-mock-key-123456',
  },
});

await testCase('1. 安全底座与 SSRF 防护判据', async () => {
  assert.equal(isPrivateIp('127.0.0.1'), true);
  assert.equal(isPrivateIp('::ffff:7f00:1'), true);
  assert.equal(isPrivateIp('2002:7f00::1'), true);
  assert.equal(isPrivateIp('8.8.8.8'), false);
  const bad = validateSafetyBoundary('删空测试');
  assert.equal(bad.ok, false);
});

await testCase('2. 四件套上下文、KV-Cache 前缀不变性、10 工具与隐私隔离', async () => {
  app.memoryService.saveFact({ ownerId: '10001', kind: 'address', label: '住址', text: '住在秘密基地A', privacy: 'secret', weight: 5 });
  app.memoryService.saveFact({ ownerId: '10001', kind: 'like', label: '爱好', text: '喜欢星露谷物语', privacy: 'normal', weight: 4 });

  const s1 = buildStaticSystemPrompt({ paths: app.paths, cfg: app.getConfig(), toolOverviewText: app.registry.overviewText() });
  const s2 = buildStaticSystemPrompt({ paths: app.paths, cfg: app.getConfig(), toolOverviewText: app.registry.overviewText() });
  assert.equal(s1.systemText, s2.systemText, 'System 前缀跨轮次必须逐字节一致');
  assert.equal(app.registry.openAiTools().length, 10, '工具表必须严格为 10 个统一网关（含 rss）');

  const ownerTurn = buildEventUserTurn({
    cfg: app.getConfig(),
    memoryService: app.memoryService,
    conversationKey: 'private:10001',
    audience: 'owner',
    eventSummary: '你好',
  });
  assert.ok(ownerTurn.userText.includes('住在秘密基地A'));

  const groupTurn = buildEventUserTurn({
    cfg: app.getConfig(),
    memoryService: app.memoryService,
    conversationKey: 'private:10001',
    audience: 'group',
    eventSummary: '群里问起',
  });
  assert.equal(groupTurn.userText.includes('住在秘密基地A'), false, '群聊视角绝不能泄漏 secret 事实');
  assert.equal(groupTurn.persistedUserText.includes('【记忆索引】'), false, '持久化文本不得包含临时记忆索引');
});

await testCase('3. 历史瘦身：旧工具输出折叠 + 水桶批量压缩', async () => {
  const longToolBody = '长内容'.repeat(250);
  const history = [
    { role: 'user', content: '轮1' },
    { role: 'assistant', content: null, tool_calls: [{ id: 'tc1', type: 'function', function: { name: 'bili', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'tc1', content: longToolBody },
    { role: 'user', content: '轮2' },
    { role: 'assistant', content: '回2' },
    { role: 'user', content: '轮3' },
  ];
  const prepared = prepareHistoryForModel(history, { keepRecentToolTurns: 2, collapseThreshold: 400 });
  assert.ok(prepared[2].content.startsWith('[已折叠历史工具结果(bili)'), '超过2轮的长工具输出必须自动折叠');

  for (let i = 0; i < 10; i += 1) {
    app.sessionStore.appendMessages('bucket:test', [
      { role: 'user', content: `u${i}` },
      { role: 'assistant', content: `a${i}` },
    ], { highWater: 16, lowWater: 8 });
  }
  const st = app.sessionStore.load('bucket:test');
  assert.ok(st.messages.length < 16 && st.compactedCount > 0, '水桶批量压缩应正常触发');
});

await testCase('4. 二代仿真、QQ 入站防抖合并、一步复合 send 与自纠报错', async () => {
  const key = 'group:888999';
  const { st, item } = app.socialStore.appendInbound(key, {
    userId: '20002',
    sender: '测试群友',
    messageId: 'mid-vis-1',
    plain: '星织Lite 看这张图',
    isAtSelf: true,
    images: [testImgPath],
  });
  const dec = shouldWakeConversation({ key, st, item, cfg: app.getConfig(), selfName: '星织Lite' });
  assert.equal(dec.wake, true);

  // qq.send 一步复合动作：文本 + 表情 #01 + 水位 + 收尾
  const sendRes = await app.registry.execute('qq', {
    action: 'send',
    key,
    token: st.agentToken,
    messages: ['收到啦'],
    stickerId: '#01',
    throughSeq: item.seq,
    close: true,
    summary: '复合动作完成',
  }, { isOwner: false });
  assert.equal(sendRes.sent, 1);
  assert.equal(sendRes.stickerSent.sticker, '#01');
  assert.equal(sendRes.closed, true);

  // 工具自纠报错
  await assert.rejects(
    () => app.registry.execute('bili', { action: 'wrong_act_xyz' }, { isOwner: true }),
    /\[自纠提示\] 可用 action:/,
  );

  // QQ 防抖合并（2条碎句合并为1次唤醒）
  app.updateConfig({ qq: { debounceMs: 120 } });
  const beforeCount = app.turnTraceStore.list(50).length;
  const p1 = app.qqWs.ingestEvent({ key: 'group:debounce1', userId: '20003', sender: '甲', plain: '第一句', isAtSelf: true });
  const p2 = app.qqWs.ingestEvent({ key: 'group:debounce1', userId: '20003', sender: '甲', plain: '第二句', isAtSelf: false });
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1.debounced, 2);
  assert.equal(r2.debounced, 2);
  assert.equal(app.turnTraceStore.list(50).length, beforeCount + 1, '2条碎句只能触发1次大脑唤醒');
  app.updateConfig({ qq: { debounceMs: 2500 } });
});

await testCase('5. B站字幕目录/检索、纯JS QR生成、评论守望去重', async () => {
  const subBody = [
    { from: 10, to: 15, content: '欢迎来到 DeepSeek 架构解析' },
    { from: 320, to: 326, content: '这里重点讲 KV-Cache 前缀稳定性' },
    { from: 330, to: 335, content: '工具表不要动态增删' },
  ];
  const outline = buildSubtitleOutline(subBody, 300);
  assert.equal(outline.length, 2);
  const hits = searchSubtitleBody(subBody, { query: 'KV-Cache 前缀', limit: 2 });
  assert.equal(hits.length, 1);
  assert.ok(hits[0].text.includes('KV-Cache'));

  const qr = encodeQrMatrix('https://passport.bilibili.com/h5-app/passport/login/scan?navhide=1&qrcode_key=abcdef123456');
  assert.ok(qr.version >= 4 && qr.matrix.length === qr.size);
  const svgRes = renderQrSvg('https://example.com/login');
  assert.ok(svgRes.svg.startsWith('<svg') && svgRes.svg.includes('<rect'));

  // 评论守望去重游标
  const cw1 = await app.scheduler.pollCommentWatch({ fetchDigest: async () => ({ items: [{ id: 'r-100', user: { nickname: 'A' }, item: { source_content: '嗨' } }] }) });
  assert.equal(cw1.initialized, true);
  const cw2 = await app.scheduler.pollCommentWatch({ fetchDigest: async () => ({ items: [{ id: 'r-100' }] }) });
  assert.equal(cw2.newCount, 0);
  const cw3 = await app.scheduler.pollCommentWatch({ fetchDigest: async () => ({ items: [{ id: 'r-101', user: { nickname: 'B' }, item: { source_content: '新回复' } }, { id: 'r-100' }] }) });
  assert.equal(cw3.newCount, 1);
});

await testCase('6. 纯 Node AgentLoop + 多模态直喂 + 历史无状态块/base64 + Token 漏斗回放', async () => {
  mockCalls = [];
  const res = await app.agentLoop.run({
    sessionKey: 'console:chat',
    category: 'other',
    audience: 'owner',
    isOwner: true,
    trusted: true,
    eventSummary: '查一下 B站状态',
  });
  assert.equal(res.ok, true);
  assert.equal(res.toolTrace.length, 2);

  // 多模态看图闭环
  const visRes = await app.agentLoop.run({
    sessionKey: 'qq:group:888999',
    conversationKey: 'group:888999',
    category: 'qq',
    audience: 'group',
    isOwner: false,
    trusted: false,
    eventSummary: '请完成看图测试',
  });
  assert.equal(visRes.ok, true);
  assert.ok(visRes.replyText.includes('红点测试图'));

  // 验证磁盘持久化里既没有【记忆索引】也没有 base64 图片串
  const savedSess = app.sessionStore.load('qq:group:888999');
  const dump = JSON.stringify(savedSess);
  assert.equal(dump.includes('【记忆索引】'), false);
  assert.equal(dump.includes('data:image/png;base64'), false);
  assert.ok(dump.includes('[已查看 1 张图片'), '多模态图片持久层必须收敛为紧凑文本');

  // 验证 Token 漏斗记录
  const traces = app.turnTraceStore.list(10);
  assert.ok(traces.length >= 2 && traces[0].rounds.length >= 1 && traces[0].tools.length >= 1);
});

await testCase('7. SQLite 记忆库写入、切分与做梦回调', async () => {
  const past = Date.now() - 30 * 60 * 1000;
  app.memoryService.appendMessage({ conversationKey: 'private:10001', speakerId: '10001', speakerName: '主人', role: 'user', text: '明天一起去西湖逛逛', at: past });
  app.memoryService.appendSelf({ conversationKey: 'private:10001', speakerName: '星织Lite', text: '好呀正想出门', at: past + 5000 });
  let dreamCalled = false;
  const maint = await app.memoryService.runMaintenance({
    runDreamJob: true,
    ask: async () => { dreamCalled = true; return '{}'; },
  });
  assert.equal(maint.ok, true);
  assert.equal(typeof maint.backlog, 'number');
  assert.ok(dreamCalled || maint.backlog === 0);
});

await testCase('8. RSS 工具：RSS 2.0 + Atom XML 解析、GUID 去重与 SSRF 拦截', async () => {
  const xmlRss = `<rss version="2.0"><channel><title>AI Weekly</title><item><title>DeepSeek V4 发布</title><link>https://example.com/1</link><guid>g-1</guid><description>新模型支持更优缓存</description></item></channel></rss>`;
  const xmlAtom = `<feed xmlns="http://www.w3.org/2005/Atom"><title>GH Releases</title><entry><title>v1.4.3</title><id>rel-143</id><link href="https://github.com/lpfaxe/Stellar/releases/tag/v1.4.3"/><summary>安全加固</summary></entry></feed>`;
  assert.equal(parseFeedXml(xmlRss).items[0].title, 'DeepSeek V4 发布');
  assert.equal(parseFeedXml(xmlAtom).items[0].guid, 'rel-143');

  const rssStore = new RssStore(app.paths.stateDir);
  rssStore.addFeed({ url: 'https://example.com/feed.xml', name: 'Example Feed' });
  const poll1 = await rssStore.pollAll({ fetcher: async () => ({ body: xmlRss }) });
  assert.equal(poll1.newCount, 1);
  const poll2 = await rssStore.pollAll({ fetcher: async () => ({ body: xmlRss }) });
  assert.equal(poll2.newCount, 0, 'GUID 已读去重必须生效');

  // 真实经过 safeFetch 时内网 URL 必须被拦并返回 errors
  rssStore.addFeed({ url: 'http://127.0.0.1:1/local.xml', name: 'Blocked Local' });
  const ssrfRes = await app.registry.execute('rss', { action: 'fetch' }, { isOwner: true });
  assert.ok(ssrfRes.errors.some((e) => /内网|本机/.test(e.error)), 'RSS 抓取必须经 safeFetch 拦截内网地址');
});

const srv = await startConsoleServer(app, { portOverride: 0, hostOverride: '127.0.0.1' });

await testCase('9. 控制台新页面与新 API 端到端（Traces / B站登录 / RSS / 做梦 / 备份）', async () => {
  const okLogin = await fetch(`${srv.url}/api/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code: srv.auth.passphrase }),
  });
  assert.equal(okLogin.status, 200);
  const cookie = okLogin.headers.get('set-cookie').split(';')[0];

  for (const apiPath of ['/api/brain/traces', '/api/rss/summary', '/api/brain/context', '/api/memory/overview']) {
    const r = await fetch(`${srv.url}${apiPath}`, { headers: { cookie } });
    assert.equal(r.status, 200, `${apiPath} 应返回 200`);
  }

  const verifyBili = await fetch(`${srv.url}/api/bili/login/verify`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie },
    body: '{}',
  });
  assert.equal(verifyBili.status, 200);

  const dreamRes = await fetch(`${srv.url}/api/memory/dream`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie },
    body: '{}',
  });
  assert.equal(dreamRes.status, 200);

  const stRes = await fetch(`${srv.url}/api/status`, { headers: { cookie } });
  assert.equal(stRes.status, 200);
  const stJson = await stRes.json();
  assert.equal(typeof stJson.qq?.loggedIn, 'boolean');

  const qqStRes = await fetch(`${srv.url}/api/qq/login/status`, { headers: { cookie } });
  assert.equal(qqStRes.status, 200);
  const qqStJson = await qqStRes.json();
  assert.equal(typeof qqStJson.login?.loggedIn, 'boolean');
  assert.equal(typeof qqStJson.config?.allowAllWhenEmpty, 'boolean');

  for (const p of ['/', '/style.css', '/js/app.js', '/js/pages/overview.js', '/js/pages/brain.js', '/js/pages/channels.js', '/js/pages/memory.js', '/js/pages/ops.js', '/js/pages/access.js']) {
    const r = await fetch(`${srv.url}${p}`, { headers: { cookie } });
    assert.equal(r.status, 200, `${p} 应返回 200`);
  }
});

await testCase('11. TUN Fake-IP 防护细化、私聊去冗余引用与发图合并防抖', async () => {
  assert.equal(isPrivateIp('198.18.0.100'), true, '直接 IP 字面量仍属保留段');
  assert.equal(isTunFakeIp('198.18.0.100'), true);
  assert.equal(isTunFakeIp('2001:2::61'), true);
  assert.equal(isTunFakeIp('127.0.0.1'), false);
  assert.equal(isLikelyPublicDomain('example.com'), true);
  assert.equal(isLikelyPublicDomain('localhost'), false);
  assert.equal(isLikelyPublicDomain('198.18.0.100'), false);
  await assert.rejects(() => resolveSafeAddresses('198.18.0.100'), /内网|本机/);

  // 私聊自动去除对最新消息的冗余 replyToMessageId，且 send 后可直接 close
  const obSent = [];
  const privKey = 'private:1000000001';
  const pst = app.socialStore.get(privKey);
  const { item: pItem } = app.socialStore.appendInbound(privKey, {
    userId: '1000000001',
    sender: '主人',
    messageId: 'mid-latest-1',
    plain: '看得到吗',
    isOwner: true,
  });
  const fakeOnebot = {
    async sendPrivateMsg(uid, segs) { obSent.push({ uid, segs }); return { message_id: 'self-1' }; },
  };
  const { createQqTool } = await import('../tools/qq/index.js');
  const execQq = createQqTool({
    paths: app.paths,
    getConfig: () => ({ ...app.getConfig(), ownerQQ: '1000000001', selfName: 'Cetus', snowluma: { enabled: true } }),
    socialStore: app.socialStore,
    waitQueue: app.waitQueue,
    stickers: app.stickers,
    slang: app.slang,
    memoryService: null,
    onebot: fakeOnebot,
  });
  await execQq({
    action: 'send',
    key: privKey,
    token: pst.agentToken,
    messages: ['看得到'],
    replyToMessageId: 'mid-latest-1',
  }, { conversationKey: privKey, isOwner: true });
  assert.equal(obSent.length, 1);
  assert.equal(obSent[0].segs.some((s) => s.type === 'reply'), false, '私聊最新消息应自动剥离多余引用');

  const closed = await execQq({ action: 'close', key: privKey, token: pst.agentToken, throughSeq: pItem.seq }, { conversationKey: privKey, isOwner: true });
  assert.equal(closed.ok, true, 'send 后置已读水位，close 不应误拦');

  // 图片单条防抖应等待更久以合并后续文字说明
  const wsMedia = new QqWsTrigger({
    getConfig: () => ({
      ownerQQ: '1000000001',
      selfName: 'Cetus',
      snowluma: { enabled: true },
      qq: { enabled: true, debounceMs: 80, allowAllWhenEmpty: false },
    }),
    socialStore: app.socialStore,
    waitQueue: app.waitQueue,
    memoryService: null,
    eventBus: { enqueue: async (task) => ({ ok: true, task }) },
    logger: app.logger,
  });
  const mKey = 'private:1000000001';
  const pImg = wsMedia.ingestEvent({ key: mKey, userId: '1000000001', sender: '主人', plain: '[图片]', images: ['https://example.com/a.png'], isOwner: true });
  await new Promise((r) => setTimeout(r, 150));
  const pCap = wsMedia.ingestEvent({ key: mKey, userId: '1000000001', sender: '主人', plain: '描述一下这个', images: [], isOwner: true });
  const rCap = await pCap;
  await pImg;
  assert.equal(rCap.debounced, 2, '纯图消息防抖窗口应自动延长并合并紧跟的文字提问');
});

await testCase('12. 万能文档提取(xlsx/docx/csv)、QQ read_file / sticker_collect(messageId) 与真实 Qzone 动作', async () => {
  const { extractDocument } = await import('../tools/media/doc-extract.js');

  // 构造最小合法 STORED ZIP (.xlsx) 验证 OOXML 解析
  function makeStoredZip(entries) {
    const locals = [];
    const centrals = [];
    let offset = 0;
    for (const [name, content] of entries) {
      const nameBuf = Buffer.from(name, 'utf8');
      const dataBuf = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
      const local = Buffer.alloc(30 + nameBuf.length);
      local.writeUInt32LE(0x04034b50, 0);
      local.writeUInt16LE(20, 4);
      local.writeUInt16LE(0, 8); // store
      local.writeUInt32LE(dataBuf.length, 18);
      local.writeUInt32LE(dataBuf.length, 22);
      local.writeUInt16LE(nameBuf.length, 26);
      nameBuf.copy(local, 30);
      locals.push(local, dataBuf);

      const cen = Buffer.alloc(46 + nameBuf.length);
      cen.writeUInt32LE(0x02014b50, 0);
      cen.writeUInt16LE(20, 4);
      cen.writeUInt16LE(20, 6);
      cen.writeUInt16LE(0, 10);
      cen.writeUInt32LE(dataBuf.length, 20);
      cen.writeUInt32LE(dataBuf.length, 24);
      cen.writeUInt16LE(nameBuf.length, 28);
      cen.writeUInt32LE(offset, 42);
      nameBuf.copy(cen, 46);
      centrals.push(cen);
      offset += local.length + dataBuf.length;
    }
    const cenBuf = Buffer.concat(centrals);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(entries.length, 8);
    eocd.writeUInt16LE(entries.length, 10);
    eocd.writeUInt32LE(cenBuf.length, 12);
    eocd.writeUInt32LE(offset, 16);
    return Buffer.concat([...locals, cenBuf, eocd]);
  }

  const xlsxBuf = makeStoredZip([
    ['xl/workbook.xml', '<workbook><sheets><sheet name="比赛名单" sheetId="1" r:id="rId1"/></sheets></workbook>'],
    ['xl/_rels/workbook.xml.rels', '<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>'],
    ['xl/sharedStrings.xml', '<sst><si><t>项目名称</t></si><si><t>全国机器人大赛</t></si></sst>'],
    ['xl/worksheets/sheet1.xml', '<worksheet><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c></row><row r="2"><c r="A2" t="s"><v>1</v></c></row></sheetData></worksheet>'],
  ]);
  const parsedXlsx = await extractDocument({ buffer: xlsxBuf, fileName: 'test.xlsx' });
  assert.equal(parsedXlsx.ok, true);
  assert.equal(parsedXlsx.kind, 'xlsx');
  assert.ok(parsedXlsx.text.includes('比赛名单') && parsedXlsx.text.includes('全国机器人大赛'));

  const docxBuf = makeStoredZip([
    ['word/document.xml', '<w:document><w:body><w:p><w:r><w:t>Hello Word Document</w:t></w:r></w:p></w:body></w:document>'],
  ]);
  const parsedDocx = await extractDocument({ buffer: docxBuf, fileName: 'note.docx' });
  assert.equal(parsedDocx.ok, true);
  assert.equal(parsedDocx.kind, 'docx');
  assert.ok(parsedDocx.text.includes('Hello Word Document'));

  // QQ read_file (本地媒体路径读取验证，绕过内网 HTTP 限制) + sticker_collect(messageId) + qzone real actions
  const xlsxLocal = path.join(app.paths.filesDir, 'demo-contest.xlsx');
  fs.writeFileSync(xlsxLocal, xlsxBuf);
  const fKey = 'private:1000000001';
  const fst = app.socialStore.get(fKey);
  const { item: fItem } = app.socialStore.appendInbound(fKey, {
    userId: '1000000001',
    sender: '主人',
    messageId: 'mid-file-1',
    plain: '[文件: demo-contest.xlsx]',
    files: [{ name: 'demo-contest.xlsx', size: xlsxBuf.length, url: xlsxLocal }],
    isOwner: true,
  });
  const { item: stkMsg } = app.socialStore.appendInbound(fKey, {
    userId: '1000000001',
    sender: '主人',
    messageId: 'mid-stk-img-1',
    plain: '[图片]',
    images: [testImgPath],
    isOwner: true,
  });

  const qzoneCalls = [];
  const fakeQzoneOb = {
    async call(action, params) {
      qzoneCalls.push({ action, params });
      if (action === 'get_qzone_profile') return { name: 'Cetus' };
      if (action === 'get_qzone_msg_list') return { total: 1, msglist: [{ tid: 't1', content: 'hi', time: 1700000000 }] };
      if (action === 'send_qzone_msg') return { tid: 'tid-real-1' };
      if (action === 'like_qzone') return { ok: true };
      if (action === 'comment_qzone') return { comment_id: 'cmt-1' };
      if (action === 'delete_qzone_msg') return { ok: true };
      throw new Error('unexpected action ' + action);
    },
    async getMsg(id) {
      if (id === 'mid-file-1') return { message_id: id, message: [{ type: 'file', data: { name: 'demo-contest.xlsx', url: xlsxLocal } }] };
      return null;
    },
  };
  const { createQqTool } = await import('../tools/qq/index.js');
  const execQqReal = createQqTool({
    paths: app.paths,
    getConfig: () => ({ ...app.getConfig(), ownerQQ: '1000000001', selfName: 'Cetus', snowluma: { enabled: true } }),
    socialStore: app.socialStore,
    waitQueue: app.waitQueue,
    stickers: app.stickers,
    slang: app.slang,
    memoryService: null,
    onebot: fakeQzoneOb,
  });
  const readFileRes = await execQqReal({ action: 'read_file', key: fKey, token: fst.agentToken, messageId: fItem.messageId }, { conversationKey: fKey, isOwner: true });
  assert.equal(readFileRes.ok, true);
  assert.ok(readFileRes.text.includes('全国机器人大赛'));

  // sticker_collect with filePath & image fallback check
  const collected = await execQqReal({ action: 'sticker_collect', key: fKey, token: fst.agentToken, filePath: testImgPath, emotion: '开心', content: '红点测试' }, { conversationKey: fKey, isOwner: true });
  assert.equal(collected.ok, true);
  const viewStk = await execQqReal({ action: 'sticker_image', key: fKey, token: fst.agentToken, stickerId: collected.sticker.id }, { conversationKey: fKey, isOwner: true });
  assert.equal(viewStk.__visionImages.length, 1);

  const { createQzoneTool } = await import('../tools/qzone/index.js');
  const execQz = createQzoneTool({
    paths: app.paths,
    getConfig: () => ({ ...app.getConfig(), ownerQQ: '1000000001', snowluma: { enabled: true }, qzone: { enabled: true, dailyLimit: 5 } }),
    onebot: fakeQzoneOb,
    memoryService: null,
  });
  await execQz({ action: 'profile' });
  await execQz({ action: 'list', scope: 'mine' });
  const qPost = await execQz({ action: 'post', text: '测试真实发说说', go: true });
  assert.equal(qPost.post.tid, 'tid-real-1');
  await execQz({ action: 'react', type: 'like', tid: 'tid-real-1', go: true });
  await execQz({ action: 'react', type: 'comment', tid: 'tid-real-1', text: '不错', go: true });
  await execQz({ action: 'delete', tid: 'tid-real-1', go: true });
  assert.deepEqual(qzoneCalls.map((c) => c.action), ['get_qzone_profile', 'get_qzone_msg_list', 'send_qzone_msg', 'like_qzone', 'comment_qzone', 'delete_qzone_msg']);

  // OneBot 失败时必须抛错而非假装成功
  const failQz = createQzoneTool({
    paths: app.paths,
    getConfig: () => ({ ...app.getConfig(), ownerQQ: '1000000001', snowluma: { enabled: true }, qzone: { enabled: true, dailyLimit: 5 } }),
    onebot: { async call() { throw new Error('OneBot(send_qzone_msg) 失败: unknown action'); } },
    memoryService: null,
  });
  await assert.rejects(() => failQz({ action: 'post', text: '失败测试', go: true }), /send_qzone_msg/);

  // SnowLuma 在零说说账号上返回 "msglist":null 并报错“响应结构异常”时应优雅返回空列表
  const emptyQz = createQzoneTool({
    paths: app.paths,
    getConfig: () => ({ ...app.getConfig(), ownerQQ: '1000000001', snowluma: { enabled: true }, qzone: { enabled: true, dailyLimit: 5 } }),
    onebot: {
      async call(action) {
        if (action === 'get_qzone_msg_list') {
          throw new Error('OneBot(get_qzone_msg_list) 失败: 无法获取空间说说列表（响应结构异常）: {"code":0,"msglist":null}');
        }
        return {};
      },
    },
    memoryService: null,
  });
  const emptyListRes = await emptyQz({ action: 'list', scope: 'mine' });
  assert.equal(emptyListRes.total, 0);
  assert.deepEqual(emptyListRes.items, []);
  void stkMsg;
});

await testCase('10. OneBot 多号隔离 (targetUin) 与 allowAllWhenEmpty=false 仅主人私聊过滤', async () => {
  const obSrv = http.createServer(async (req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    if (req.url === '/get_login_info') {
      res.end(JSON.stringify({ status: 'ok', retcode: 0, data: { user_id: 1000000002, nickname: 'Cetus' } }));
    } else if (req.url === '/get_status') {
      res.end(JSON.stringify({ status: 'ok', retcode: 0, data: { online: true, good: true } }));
    } else {
      res.end(JSON.stringify({ status: 'ok', retcode: 0, data: {} }));
    }
  });
  await new Promise((r) => obSrv.listen(0, '127.0.0.1', r));
  const obPort = obSrv.address().port;
  try {
    const matchCfg = { snowluma: { enabled: true, targetUin: '1000000002', httpUrl: `http://127.0.0.1:${obPort}`, httpToken: 'tk1' } };
    const obMatch = new OneBotClient(() => matchCfg);
    const st1 = await obMatch.checkLoginStatus({ fresh: true });
    assert.equal(st1.loggedIn, true);
    assert.equal(st1.uin, '1000000002');
    assert.equal(st1.nickname, 'Cetus');

    const mismatchCfg = { snowluma: { enabled: true, targetUin: '1000000003', httpUrl: `http://127.0.0.1:${obPort}`, httpToken: 'tk1' } };
    const obMis = new OneBotClient(() => mismatchCfg);
    const st2 = await obMis.checkLoginStatus({ fresh: true });
    assert.equal(st2.loggedIn, false, 'targetUin 不匹配时禁止串号判定为已登录');

    const ingested = [];
    const wsTrig = new QqWsTrigger({
      getConfig: () => ({
        ownerQQ: '1000000001',
        selfName: 'Cetus',
        snowluma: { enabled: true, targetUin: '1000000002' },
        qq: { enabled: true, allowAllWhenEmpty: false, allowPrivates: [], allowGroups: [] },
      }),
      socialStore: app.socialStore,
      waitQueue: app.waitQueue,
      memoryService: null,
      eventBus: app.eventBus,
      logger: app.logger,
    });
    wsTrig.selfId = '1000000002';
    wsTrig.ingestEvent = async (m) => { ingested.push(m); return { woken: true }; };

    // 非主人私聊应被忽略
    await wsTrig._handleFrame(JSON.stringify({ post_type: 'message', message_type: 'private', user_id: 99999999, message: 'hi' }));
    // 未知群聊应被忽略
    await wsTrig._handleFrame(JSON.stringify({ post_type: 'message', message_type: 'group', group_id: 123456, user_id: 1000000001, message: 'hi' }));
    // 主人私聊应放行
    await wsTrig._handleFrame(JSON.stringify({ post_type: 'message', message_type: 'private', user_id: 1000000001, message: '测试Cetus' }));
    assert.equal(ingested.length, 1);
    assert.equal(ingested[0].userId, '1000000001');
  } finally {
    obSrv.close();
  }
});

await testCase('13. 被动按需策略、无主动定时任务与无限说说校验', async () => {
  const { LiteScheduler } = await import('../triggers/scheduler.js');
  const { createQzoneTool } = await import('../tools/qzone/index.js');
  const { createBiliTool } = await import('../tools/bili/index.js');

  const enqueued = [];
  const passiveCfg = {
    ...app.getConfig(),
    snowluma: { ...(app.getConfig().snowluma || {}), enabled: true },
    proactive: { enabled: false },
    bili: {
      enabled: true,
      night: { enabled: false, windows: [{ start: '00:00', end: '23:59', slots: 4 }], videoTargetPerDay: 0, weeklyMax: 0 },
      triple: { enabled: false, time: '12:00', coin: 1 },
      commentWatch: { enabled: false, intervalMs: 60000 },
    },
    qzone: { enabled: true, watch: false, weeklyMin: 0, dailyLimit: 0 },
    rss: { enabled: true, pollIntervalMs: 120000, autoPoll: false, autoNotify: false },
    capabilities: { ...(app.getConfig().capabilities || {}), listenComment: false },
    memory: { worker: false, model: false },
  };
  const passiveSched = new LiteScheduler({
    paths: app.paths,
    getConfig: () => passiveCfg,
    eventBus: { isStopped: () => false, enqueue: async (ev) => { enqueued.push(ev); return { ok: true }; } },
    outbox: { flush: async () => ({ sent: 0, remaining: 0 }) },
    onebot: app.onebot,
    memoryService: app.memoryService,
    biliTool: async () => { throw new Error('被动模式下不应该主动调用 biliTool'); },
    rssStore: { pollAll: async () => { throw new Error('被动模式下不应该自动轮询 RSS'); } },
    askDream: null,
    logger: app.logger,
  });

  const plan = passiveSched.generateDailyPlan({ force: true });
  assert.equal(plan.disabled, true);
  assert.deepEqual(plan.slots, []);
  await passiveSched.tick(Date.now());
  assert.equal(enqueued.length, 0, '被动模式下 tick 不得入队任何主动任务');

  // 取消每日说说上限：dailyLimit=0 时同一天连发 5 条说说均应成功
  const qzonePosted = [];
  const execQzoneUnlimited = createQzoneTool({
    paths: app.paths,
    getConfig: () => passiveCfg,
    onebot: {
      async call(action, body) {
        if (action === 'send_qzone_msg') {
          qzonePosted.push(body.content);
          return { tid: `qz-unlim-${qzonePosted.length}` };
        }
        return {};
      },
    },
    memoryService: null,
  });
  for (let i = 1; i <= 5; i += 1) {
    const r = await execQzoneUnlimited({ action: 'post', text: `不限条数说说#${i}`, go: true }, { isOwner: true });
    assert.equal(r.ok, true);
  }
  assert.equal(qzonePosted.length, 5);

  // 非主人上下文禁止调用 Qzone/B站 写动作
  await assert.rejects(
    () => execQzoneUnlimited({ action: 'post', text: '越权说说', go: true }, { isOwner: false }),
    /仅在主人明确指令/,
  );
  await assert.rejects(
    () => execQzoneUnlimited({ action: 'react', tid: 't1', type: 'like', go: true }, { isOwner: false }),
    /仅在主人明确指令/,
  );

  const execBiliPassive = createBiliTool({
    paths: app.paths,
    getConfig: () => passiveCfg,
    qqToolExec: null,
    memoryService: null,
    socialStore: app.socialStore,
  });
  await assert.rejects(
    () => execBiliPassive({ action: 'triple', bvid: 'BV1xx411c7mD', go: true }, { isOwner: false }),
    /仅在主人明确指令/,
  );
  await assert.rejects(
    () => execBiliPassive({ action: 'comment_post', bvid: 'BV1xx411c7mD', message: 'hi', go: true }, { isOwner: false }),
    /仅在主人明确指令/,
  );
});

await testCase('14. Cetus 独立记忆文件 + 原版 Schema v7 记忆模块全链路验证', async () => {
  // 切换角色为 cetus，确认生成独立干净的 memory.db（不与 deepseek 混用）
  const prevChar = app.getConfig().characterId;
  app.updateConfig({ characterId: 'cetus', ownerQQ: '1000000001', context: { memoryIndexMaxChars: 700 } });
  const cetusDb = app.memoryService.dbFile;
  assert.ok(cetusDb.includes(`${path.sep}cetus${path.sep}memory${path.sep}memory.db`));
  assert.equal(app.memoryService.stats().topics, 0, 'Cetus 新建记忆库初始话题应为 0');

  // 写入对话消息并切分建话题
  const pastAt = Date.now() - 35 * 60 * 1000;
  app.memoryService.appendMessage({
    conversationKey: 'private:1000000001',
    speakerId: '1000000001',
    speakerName: '主人',
    role: 'user',
    text: '我下周想去杭州看一次无机化学展，记得提醒我带相机',
    at: pastAt,
  });
  app.memoryService.appendSelf({
    conversationKey: 'private:1000000001',
    speakerName: 'Cetus',
    text: '记下了，下周去杭州记得带上相机',
    at: pastAt + 4000,
  });
  const maintRes = await app.memoryService.runMaintenance({ now: Date.now() });
  assert.equal(maintRes.ok, true);
  assert.ok(maintRes.split.topics.length >= 1, '切分维护应成功产出话题');
  const topicId = maintRes.split.topics[0];

  // 写入侧写、事实（normal + secret）、主体记忆页、情景记忆（含原话）
  app.memoryService.saveProfile({ ownerId: '1000000001', persona: '主人平时简洁直接，爱拍风景和研究技术', detail: '偏好7:3短句', source: 'manual' });
  app.memoryService.saveFact({ ownerId: '1000000001', kind: 'like', label: '相机', text: '出门习惯带微单相机', privacy: 'normal', weight: 4 });
  app.memoryService.saveFact({ ownerId: '1000000001', kind: 'secret', label: '门禁', text: '实验室门禁密码9527', privacy: 'secret', weight: 5 });

  const pageSave = await app.registry.execute('memory', {
    action: 'save_page',
    title: '杭州出行计划',
    body: '下周计划去杭州看无机化学展，需要提前检查微单相机电量。',
    sources: [topicId],
    privacy: 'private',
  }, { conversationKey: 'private:1000000001', isOwner: true });
  assert.equal(pageSave.ok, true);

  const sceneSave = await app.registry.execute('memory', {
    action: 'save_scene',
    title: '杭州看展约定',
    kind: 'episode',
    cues: ['杭州', '无机化学', '相机'],
    summary: '主人约定下周去杭州看展并带相机',
    responseHint: '直接问要不要顺便定好提醒',
    privacy: 'normal',
    status: 'active',
    sources: [topicId],
  }, { conversationKey: 'private:1000000001', isOwner: true });
  assert.equal(sceneSave.ok, true);

  // 检验唤醒注入：主人私聊命中侧写 + 事实 + 情景联想 + 分区/主体页 + 回忆提示；群聊严禁泄漏 secret/private
  const ownerWake = app.memoryService.buildLightIndex({
    conversationKey: 'private:1000000001',
    queryText: '你还记得杭州无机化学和门禁吗',
    audience: 'owner',
    maxChars: 900,
  });
  assert.ok(ownerWake.includes('［侧写］'), '主人唤醒应注入侧写');
  assert.ok(ownerWake.includes('实验室门禁密码9527'), '主人私聊应注入 secret 事实');
  assert.ok(ownerWake.includes('杭州看展约定'), '应命中情景记忆召回');
  assert.ok(ownerWake.includes('杭州出行计划'), '应列出主体记忆页标题');
  assert.ok(ownerWake.includes('相关记忆索引'), '回忆关键词应触发话题索引提示');

  const groupWake = app.memoryService.buildLightIndex({
    conversationKey: 'private:1000000001',
    queryText: '杭州无机化学和门禁',
    audience: 'group',
    maxChars: 900,
  });
  assert.equal(groupWake.includes('实验室门禁密码9527'), false, '群聊唤醒绝不可泄漏 secret 事实');
  assert.equal(groupWake.includes('杭州出行计划'), false, '群聊唤醒绝不可泄漏 private 主体页');

  // 检验 memory 工具新动作与非主人权限拦截
  const regRes = await app.registry.execute('memory', { action: 'regions' }, { isOwner: true });
  assert.equal(regRes.regions.length, 5);
  const readPageRes = await app.registry.execute('memory', { action: 'read_page', pageId: pageSave.id }, { isOwner: true });
  assert.equal(readPageRes.found, true);
  assert.ok(readPageRes.text.includes('杭州出行计划'));
  await assert.rejects(
    () => app.registry.execute('memory', { action: 'read_page', pageId: pageSave.id }, { conversationKey: 'group:123', isOwner: false }),
    /无权/,
  );
  const readSceneRes = await app.registry.execute('memory', { action: 'read_scene', sceneId: sceneSave.id }, { isOwner: true });
  assert.equal(readSceneRes.found, true);
  assert.ok(readSceneRes.text.includes('杭州看展约定'));
  const promoteRes = await app.registry.execute('memory', { action: 'promote_topic', topicId }, { isOwner: true });
  assert.equal(promoteRes.ok, true);

  // 检验控制台记忆工作区新 API
  const okLogin = await fetch(`${srv.url}/api/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code: srv.auth.passphrase }),
  });
  const cookie = okLogin.headers.get('set-cookie').split(';')[0];
  for (const apiPath of ['/api/memory/overview', '/api/memory/regions', '/api/memory/pages', '/api/memory/scenes', '/api/memory/fragments']) {
    const r = await fetch(`${srv.url}${apiPath}`, { headers: { cookie } });
    assert.equal(r.status, 200, `${apiPath} 应返回 200`);
    const j = await r.json();
    assert.equal(j.ok, true);
  }

  // 恢复角色配置免影响后续收尾
  app.updateConfig({ characterId: prevChar });
});

await testCase('15. 控制台高权限 CRUD、工具直调、角色切换、快照恢复与会话吊销', async () => {
  const login = async () => {
    const r = await fetch(`${srv.url}/api/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code: srv.auth.passphrase }),
    });
    assert.equal(r.status, 200);
    return r.headers.get('set-cookie').split(';')[0];
  };
  const cookie = await login();
  const cookieOther = await login();
  const postJson = async (p, body = {}, ck = cookie) => {
    const r = await fetch(`${srv.url}${p}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: ck },
      body: JSON.stringify(body),
    });
    return { status: r.status, json: await r.json() };
  };
  const getJson = async (p, ck = cookie) => {
    const r = await fetch(`${srv.url}${p}`, { headers: { cookie: ck } });
    return { status: r.status, json: await r.json() };
  };

  // 1) 服务状态、角色列表/新建切换与工具直调
  const svcRes = await getJson('/api/ops/service');
  assert.equal(svcRes.status, 200);
  assert.equal(typeof svcRes.json.pid, 'number');

  const swRes = await postJson('/api/brain/characters/switch', { characterId: 'nova', selfName: 'Nova', persona: '# Nova\n测试角色' });
  assert.equal(swRes.status, 200);
  assert.equal(swRes.json.characterId, 'nova');
  const charsRes = await getJson('/api/brain/characters');
  assert.ok(charsRes.json.characters.some((c) => c.id === 'nova' && c.active));

  const toolRes = await postJson('/api/brain/tool-exec', { tool: 'memory', args: { action: 'regions' } });
  assert.equal(toolRes.status, 200);
  assert.equal(toolRes.json.result.regions.length, 5);

  // 2) 记忆工作区写 CRUD（话题改标题、主体页、情景、遗忘等级、侧写）
  const past = Date.now() - 40 * 60 * 1000;
  app.memoryService.appendMessage({ conversationKey: 'private:1000000001', speakerId: '1000000001', speakerName: '主人', role: 'user', text: '测试控制台新建记忆与改标题', at: past });
  app.memoryService.appendSelf({ conversationKey: 'private:1000000001', speakerName: 'Nova', text: '好，记下这条测试话题', at: past + 3000 });
  const mMaint = await app.memoryService.runMaintenance({ now: Date.now() });
  const tid = mMaint.split.topics[0];
  assert.ok(tid);

  const renameRes = await postJson('/api/memory/topics/title', { id: tid, title: '人工锁定新标题' });
  assert.equal(renameRes.status, 200);
  assert.equal(renameRes.json.title, '人工锁定新标题');

  const pgRes = await postJson('/api/memory/pages', { ownerId: '1000000001', title: '控制台记忆页', body: '控制台直写正文', privacy: 'private' });
  assert.equal(pgRes.status, 200);
  assert.equal(pgRes.json.ok, true);

  const scRes = await postJson('/api/memory/scenes', { ownerId: '1000000001', title: '控制台情景', cues: '控制台 测试', summary: '控制台写入的情景' });
  assert.equal(scRes.status, 200);
  assert.equal(scRes.json.ok, true);

  const fgRes = await postJson('/api/memory/scenes/forget', { id: scRes.json.id, level: 2 });
  assert.equal(fgRes.status, 200);
  assert.equal(fgRes.json.level, 2);

  const prRes = await postJson('/api/memory/profiles', { ownerId: '1000000001', persona: '控制台手写侧写' });
  assert.equal(prRes.status, 200);
  assert.equal(prRes.json.ok, true);

  // 3) 通讯录增删、表情包列表/删除、文件柜读取与覆盖
  const ctAdd = await postJson('/api/qq/contacts', { uin: '55667788', name: '测试好友', relation: '朋友' });
  assert.equal(ctAdd.status, 200);
  assert.ok(ctAdd.json.contacts.some((c) => c.uin === '55667788'));
  const ctDel = await postJson('/api/qq/contacts/delete', { uin: '55667788' });
  assert.equal(ctDel.json.contacts.some((c) => c.uin === '55667788'), false);

  const stkList = await getJson('/api/qq/stickers');
  assert.ok(stkList.json.stickers.length >= 1);
  const stkId = stkList.json.stickers[0].id;
  const stkDel = await postJson('/api/qq/stickers/delete', { id: stkId });
  assert.equal(stkDel.status, 200);

  const cabSave = await postJson('/api/media/files', { name: 'console-edit.txt', text: 'line1' });
  assert.equal(cabSave.status, 200);
  const cabRead = await getJson('/api/media/files/read?name=console-edit.txt');
  assert.equal(cabRead.json.text, 'line1');
  const cabOverwrite = await postJson('/api/media/files', { name: 'console-edit.txt', text: 'line2', overwrite: true });
  assert.equal(cabOverwrite.json.overwritten, true);
  assert.equal((await getJson('/api/media/files/read?name=console-edit.txt')).json.text, 'line2');

  // 4) 快照创建、高级 JSON 配置保护密钥、快照一键恢复
  const snapRes = await postJson('/api/backups/create', {});
  assert.equal(snapRes.status, 200);
  const snapName = snapRes.json.name;

  const rawSave = await postJson('/api/ops/raw-config', { config: { ownerName: '临时主人名', model: { apiKey: 'sk-***456' } } });
  assert.equal(rawSave.status, 200);
  assert.equal(app.getConfig().ownerName, '临时主人名');
  assert.equal(app.getConfig().model.apiKey, 'sk-test-mock-key-123456', '脱敏占位符绝不能覆盖真实密钥');

  const restoreRes = await postJson('/api/backups/restore', { name: snapName, confirm: snapName });
  assert.equal(restoreRes.status, 200);
  assert.equal(app.getConfig().ownerName, '主人', '快照恢复必须还原原配置');

  // 5) 活跃会话查看与踢出其他会话
  const secRes = await getJson('/api/security');
  assert.ok(secRes.json.sessions.length >= 2);
  const revRes = await postJson('/api/sessions/revoke', { allOthers: true });
  assert.equal(revRes.status, 200);
  assert.ok(revRes.json.removed >= 1);
  const kickedCheck = await getJson('/api/security', cookieOther);
  assert.equal(kickedCheck.status, 401, '被踢出的会话必须立即失效');
});

await testCase('16. Windows 系统进程托管与 Watchdog 契约校验', async () => {
  const { isStellarLiteProcessCmd, computeBackoffMs, shouldStopByFlag } = await import('./keepalive-watchdog.mjs');
  const { getAutostartStatus } = await import('./service-ctl.mjs');

  assert.equal(isStellarLiteProcessCmd('"C:\\Program Files\\nodejs\\node.exe" C:\\Apps\\stellar-lite\\index.js'), true);
  assert.equal(isStellarLiteProcessCmd('node C:/Apps/stellar-lite/scripts/keepalive-watchdog.mjs'), true);
  assert.equal(isStellarLiteProcessCmd('node C:\\Apps\\stellar\\index.js'), false, '绝不误匹配原版 Stellar');
  assert.equal(isStellarLiteProcessCmd('node D:\\SnowLuma\\index.js'), false, '绝不误匹配 SnowLuma');
  assert.equal(isStellarLiteProcessCmd('node C:\\Apps\\stellar-publish\\index.js'), false);

  const now = Date.now();
  assert.equal(computeBackoffMs([now - 5000, now - 2000], { now }), 3000);
  assert.equal(computeBackoffMs([now - 5000, now - 4000, now - 3000, now - 2000, now - 1000], { now }), 30000);

  assert.equal(shouldStopByFlag(String(now - 5000), now), false, '旧时间戳 stop-service.flag 不应阻止新 watchdog');
  assert.equal(shouldStopByFlag(String(now), now), true, '同毫秒 stop-service.flag 应触发停止');
  assert.equal(shouldStopByFlag(String(now + 100), now), true, '新时间戳 stop-service.flag 应触发停止');
  assert.equal(shouldStopByFlag('invalid', now), false, '无效 stop-service.flag 不应触发停止');
  assert.equal(shouldStopByFlag('', now), false, '空 stop-service.flag 不应触发停止');

  const auto = getAutostartStatus();
  assert.equal(typeof auto.installed, 'boolean');
  assert.equal(auto.name, 'StellarLite-Keepalive.vbs');
});

await testCase('17. QQ 通讯录一键同步、白名单开关与失败路径透传', async () => {
  const { normalizeFriend, normalizeFriends, mergeContacts, toggleAllowPrivate } = await import('../tools/qq/contacts.js');

  assert.deepEqual(normalizeFriend({ user_id: 10001, nickname: '小鲸' }), { uin: '10001', name: '小鲸' });
  assert.equal(normalizeFriend({ user_id: 10001, remark: '备注', nickname: '昵称' }).name, '备注', 'remark 优先于 nickname');
  assert.equal(normalizeFriend({ user_id: 'abc', nickname: 'x' }), null, '非法 QQ 号应跳过');

  const nf = normalizeFriends([
    { user_id: 10001, nickname: 'a' },
    { user_id: 10001, nickname: 'b' },
    { user_id: 10002, nickname: '' },
  ]);
  assert.equal(nf.friends.length, 2);
  assert.equal(nf.skipped, 1, '重复 QQ 号应计入 skipped');
  assert.equal(nf.friends.find((x) => x.uin === '10002').name, '10002', '无名字回退 QQ 号');

  const merged = mergeContacts(
    [{ uin: '10001', name: '旧名', relation: '同学', allowPrivate: true }],
    [{ uin: '10001', name: '新名' }, { uin: '10002', name: '新人' }],
    { allowPrivates: ['10002'] },
  );
  assert.equal(merged.added, 1);
  assert.equal(merged.updated, 1);
  assert.equal(merged.contacts.find((c) => c.uin === '10001').relation, '同学', '同步不得覆盖手填关系');
  assert.equal(merged.contacts.find((c) => c.uin === '10001').allowPrivate, true, '同步不得丢失既有白名单标记');
  assert.equal(merged.contacts.find((c) => c.uin === '10002').allowPrivate, true);

  assert.deepEqual(toggleAllowPrivate(['1'], '2', true), ['1', '2']);
  assert.deepEqual(toggleAllowPrivate(['1', '2'], '2', false), ['1']);
  assert.deepEqual(toggleAllowPrivate(['1'], '1', true), ['1'], '重复开启应幂等');
  assert.deepEqual(toggleAllowPrivate(['1', '1'], '1', false), [], '关闭时顺带去重');

  // 路由级：登录 -> 同步成功 -> 白名单开关 -> 主人锁定 -> OneBot 失败透传
  const login = await fetch(`${srv.url}/api/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code: srv.auth.passphrase }),
  });
  assert.equal(login.status, 200);
  const cookie = login.headers.get('set-cookie').split(';')[0];

  const realGetFriendList = app.onebot.getFriendList;
  const realAllow = [...(app.getConfig().qq?.allowPrivates || [])];
  app.onebot.getFriendList = async () => ([
    { user_id: 10001, nickname: '小鲸' },
    { user_id: 10002, remark: '阿鲸', nickname: '鲸' },
    { user_id: 10002, nickname: '重复' },
    { user_id: 'bad', nickname: '无效' },
  ]);
  const post = (p, body) => fetch(`${srv.url}${p}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie },
    body: JSON.stringify(body || {}),
  });
  try {
    const syncRes = await post('/api/qq/contacts/sync');
    assert.equal(syncRes.status, 200);
    const sj = await syncRes.json();
    assert.equal(sj.ok, true);
    assert.equal(sj.added, 2);
    assert.equal(sj.skipped, 2, '重复 QQ 号与非法 QQ 号都应计入 skipped');
    assert.equal(sj.total, 2);
    const contactsFile = JSON.parse(fs.readFileSync(path.join(app.paths.stateDir, 'contacts.json'), 'utf8'));
    assert.equal(contactsFile.contacts.length, 2, '同步结果应落盘 contacts.json');

    const sum = await (await fetch(`${srv.url}/api/qq/summary`, { headers: { cookie } })).json();
    assert.equal(Array.isArray(sum.contacts), true);
    assert.equal(Array.isArray(sum.whitelist.allowPrivates), true);
    assert.equal(sum.whitelist.ownerQQ, app.getConfig().ownerQQ);

    const wlOn = await post('/api/qq/contacts/whitelist', { uin: '10001', enabled: true });
    assert.equal(wlOn.status, 200);
    const onJson = await wlOn.json();
    assert.equal(onJson.enabled, true);
    assert.equal(onJson.whitelist.allowPrivates.includes('10001'), true, '开启后应写入 qq.allowPrivates');
    const persisted = JSON.parse(fs.readFileSync(path.join(app.paths.stateDir, 'contacts.json'), 'utf8'));
    assert.equal(persisted.contacts.find((c) => c.uin === '10001').allowPrivate, true);

    const wlOff = await post('/api/qq/contacts/whitelist', { uin: '10001', enabled: false });
    assert.equal(wlOff.status, 200);
    const offJson = await wlOff.json();
    assert.equal(offJson.whitelist.allowPrivates.includes('10001'), false, '关闭后应移出白名单');

    const ownerRes = await post('/api/qq/contacts/whitelist', { uin: app.getConfig().ownerQQ, enabled: true });
    assert.equal(ownerRes.status, 400);
    const ownerJson = await ownerRes.json();
    assert.equal(ownerJson.ok, false);
    assert.equal(ownerJson.code, 'whitelist.owner_locked');
    assert.ok(ownerJson.hint, '失败路径必须给出下一步 hint');

    app.onebot.getFriendList = async () => { throw new Error('OneBot(get_friend_list) 失败: 未登录'); };
    const failRes = await post('/api/qq/contacts/sync');
    assert.equal(failRes.status, 502);
    const fj = await failRes.json();
    assert.equal(fj.ok, false);
    assert.equal(fj.code, 'onebot.friend_list_failed');
    assert.ok(String(fj.message).includes('未登录'));
    assert.ok(fj.hint, '同步失败必须给出 hint');

    assert.equal(app.getConfig().qq.allowPrivates.includes('10001'), false);
  } finally {
    app.onebot.getFriendList = realGetFriendList;
    app.updateConfig({ qq: { allowPrivates: realAllow } });
  }
});

await testCase('18. 聊天限制：AI 账号互呛止损、主人豁免、小时/日上限与入队计数', async () => {
  const base = new Date(2026, 11, 5, 23, 0, 0).getTime();
  const g = normalizeChatGuard({ maxRepliesPerHour: 0, maxRepliesPerDay: -3, botPeers: [1000000003, ' 1000000002 ', ''], botMaxRepliesPerHour: 999 });
  assert.equal(g.maxRepliesPerHour, 1);
  assert.equal(g.maxRepliesPerDay, 1);
  assert.equal(g.botMaxRepliesPerHour, 100);
  assert.deepEqual(g.botPeers, ['1000000003', '1000000002']);

  const guardCfg = { botPeers: ['1000000003'], botMaxRepliesPerHour: 3, botMinGapMs: 120000 };
  assert.equal(evaluateChatGuard({ key: 'private:1000000003', times: [], now: base, guard: guardCfg }).allowed, true);
  const gap = evaluateChatGuard({ key: 'private:1000000003', times: [base - 5000], now: base, guard: guardCfg });
  assert.equal(gap.allowed, false);
  assert.equal(gap.code, 'chat_guard.bot_min_gap');
  assert.ok(gap.error && gap.hint, '失败路径必须同时给 error 和 hint');
  const hour = evaluateChatGuard({
    key: 'private:1000000003',
    times: [base - 50 * 60000, base - 40 * 60000, base - 30 * 60000],
    now: base,
    guard: { botPeers: ['1000000003'], botMaxRepliesPerHour: 3, botMinGapMs: 0 },
  });
  assert.equal(hour.allowed, false);
  assert.equal(hour.code, 'chat_guard.bot_hour_limit');
  assert.equal(evaluateChatGuard({ key: 'private:1000000001', times: [base - 1000, base - 2000, base - 3000, base - 4000], now: base, exempt: true, guard: guardCfg }).allowed, true);

  const dayGuard = { maxRepliesPerHour: 100, maxRepliesPerDay: 8 };
  const day = evaluateChatGuard({
    key: 'group:2000000001',
    uin: '1000000004',
    times: [0, 1, 2, 3, 4, 5, 6, 7].map((i) => base - i * 2.5 * 3600000),
    now: base,
    guard: dayGuard,
  });
  assert.equal(day.allowed, false);
  assert.equal(day.code, 'chat_guard.day_limit');

  let cfg = { qq: { chatGuard: { botPeers: ['1000000003'], botMaxRepliesPerHour: 2, botMinGapMs: 0 } } };
  const cg = new ChatGuard(() => cfg);
  assert.equal(cg.allow({ key: 'private:1000000003', userId: '1000000003', now: base }).allowed, true);
  cg.note('private:1000000003', base - 60000);
  cg.note('private:1000000003', base - 30000);
  const blocked = cg.allow({ key: 'private:1000000003', userId: '1000000003', now: base });
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.code, 'chat_guard.bot_hour_limit');
  assert.equal(cg.allow({ key: 'private:1000000001', userId: '1000000001', isOwner: true, now: base }).allowed, true);
  assert.equal(cg.status('private:1000000003').hourCount, 2);
});

await srv.close();
mockLlmServer.close();
app.stop();
fs.rmSync(tmpRoot, { recursive: true, force: true });

const failed = results.filter((r) => !r.ok);
console.log(`\nSummary: ${results.length - failed.length}/${results.length} passed`);
if (failed.length) process.exit(1);
