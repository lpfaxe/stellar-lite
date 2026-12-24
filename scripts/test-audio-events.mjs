import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { analyzeAudioEvents, probeAudioEventsHealth } from '../tools/media/audio-events.js';
import { createAudioEventsServer, waitForRvcIdle } from '../scripts/audio-worker/server.mjs';
import { fetchBiliPlayStreams, extractBiliVideoClip } from '../tools/bili/video-clip.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function runAudioEventsTests({ testCase, app, tmpRoot }) {
  await testCase('TestAudioEvents1: analyzeAudioEvents 禁用态、超限校验、正常返回与故障不吞错', async () => {
    const dis = await analyzeAudioEvents({ buffer: Buffer.from('RIFF1234WAVEfmt '), cfg: { audio: { events: { enabled: false } } } });
    assert.equal(dis.ok, false);
    assert.equal(dis.code, 'audio_events.disabled');

    const big = await analyzeAudioEvents({
      buffer: Buffer.alloc(2048),
      cfg: { audio: { events: { enabled: true, maxBytes: 1024, workerUrl: 'http://127.0.0.1:8792' } } },
    });
    assert.equal(big.ok, false);
    assert.equal(big.code, 'audio_events.too_large');

    const mockFetchOk = async (url, init) => {
      assert.ok(url.endsWith('/analyze'));
      const body = JSON.parse(init.body);
      assert.equal(body.format, 'wav');
      assert.equal(body.maxDurationSec, 32);
      return new Response(JSON.stringify({
        ok: true,
        jobId: 'j1',
        durationSec: 32,
        clipped: false,
        events: [{ timeRange: '00:28-00:32', peakSec: 29.0, label: 'Knock', labelZh: '敲门/拍门声', maxScore: 0.75, confidence: 'high' }],
        background: [{ label: 'Music', labelZh: '音乐', maxScore: 0.72, coverageRatio: 0.74 }],
        caption: '低沉背景音乐中出现明显拍门声。',
        summaryText: '【音效时间轴(CED-Base)】00:28-00:32 敲门/拍门声',
        stages: { sedMs: 3200, captionMs: 5400 },
        peakRssMb: 1200,
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    };
    const okRes = await analyzeAudioEvents({
      buffer: Buffer.from('RIFF0000WAVEfmt '),
      fileName: 'clip.wav',
      maxDurationSec: 32,
      cfg: { audio: { events: { enabled: true, workerUrl: 'http://127.0.0.1:8792' } } },
      fetchImpl: mockFetchOk,
    });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.events[0].label, 'Knock');
    assert.ok(okRes.caption.includes('拍门声'));

    const failRes = await analyzeAudioEvents({
      buffer: Buffer.from('RIFF0000WAVEfmt '),
      cfg: { audio: { events: { enabled: true, workerUrl: 'http://127.0.0.1:8792' } } },
      fetchImpl: async () => new Response(JSON.stringify({ ok: false, code: 'worker_busy', error: 'busy' }), { status: 429 }),
    });
    assert.equal(failRes.ok, false);
    assert.equal(failRes.code, 'worker_busy');

    const netErrRes = await analyzeAudioEvents({
      buffer: Buffer.from('RIFF0000WAVEfmt '),
      cfg: { audio: { events: { enabled: true, workerUrl: 'http://127.0.0.1:8792' } } },
      fetchImpl: async () => { throw new Error('connect ECONNREFUSED'); },
    });
    assert.equal(netErrRes.ok, false);
    assert.equal(netErrRes.code, 'audio_events.unreachable');
  });

  await testCase('TestAudioEvents2: audio-worker 回环限制、单并发串行、缓存命中与 RVC 活跃互斥等待', async () => {
    assert.throws(
      () => createAudioEventsServer({ config: {}, host: '0.0.0.0', port: 0 }),
      /loopback only/,
    );

    let rvcPolls = 0;
    const rvcSrv = http.createServer((req, res) => {
      if (req.url === '/health') {
        rvcPolls += 1;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, rvc: { activeRequests: rvcPolls < 2 ? 1 : 0 } }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise((r) => rvcSrv.listen(0, '127.0.0.1', r));
    const rvcPort = rvcSrv.address().port;

    let activeRuns = 0;
    let maxConcurrent = 0;
    let totalRuns = 0;
    const srv = createAudioEventsServer({
      config: {
        captionDtype: 'bfloat16',
        rvcCheckUrl: `http://127.0.0.1:${rvcPort}/health`,
        rvcWaitTimeoutMs: 5000,
      },
      host: '127.0.0.1',
      port: 0,
      log: () => {},
      analyzeRunner: async (payload) => {
        totalRuns += 1;
        activeRuns += 1;
        if (activeRuns > maxConcurrent) maxConcurrent = activeRuns;
        await sleep(30);
        activeRuns -= 1;
        return {
          ok: true,
          durationSec: 10,
          events: [{ label: 'Knock', labelZh: '敲门/拍门声', maxScore: 0.7, startSec: 1, endSec: 3, peakSec: 2, timeRange: '00:01-00:03', confidence: 'high' }],
          background: [],
          caption: `desc:${payload.prompt || 'default'}`,
          summaryText: 'summary',
          peakRssMb: 900,
        };
      },
    });
    const addr = await srv.listen();
    const baseUrl = `http://127.0.0.1:${addr.port}`;
    try {
      const h = await probeAudioEventsHealth({ cfg: { audio: { events: { enabled: true, workerUrl: baseUrl } } } });
      assert.equal(h.ok, true);
      assert.equal(h.reachable, true);

      const post = (jobId, prompt = '') => fetch(`${baseUrl}/analyze`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jobId, audioBase64: Buffer.from('fakewav').toString('base64'), format: 'wav', prompt }),
      }).then((r) => r.json());

      const [r1, r2] = await Promise.all([post('job-a', 'p1'), post('job-b', 'p2')]);
      assert.equal(r1.ok, true);
      assert.equal(r2.ok, true);
      assert.equal(maxConcurrent, 1, '并发请求必须严格串行排队');
      assert.ok(rvcPolls >= 2, 'RVC activeRequests>0 时应等待空闲后再运行');
      assert.ok(r1.rvcWaitedMs >= 500);

      const r1Cached = await post('job-a', 'p1');
      assert.equal(r1Cached.cached, true);
      assert.equal(totalRuns, 2, '同一 jobId 命中缓存不应重跑');

      // 直接测试 waitForRvcIdle 异常不崩溃
      const skipped = await waitForRvcIdle({ rvcCheckUrl: '' });
      assert.equal(skipped.skipped, true);
    } finally {
      await srv.close();
      await new Promise((r) => rvcSrv.close(r));
    }
  });

  await testCase('TestAudioEvents3: fetchBiliPlayStreams 最低码率选择、durl 兜底与 SSRF 校验', async () => {
    const validated = [];
    const streams = await fetchBiliPlayStreams({
      bvid: 'BV114CRzsEXy',
      cid: 12345,
      biliGetWbiFn: async () => ({
        dash: {
          audio: [
            { bandwidth: 320000, baseUrl: 'https://upos-sz-mirror.bilivideo.com/high.m4s' },
            { bandwidth: 66000, baseUrl: 'https://upos-sz-mirror.bilivideo.com/low.m4s' },
          ],
          video: [
            { id: 80, bandwidth: 2000000, width: 1920, height: 1080, baseUrl: 'https://upos-sz-mirror.bilivideo.com/1080p.m4s' },
            { id: 16, bandwidth: 250000, width: 640, height: 360, baseUrl: 'https://upos-sz-mirror.bilivideo.com/360p.m4s' },
          ],
        },
      }),
      validateUrlFn: async (u) => { validated.push(u); },
    });
    assert.equal(streams.audioUrl, 'https://upos-sz-mirror.bilivideo.com/low.m4s');
    assert.equal(streams.videoUrl, 'https://upos-sz-mirror.bilivideo.com/360p.m4s');
    assert.equal(streams.audioBandwidth, 66000);
    assert.equal(validated.length, 2);

    const durlStreams = await fetchBiliPlayStreams({
      bvid: 'BV114CRzsEXy',
      cid: 12345,
      biliGetWbiFn: async () => ({ quality: 16, durl: [{ url: 'https://upos-sz-mirror.bilivideo.com/full.flv' }] }),
      validateUrlFn: async () => {},
    });
    assert.equal(durlStreams.isDurlFallback, true);
    assert.equal(durlStreams.audioUrl, durlStreams.videoUrl);

    await assert.rejects(
      () => fetchBiliPlayStreams({
        bvid: 'BV114CRzsEXy',
        cid: 12345,
        biliGetWbiFn: async () => ({ dash: { audio: [{ bandwidth: 66000, baseUrl: 'http://127.0.0.1:8080/ssrf' }] } }),
      }),
      /内网|本机/,
    );
  });

  await testCase('TestAudioEvents4: extractBiliVideoClip 参数钳制、抽帧 __visionImages、字幕对照与临时文件清理', async () => {
    const clipRoot = fs.mkdtempSync(path.join(tmpRoot || os.tmpdir(), 'bili-clip-test-'));
    try {
      const ffCalls = [];
      const res = await extractBiliVideoClip({
        bvid: 'BV114CRzsEXy',
        biliDir: clipRoot,
        cfg: { audio: { events: { enabled: true } } },
        startSec: 5,
        durationSec: 120, // 应钳制到 60
        maxFrames: 99,    // 应钳制到 6
        fetchViewFn: async () => ({ aid: 1, cid: 2, title: '测试恐怖视频', duration: 300, owner: { name: 'UP主' } }),
        fetchPlayStreamsFn: async () => ({ audioUrl: 'https://cdn.example.com/a.m4s', videoUrl: 'https://cdn.example.com/v.m4s' }),
        fetchSubsFn: async () => ({ body: [{ from: 10, to: 12, content: '谁啊' }, { from: 95, to: 99, content: '不在范围内' }] }),
        ffmpegExec: async (_bin, args) => {
          ffCalls.push(args);
          const out = args[args.length - 1];
          if (out.endsWith('.wav')) {
            const wav = Buffer.alloc(1024);
            wav.write('RIFF', 0);
            wav.write('WAVE', 8);
            fs.writeFileSync(out, wav);
          } else if (out.includes('%02d.jpg')) {
            fs.writeFileSync(out.replace('%02d', '01'), Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
            fs.writeFileSync(out.replace('%02d', '02'), Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
          }
          return { stdout: '', stderr: '' };
        },
        analyzeEventsFn: async (p) => {
          assert.equal(p.maxDurationSec, 60);
          return {
            ok: true,
            events: [{ timeRange: '00:20-00:24', peakSec: 22, label: 'Knock', labelZh: '敲门/拍门声', maxScore: 0.72, confidence: 'high' }],
            background: [],
            caption: '听到急促敲门声',
            summaryText: '【音效时间轴】00:20-00:24 敲门/拍门声',
          };
        },
      });
      assert.equal(res.ok, true);
      assert.equal(res.durationSec, 60);
      assert.equal(res.framesCount, 2);
      assert.equal(res.__visionImages.length, 2);
      assert.equal(res.subtitles.length, 1);
      assert.ok(res.subtitles[0].includes('谁啊'));
      assert.equal(res.audioEvents.events[0].label, 'Knock');
      const framesArgIdx = ffCalls[0].indexOf('-frames:v');
      assert.equal(ffCalls[0][framesArgIdx + 1], '6', 'maxFrames 应被钳制为 6');
      const wavs = fs.readdirSync(path.join(clipRoot, 'clips')).filter((n) => n.endsWith('.wav'));
      assert.equal(wavs.length, 0, '分析后临时 WAV 必须立即清理');
    } finally {
      fs.rmSync(clipRoot, { recursive: true, force: true });
    }
  });

  await testCase('TestAudioEvents5: 工具注册表、media(audio_events/audio_status) 权限与 qq transcribe_audio(withEvents)', async () => {
    const allSpecs = app.registry.specs();
    const biliSpec = allSpecs.find((s) => s.name === 'bili');
    const mediaSpec = allSpecs.find((s) => s.name === 'media');
    assert.ok(biliSpec.actions.includes('video_clip'));
    assert.ok(mediaSpec.actions.includes('audio_events'));

    await assert.rejects(
      () => app.registry.execute('media', { action: 'audio_events', name: 'a.wav' }, { isOwner: false }),
      /权限不足/,
    );

    const statusRes = await app.registry.execute('media', { action: 'audio_status' }, { isOwner: true });
    assert.equal(statusRes.ok, true);
    assert.equal(typeof statusRes.eventsEnabled, 'boolean');
    assert.equal(typeof statusRes.eventsWorkerUrl, 'string');

    const wavFile = path.join(app.paths.filesDir, 'test-knock.wav');
    const buf = Buffer.alloc(128);
    buf.write('RIFF', 0);
    buf.write('WAVE', 8);
    fs.writeFileSync(wavFile, buf);
    const prevAudio = app.getConfig().audio;
    app.updateConfig({ audio: { ...(prevAudio || {}), events: { ...(prevAudio?.events || {}), enabled: false } } });
    try {
      const evDisabled = await app.registry.execute('media', { action: 'audio_events', name: 'test-knock.wav' }, { isOwner: true });
      assert.equal(evDisabled.ok, false);
      assert.equal(evDisabled.code, 'audio_events.disabled');

      // qq(transcribe_audio, withEvents: true) 在未配置音效 Worker 时不吞错，附带 audioEvents.disabled 状态
      const qKey = 'private:10001';
      const qSt = app.socialStore.get(qKey);
      app.socialStore.appendInbound(qKey, {
        userId: '10001',
        sender: '主人',
        messageId: 'mid-audio-ev-1',
        plain: '[文件: test-knock.wav]',
        files: [{ name: 'test-knock.wav', size: buf.length, url: wavFile }],
        isOwner: true,
      });
      const trRes = await app.registry.execute('qq', {
        action: 'transcribe_audio',
        key: qKey,
        token: qSt.agentToken,
        messageId: 'mid-audio-ev-1',
        withEvents: true,
      }, { conversationKey: qKey, isOwner: true });
      assert.ok(trRes.audioEvents && trRes.audioEvents.ok === false);
      assert.equal(trRes.audioEvents.code, 'audio_events.disabled');
    } finally {
      app.updateConfig({ audio: prevAudio });
      try { fs.unlinkSync(wavFile); } catch {}
    }
  });
}
