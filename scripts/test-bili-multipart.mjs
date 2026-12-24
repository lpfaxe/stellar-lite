// Offline regressions for Bilibili multi-part targeting (issue 3).
// These tests never touch the real network: global fetch is replaced by a synthetic API.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createBiliTool, recordBiliWatch } from '../tools/bili/index.js';
import { fetchAndCacheSubtitles } from '../tools/bili/subtitles.js';
import { biliSubtitleCachePaths, biliVideoIndexDir } from '../tools/bili/target-part.js';
import { listToday } from '../tools/bili/watch-pool.mjs';
import { parseShareCards, analyzeShareUrl } from '../core/qq/share-card.js';
import { shareCardRegistry, shareCardRoleKey } from '../core/qq/share-card-registry.js';
import { runVideoWatchFlow } from '../core/video/watch-flow.js';

const realFetch = globalThis.fetch;
const BV = 'BV1xx411c7mD';
const VIEW = {
  bvid: BV, aid: 12345, cid: 111, title: '两集合成视频', owner: { name: '测试UP', mid: 1 },
  duration: 220, pubdate: 1, desc: '合成多P夹具', pic: '',
  pages: [
    { page: 1, cid: 111, part: '第一集·开场', duration: 100 },
    { page: 2, cid: 222, part: '第二集·进阶', duration: 120 },
  ],
  stat: { view: 10, like: 1, coin: 0, favorite: 0 },
};

function jsonResp(data, code = 0) {
  const payload = { code, message: 'ok', data };
  return { status: 200, ok: true, text: async () => JSON.stringify(payload), json: async () => payload };
}

function installBiliFetchMock(capture, opts = {}) {
  globalThis.fetch = async (url) => {
    const u = String(url);
    const parsed = new URL(u);
    capture.urls.push(u);
    if (parsed.pathname === '/x/frontend/finger/spi') return jsonResp({ b_3: 'b3value', b_4: 'b4value' });
    if (parsed.pathname === '/x/web-interface/nav') {
      return jsonResp({ wbi_img: { img_url: 'https://i0.hdslb.com/bfs/wbi/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.png', sub_url: 'https://i0.hdslb.com/bfs/wbi/bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.png' } });
    }
    if (parsed.pathname === '/x/web-interface/wbi/view') return jsonResp(VIEW);
    if (parsed.pathname === '/x/player/wbi/playurl') {
      capture.playCids.push(parsed.searchParams.get('cid'));
      return jsonResp({ dash: {
        audio: [{ bandwidth: 65000, baseUrl: 'https://1.1.1.1/a.m4s' }],
        video: [{ id: 16, bandwidth: 250000, width: 640, height: 360, baseUrl: 'https://1.1.1.1/v.m4s' }],
      } });
    }
    if (parsed.pathname === '/x/player/videoshot') {
      const cid = parsed.searchParams.get('cid');
      capture.shotCids.push(cid);
      if (!opts.frames) return jsonResp({ image: [], img_x_len: 10, img_y_len: 10, img_x_size: 160, img_y_size: 90, index: [] });
      return jsonResp({ image: [`https://1.1.1.1/sheet-${cid}-0.jpg`], img_x_len: 3, img_y_len: 1, img_x_size: 160, img_y_size: 90, index: cid === '222' ? [90, 97, 110] : [5, 10, 20] });
    }
    if (parsed.pathname === '/x/player/wbi/v2') return jsonResp({ subtitle: { subtitles: [] } });
    if (parsed.pathname === '/x/v2/subtitle/web/view') return jsonResp({ subtitle: { subtitles: [] } });
    if (parsed.pathname === '/x/v2/reply/main') return jsonResp({ replies: [] });
    throw new Error('unexpected outbound fetch in offline test: ' + parsed.origin + parsed.pathname);
  };
}

function makeTool() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-multipart-red-'));
  const paths = { dataDir: root, biliDir: path.join(root, 'bili') };
  fs.mkdirSync(paths.biliDir, { recursive: true });
  const cfg = { bili: { enabled: true }, characterId: 'cetus', videoTimeline: { enabled: false } };
  const tool = createBiliTool({ paths, getConfig: () => cfg, qqToolExec: async () => ({}), memoryService: null, socialStore: null });
  return { root, paths, tool };
}

function seedSubtitleCache(paths, cid, body, role = 'cetus') {
  const cache = biliSubtitleCachePaths({ biliDir: paths.biliDir, bvid: BV, cid, role });
  fs.mkdirSync(cache.dir, { recursive: true });
  fs.writeFileSync(cache.json, JSON.stringify({ version: 2, role, bvid: BV, cid: String(cid), lan: 'ai-zh', source: 'synthetic', body }), 'utf8');
  return cache;
}

function shareCardFor(p, t, extra = '') {
  const raw = { meta: { detail_1: { title: '两集合成视频', qqdocurl: 'https://www.bilibili.com/video/' + BV + '?p=' + p + '&t=' + t + '&vd_source=SECRET-MARKER' + extra } } };
  const card = parseShareCards([{ type: 'json', data: { data: JSON.stringify(raw) } }])[0];
  assert.ok(card, 'QQ json card should parse');
  return card;
}

const tests = [];
function testCase(name, fn) { tests.push([name, fn]); }

testCase('RED1: real bili video_clip tool entry with p=2,page=2,cid=222,startSec=97 requests playurl cid=222 (not main view.cid=111)', async () => {
  const { root, tool } = makeTool();
  const capture = { urls: [], playCids: [], shotCids: [] };
  installBiliFetchMock(capture);
  try {
    await tool({ action: 'video_clip', bvid: BV, p: 2, page: 2, cid: '222', startSec: 97, withFrames: true, maxFrames: 0, withAudio: false });
    assert.deepEqual(capture.playCids, ['222'], 'playurl 必须使用所选第2P的 cid 222，实际=' + JSON.stringify(capture.playCids));
  } finally { globalThis.fetch = realFetch; fs.rmSync(root, { recursive: true, force: true }); }
});

testCase('RED2: real bili video_index tool entry with p=2,cid=222 indexes cid 222 (not main view.cid=111)', async () => {
  const { root, tool } = makeTool();
  const capture = { urls: [], playCids: [], shotCids: [] };
  installBiliFetchMock(capture);
  try {
    const res = await tool({ action: 'video_index', bvid: BV, p: 2, page: 2, cid: '222' });
    assert.equal(res.cid, '222', 'video_index 返回的 cid 应为 222，实际=' + String(res.cid));
    assert.deepEqual(capture.shotCids, ['222'], 'videoshot 必须使用 cid 222，实际=' + JSON.stringify(capture.shotCids));
  } finally { globalThis.fetch = realFetch; fs.rmSync(root, { recursive: true, force: true }); }
});

testCase('RED3: conflicting page args (url p=2 vs explicit p=1) reject before reading a part or returning data', async () => {
  const { root, tool } = makeTool();
  const capture = { urls: [], playCids: [], shotCids: [] };
  installBiliFetchMock(capture);
  try {
    await assert.rejects(
      () => tool({ action: 'debrief', url: 'https://www.bilibili.com/video/' + BV + '?p=2&t=97', p: 1 }),
      /冲突|不一致|conflict/i,
      '显式 p=1 与链接 p=2 冲突应拒绝，不能悄悄选一集',
    );
  } finally { globalThis.fetch = realFetch; fs.rmSync(root, { recursive: true, force: true }); }
});

testCase('GREEN E2E: QQ share cards P2→P1→P2 keep cid/page/duration/stream/subtitles/frames/index/viewing records isolated', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-multipart-e2e-'));
  const paths = { dataDir: root, biliDir: path.join(root, 'bili') };
  fs.mkdirSync(paths.biliDir, { recursive: true });
  const cfg = { bili: { enabled: true }, characterId: 'cetus', videoTimeline: { enabled: false } };
  const capture = { urls: [], playCids: [], shotCids: [] };
  const subCalls = [];
  const playCalls = [];
  const bufferCalls = [];
  const ffmpegCalls = [];
  installBiliFetchMock(capture, { frames: true });
  try {
    seedSubtitleCache(paths, '222', [{ from: 90, to: 115, content: '第二集专属线索·海豚' }]);
    seedSubtitleCache(paths, '111', [{ from: 5, to: 20, content: '第一集专属线索·灯塔' }]);
    const roleKey = shareCardRoleKey(paths, cfg);
    const p2 = shareCardRegistry.register({ roleKey, sessionKey: 'private:10001', messageId: 'msg-p2', cards: [shareCardFor(2, 97)] })[0];
    const p1 = shareCardRegistry.register({ roleKey, sessionKey: 'private:10001', messageId: 'msg-p1', cards: [shareCardFor(1, 10)] })[0];
    assert.ok(p2?.ref && p1?.ref, 'registry must return refs for both parsed QQ cards');
    const ctxP2 = { isOwner: true, conversationKey: 'private:10001', requestMessageId: 'msg-p2' };
    const ctxP1 = { isOwner: true, conversationKey: 'private:10001', requestMessageId: 'msg-p1' };
    const tool = createBiliTool({
      paths, getConfig: () => cfg, qqToolExec: async () => ({}), memoryService: null, socialStore: null,
      fetchSubsFn: async (opts) => { subCalls.push({ cid: String(opts.cid), role: opts.role || '' }); return fetchAndCacheSubtitles(opts); },
      fetchPlayStreamsFn: async (opts) => {
        playCalls.push({ bvid: opts.bvid, cid: String(opts.cid), cookieHeader: opts.cookieHeader });
        return { videoUrl: 'https://1.1.1.1/v-' + opts.cid + '.m4s', audioUrl: 'https://1.1.1.1/a-' + opts.cid + '.m4s' };
      },
      fetchBufferFn: async (url) => {
        bufferCalls.push(String(url));
        const name = String(url).split('/').pop();
        const cid = name.split('sheet-')[1].split('-')[0];
        return { buffer: Buffer.from('SHEET-' + cid) };
      },
      ffmpegExec: async (bin, args) => {
        ffmpegCalls.push(args.slice());
        const pattern = String(args[args.length - 1]);
        assert.ok(pattern.includes('-f%02d.jpg'), 'ffmpeg stub expects image pattern');
        const input = String(args[args.indexOf('-i') + 1]);
        const cid = input.split('/v-')[1].split('.m4s')[0];
        fs.writeFileSync(pattern.replace('%02d', '01'), Buffer.from('FRAME-CID-' + cid));
        return { stdout: '', stderr: '' };
      },
    });
    const noLeak = (obj, label) => assert.ok(!JSON.stringify(obj).includes('SECRET-MARKER'), label + ' must not leak signed source URL');
    const decodedFrame = (res) => Buffer.from(res.__visionImages[0].base64, 'base64').toString('utf8');

    const deb2 = await tool({ action: 'debrief', url: p2.ref }, ctxP2);
    assert.equal(deb2.cid, '222'); assert.equal(deb2.page, 2); assert.equal(deb2.startSec, 97);
    assert.equal(deb2.duration, 120); assert.equal(deb2.title, '第二集·进阶');
    assert.ok(JSON.stringify(deb2.subtitleOutline).includes('第二集专属线索·海豚'));
    assert.ok(!JSON.stringify(deb2.subtitleOutline).includes('第一集专属线索·灯塔'));
    assert.deepEqual(subCalls.at(-1), { cid: '222', role: 'cetus' });
    noLeak(deb2, 'debrief');

    const idx2 = await tool({ action: 'video_index', url: p2.ref }, ctxP2);
    assert.equal(idx2.ok, true); assert.equal(idx2.cid, '222'); assert.equal(idx2.page, 2);
    assert.equal(idx2.duration, 120); assert.equal(idx2.roleKey, 'cetus'); assert.equal(idx2.cacheVersion, 2);
    assert.equal(idx2.capabilities.metadata, 'ready'); assert.equal(idx2.capabilities.subtitles, 'ready'); assert.equal(idx2.capabilities.storyboard, 'ready');
    assert.deepEqual(capture.shotCids, ['222']);
    assert.ok(bufferCalls.at(-1).includes('/sheet-222-0.jpg'));
    const dir2 = biliVideoIndexDir({ biliDir: paths.biliDir, bvid: BV, cid: '222', role: 'cetus' });
    const dir1 = biliVideoIndexDir({ biliDir: paths.biliDir, bvid: BV, cid: '111', role: 'cetus' });
    const mf2 = JSON.parse(fs.readFileSync(path.join(dir2, 'manifest.json'), 'utf8'));
    assert.equal(mf2.version, 2); assert.equal(mf2.role, 'cetus'); assert.equal(mf2.cid, '222'); assert.equal(mf2.page, 2); assert.equal(mf2.duration, 120);
    assert.ok(!fs.existsSync(path.join(paths.biliDir, 'video-index', BV, 'manifest.json')), 'new target index must not write a bvid-only shared directory');

    const clipArgs = { action: 'video_clip', url: p2.ref, durationSec: 12, maxFrames: 1, withFrames: true, withAudio: false };
    const clip2 = await tool(clipArgs, ctxP2);
    assert.equal(clipArgs.url, p2.ref, 'tool must not write a signed URL back into caller args');
    assert.equal(clip2.ok, true); assert.equal(clip2.cid, '222'); assert.equal(clip2.page, 2);
    assert.equal(clip2.startSec, 97); assert.equal(clip2.durationSec, 12); assert.equal(clip2.duration, 120);
    assert.equal(clip2.partTitle, '第二集·进阶'); assert.equal(clip2.partId, 'cid-222');
    assert.deepEqual(playCalls.at(-1), { bvid: BV, cid: '222', cookieHeader: '' });
    assert.equal(decodedFrame(clip2), 'FRAME-CID-222');
    assert.ok(JSON.stringify(clip2.subtitles).includes('第二集专属线索·海豚'));
    assert.ok(!JSON.stringify(clip2.subtitles).includes('第一集专属线索·灯塔'));
    assert.ok(String(ffmpegCalls.at(-1)[ffmpegCalls.at(-1).indexOf('-i') + 1]).includes('/v-222.m4s'));
    noLeak(clip2, 'clip2');

    const idx1 = await tool({ action: 'video_index', url: p1.ref }, ctxP1);
    assert.equal(idx1.ok, true); assert.equal(idx1.cid, '111'); assert.equal(idx1.page, 1);
    assert.equal(idx1.duration, 100); assert.equal(idx1.title, '第一集·开场'); assert.equal(idx1.cacheVersion, 2);
    assert.deepEqual(capture.shotCids, ['222', '111']);
    assert.ok(bufferCalls.at(-1).includes('/sheet-111-0.jpg'));
    const mf1 = JSON.parse(fs.readFileSync(path.join(dir1, 'manifest.json'), 'utf8'));
    assert.equal(mf1.version, 2); assert.equal(mf1.role, 'cetus'); assert.equal(mf1.cid, '111'); assert.equal(mf1.page, 1); assert.equal(mf1.duration, 100);
    assert.equal(mf1.title, '第一集·开场');

    const find1 = await tool({ action: 'find', url: p1.ref, query: '灯塔' }, ctxP1);
    assert.equal(find1.cid, '111'); assert.equal(find1.page, 1); assert.equal(find1.startSec, 10);
    assert.ok(find1.hits.length > 0 && JSON.stringify(find1.hits).includes('第一集专属线索·灯塔'));
    assert.ok(!JSON.stringify(find1.hits).includes('第二集专属线索·海豚'));
    assert.deepEqual(subCalls.at(-1), { cid: '111', role: 'cetus' });

    const q1 = await tool({ action: 'video_query', url: p1.ref, query: '第一集专属线索·灯塔', mode: 'text' }, ctxP1);
    assert.equal(q1.ok, true); assert.equal(q1.cid, '111'); assert.equal(q1.page, 1); assert.equal(q1.roleKey, 'cetus');
    assert.ok(q1.hits.length > 0 && JSON.stringify(q1.hits).includes('第一集专属线索·灯塔'));
    assert.ok(!JSON.stringify(q1.hits).includes('第二集专属线索·海豚'));
    assert.equal(q1.startSec, 10);

    const clip1 = await tool({ action: 'video_clip', url: p1.ref, durationSec: 8, maxFrames: 1, withFrames: true, withAudio: false }, ctxP1);
    assert.equal(clip1.ok, true); assert.equal(clip1.cid, '111'); assert.equal(clip1.page, 1);
    assert.equal(clip1.startSec, 10); assert.equal(clip1.durationSec, 8); assert.equal(clip1.duration, 100);
    assert.equal(clip1.partTitle, '第一集·开场');
    assert.equal(decodedFrame(clip1), 'FRAME-CID-111');
    assert.ok(JSON.stringify(clip1.subtitles).includes('第一集专属线索·灯塔'));
    assert.ok(!JSON.stringify(clip1.subtitles).includes('第二集专属线索·海豚'));
    assert.deepEqual(playCalls.at(-1), { bvid: BV, cid: '111', cookieHeader: '' });
    assert.ok(String(ffmpegCalls.at(-1)[ffmpegCalls.at(-1).indexOf('-i') + 1]).includes('/v-111.m4s'));

    const q2 = await tool({ action: 'video_query', url: p2.ref, query: '第二集专属线索·海豚', mode: 'text' }, ctxP2);
    assert.equal(q2.ok, true); assert.equal(q2.cid, '222'); assert.equal(q2.page, 2);
    assert.ok(q2.hits.length > 0 && JSON.stringify(q2.hits).includes('第二集专属线索·海豚'));
    assert.ok(!JSON.stringify(q2.hits).includes('第一集专属线索·灯塔'));
    assert.equal(q2.startSec, 97);

    const clip2b = await tool({ action: 'video_clip', url: p2.ref, durationSec: 12, maxFrames: 1, withFrames: true, withAudio: false }, ctxP2);
    assert.equal(clip2b.ok, true); assert.equal(clip2b.cid, '222'); assert.equal(clip2b.startSec, 97);
    assert.equal(decodedFrame(clip2b), 'FRAME-CID-222');
    assert.ok(JSON.stringify(clip2b.subtitles).includes('第二集专属线索·海豚'));
    assert.ok(!JSON.stringify(clip2b.subtitles).includes('第一集专属线索·灯塔'));
    assert.deepEqual(playCalls.map((x) => x.cid), ['222', '111', '222']);
    assert.ok(subCalls.every((x) => x.role === 'cetus'));
    noLeak([deb2, idx2, clip2, find1, clip1, q1, q2, clip2b], 'all P2→P1→P2 results');

    const history = JSON.parse(fs.readFileSync(path.join(paths.biliDir, 'watch-history.json'), 'utf8')).items;
    assert.equal(history.length, 2, 'viewing history must keep exactly one row per bvid+cid target');
    const h2 = history.find((x) => x.cid === '222'); const h1 = history.find((x) => x.cid === '111');
    assert.ok(h2 && h1);
    assert.equal(h2.page, 2); assert.equal(h1.page, 1);
    assert.equal(h2.title, '第二集·进阶'); assert.equal(h1.title, '第一集·开场');
    assert.equal(h2.role, 'cetus'); assert.equal(h1.role, 'cetus');
    assert.equal(h2.cacheVersion, 2); assert.equal(h1.cacheVersion, 2);
    const today = listToday(paths);
    assert.equal(today.length, 2);
    assert.deepEqual(today.map((x) => String(x.cid)).sort(), ['111', '222']);
  } finally {
    globalThis.fetch = realFetch;
    shareCardRegistry.reset();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

testCase('GREEN short-link hop resolves p=2/cid=222/t=97 from the real find tool entry', async () => {
  const { root, paths } = makeTool();
  const capture = { urls: [], playCids: [], shotCids: [] };
  installBiliFetchMock(capture);
  const cfg = { bili: { enabled: true }, characterId: 'cetus', videoTimeline: { enabled: false } };
  const hops = [];
  try {
    seedSubtitleCache(paths, '222', [{ from: 90, to: 115, content: '第二集专属线索·海豚' }]);
    const tool = createBiliTool({
      paths, getConfig: () => cfg, qqToolExec: async () => ({}), memoryService: null, socialStore: null,
      fetchShortLinkFn: async (url, maxBytes) => { hops.push({ url, maxBytes }); return { url: 'https://www.bilibili.com/video/' + BV + '?p=2&t=97' }; },
    });
    const res = await tool({ action: 'find', url: 'https://b23.tv/AbCd123?share_source=copy_web', query: '海豚' });
    assert.equal(res.cid, '222'); assert.equal(res.page, 2); assert.equal(res.startSec, 97);
    assert.ok(res.hits.length > 0 && JSON.stringify(res.hits).includes('第二集专属线索·海豚'));
    assert.equal(hops.length, 1);
    assert.ok(hops[0].url.startsWith('https://b23.tv/'));
    assert.equal(hops[0].maxBytes, 4096);
  } finally { globalThis.fetch = realFetch; fs.rmSync(root, { recursive: true, force: true }); }
});

testCase('GREEN strict targeting rejects conflicts, missing/out-of-range parts, unknown cid and time beyond chosen-part duration', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-multipart-invalid-'));
  const paths = { dataDir: root, biliDir: path.join(root, 'bili') };
  fs.mkdirSync(paths.biliDir, { recursive: true });
  const cfg = { bili: { enabled: true }, characterId: 'cetus', videoTimeline: { enabled: false } };
  const capture = { urls: [], playCids: [], shotCids: [] };
  installBiliFetchMock(capture);
  let streams = 0;
  let tool;
  try {
    tool = createBiliTool({
      paths, getConfig: () => cfg, qqToolExec: async () => ({}), memoryService: null, socialStore: null,
      fetchPlayStreamsFn: async () => { streams += 1; throw new Error('conflicting target must never request a media stream'); },
    });
    await assert.rejects(() => tool({ action: 'video_clip', bvid: BV, p: 2, cid: '111', startSec: 5, withFrames: false, withAudio: false }), /冲突|不一致/);
    await assert.rejects(() => tool({ action: 'debrief', bvid: BV, p: 3 }), /没有第 3 P|没有第 3/);
    await assert.rejects(() => tool({ action: 'debrief', bvid: BV, cid: '333' }), /cid|分P|不存在/);
    await assert.rejects(() => tool({ action: 'video_clip', bvid: BV, p: 1, startSec: 110, withFrames: false, withAudio: true }), /超出所选第 1 P 时长 100s|超出所.*时长/);
    await assert.rejects(() => tool({ action: 'video_clip', bvid: BV, p: 2, cid: '222', startSec: 120, withFrames: false, withAudio: true }), /超出所.*时长|超出/);
    await assert.rejects(() => tool({ action: 'debrief', url: 'https://www.bilibili.com/video/' + BV + '?p=2&t=97', startSec: 98 }), /冲突|不一致/);
    assert.equal(streams, 0);
    const toolNoPages = createBiliTool({
      paths, getConfig: () => cfg, qqToolExec: async () => ({}), memoryService: null, socialStore: null,
      fetchViewFn: async () => ({ ...VIEW, pages: undefined, videos: 1, cid: 111 }),
    });
    await assert.rejects(() => toolNoPages({ action: 'debrief', bvid: BV, p: 2 }), /未提供分P|无法定位/);
  } finally { globalThis.fetch = realFetch; fs.rmSync(root, { recursive: true, force: true }); }
});

testCase('GREEN role/version index isolation, explicit targets never reuse legacy bvid-only cache, default bvid-only query discovers P1', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'bili-multipart-cache-'));
  const paths = { dataDir: root, biliDir: path.join(root, 'bili') };
  fs.mkdirSync(paths.biliDir, { recursive: true });
  const cetus = { bili: { enabled: true }, characterId: 'cetus', videoTimeline: { enabled: false } };
  const vela = { bili: { enabled: true }, characterId: 'vela', videoTimeline: { enabled: false } };
  const capture = { urls: [], playCids: [], shotCids: [] };
  installBiliFetchMock(capture);
  try {
    seedSubtitleCache(paths, '222', [{ from: 90, to: 115, content: '第二集专属线索·海豚' }]);
    seedSubtitleCache(paths, '111', [{ from: 5, to: 20, content: '第一集专属线索·灯塔' }]);
    const make = (cfg) => createBiliTool({ paths, getConfig: () => cfg, qqToolExec: async () => ({}), memoryService: null, socialStore: null });
    const toolC = make(cetus); const toolV = make(vela);
    const idx2 = await toolC({ action: 'video_index', bvid: BV, p: 2, cid: '222' });
    assert.equal(idx2.ok, true); assert.equal(idx2.cid, '222'); assert.equal(idx2.roleKey, 'cetus'); assert.equal(idx2.cacheVersion, 2);
    const qC = await toolC({ action: 'video_query', bvid: BV, p: 2, cid: '222', query: '海豚', mode: 'text' });
    assert.equal(qC.ok, true); assert.equal(qC.cid, '222');
    assert.ok(qC.hits.length > 0 && JSON.stringify(qC.hits).includes('第二集专属线索·海豚'));
    const qV = await toolV({ action: 'video_query', bvid: BV, p: 2, cid: '222', query: '海豚', mode: 'text' });
    assert.equal(qV.ok, false, 'Vela must not read Cetus private-role index');
    assert.equal(qV.code, 'video_index.not_found');

    const legacyDir = path.join(paths.biliDir, 'video-index', BV);
    fs.mkdirSync(legacyDir, { recursive: true });
    const oldManifest = {
      version: 1, bvid: BV, aid: 12345, cid: 111, title: '旧缓存不可冒充P2', author: 'old', duration: 220,
      capabilities: { metadata: 'ready', subtitles: 'ready', storyboard: 'unavailable' }, chapters: [],
      utterances: [{ startSec: 5, endSec: 20, timeLabel: '00:05', text: '旧缓存专属线索·灯塔' }], storyboard: { localSheets: [] },
    };
    fs.writeFileSync(path.join(legacyDir, 'manifest.json'), JSON.stringify(oldManifest), 'utf8');
    const q2 = await toolC({ action: 'video_query', bvid: BV, p: 2, cid: '222', query: '海豚', mode: 'text' });
    assert.equal(q2.ok, true); assert.equal(q2.cid, '222');
    assert.ok(JSON.stringify(q2.hits).includes('第二集专属线索·海豚'));
    assert.ok(!JSON.stringify(q2.hits).includes('旧缓存专属线索'));
    const q1Explicit = await toolC({ action: 'video_query', bvid: BV, p: 1, cid: '111', query: '灯塔', mode: 'text' });
    assert.equal(q1Explicit.ok, false, 'legacy bvid-only cache must not satisfy an explicit P1/cid=111 target');
    assert.equal(q1Explicit.code, 'video_index.not_found');
    const qLegacy = await toolC({ action: 'video_query', bvid: BV, query: '旧缓存专属线索', mode: 'text' });
    assert.equal(qLegacy.ok, true, 'untargeted legacy query remains readable for compatibility');
    assert.ok(qLegacy.hits.length > 0 && JSON.stringify(qLegacy.hits).includes('旧缓存专属线索·灯塔'));

    fs.rmSync(legacyDir, { recursive: true, force: true });
    const idx1Default = await toolC({ action: 'video_index', bvid: BV });
    assert.equal(idx1Default.ok, true); assert.equal(idx1Default.cid, '111'); assert.equal(idx1Default.page, 1); assert.equal(idx1Default.roleKey, 'cetus');
    assert.ok(fs.existsSync(path.join(biliVideoIndexDir({ biliDir: paths.biliDir, bvid: BV, cid: '111', role: 'cetus' }), 'manifest.json')));
    const q1Default = await toolC({ action: 'video_query', bvid: BV, query: '灯塔', mode: 'text' });
    assert.equal(q1Default.ok, true); assert.equal(q1Default.cid, '111'); assert.equal(q1Default.page, 1);
    assert.ok(q1Default.hits.length > 0 && JSON.stringify(q1Default.hits).includes('第一集专属线索·灯塔'));
    assert.equal(q1Default.roleKey, 'cetus');
    const parts = JSON.parse(fs.readFileSync(path.join(paths.biliDir, 'video-index', 'v2', 'cetus', BV, 'parts.json'), 'utf8'));
    assert.ok(parts.parts['111'] && parts.parts['222']);
    assert.equal(parts.parts['111'].partTitle, '第一集·开场');
    assert.equal(parts.parts['222'].partTitle, '第二集·进阶');
  } finally { globalThis.fetch = realFetch; fs.rmSync(root, { recursive: true, force: true }); }
});

testCase('GREEN video_query timeline remote-only: no watch-flow call, no new network, existing timeline preserved and no-local-stream explicitly annotated', async () => {
  const { root, paths } = makeTool();
  const cfg = { bili: { enabled: true }, characterId: 'cetus', videoTimeline: { enabled: false } };
  const capture = { urls: [], playCids: [], shotCids: [] };
  installBiliFetchMock(capture, { frames: true });
  let flowCalls = 0;
  try {
    seedSubtitleCache(paths, '222', [{ from: 90, to: 115, content: '第二集专属线索·海豚' }]);
    const tool = createBiliTool({
      paths, getConfig: () => cfg, qqToolExec: async () => ({}), memoryService: null, socialStore: null,
      fetchBufferFn: async (url) => { const cid = String(url).split('/sheet-')[1].split('-')[0]; return { buffer: Buffer.from('SHEET-' + cid) }; },
      watchFlowFn: async () => { flowCalls += 1; throw new Error('remote-only query must not invoke watch-flow'); },
    });
    const idx = await tool({ action: 'video_index', bvid: BV, p: 2, cid: '222', timeline: true });
    assert.equal(idx.ok, true); assert.ok(idx.timeline && idx.timeline.schema === 'stellar.video.timeline.v1' && idx.timeline.cid === '222', 'metadata timeline should be ready');
    const oldKeyCount = Object.keys(idx.timeline).length;
    const urlsBefore = capture.urls.length;
    const q = await tool({ action: 'video_query', bvid: BV, p: 2, cid: '222', query: '海豚', mode: 'text', timeline: true });
    assert.equal(q.ok, true); assert.equal(q.cid, '222');
    assert.ok(q.hits.length > 0 && JSON.stringify(q.hits).includes('第二集专属线索·海豚'));
    assert.equal(flowCalls, 0, 'online Bili with no local file must not call runVideoWatchFlow');
    assert.ok(capture.urls.length - urlsBefore <= 1, 'only the existing target view lookup may hit mock API; timeline annotation adds no network calls');
    assert.equal(q.timeline.available, true, 'existing storyboard/subtitle timeline.available must stay true');
    assert.equal(q.timeline.schema, 'stellar.video.timeline.v1'); assert.equal(q.timeline.contentId, BV); assert.equal(q.timeline.cid, '222');
    assert.ok(Object.keys(q.timeline).length > oldKeyCount);
    assert.deepEqual(q.timeline.videoStream, { available: false, hasVideo: false, code: 'video.no_stream', message: '没有本地可读视频流；仅故事板/字幕可用' });
    assert.deepEqual(q.timeline.frameScan, { status: 'skipped_no_video_stream', complete: false, processedThisRun: 0, chunksTotal: 0, chunksDone: 0, remainingChunks: 0, resumed: false });
    assert.equal(q.videoWatch.status, 'no_video_stream'); assert.equal(q.videoWatch.code, 'video.no_stream'); assert.equal(q.videoWatch.available, false);
    assert.equal(q.videoStream, q.timeline.videoStream); assert.equal(q.frameScan, q.timeline.frameScan);
    assert.equal(q.watchFlow, undefined);
  } finally { globalThis.fetch = realFetch; fs.rmSync(root, { recursive: true, force: true }); }
});

testCase('GREEN video_query→runVideoWatchFlow: strict target args, owned-clip-only probe, real no-stream flow annotation, query hits preserved', async () => {
  const { root, paths } = makeTool();
  const cfg = { bili: { enabled: true }, characterId: 'cetus', videoTimeline: { enabled: false } };
  const capture = { urls: [], playCids: [], shotCids: [] };
  installBiliFetchMock(capture);
  const seen = [];
  try {
    seedSubtitleCache(paths, '222', [{ from: 90, to: 115, content: '第二集专属线索·海豚' }]);
    seedSubtitleCache(paths, '111', [{ from: 5, to: 20, content: '第一集专属线索·灯塔' }]);
    const clipsDir = path.join(paths.biliDir, 'clips'); fs.mkdirSync(clipsDir, { recursive: true });
    const ownedClip = path.join(clipsDir, 'owned-part-clip.mp4'); fs.writeFileSync(ownedClip, 'SYNTHETIC-OWNED-CLIP-PLACEHOLDER', 'utf8');
    const outside = path.join(root, 'outside-not-owned.mp4'); fs.writeFileSync(outside, 'NOT-OWNED', 'utf8');
    const tool = createBiliTool({
      paths, getConfig: () => cfg, qqToolExec: async () => ({}), memoryService: null, socialStore: null,
      acquire: async ({target}) => {
        assert.ok(['111','222'].includes(String(target.cid)));
        return {file:ownedClip,root:path.join(paths.biliDir,'video-watch-test')};
      },
      watchFlowFn: async (input) => {
        seen.push(input);
        return runVideoWatchFlow({
          ...input,
          rootDir: path.join(paths.biliDir, 'video-watch-test'),
          lockPath: path.join(paths.biliDir, 'video-watch-test', 'locks', 'heavy.lock'),
          probeMedia: async () => ({ available: true, hasVideo: false, hasAudio: true, durationSec: Number(input.durationSec) || 0, width: null, height: null, code: '' }),
        });
      },
    });
    assert.equal((await tool({ action: 'video_index', bvid: BV, p: 2, cid: '222' })).ok, true);
    const denied=await tool({action:'video_query',bvid:BV,p:2,cid:'222',timeline:true,detailLevel:'detailed',localFile:ownedClip,query:'海豚'});
    assert.equal(denied.videoWatch.status,'no_video_stream');
    assert.equal(seen.length,0);
    const q2 = await tool({ action: 'video_query', bvid: BV, p: 2, cid: '222', query: '海豚', atSec: 97, timeline: true, detailLevel: "detailed" });
    assert.equal(q2.ok, true); assert.ok(q2.hits.length > 0 && JSON.stringify(q2.hits).includes('第二集专属线索·海豚'));
    assert.equal(seen.length, 1);
    const c2 = seen[0];
    assert.equal(c2.file, path.resolve(ownedClip)); assert.equal(c2.cfg, cfg); assert.equal(c2.roleId, 'cetus');
    assert.equal(c2.contentId, 'bili:' + BV + ':222'); assert.equal(c2.cid, '222'); assert.equal(c2.partId, 'cid-222'); assert.equal(c2.page, 2);
    assert.equal(c2.title, '第二集·进阶'); assert.equal(c2.durationSec, 120); assert.equal(c2.scope, 'private'); assert.equal(c2.detailLevel, 'detailed');
    assert.equal(c2.atSec, 97); assert.equal(c2.query, '海豚'); assert.equal(c2.refresh, false);
    assert.deepEqual(c2.subtitles, [{ startSec: 90, endSec: 115, text: '第二集专属线索·海豚' }]);
    assert.ok(c2.rootDir === path.join(paths.biliDir,'video-watch-test') && !('lockPath' in c2), 'production helper must leave cache root and shared heavy lock at defaults');
    assert.equal(q2.videoWatch.ok, false); assert.equal(q2.videoWatch.status, 'no_video_stream'); assert.equal(q2.videoWatch.code, 'video.no_stream');
    assert.equal(q2.videoWatch.cid, '222'); assert.equal(q2.videoWatch.partId, 'cid-222'); assert.equal(q2.videoWatch.contentId, 'bili:' + BV + ':222');
    assert.equal(q2.videoWatch.timeline.available, true); assert.equal(q2.videoWatch.timeline.status, 'no_video_stream');
    assert.equal(q2.videoWatch.timeline.summary.partId, 'cid-222'); assert.equal(q2.videoWatch.timeline.summary.cid, '222');
    assert.equal(q2.videoWatch.timeline.summary.durationSec, 120);
    assert.equal(q2.timeline.videoWatch, q2.videoWatch.timeline);
    assert.equal(q2.timeline.videoStream, q2.videoStream); assert.equal(q2.videoStream.available, false); assert.equal(q2.videoStream.code, 'video.no_stream');
    assert.equal(q2.timeline.frameScan.status, 'skipped_no_video_stream');
    assert.ok(q2.timelineFile && q2.timelineFile.startsWith(path.join(paths.biliDir, 'video-watch-test')) && fs.existsSync(q2.timelineFile));
    const tl2File = q2.timelineFile;

    assert.equal((await tool({ action: 'video_index', bvid: BV, p: 1, cid: '111' })).ok, true);
    const q1 = await tool({ action: 'video_query', bvid: BV, p: 1, cid: '111', query: '灯塔', timeline: true, detailLevel: 'detailed' });
    assert.equal(q1.ok, true); assert.ok(q1.hits.length > 0 && JSON.stringify(q1.hits).includes('第一集专属线索·灯塔'));
    assert.equal(seen.length, 2);
    const c1 = seen[1];
    assert.equal(c1.contentId, 'bili:' + BV + ':111'); assert.equal(c1.cid, '111'); assert.equal(c1.partId, 'cid-111'); assert.equal(c1.page, 1);
    assert.equal(c1.title, '第一集·开场'); assert.equal(c1.durationSec, 100); assert.equal(c1.detailLevel, 'detailed');
    assert.equal(c1.query, '灯塔'); assert.ok(!('atSec' in c1), 'atSec is forwarded only when explicitly supplied');
    assert.deepEqual(c1.subtitles, [{ startSec: 5, endSec: 20, text: '第一集专属线索·灯塔' }]);
    assert.equal(q1.videoWatch.cid, '111'); assert.equal(q1.videoWatch.partId, 'cid-111'); assert.equal(q1.videoWatch.timeline.status, 'no_video_stream');
    assert.equal(q1.videoWatch.timeline.summary.partId, 'cid-111'); assert.equal(q1.videoWatch.timeline.summary.cid, '111');
    assert.equal(q1.videoWatch.timeline.summary.durationSec, 100);
    assert.equal(q1.timeline.videoWatch, q1.videoWatch.timeline); assert.equal(q1.detailLevel, 'detailed');
    assert.equal(q1.videoWatch.contentId, 'bili:' + BV + ':111');
    assert.ok(q1.timelineFile && q1.timelineFile !== tl2File && q1.timelineFile.startsWith(path.join(paths.biliDir, 'video-watch-test')) && fs.existsSync(q1.timelineFile));

    const beforeRejected = seen.length;
    const qRejected = await tool({ action: 'video_query', bvid: BV, p: 2, cid: '222', query: '海豚', timeline: true, localFile: outside });
    assert.equal(seen.length, beforeRejected, 'arbitrary model-supplied path outside owned cache must never reach watch-flow');
    assert.equal(qRejected.videoWatch.status, 'no_video_stream'); assert.equal(qRejected.videoWatch.reason, 'local_file_not_in_owned_cache_or_not_readable');
    assert.equal(qRejected.timeline.videoStream.code, 'video.no_stream');
  } finally { globalThis.fetch = realFetch; fs.rmSync(root, { recursive: true, force: true }); }
});

let passed = 0; let failed = 0;
for (const [name, fn] of tests) {
  try { await fn(); passed += 1; console.log('ok ' + passed + ' - ' + name); }
  catch (err) { failed += 1; console.log('not ok - ' + name); console.log(String(err?.stack || err)); }
}
console.log('Summary: ' + passed + ' passed / ' + failed + ' failed');
process.exitCode = failed ? 1 : 0;
