// 网页全文阅读器离线回归：不依赖外网夹具；真实公网只读实测在施工验收时另跑。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import {
  decodeContent, decodeBody, decodeEntities, extractHtml, normalizePlainText, buildOutline,
} from '../tools/web/extract.js';
import { fetchAndExtractPage } from '../tools/web/reader.js';
import {
  parseRobotsTxt, robotsDecision, normalizeCrawlUrl, sameOrigin, isStaticAssetUrl, crawlSite,
} from '../tools/web/crawl.js';
import { WebDocStore, isValidDocId } from '../tools/web/store.js';
import { createWebTool } from '../tools/web/index.js';
import { safeFetchResource } from '../core/security/safe-fetch.js';

function makeResp(body, { status = 200, url = 'https://example.test/page', headers = {}, contentType = 'text/html; charset=utf-8' } = {}) {
  const buffer = Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf8');
  return { ok: status >= 200 && status < 300, url, statusCode: status, headers: { 'content-type': contentType, ...headers }, buffer };
}

export async function runWebReaderTests({ testCase }) {
  await testCase('web-reader: gzip/br/deflate 解压、gzip 嗅探与解压炸弹上限', async () => {
    const text = '压缩文本内容 '.repeat(30);
    const raw = Buffer.from(text, 'utf8');
    assert.equal(decodeContent(zlib.gzipSync(raw), { contentEncoding: 'gzip' }).toString('utf8'), text);
    assert.equal(decodeContent(zlib.gzipSync(raw), { contentEncoding: 'x-gzip' }).toString('utf8'), text);
    assert.equal(decodeContent(zlib.brotliCompressSync(raw), { contentEncoding: 'br' }).toString('utf8'), text);
    assert.equal(decodeContent(zlib.deflateSync(raw), { contentEncoding: 'deflate' }).toString('utf8'), text);
    assert.equal(decodeContent(zlib.deflateRawSync(raw), { contentEncoding: 'deflate' }).toString('utf8'), text);
    assert.equal(decodeContent(zlib.gzipSync(raw), {}).toString('utf8'), text);
    assert.throws(
      () => decodeContent(zlib.gzipSync(Buffer.alloc(6000, 65)), { contentEncoding: 'gzip', maxDecodedBytes: 200 }),
      (err) => err && err.code === 'too_large',
    );
    assert.throws(() => decodeContent(raw, { contentEncoding: 'zstd-test' }), (err) => err && err.code === 'unsupported_encoding');
    assert.throws(() => decodeContent(Buffer.from('not-gzip'), { contentEncoding: 'gzip' }), (err) => err && err.code === 'decode_error');
  });

  await testCase('web-reader: 字符集识别（GBK/BOM/meta/UTF-16/回退与替换字符警告）', async () => {
    const gbk = Buffer.from('d6d0cec4b2e2cad4', 'hex');
    const fromHeader = decodeBody(gbk, 'text/html; charset=gbk');
    assert.equal(fromHeader.text, '中文测试');
    assert.equal(fromHeader.charset, 'gb18030');
    const fromMeta = decodeBody(Buffer.concat([Buffer.from('<html><head><meta charset="gb2312"></head><body>'), gbk, Buffer.from('</body></html>')]), 'text/html');
    assert.equal(fromMeta.charset, 'gb18030');
    assert.ok(fromMeta.text.includes('中文测试'));
    const fromHttpEquiv = decodeBody(Buffer.concat([Buffer.from('<meta http-equiv="Content-Type" content="text/html; charset=gbk">'), gbk]), 'text/html');
    assert.equal(fromHttpEquiv.charset, 'gb18030');
    const bom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('你好 BOM', 'utf8')]);
    assert.equal(decodeBody(bom, 'text/plain').text, '你好 BOM');
    const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('UTF16 文本', 'utf16le')]);
    assert.equal(decodeBody(utf16, 'text/plain').text, 'UTF16 文本');
    assert.equal(decodeBody(Buffer.from('无声明 UTF-8 内容', 'utf8'), '').charset, 'utf-8');
    const fallback = decodeBody(gbk, '');
    assert.equal(fallback.charset, 'gb18030');
    assert.equal(fallback.text, '中文测试');
    assert.ok(fallback.warnings.some((w) => w.includes('推断')));
    const bad = decodeBody(Buffer.from([0x61, 0xff, 0x62]), 'text/plain; charset=utf-8');
    assert.equal(bad.charset, 'utf-8');
    assert.ok(bad.text.includes('\ufffd'));
    assert.ok(bad.warnings.some((w) => w.includes('替换字符')));
  });

  await testCase('web-reader: 实体解码、main/full 正文抽取、结构、大纲与链接', async () => {
    assert.equal(decodeEntities('A &amp; B &lt;tag&gt; &#20013;&#25991; &#x1F600; &nbsp; &unknown;'), 'A & B <tag> 中文 😀 \u00a0 &unknown;');
    const html = '<!doctype html><html lang="zh-CN"><head><title>站点标题</title><meta property="og:title" content="文章标题"><meta name="author" content="作者A"><meta property="article:published_time" content="2026-01-01"><meta property="og:site_name" content="站点"></head><body>'
      + '<nav>首页 菜单</nav><header>顶部横幅</header>'
      + '<article><header><h1>文章标题</h1></header><p>第一段 <b>加粗</b> 文字 &amp; 更多内容。</p><h2>第二节</h2><ul><li>项目一</li><li>项目二</li></ul><table><tr><td>甲</td><td>乙</td></tr></table><pre>const a = 1;\n  return a;</pre><p><a href="/next?x=1#frag">下一页</a> <a href="javascript:void(0)">坏链</a> <a href="https://other.test/a">站外</a> <a href="/next?x=1">重复</a></p><footer>作者附言</footer></article>'
      + '<aside>侧栏广告</aside><footer>版权页脚</footer><script>alert(1)</script></body></html>';
    const main = extractHtml(html, { baseUrl: 'https://example.com/post', mode: 'main' });
    assert.equal(main.title, '文章标题');
    assert.equal(main.byline, '作者A');
    assert.equal(main.siteName, '站点');
    assert.equal(main.publishedAt, '2026-01-01');
    assert.equal(main.lang, 'zh-CN');
    assert.equal(main.extraction, 'article');
    assert.ok(main.text.includes('# 文章标题'));
    assert.ok(main.text.includes('第一段 加粗 文字 & 更多内容。'));
    assert.ok(main.text.includes('## 第二节'));
    assert.ok(main.text.includes('- 项目一'));
    assert.ok(main.text.includes('| 甲 | 乙 |'));
    assert.ok(main.text.includes('const a = 1;\n  return a;'));
    assert.ok(main.text.includes('作者附言'));
    assert.ok(!main.text.includes('首页 菜单'));
    assert.ok(!main.text.includes('顶部横幅'));
    assert.ok(!main.text.includes('侧栏广告'));
    assert.ok(!main.text.includes('版权页脚'));
    assert.ok(!main.text.includes('alert(1)'));
    assert.ok(main.outline.some((o) => o.level === 1 && o.title === '文章标题'));
    const sec = main.outline.find((o) => o.title === '第二节');
    assert.ok(sec && main.text.slice(sec.offset, sec.offset + sec.title.length + 4).includes('## 第二节'));
    assert.ok(main.links.some((l) => l.url === 'https://example.com/next?x=1' && l.text === '下一页'));
    assert.ok(main.links.some((l) => l.url === 'https://other.test/a'));
    assert.equal(main.links.filter((l) => l.url === 'https://example.com/next?x=1').length, 1);
    assert.ok(!main.links.some((l) => /javascript:/i.test(l.url)));
    const full = extractHtml(html, { baseUrl: 'https://example.com/post', mode: 'full' });
    assert.equal(full.extraction, 'full');
    assert.ok(full.text.includes('首页 菜单'));
    assert.ok(full.text.includes('顶部横幅'));
    assert.ok(full.text.includes('侧栏广告'));
    assert.ok(full.text.includes('版权页脚'));
    assert.ok(!full.text.includes('alert(1)'));
    const fallback = extractHtml('<html><head><title>普通页</title></head><body><nav>导航词</nav><p>正文第一段内容</p><footer>页脚词</footer></body></html>', { baseUrl: 'https://x.test/' });
    assert.equal(fallback.extraction, 'body');
    assert.ok(fallback.text.includes('正文第一段内容'));
    assert.ok(!fallback.text.includes('导航词'));
    assert.ok(!fallback.text.includes('页脚词'));
    assert.ok(fallback.warnings.some((w) => w.includes('未识别到独立正文区')));
    assert.equal(normalizePlainText('  a  \r\n\r\n\r\n b  '), 'a\n\n b');
    assert.deepEqual(buildOutline('# A\n\n## B').map((o) => [o.level, o.title, o.offset]), [[1, 'A', 0], [2, 'B', 5]]);
  });

  await testCase('web-reader: 页面读取成功路径（解压、缺失 Content-Type、纯文本与 JSON）', async () => {
    const html = '<!doctype html><html><head><title>成功页面</title></head><body><main><h1>成功页面</h1><p>这是可以正常抽取的正文内容，长度足够，不会触发空页保护。</p></main></body></html>';
    const gz = makeResp(zlib.gzipSync(Buffer.from(html, 'utf8')), { headers: { 'content-encoding': 'gzip' } });
    const r = await fetchAndExtractPage({ url: 'https://example.test/a', fetchResource: async () => gz });
    assert.equal(r.ok, true);
    assert.equal(r.title, '成功页面');
    assert.equal(r.encoding, 'gzip');
    assert.equal(r.charset, 'utf-8');
    assert.equal(r.source, 'html');
    assert.ok(r.text.includes('这是可以正常抽取的正文内容'));
    const sniffed = await fetchAndExtractPage({ url: 'https://example.test/b', fetchResource: async () => makeResp(html, { contentType: 'application/octet-stream' }) });
    assert.equal(sniffed.ok, true);
    assert.equal(sniffed.contentType, 'text/html');
    assert.equal(sniffed.source, 'html');
    const txt = await fetchAndExtractPage({ url: 'https://example.test/c.txt', fetchResource: async () => makeResp('第一行标题\n第二行内容\n', { contentType: 'text/plain; charset=utf-8' }) });
    assert.equal(txt.ok, true);
    assert.equal(txt.source, 'text');
    assert.equal(txt.title, '第一行标题');
    assert.ok(txt.text.includes('第二行内容'));
    const json = await fetchAndExtractPage({ url: 'https://example.test/d.json', fetchResource: async () => makeResp('{"a":1,"b":"中文"}', { contentType: 'application/json' }) });
    assert.equal(json.ok, true);
    assert.equal(json.source, 'text');
    assert.ok(json.text.includes('"中文"'));
  });

  await testCase('web-reader: 失败分类（限流/登录/拒绝/不存在/服务端/验证码/JS 壳/二进制/空内容）', async () => {
    const run = (resp) => fetchAndExtractPage({ url: 'https://example.test/page', fetchResource: async () => resp });
    const r429 = await run(makeResp('busy', { status: 429, headers: { 'retry-after': '30' }, contentType: 'text/plain' }));
    assert.equal(r429.ok, false); assert.equal(r429.code, 'rate_limited'); assert.ok(r429.error.includes('30'));
    assert.equal((await run(makeResp('login', { status: 401 }))).code, 'login_required');
    assert.equal((await run(makeResp('no', { status: 403 }))).code, 'blocked');
    assert.equal((await run(makeResp('gone', { status: 404 }))).code, 'not_found');
    assert.equal((await run(makeResp('err', { status: 503 }))).code, 'http_error');
    const challenge = await run(makeResp('<!doctype html><html><head><title>Just a moment...</title></head><body><div id="cf-chl-widget">Checking your browser before accessing</div></body></html>'));
    assert.equal(challenge.ok, false); assert.equal(challenge.code, 'blocked');
    const loginHtml = await fetchAndExtractPage({ url: 'https://example.test/login', fetchResource: async () => makeResp('<html><body><form><input type="password"><p>请先登录后查看</p></form></body></html>') });
    assert.equal(loginHtml.code, 'login_required');
    const shell = await run(makeResp('<!doctype html><html><head><title>App</title><script src="/a.js"></script><script>window.x=1</script></head><body><div id="app"></div></body></html>'));
    assert.equal(shell.ok, false); assert.equal(shell.code, 'js_required');
    const png = await run(makeResp(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]), { contentType: 'image/png' }));
    assert.equal(png.ok, false); assert.equal(png.code, 'unsupported_content');
    const pdf = await run(makeResp('%PDF-1.7\n1 0 obj', { contentType: 'application/pdf' }));
    assert.equal(pdf.code, 'unsupported_content');
    assert.ok(pdf.hint.includes('pdf_read'));
    const pdfSniff = await run(makeResp('%PDF-1.7\n1 0 obj', { contentType: 'application/octet-stream' }));
    assert.equal(pdfSniff.code, 'unsupported_content');
    const empty = await run(makeResp('<!doctype html><html><body></body></html>'));
    assert.equal(empty.code, 'empty_content');
    const emptyText = await run(makeResp('   \n  ', { contentType: 'text/plain' }));
    assert.equal(emptyText.code, 'empty_content');
    const thrown = async (msg, code) => fetchAndExtractPage({ url: 'https://example.test/page', fetchResource: async () => { const err = new Error(msg); if (code) err.code = code; throw err; } });
    assert.equal((await thrown('禁止访问内网/本机地址')).code, 'forbidden_url');
    assert.equal((await thrown('请求超时：example.test')).code, 'timeout');
    assert.equal((await thrown('内容超过大小限制（100 字节）')).code, 'too_large');
    assert.equal((await thrown('socket hang up')).code, 'network_error');
    assert.equal((await thrown('重定向次数过多，已停止')).code, 'too_many_redirects');
  });

  await testCase('web-reader: SSRF 校验真实拒绝内网/回环/非 http(s)', async () => {
    for (const url of ['http://127.0.0.1/', 'http://[::1]/', 'http://169.254.169.254/latest/meta-data', 'http://10.0.0.1/']) {
      const r = await fetchAndExtractPage({ url });
      assert.equal(r.ok, false, url);
      assert.equal(r.code, 'forbidden_url', url);
    }
    const bad = await fetchAndExtractPage({ url: 'file:///C:/Windows/win.ini' });
    assert.equal(bad.ok, false);
    assert.equal(bad.code, 'invalid_url');
    await assert.rejects(() => safeFetchResource('http://127.0.0.1/'), /禁止访问内网|本机地址/);
    await assert.rejects(() => safeFetchResource('http://localhost/'), /禁止访问内网|本机地址/);
  });

  await testCase('web-reader: WebDocStore 内存/磁盘、TTL、LRU 与路径安全', async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'stellar-web-store-'));
    try {
      let t = 100000;
      const dir = path.join(base, 'state', 'web-docs');
      const store = new WebDocStore({ dir, ttlMs: 1000, maxDocs: 2, now: () => t });
      const a = store.save({ kind: 'page', text: 'alpha', url: 'https://x.test/a' });
      assert.ok(isValidDocId(a.id));
      assert.equal(a.expiresAt, t + 1000);
      assert.ok(fs.existsSync(path.join(dir, a.id + '.json')));
      const b = store.save({ text: 'beta' });
      const c = store.save({ text: 'gamma' });
      assert.equal(store.size, 2);
      assert.equal(store.get(a.id), null);
      assert.ok(!fs.existsSync(path.join(dir, a.id + '.json')));
      assert.equal(store.get(b.id).text, 'beta');
      assert.equal(store.get('wd_../escape'), null);
      assert.equal(store.get('..\\' + path.basename(dir)), null);
      assert.ok(!isValidDocId('../bad'));
      t += 500;
      const store2 = new WebDocStore({ dir, ttlMs: 1000, maxDocs: 2, now: () => t });
      assert.equal(store2.get(b.id).text, 'beta');
      assert.equal(store2.get(c.id).text, 'gamma');
      t += 600;
      assert.equal(store2.get(b.id), null);
      assert.ok(!fs.existsSync(path.join(dir, b.id + '.json')));
      store2.remove(c.id);
      assert.equal(store2.get(c.id), null);
    } finally { fs.rmSync(base, { recursive: true, force: true }); }
  });

  await testCase('web-reader: createWebTool fetch 分页/续读/不重抓/旧字段/代理对边界', async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'stellar-web-index-'));
    try {
      const text = 'a'.repeat(11999) + '😀' + 'b'.repeat(1000);
      let calls = 0;
      const pageFetcher = async () => {
        calls += 1;
        return { ok: true, url: 'https://x.test/final', finalUrl: 'https://x.test/final', statusCode: 200, contentType: 'text/html', charset: 'utf-8', encoding: 'identity', title: '长文', source: 'html', mode: 'main', text, links: [{ url: 'https://x.test/next', text: 'next' }], outline: [], warnings: [] };
      };
      const web = createWebTool({ paths: { stateDir: path.join(base, 'state') }, pageFetcher });
      const p1 = await web({ action: 'fetch', url: 'https://x.test/start' });
      assert.equal(p1.ok, true);
      assert.equal(p1.action, 'fetch');
      assert.equal(p1.url, 'https://x.test/final');
      assert.equal(p1.requestedUrl, 'https://x.test/start');
      assert.equal(p1.statusCode, 200);
      assert.equal(p1.totalChars, text.length);
      assert.equal(p1.offset, 0);
      assert.equal(p1.truncated, true);
      assert.equal(p1.nextOffset, 11999, '分页不能把 emoji 的代理对劈开');
      assert.equal(p1.text, 'a'.repeat(11999));
      assert.equal(p1.remainingChars, text.length - 11999);
      assert.ok(/^wd_[a-f0-9]{16}$/.test(p1.docId));
      assert.ok(fs.existsSync(path.join(base, 'state', 'web-docs', p1.docId + '.json')));
      assert.ok(Array.isArray(p1.links) && p1.links.length === 1);
      assert.equal(calls, 1);
      const p2 = await web({ action: 'read', docId: p1.docId, offset: p1.nextOffset });
      assert.equal(p2.ok, true);
      assert.equal(p2.action, 'read');
      assert.equal(p2.offset, 11999);
      assert.equal(p2.nextOffset, null);
      assert.equal(p2.truncated, false);
      assert.equal(p2.text, '😀' + 'b'.repeat(1000));
      assert.equal(p1.text + p2.text, text);
      assert.equal(p2.title, '长文');
      assert.equal(calls, 1, 'read 不应重新请求站点');
      const short = 'x'.repeat(700);
      let shortCalls = 0;
      const web2 = createWebTool({ store: new WebDocStore({ dir: '' }), pageFetcher: async () => { shortCalls += 1; return { ok: true, url: 'https://x.test/s', finalUrl: 'https://x.test/s', statusCode: 200, title: '短', source: 'text', text: short, links: [], outline: [], warnings: [] }; } });
      const s1 = await web2({ action: 'fetch', url: 'https://x.test/s', maxChars: 10 });
      assert.equal(s1.text.length, 500, 'maxChars 低于 500 应夹到 500');
      assert.equal(s1.nextOffset, 500);
      const s2 = await web2({ action: 'read', docId: s1.docId, offset: 500, maxChars: 999999 });
      assert.equal(s2.text, 'x'.repeat(200));
      assert.equal(s2.truncated, false);
      assert.equal(shortCalls, 1);
      const missing = await web2({ action: 'read', docId: 'wd_0000000000000000' });
      assert.equal(missing.ok, false);
      assert.equal(missing.code, 'doc_not_found');
      await assert.rejects(() => web2({ action: 'fetch' }), /web fetch 需要 url/);
      await assert.rejects(() => web2({ action: 'read' }), /web read 需要 docId/);
      const noPage = createWebTool({ store: new WebDocStore({ dir: '' }), pageFetcher: async () => ({ ok: false, code: 'js_required', error: '需要 JS 渲染', hint: '人工打开' }) });
      const failed = await noPage({ action: 'fetch', url: 'https://x.test/app' });
      assert.equal(failed.ok, false);
      assert.equal(failed.action, 'fetch');
      assert.equal(failed.code, 'js_required');
      assert.ok(failed.hint.includes('人工'));
    } finally { fs.rmSync(base, { recursive: true, force: true }); }
  });

  await testCase('web-reader: robots.txt 解析/UA 分组/最长匹配/Allow 平手/通配与 Crawl-delay', async () => {
    const robots = parseRobotsTxt([
      '# robots fixture',
      'User-agent: *',
      'Disallow: /',
      '',
      'User-agent: Stellar-Lite',
      'Disallow: /private',
      'Allow: /private/ok',
      'Disallow: /*.pdf$',
      'Disallow: /search?*q=',
      'Crawl-delay: 2',
      '',
      'User-agent: OtherBot',
      'Disallow: /nope',
    ].join('\n'));
    assert.equal(robots.groups.length, 3);
    assert.equal(robotsDecision(robots, '/anything').allowed, true, 'Stellar-Lite 专属组优先于 *');
    assert.equal(robotsDecision(robots, '/private/x').allowed, false);
    assert.equal(robotsDecision(robots, '/private/ok/1').allowed, true, '更长 Allow 覆盖 Disallow');
    assert.equal(robotsDecision(robots, '/file.pdf').allowed, false);
    assert.equal(robotsDecision(robots, '/file.pdf?x=1').allowed, true, '$ 必须锚定结尾');
    assert.equal(robotsDecision(robots, '/search?q=abc').allowed, false);
    assert.equal(robotsDecision(robots, '/search').allowed, true);
    assert.equal(robotsDecision(robots, '/private/x').crawlDelayMs, 2000);
    assert.equal(robotsDecision(robots, '/nope', 'OtherBot').allowed, false);
    assert.equal(robotsDecision(robots, '/private/x', 'OtherBot').allowed, true, '专属 OtherBot 组只含 /nope 禁用，不应套用 Stellar-Lite 组');
    assert.equal(robotsDecision(robots, '/private/x', 'Stellar-Lite/1.0').allowed, false);
    assert.equal(robotsDecision(parseRobotsTxt('User-agent: *\nDisallow: /a\nAllow: /a'), '/a').allowed, true, '同长 Allow 优先');
    assert.equal(robotsDecision({ groups: [] }, '/x').allowed, true);
    assert.equal(robotsDecision(parseRobotsTxt('User-agent: Stellar-Lite/2\nDisallow: /x'), '/y').allowed, true);
  });

  await testCase('web-reader: URL 规范化去跟踪参数/hash、同源、静态资源判断', async () => {
    assert.equal(normalizeCrawlUrl('https://Example.com:443/a?utm_source=x&b=2&a=1#frag'), 'https://example.com/a?a=1&b=2');
    assert.equal(normalizeCrawlUrl('/rel?fbclid=1&x=1#h', 'https://site.test/dir/page'), 'https://site.test/rel?x=1');
    assert.equal(normalizeCrawlUrl('javascript:alert(1)', 'https://site.test/'), '');
    assert.equal(normalizeCrawlUrl('https://site.test/a', ''), 'https://site.test/a');
    assert.equal(sameOrigin('https://a.test/x', 'https://a.test:443/y'), true);
    assert.equal(sameOrigin('https://a.test/x', 'http://a.test/y'), false);
    assert.equal(sameOrigin('https://a.test/x', 'https://b.a.test/y'), false);
    assert.equal(isStaticAssetUrl('https://a.test/pic.JPG?x=1'), true);
    assert.equal(isStaticAssetUrl('https://a.test/app.js'), true);
    assert.equal(isStaticAssetUrl('https://a.test/page.html'), false);
    assert.equal(isStaticAssetUrl('https://a.test/article/123'), false);
  });

  await testCase('web-reader: crawlSite 假站图（同源 BFS、深度/页数、去重、robots Allow、限速、合并顺序）', async () => {
    const origin = 'https://site.test';
    const robotsText = 'User-agent: *\nCrawl-delay: 0.05\nDisallow: /private\nAllow: /private/public\n';
    const requested = [];
    const fetchPage = async (url) => {
      requested.push(url);
      const map = {
        [origin + '/']: { title: '首页', text: '首页正文', links: ['/a#one', '/a?utm_source=x', '/b', '/private/public', '/img.png', 'https://evil.test/x'] },
        [origin + '/a']: { title: '甲页', text: '甲页正文', links: ['/a/child', '/b', '/shared'] },
        [origin + '/b']: { title: '乙页', text: '乙页正文', links: ['/b/child', '/shared'] },
        [origin + '/private/public']: { title: '公开页', text: '公开页正文', links: ['/private/public/child'] },
        [origin + '/a/child']: { title: '甲子页', text: '甲子页正文', links: [] },
        [origin + '/shared']: { title: '共享页', text: '共享页正文', links: [] },
      };
      const hit = map[url];
      assert.ok(hit, '不应请求未入队/被过滤的 URL: ' + url);
      return { ok: true, url, finalUrl: url, statusCode: 200, title: hit.title, text: hit.text, links: hit.links };
    };
    const fetchRobots = async (url) => {
      assert.equal(url, origin + '/robots.txt');
      return makeResp(robotsText, { url, contentType: 'text/plain; charset=utf-8' });
    };
    const sleeps = [];
    let clock = 1000;
    const sleep = async (ms) => { sleeps.push(ms); clock += ms; };
    const result = await crawlSite({ startUrl: origin + '/', maxPages: 5, maxDepth: 2, delayMs: 10, maxTotalMs: 90000, fetchPage, fetchRobots, sleep, now: () => clock });
    const expected = [origin + '/', origin + '/a', origin + '/b', origin + '/private/public', origin + '/a/child'];
    assert.deepEqual(requested, expected);
    assert.equal(result.ok, true);
    assert.equal(result.attempted, 5);
    assert.equal(result.succeeded, 5);
    assert.equal(result.failed, 0);
    assert.equal(result.stoppedReason, 'max_pages');
    assert.equal(result.limitReached, true);
    assert.deepEqual(result.pages.map((p) => p.url), expected);
    assert.ok(result.pages.every((p) => p.ok === true && p.statusCode === 200));
    assert.deepEqual(sleeps, [50, 50, 50, 50], 'Crawl-delay=0.05s 应覆盖较小的 delayMs；页间才 sleep');
    assert.ok(result.text.includes('===== [1] ' + origin + '/ — 首页 ====='));
    assert.ok(result.text.includes('===== [5] ' + origin + '/a/child — 甲子页 ====='));
    assert.ok(result.text.indexOf('甲页正文') < result.text.indexOf('乙页正文'));
    assert.ok(result.text.indexOf('乙页正文') < result.text.indexOf('公开页正文'));
    assert.ok(result.text.indexOf('公开页正文') < result.text.indexOf('甲子页正文'));
    assert.ok(!result.text.includes('私有页正文'));

    const shallowReq = [];
    const shallow = await crawlSite({
      startUrl: origin + '/', maxPages: 20, maxDepth: 0, delayMs: 1000, maxTotalMs: 90000,
      fetchPage: async (url) => {
        shallowReq.push(url);
        const map = { [origin + '/']: { title: '首页', text: '首页正文', links: ['/a', '/b'] }, [origin + '/a']: { title: '甲页', text: '甲页正文', links: [] } };
        return { ok: true, url, finalUrl: url, statusCode: 200, title: map[url].title, text: map[url].text, links: map[url].links };
      },
      fetchRobots: async (url) => makeResp('User-agent: *\nAllow: /\n', { url, contentType: 'text/plain' }),
      sleep: async () => {},
      now: () => 1000,
    });
    assert.deepEqual(shallowReq, [origin + '/'], 'maxDepth=0 只抓起始页');
    assert.equal(shallow.ok, true);
    assert.equal(shallow.stoppedReason, 'queue_exhausted');
    assert.equal(shallow.limitReached, false);
  });

  await testCase('web-reader: crawlSite 失败页记录/robots 禁止不发请求/全失败/robots 不可用与 404/403', async () => {
    const origin = 'https://fail.test';
    const fetched = [];
    const fetchPage = async (url) => {
      fetched.push(url);
      if (url === origin + '/') return { ok: true, url, finalUrl: url, statusCode: 200, title: '起点', text: '起点正文内容', links: ['/private/secret', '/missing', '/broken', '/ok'] };
      if (url === origin + '/missing') return { ok: false, url, finalUrl: url, statusCode: 404, code: 'not_found', error: '页面不存在（HTTP 404）' };
      if (url === origin + '/broken') throw new Error('socket hang up');
      if (url === origin + '/ok') return { ok: true, url, finalUrl: url, statusCode: 200, title: '成功页', text: '成功页正文内容', links: [] };
      throw new Error('不应请求：' + url);
    };
    const fetchRobots = async (url) => makeResp('User-agent: *\nDisallow: /private\n', { url, contentType: 'text/plain' });
    const sleeps = [];
    const result = await crawlSite({ startUrl: origin + '/', maxPages: 20, maxDepth: 2, delayMs: 30, maxTotalMs: 90000, fetchPage, fetchRobots, sleep: async (ms) => { sleeps.push(ms); }, now: () => 1000 });
    assert.deepEqual(fetched, [origin + '/', origin + '/missing', origin + '/broken', origin + '/ok']);
    assert.equal(result.ok, true);
    assert.equal(result.attempted, 5);
    assert.equal(result.succeeded, 2);
    assert.equal(result.failed, 3);
    assert.equal(result.stoppedReason, 'queue_exhausted');
    assert.deepEqual(result.pages.map((p) => [p.url, p.ok, p.code || '']), [
      [origin + '/', true, ''],
      [origin + '/private/secret', false, 'robots_disallowed'],
      [origin + '/missing', false, 'not_found'],
      [origin + '/broken', false, 'network_error'],
      [origin + '/ok', true, ''],
    ]);
    assert.equal(result.pages[3].error, 'socket hang up');
    assert.ok(result.text.includes('起点正文内容'));
    assert.ok(result.text.includes('成功页正文内容'));
    assert.ok(!result.text.includes('页面不存在'));
    assert.ok(sleeps.every((ms) => ms === 30));
    assert.equal(sleeps.length, 4);

    const allFail = await crawlSite({
      startUrl: origin + '/', maxPages: 3, maxDepth: 1, delayMs: 0, maxTotalMs: 90000,
      fetchPage: async (url) => ({ ok: false, url, finalUrl: url, statusCode: 403, code: 'blocked', error: '站点拒绝访问' }),
      fetchRobots: async (url) => makeResp('', { url, status: 404, contentType: 'text/plain' }),
      sleep: async () => {}, now: () => 1000,
    });
    assert.equal(allFail.ok, false);
    assert.equal(allFail.code, 'blocked');
    assert.equal(allFail.attempted, 1);
    assert.equal(allFail.failed, 1);
    assert.equal(allFail.text, '');

    let pageCalls = 0;
    const unavailable = await crawlSite({ startUrl: origin + '/', fetchPage: async () => { pageCalls += 1; return { ok: true, text: 'x', links: [] }; }, fetchRobots: async () => ({ statusCode: 503, headers: {}, buffer: Buffer.from('') }), sleep: async () => {} });
    assert.equal(unavailable.ok, false);
    assert.equal(unavailable.code, 'robots_unavailable');
    assert.deepEqual(unavailable.pages, []);
    assert.equal(pageCalls, 0);

    const denied = await crawlSite({ startUrl: origin + '/', fetchPage: async () => { pageCalls += 1; return { ok: true, text: 'x', links: [] }; }, fetchRobots: async () => ({ statusCode: 403, headers: {}, buffer: Buffer.from('') }), sleep: async () => {} });
    assert.equal(denied.ok, false);
    assert.equal(denied.pages.length, 1);
    assert.equal(denied.pages[0].code, 'robots_disallowed');
    assert.equal(pageCalls, 0);

    const allow404 = await crawlSite({ startUrl: origin + '/', maxPages: 1, maxDepth: 0, delayMs: 0, fetchPage: async (url) => ({ ok: true, url, finalUrl: url, statusCode: 200, title: '无robots', text: '仍可抓取', links: [] }), fetchRobots: async (url) => makeResp('', { url, status: 404, contentType: 'text/plain' }), sleep: async () => {}, now: () => 1000 });
    assert.equal(allow404.ok, true);
    assert.ok(allow404.text.includes('仍可抓取'));
  });

  await testCase('web-reader: createWebTool crawl 存盘/续读不重抓/参数透传与失败返回', async () => {
    const origin = 'https://crawltool.test';
    const calls = [];
    const pageFetcher = async (url, opts) => {
      calls.push({ url, opts });
      if (url === origin + '/') return { ok: true, url, finalUrl: url, statusCode: 200, title: '主页', text: '主'.repeat(300), links: [origin + '/p2'], warnings: [] };
      if (url === origin + '/p2') return { ok: true, url, finalUrl: url, statusCode: 200, title: '第二页', text: '二'.repeat(300), links: [], warnings: [] };
      return { ok: false, url, code: 'not_found', error: 'no' };
    };
    const web = createWebTool({
      store: new WebDocStore({ dir: '' }), pageFetcher,
      fetchRobots: async (url) => makeResp('', { url, status: 404, contentType: 'text/plain' }),
      sleep: async () => {}, now: () => 1000,
    });
    const r = await web({ action: 'crawl', url: origin + '/', maxPages: 5, maxDepth: 1, delayMs: 0, maxTotalMs: 90000, maxChars: 500, mode: 'full' });
    assert.equal(r.ok, true);
    assert.equal(r.action, 'crawl');
    assert.equal(r.kind, 'crawl');
    assert.equal(r.source, 'crawl');
    assert.equal(r.attempted, 2);
    assert.equal(r.succeeded, 2);
    assert.equal(r.failed, 0);
    assert.equal(r.stoppedReason, 'queue_exhausted');
    assert.equal(r.limitReached, false);
    assert.equal(r.pages.length, 2);
    assert.equal(r.pages[0].title, '主页');
    assert.equal(calls.length, 2);
    assert.ok(calls.every((c) => c.opts.mode === 'full'));
    assert.equal(r.totalChars > 500, true);
    assert.equal(r.truncated, true);
    assert.equal(r.text.length, 500);
    assert.ok(r.nextOffset > 0);
    let all = r.text;
    let offset = r.nextOffset;
    let guard = 0;
    while (offset != null && guard < 10) {
      const part = await web({ action: 'read', docId: r.docId, offset, maxChars: 500 });
      assert.equal(part.ok, true);
      assert.equal(part.action, 'read');
      assert.equal(part.kind, 'crawl');
      assert.equal(part.pages.length, 2);
      assert.equal(part.succeeded, 2);
      all += part.text;
      offset = part.nextOffset;
      guard += 1;
    }
    assert.ok(guard >= 1);
    assert.equal(all.length, r.totalChars);
    assert.ok(all.includes('主'.repeat(300)));
    assert.ok(all.includes('二'.repeat(300)));
    assert.ok(all.includes('===== [1] ' + origin + '/ — 主页 ====='));
    assert.equal(calls.length, 2, 'read 续读不能重新抓取');
    assert.equal(r.limitReached, false);
    const failWeb = createWebTool({
      store: new WebDocStore({ dir: '' }),
      pageFetcher: async (url) => ({ ok: false, url, finalUrl: url, statusCode: 403, code: 'blocked', error: '站点拒绝' }),
      fetchRobots: async (url) => makeResp('', { url, status: 404, contentType: 'text/plain' }),
      sleep: async () => {}, now: () => 1000,
    });
    const failed = await failWeb({ action: 'crawl', url: origin + '/', maxPages: 2, maxDepth: 1, delayMs: 0 });
    assert.equal(failed.ok, false);
    assert.equal(failed.action, 'crawl');
    assert.equal(failed.code, 'blocked');
    assert.equal(failed.pages.length, 1);
    assert.equal(failed.docId, undefined);
    await assert.rejects(() => failWeb({ action: 'crawl' }), /web crawl 需要 url/);
  });
}
