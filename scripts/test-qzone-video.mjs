// QQ 空间视频抽帧+音频识别离线测试（不访问外网，不依赖真实 ffmpeg/模型）。
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  extractQzoneVideos, explainQzoneNoVideo, looksLikeVideoBuffer, watchQzoneVideo,
} from '../tools/qzone/video.js';
import {
  sliceWavForAsr, parseWavPcm, transcribeTimedWav, watchVideo, formatVideoTime,
} from '../tools/video/watch.js';
import { createQzoneTool, mapFeedCell } from '../tools/qzone/index.js';
import { ToolRegistry } from '../tools/registry.js';

const TID = '0123456789abcdef01234567';
const VID_A = 'https://photovideo.photo.qq.com/video-a.mp4?dis_k=abc&dis_t=123&vuin=1&owner=2';
const VID_B = 'https://photovideo.photo.qq.com/video-b.mp4?dis_k=def&dis_t=456&vuin=1&owner=2';
const COVER = 'https://photo.qq.com/cover.jpg';

function videoObj({ id = 'vid-1', url = VID_A, seconds = 30, width = 512, height = 910, withAlt = true } = {}) {
  const v = {
    id, width, height, video_time: String(seconds * 1000), size: '0', play_type: [1], has_raw: false,
    url, cover: { default_url: { url: COVER } },
  };
  if (withAlt) v.video_url = [
    { spec: 5, url: { url: 'https://photovideo.photo.qq.com/low.mp4', width: 480, height: 854 } },
    { spec: 6, url: { url: 'https://photovideo.photo.qq.com/high.mp4', width: 720, height: 1280 } },
  ];
  return v;
}
function feedWithVideos(videos = [videoObj()], extra = {}) {
  return {
    cell_common: { feed_id: TID, time: 1765000000 },
    cell_summary: { summary: [{ content: '原生视频动态' }] },
    cell_user_info: { user: { uin: '22222', nick: '测试好友' } },
    cell_media: { media_items: videos.map((v) => ({ type: 1, video: v, image: { default_url: { url: COVER } } })) },
    ...extra,
  };
}
function fakeMp4(extra = 64) {
  return Buffer.concat([Buffer.from([0x00, 0x00, 0x00, 0x20]), Buffer.from('ftypisom'), Buffer.alloc(extra)]);
}
function makeWav(seconds, sampleRate = 16000, channels = 1) {
  const frames = Math.max(0, Math.round(seconds * sampleRate));
  const bytesPerFrame = channels * 2;
  const dataLen = frames * bytesPerFrame;
  const b = Buffer.alloc(44 + dataLen);
  b.write('RIFF', 0, 'ascii'); b.writeUInt32LE(36 + dataLen, 4); b.write('WAVE', 8, 'ascii');
  b.write('fmt ', 12, 'ascii'); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(channels, 22);
  b.writeUInt32LE(sampleRate, 24); b.writeUInt32LE(sampleRate * bytesPerFrame, 28); b.writeUInt16LE(bytesPerFrame, 32); b.writeUInt16LE(16, 34);
  b.write('data', 36, 'ascii'); b.writeUInt32LE(dataLen, 40);
  for (let i = 0; i < frames * channels; i += 1) b.writeInt16LE((i % 100) - 50, 44 + i * 2);
  return b;
}

export async function runQzoneVideoTests({ testCase }) {
  await testCase('qzone-video: 原生视频字段提取（清晰度/时长/封面）、mapFeedCell 标志与转发降级', async () => {
    const feed = feedWithVideos();
    const vs = extractQzoneVideos(feed);
    assert.equal(vs.length, 1);
    assert.equal(vs[0].index, 0);
    assert.equal(vs[0].durationSec, 30);
    assert.equal(vs[0].width, 720);
    assert.equal(vs[0].height, 1280);
    assert.equal(vs[0].url, 'https://photovideo.photo.qq.com/high.mp4');
    assert.equal(vs[0].coverUrl, COVER);
    assert.equal(vs[0].candidates.length, 3);

    const mapped = mapFeedCell(feed);
    assert.equal(mapped.hasVideo, true);
    assert.equal(mapped.videoCount, 1);
    assert.deepEqual(mapped.videoDurationsSec, [30]);
    assert.ok(mapped.images.includes(COVER));
    assert.ok(!mapped.images.some((u) => /\.mp4/i.test(u)), '视频直链不能混进图片列表');
    const plain = mapFeedCell({ cell_summary: { summary: [{ content: '文字' }] }, cell_foward_info: {} });
    assert.equal(plain.hasVideo, false);
    assert.equal(plain.videoCount, 0);
    assert.equal(explainQzoneNoVideo({ cell_foward_info: {} }).code, 'qzone.video_not_found');
    assert.equal(explainQzoneNoVideo({ cell_foward_info: { original: { tid: 'x' } } }).code, 'qzone.video_unsupported_share');
    assert.equal(explainQzoneNoVideo({ cell_shared: { x: 1 } }).code, 'qzone.video_not_found');
    assert.ok(explainQzoneNoVideo({ cell_share: { title: '第三方' } }).hint.includes('原生'));
    assert.equal(looksLikeVideoBuffer(fakeMp4()), true);
    assert.equal(looksLikeVideoBuffer(Buffer.from('<!doctype html>login')), false);
    const webm = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(16)]);
    assert.equal(looksLikeVideoBuffer(webm), true);
    assert.equal(formatVideoTime(0), '00:00');
    assert.equal(formatVideoTime(65), '01:05');
    assert.equal(formatVideoTime(3661), '01:01:01');
  });

  await testCase('qzone-video: watchQzoneVideo 下载边界、失败分类、缓存/refresh、多视频选择', async () => {
    const feed = feedWithVideos([videoObj({ id: 'first' }), videoObj({ id: 'second', url: VID_B, seconds: 12, width: 640, height: 360, withAlt: false })]);
    const calls = [];
    let fail = null;
    let watchReturn = null;
    const fetcher = async (url, opts) => {
      calls.push({ url, opts });
      if (fail) throw fail;
      return { buffer: fakeMp4(), statusCode: 200 };
    };
    const watcher = async (o) => {
      calls.push({ watch: true, o });
      if (watchReturn && watchReturn.throw) throw new Error('watch boom');
      if (watchReturn && watchReturn.result) return watchReturn.result;
      assert.ok(fs.existsSync(o.videoPath), '下载的临时视频应存在供 ffmpeg 使用');
      assert.equal(fs.readFileSync(o.videoPath).subarray(4, 8).toString('latin1'), 'ftyp');
      assert.ok(o.workDir && fs.existsSync(o.workDir));
      return { ok: true, framesCount: 1, frames: [{ index: 1, approxSec: 6, timeLabel: '00:06', bytes: 100 }], __visionImages: [{ mime: 'image/jpeg', base64: 'AA==', label: 'x' }], audioEvents: { ok: false, code: 'audio_events.disabled' }, asr: { ok: false, code: 'audio.asr_not_configured' } };
    };
    const cache = new Map();
    let clock = 100000;
    const r = await watchQzoneVideo({ feed, tid: TID, cfg: {}, args: { index: 1, startSec: 0, durationSec: 10, maxFrames: 2 }, fetchVideoBuffer: fetcher, watchVideoFn: watcher, cache, now: () => clock });
    assert.equal(r.ok, true);
    assert.equal(r.tid, TID);
    assert.equal(r.videoIndex, 1);
    assert.equal(r.videoCount, 2);
    assert.equal(r.source, 'qzone');
    assert.equal(r.cached, false);
    assert.equal(r.availableVideos.length, 2);
    assert.deepEqual(r.availableVideos[1], { index: 1, width: 640, height: 360, durationSec: 12, hasRaw: false, playType: 1 });
    assert.equal(calls[0].url, VID_B);
    assert.equal(calls[0].opts.maxBytes, 32 * 1024 * 1024);
    assert.equal(calls[0].opts.timeoutMs, 45000);
    const wo = calls[1].o;
    assert.equal(wo.videoDurationSec, 12);
    assert.equal(wo.startSec, 0);
    assert.equal(wo.durationSec, 10);
    assert.equal(wo.maxFrames, 2);
    assert.equal(wo.withAudio, true);
    assert.equal(wo.withAsr, true);
    assert.ok(wo.labelPrefix.includes('空间视频'));
    assert.equal(calls.length, 2);

    const cached = await watchQzoneVideo({ feed, tid: TID, cfg: {}, args: { index: 1, durationSec: 10, maxFrames: 2 }, fetchVideoBuffer: fetcher, watchVideoFn: watcher, cache, now: () => clock });
    assert.equal(cached.cached, true);
    assert.equal(calls.length, 2, '缓存命中不应重新下载或抽帧');
    clock += 11 * 60 * 1000;
    await watchQzoneVideo({ feed, tid: TID, cfg: {}, args: { index: 1, durationSec: 10, maxFrames: 2 }, fetchVideoBuffer: fetcher, watchVideoFn: watcher, cache, now: () => clock });
    assert.equal(calls.length, 4, '缓存过期后重新下载');
    await watchQzoneVideo({ feed, tid: TID, cfg: {}, args: { index: 1, durationSec: 10, maxFrames: 2, refresh: true }, fetchVideoBuffer: fetcher, watchVideoFn: watcher, cache, now: () => clock });
    assert.equal(calls.length, 6, 'refresh 绕过缓存');

    const noVideo = await watchQzoneVideo({ feed: { cell_summary: {}, cell_foward_info: {} }, tid: TID, fetchVideoBuffer: fetcher, watchVideoFn: watcher });
    assert.equal(noVideo.ok, false); assert.equal(noVideo.code, 'qzone.video_not_found');
    const share = await watchQzoneVideo({ feed: { cell_foward_info: { x: 1 } }, tid: TID, fetchVideoBuffer: fetcher, watchVideoFn: watcher });
    assert.equal(share.code, 'qzone.video_unsupported_share');
    const noUrlFeed = feedWithVideos([{ id: 'nourl', width: 10, height: 10, video_time: '1000' }]);
    const noUrl = await watchQzoneVideo({ feed: noUrlFeed, tid: TID, fetchVideoBuffer: fetcher, watchVideoFn: watcher });
    assert.equal(noUrl.code, 'qzone.video_url_missing');
    const range = await watchQzoneVideo({ feed: feedWithVideos([videoObj({ seconds: 5, withAlt: false })]), tid: TID, args: { startSec: 5 }, fetchVideoBuffer: fetcher, watchVideoFn: watcher });
    assert.equal(range.code, 'qzone.video_range_invalid');

    const savedCache = cache; const baseArgs = { tid: TID, cfg: {}, cache: new Map(), fetchVideoBuffer: fetcher, watchVideoFn: watcher };
    fail = new Error('内容超过大小限制（32 字节）');
    assert.equal((await watchQzoneVideo({ ...baseArgs, feed: feedWithVideos([videoObj({ withAlt: false })]) })).code, 'qzone.video_too_large');
    fail = new Error('请求超时：photovideo.photo.qq.com');
    assert.equal((await watchQzoneVideo({ ...baseArgs, feed: feedWithVideos([videoObj({ withAlt: false })]) })).code, 'qzone.video_timeout');
    fail = new Error('禁止访问内网/本机地址');
    assert.equal((await watchQzoneVideo({ ...baseArgs, feed: feedWithVideos([videoObj({ withAlt: false })]) })).code, 'qzone.video_forbidden_url');
    fail = new Error('HTTP 500');
    assert.equal((await watchQzoneVideo({ ...baseArgs, feed: feedWithVideos([videoObj({ withAlt: false })]) })).code, 'qzone.video_download_failed');
    fail = null;
    const htmlFetcher = async () => ({ buffer: Buffer.from('<!doctype html>'), statusCode: 200 });
    assert.equal((await watchQzoneVideo({ ...baseArgs, fetchVideoBuffer: htmlFetcher, feed: feedWithVideos([videoObj({ withAlt: false })]) })).code, 'qzone.video_invalid_media');
    assert.equal((await watchQzoneVideo({ ...baseArgs, fetchVideoBuffer: async () => ({ buffer: Buffer.alloc(0) }), feed: feedWithVideos([videoObj({ withAlt: false })]) })).code, 'qzone.video_empty');
    watchReturn = { throw: true };
    assert.equal((await watchQzoneVideo({ ...baseArgs, feed: feedWithVideos([videoObj({ withAlt: false })]) })).code, 'qzone.video_watch_failed');
    // 显式尺寸/参数边界透传
    calls.length = 0; watchReturn = null;
    const custom = await watchQzoneVideo({ feed, tid: TID, cfg: {}, args: { index: 0, maxBytes: 999 * 1024 * 1024, timeoutMs: 123456, maxFrames: 99, withAudio: false, withAsr: false }, fetchVideoBuffer: fetcher, watchVideoFn: watcher, cache: new Map() });
    assert.equal(custom.ok, true);
    assert.equal(calls[0].opts.maxBytes, 64 * 1024 * 1024);
    assert.equal(calls[0].opts.timeoutMs, 120000);
    assert.equal(calls[1].o.maxFrames, 6);
    assert.equal(calls[1].o.withAudio, false);
    assert.equal(calls[1].o.withAsr, false);
    savedCache.clear();
  });

  await testCase('qzone-video: WAV 解析/分段时间戳/单段失败降级与未配置 ASR', async () => {
    const wav = makeWav(60);
    const pcm = parseWavPcm(wav);
    assert.equal(pcm.sampleRate, 16000); assert.equal(pcm.channels, 1); assert.equal(pcm.bits, 16); assert.ok(pcm.dataSize > 1_000_000);
    const slices = sliceWavForAsr(wav, { segmentSec: 25, startOffsetSec: 10 });
    assert.equal(slices.length, 3);
    assert.deepEqual(slices.map((s) => [s.startSec, s.endSec]), [[10, 35], [35, 60], [60, 70]]);
    for (const s of slices) {
      const p = parseWavPcm(s.buffer);
      assert.ok(p && p.dataSize === s.buffer.length - 44);
      assert.equal(s.buffer.toString('ascii', 0, 4), 'RIFF');
    }
    const seenBuffers = [];
    const fakeTranscribe = async ({ buffer, fileName }) => {
      seenBuffers.push({ bytes: buffer.length, fileName });
      const idx = seenBuffers.length;
      return { ok: true, provider: 'asr:test', text: '第' + idx + '段内容' };
    };
    const timed = await transcribeTimedWav(wav, { startSec: 10, segmentSec: 25, cfg: {}, transcribeFn: fakeTranscribe });
    assert.equal(timed.ok, true);
    assert.equal(timed.segments.length, 3);
    assert.deepEqual(timed.segments.map((s) => [s.startSec, s.endSec]), [[10, 35], [35, 60], [60, 70]]);
    assert.equal(timed.segments[0].timeLabel, '00:10-00:35');
    assert.equal(timed.text, '第1段内容\n第2段内容\n第3段内容');
    assert.equal(timed.provider, 'asr:test');
    assert.equal(seenBuffers.length, 3);
    assert.equal(seenBuffers[0].fileName, 'video-10s.wav');
    const notConfigured = await transcribeTimedWav(wav, { segmentSec: 25, transcribeFn: async () => ({ ok: false, code: 'audio.asr_not_configured', error: '未配置' }) });
    assert.equal(notConfigured.ok, false); assert.equal(notConfigured.code, 'audio.asr_not_configured'); assert.ok(notConfigured.hint.includes('audio.asr'));
    let partialCalls = 0;
    const partial = await transcribeTimedWav(wav, { segmentSec: 25, transcribeFn: async () => ((++partialCalls === 1) ? { ok: true, text: '只有第一段' } : { ok: false, code: 'audio.asr_error', error: '临时失败' }) });
    assert.equal(partial.ok, true);
    assert.equal(partial.partial, true);
    assert.equal(partial.segments.length, 1);
    assert.equal(partial.errors.length, 2);
  });

  await testCase('qzone-video: watchVideo 抽帧+故事板/音效/分段 ASR 与临时文件清理', async () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'stellar-qzone-vidtest-'));
    try {
      const videoPath = path.join(base, 'fake.mp4');
      fs.writeFileSync(videoPath, fakeMp4(200));
      const ffmpegCalls = [];
      const fakeExec = async (bin, args, opts) => {
        ffmpegCalls.push({ bin, args, opts });
        const out = args[args.length - 1];
        if (out.includes('%02d')) {
          for (let i = 1; i <= 4; i += 1) fs.writeFileSync(out.replace('%02d', String(i).padStart(2, '0')), Buffer.from([0xff, 0xd8, 0xff, 0xe0, i]));
          return { stdout: '', stderr: '' };
        }
        if (out.endsWith('.wav')) { fs.writeFileSync(out, makeWav(30)); return { stdout: '', stderr: '' }; }
        throw new Error('unexpected ffmpeg output ' + out);
      };
      let eventsInput = null;
      const events = await watchVideo({
        videoPath, cfg: {}, startSec: 0, videoDurationSec: 30, maxFrames: 4, workDir: base,
        ffmpegExec: fakeExec, resolveFfmpegBinFn: () => 'ffmpeg-fake',
        analyzeEventsFn: async (o) => { eventsInput = o; return { ok: true, provider: 'events:fake', events: [{ label: '脚步', startSec: 1, endSec: 2 }], background: ['风声'] }; },
        transcribeFn: async ({ buffer, fileName }) => ({ ok: true, provider: 'asr:fake', text: '转写 ' + fileName, bytes: buffer.length }),
      });
      assert.equal(events.ok, true);
      assert.equal(events.framesCount, 4);
      assert.equal(events.frames.length, 4);
      assert.equal(events.frames[0].index, 1);
      assert.equal(events.frames[0].approxSec, 4);
      assert.equal(events.frames[0].timeLabel, '00:04');
      assert.equal(events.frames[3].approxSec, 26);
      assert.equal(events.__visionImages.length, 4);
      assert.equal(events.__visionImages[0].mime, 'image/jpeg');
      assert.ok(events.__visionImages[0].base64.length > 0);
      assert.ok(events.__visionImages[0].label.includes('空间视频') || events.__visionImages[0].label.includes('实拍抽帧 #1'));
      assert.equal(events.audioEvents.ok, true);
      assert.equal(events.audioEvents.events[0].label, '脚步');
      assert.equal(eventsInput.maxDurationSec, 30);
      assert.ok(eventsInput.buffer.length > 44);
      assert.equal(events.asr.ok, true);
      assert.deepEqual(events.asr.segments.map((s) => [s.startSec, s.endSec]), [[0, 25], [25, 30]]);
      assert.equal(events.asr.text, '转写 video-0s.wav\n转写 video-25s.wav');
      assert.equal(events.truncated, false);
      assert.equal(events.timeRange, '00:00-00:30');
      assert.equal(events.videoDurationSec, 30);
      assert.equal(ffmpegCalls.length, 2);
      assert.equal(ffmpegCalls[0].bin, 'ffmpeg-fake');
      assert.ok(ffmpegCalls[0].args.includes('-vf') && ffmpegCalls[0].args.includes('-frames:v'));
      assert.ok(ffmpegCalls[1].args.includes('-vn') && ffmpegCalls[1].args.includes('pcm_s16le'));
      assert.equal(fs.readdirSync(base).length, 1, '只应保留输入视频，run 临时目录要清掉');

      const framesOnly = await watchVideo({ videoPath, cfg: {}, videoDurationSec: 10, durationSec: 5, withAudio: false, maxFrames: 3, workDir: base, ffmpegExec: async (bin,args) => { const out=args[args.length-1]; for(let i=1;i<=3;i++) fs.writeFileSync(out.replace('%02d',String(i).padStart(2,'0')),Buffer.from([0xff,0xd8,0xff])); return {}; }, resolveFfmpegBinFn: () => 'ffmpeg-fake' });
      assert.equal(framesOnly.ok, true);
      assert.equal(framesOnly.framesCount, 3);
      assert.equal(framesOnly.truncated, true);
      assert.equal(framesOnly.durationSec, 5);
      assert.equal('audioEvents' in framesOnly, false);
      assert.equal('asr' in framesOnly, false);

      const noAsr = await watchVideo({ videoPath, cfg: {}, videoDurationSec: 10, withAsr: false, workDir: base, ffmpegExec: async (bin,args) => { const out=args[args.length-1]; if(out.includes('%02d')) { fs.writeFileSync(out.replace('%02d','01'),Buffer.from([0xff,0xd8,0xff])); } else { fs.writeFileSync(out, makeWav(10)); } return {}; }, resolveFfmpegBinFn: () => 'ffmpeg-fake', analyzeEventsFn: async () => ({ ok:false, code:'audio_events.disabled', error:'未启用' }) });
      assert.equal(noAsr.ok, true);
      assert.equal(noAsr.audioEvents.code, 'audio_events.disabled');
      assert.equal('asr' in noAsr, false);

      const frameFail = await watchVideo({ videoPath, cfg: {}, videoDurationSec: 10, withAsr: false, workDir: base, ffmpegExec: async (bin,args) => { const out=args[args.length-1]; if(out.includes('%02d')) throw new Error('frame boom'); fs.writeFileSync(out, makeWav(10)); return {}; }, resolveFfmpegBinFn: () => 'ffmpeg-fake', analyzeEventsFn: async () => ({ ok:true, events: [], background: [] }) });
      assert.equal(frameFail.ok, true);
      assert.equal(frameFail.framesCount, 0);
      assert.ok(frameFail.errors.some((e) => e.includes('抽帧失败')));
      assert.equal(frameFail.audioEvents.ok, true);

      const noAudio = await watchVideo({ videoPath, cfg: {}, videoDurationSec: 10, workDir: base, maxFrames: 1, ffmpegExec: async (bin,args) => { const out=args[args.length-1]; if(out.includes('%02d')) { fs.writeFileSync(out.replace('%02d','01'),Buffer.from([0xff,0xd8,0xff])); return {}; } throw new Error('Output file #0 does not contain any stream'); }, resolveFfmpegBinFn: () => 'ffmpeg-fake' });
      assert.equal(noAudio.ok, true);
      assert.equal(noAudio.framesCount, 1);
      assert.equal(noAudio.audioEvents.code, 'video.no_audio');
      assert.equal(noAudio.asr.code, 'video.no_audio');

      await assert.rejects(() => watchVideo({ videoPath, withFrames: false, withAudio: false }), /不能同时为 false/);
      await assert.rejects(() => watchVideo({ videoPath, videoDurationSec: 5, startSec: 5 }), /超出视频总时长/);
      await assert.rejects(() => watchVideo({ videoPath: path.join(base, 'missing.mp4') }), /有效的本地视频文件/);
    } finally { fs.rmSync(base, { recursive: true, force: true }); }
  });

  await testCase('qzone-video: createQzoneTool video_watch 接线、detail 标志与 registry 行动作', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'stellar-qzone-wire-'));
    try {
      const calls = [];
      const cfg = { snowluma: { enabled: true }, ownerQQ: '10001' };
      const onebot = { call: async (action, body) => { calls.push({ action, body }); if (action === 'get_qzone_feed_detail') return { feed: feedWithVideos() }; return {}; } };
      let received = null;
      const fakeWatch = async (o) => { received = o; return { ok: true, tid: o.tid, framesCount: 1, frames: [{ index: 1 }], audioEvents: { ok: false, code: 'audio_events.disabled' }, asr: { ok: false, code: 'audio.asr_not_configured' } }; };
      const tool = createQzoneTool({ paths: { stateDir: dir, mediaDir: path.join(dir, 'media'), filesDir: path.join(dir, 'files'), biliDir: path.join(dir, 'bili') }, getConfig: () => cfg, onebot, watchQzoneVideoFn: fakeWatch });
      const r = await tool({ action: 'video_watch', tid: TID, index: 0, maxFrames: 2, startSec: 1 });
      assert.equal(r.ok, true);
      assert.equal(r.tid, TID);
      assert.ok(received && received.feed && received.tid === TID);
      assert.equal(received.args.maxFrames, 2);
      assert.equal(received.args.startSec, 1);
      assert.equal(received.cfg, cfg);
      assert.deepEqual(calls[0], { action: 'get_qzone_feed_detail', body: { tid: TID } });
      assert.equal(calls.length, 1);

      await assert.rejects(() => tool({ action: 'video_watch', url: 'https://example.com/no-tid' }), /video_watch 需要提供有效说说 tid/);
      calls.length = 0;
      const detail = await tool({ action: 'detail', tid: TID, withImages: false });
      assert.equal(detail.hasVideo, true);
      assert.equal(detail.videoCount, 1);
      assert.deepEqual(detail.videoDurationsSec, [30]);
      const missing = createQzoneTool({ paths: { stateDir: dir, mediaDir: path.join(dir, 'media'), filesDir: path.join(dir, 'files'), biliDir: path.join(dir, 'bili') }, getConfig: () => cfg, onebot: { call: async () => ({}) }, watchQzoneVideoFn: fakeWatch });
      assert.equal((await missing({ action: 'video_watch', tid: TID })).code, 'qzone.video_feed_not_found');
      const failing = createQzoneTool({ paths: { stateDir: dir, mediaDir: path.join(dir, 'media'), filesDir: path.join(dir, 'files'), biliDir: path.join(dir, 'bili') }, getConfig: () => cfg, onebot: { call: async () => { throw new Error('upstream denied'); } }, watchQzoneVideoFn: fakeWatch });
      assert.equal((await failing({ action: 'video_watch', tid: TID })).code, 'qzone.video_feed_failed');
      const disabled = createQzoneTool({ paths: { stateDir: dir, mediaDir: path.join(dir, 'media'), filesDir: path.join(dir, 'files'), biliDir: path.join(dir, 'bili') }, getConfig: () => ({ snowluma: { enabled: false } }), onebot, watchQzoneVideoFn: fakeWatch });
      assert.equal((await disabled({ action: 'video_watch', tid: TID })).code, 'qzone.video_unavailable');
      const reg = new ToolRegistry({ getConfig: () => ({}), handlers: { qzone: async () => ({ ok: true }) } });
      const toolsJson = JSON.stringify(reg.openAiTools());
      assert.equal(toolsJson.length < 8600, true, '加入 video_watch 后 registry 仍需 <8600: ' + toolsJson.length);
      const qs = reg.catalog().categories.flatMap((c) => c.tools).find((t) => t.name === 'qzone');
      assert.ok(qs && qs.description.includes('video_watch'));
      assert.ok(qs.actions.includes('video_watch'));
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
}
