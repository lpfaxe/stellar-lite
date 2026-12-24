// Offline verification for Phase 5B (Video Analysis & Authorized Clip Sub-brain).
// Zero network access; isolated temp dataDir & heavyLockPath; uses real FFmpeg when available.
import assert from 'node:assert/strict';
import {currentDelegateRefs} from './subbrain-test-refs.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createStellarLiteApp } from '../core/app.js';
import { evaluateVisionBatchAck, parseVideoRequestMeta, registerVisionAck } from '../core/brain/subbrains/video-subbrain.js';
import { pendingVisionAckCount, clearVisionAcks } from '../core/video/vision-acks.js';
import { videoAttachmentRegistry } from '../core/qq/video-attachments.js';

globalThis.fetch = async () => { throw new Error('FORBIDDEN_NETWORK_CALL'); };

const ffmpegOk = (() => {
  const r = spawnSync('ffmpeg', ['-version'], { encoding: 'utf8', windowsHide: true });
  return !r.error && r.status === 0;
})();

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, label, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) { await new Promise((r) => setImmediate(r)); return; }
    await sleep(15);
  }
  throw new Error(`timeout waiting for: ${label}`);
}

function makeApp(label, subbrainAdapters = {}, extraSubbrains = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `p5b-${label}-`));
  const lockPath = path.join(dir, 'heavy.lock');
  const app = createStellarLiteApp({ dataDir: dir, subbrainAdapters });
  const cfg = app.getConfig();
  const id = '1000000001';
  Object.assign(cfg, {
    characterId: 'vela',
    ownerQQ: id,
    qq: { ...cfg.qq, enabled: true, debounceMs: 0 },
    snowluma: { enabled: true },
    media: { ...cfg.media, resources: { heavyLockPath: lockPath } },
    subbrains: { enabled: true, doc: true, video: true, search: false, ...extraSubbrains },
  });
  return { app, dir, id, key: 'private:' + id, cfg, lockPath };
}

function cleanupApp(ctx) {
  try { ctx.app.stop(); } catch {}
  try { videoAttachmentRegistry.reset(); } catch {}
  try { clearVisionAcks(); } catch {}
  try { fs.rmSync(ctx.dir, { recursive: true, force: true }); } catch {}
}

function makeFrame(id, mid, segments) {
  return JSON.stringify({
    post_type: 'message',
    message_type: 'private',
    self_id: 900000002,
    user_id: Number(id),
    message_id: mid,
    sender: { nickname: 'owner' },
    message: segments,
  });
}

let passed = 0;
async function run(name, fn) {
  await fn();
  passed += 1;
  console.log(`[PASS] ${name}`);
}

// Sanity check parser
{
  const m1 = parseVideoRequestMeta('帮我分析 BV1xx411c7mD p=2 第 40 秒讲了什么');
  assert.equal(m1.bvid, 'BV1xx411c7mD');
  assert.equal(m1.page, 2);
  assert.equal(m1.atSec, 40);
  const m2 = parseVideoRequestMeta('把 BV1xx411c7mD 从 10 秒剪 20 秒给我');
  assert.equal(m2.isClip, true);
  assert.equal(m2.startSec, 10);
  assert.equal(m2.durationSec, 20);
}

// V1: QQ vfile: attachment vertical loop -> unblocked chat -> honest visualUnderstood:false -> follow-up reuses watchRef
await run('V1 QQ video attachment vertical loop, unblocked chat, frame deviation honesty, follow-up reuse', async () => {
  let watchCalls = 0;
  let queryCalls = 0;
  let releaseWatch;
  const watchGate = new Promise((r) => { releaseWatch = r; });

  const mockDouyinService = {
    async watch(args, _ctx, { signal }) {
      watchCalls += 1;
      await watchGate;
      if (signal?.aborted) return { ok: false, code: 'douyin.cancelled', error: 'cancelled' };
      const ack = registerVisionAck(() => {});
      return {
        ok: true,
        status: 'ready',
        title: '测试长视频.mp4',
        watchRef: 'wref_v1_alpha',
        media: { durationSec: 1341, hasAudio: true },
        summary: {
          speech: [{ startSec: 10, text: '开场说明' }, { startSec: 610.7, text: '中段关键术语 ALPHA_610' }, { startSec: 1330, text: '结尾总结 TAIL_1330' }],
          ocr: [{ timeSec: 604, text: '屏幕标题 OCR_MID' }],
        },
        visualSelection: {
          images: [{ timeSec: 604, targetAtSec: 610.7, deltaSec: 6.7, exact: false }],
        },
        __visionImages: [{ mime: 'image/png', base64: 'AAAA' }],
        __visionAckIds: [ack],
      };
    },
    async query(args) {
      queryCalls += 1;
      return {
        ok: true,
        title: '测试长视频.mp4',
        watchRef: args.watchRef,
        media: { durationSec: 1341, hasAudio: true },
        hits: [{ timeSec: 610.7, axis: 'speech', text: '命中关键术语 ALPHA_610' }],
        visualSelection: {
          images: [{ timeSec: 604, targetAtSec: 610.7, deltaSec: 6.7, exact: false }],
        },
      };
    },
  };

  const ctx = makeApp('v1', { douyinService: mockDouyinService });
  try {
    const sent = [];
    ctx.app.onebot.sendPrivateMsg = async (_uid, segs) => {
      sent.push(segs.map((s) => s.data?.text || '').join(''));
      return { message_id: sent.length };
    };
    ctx.app.llmClient.chat = async (req) => {
      const dt = (req.tools || []).find((t) => t.function?.name === 'delegate_task');
      const last = String(req.messages.at(-1)?.content || '');
      if (dt && (last.includes('分析') || last.includes('第 610 秒'))) {
        const refs = currentDelegateRefs(req);
        return { message: { role: 'assistant', content: '', tool_calls: [{ id: 'tc_v_' + sent.length, type: 'function', function: { name: 'delegate_task', arguments: JSON.stringify({ kind: 'video', ...(refs.length ? { targetRefs: refs } : {}), atSec: last.includes('610') ? 610.7 : undefined }) } }] }, model: 'mock', usage: {} };
      }
      return { message: { role: 'assistant', content: 'CHAT_ALIVE_DURING_VIDEO' }, model: 'mock', usage: {} };
    };

    await ctx.app.qqWs._handleFrame(makeFrame(ctx.id, 'v1-m1', [
      { type: 'video', data: { name: '测试长视频.mp4', file_size: 4096, file_id: 'vf-1' } },
      { type: 'text', data: { text: ' 帮我分析这个视频讲了什么' } },
    ]));
    assert.ok(sent.some((s) => s.includes('（视频）已接单')), 'expected video acceptance');

    // Ordinary chat MUST finish while video analysis is parked
    await ctx.app.qqWs._handleFrame(makeFrame(ctx.id, 'v1-chat', [{ type: 'text', data: { text: '你在吗' } }]));
    assert.ok(sent.includes('CHAT_ALIVE_DURING_VIDEO'), 'chat must NOT block while video runs');

    releaseWatch();
    await waitFor(() => sent.some((s) => s.includes('副脑结果 #1（视频）')), 'video result delivered');
    const out = sent.find((s) => s.includes('副脑结果 #1（视频）'));
    assert.ok(out.includes('ALPHA_610') && out.includes('TAIL_1330'), 'mid & tail timeline facts preserved');
    assert.ok(out.includes('偏差 6.70s') && out.includes('近似'), 'approximate frame deviation honestly labelled');
    assert.ok(out.includes('visualUnderstood=false'), 'unverified vision honestly labelled');
    assert.equal(watchCalls, 1);

    // Follow-up MUST reuse watchRef without re-calling watch()
    await ctx.app.qqWs._handleFrame(makeFrame(ctx.id, 'v1-follow', [{ type: 'text', data: { text: '刚才视频里第 610 秒讲了什么' } }]));
    await waitFor(() => sent.some((s) => s.includes('副脑结果 #2（视频）')), 'video follow-up result');
    assert.equal(watchCalls, 1, 'watchRef reused, watch() NOT called again');
    assert.equal(queryCalls, 1, 'query() invoked for follow-up');
    assert.ok(sent.find((s) => s.includes('副脑结果 #2（视频）')).includes('ALPHA_610'));

    // Revoking original vfile: attachment MUST invalidate cached watchRef
    const cachedRef = ctx.app.subbrains.status().results.find((r) => r.num === 1)?.attachmentRef || null;
    const allFollow = await ctx.app.qqWs.ingestEvent({ key: ctx.key, userId: ctx.id, sender: 'owner', messageId: 'v1-rev-info', plain: '副脑进度' });
    assert.ok(allFollow);
    const vRefKey = ctx.app.socialStore.get(ctx.key).recentMessages.find((m) => m.videoAttachmentRefs?.length)?.videoAttachmentRefs[0]?.ref;
    assert.ok(vRefKey);
    videoAttachmentRegistry.revoke(vRefKey);
    assert.equal(ctx.app.subbrains.videoSubbrain._hasWatch(ctx.id, 'wref_v1_alpha'), false, 'revoked attachment invalidates watchRef');
  } finally { cleanupApp(ctx); }
});

// V2: Bilibili multi-part (BV... p=2) vs Douyin restricted link (metadata_only)
await run('V2 Bilibili multi-part analysis and Douyin restricted metadata_only honesty', async () => {
  const seenBili = [];
  const ctx = makeApp('v2', {
    biliAnalyzeFn: async ({ bvid, page }) => {
      seenBili.push({ bvid, page });
      return { ok: true, title: `B站分P_${bvid}_P${page}`, media: { durationSec: 120, hasAudio: true }, summary: { speech: [{ startSec: 12, text: `PART_${page}_FACT` }], ocr: [] } };
    },
    douyinService: {
      async watch() {
        return { ok: false, status: 'metadata_only', code: 'douyin.metadata_unavailable', sourceKind: 'douyin_link', error: '需要登录授权' };
      },
    },
  });
  try {
    const sent = [];
    ctx.app.onebot.sendPrivateMsg = async (_uid, segs) => { sent.push(segs.map((s) => s.data?.text || '').join('')); return { message_id: sent.length }; };
    ctx.app.llmClient.chat = async (req) => {
      const dt = (req.tools || []).find((t) => t.function?.name === 'delegate_task');
      if (dt) {
        const refs = currentDelegateRefs(req);
        return { message: { role: 'assistant', content: '', tool_calls: [{ id: 'tc1', type: 'function', function: { name: 'delegate_task', arguments: JSON.stringify({ kind: 'video', targetRefs: refs }) } }] }, model: 'mock', usage: {} };
      }
      return { message: { role: 'assistant', content: 'OK' }, model: 'mock', usage: {} };
    };

    await ctx.app.qqWs.ingestEvent({ key: ctx.key, userId: ctx.id, sender: 'owner', messageId: 'b1', plain: '帮我分析 BV1xx411c7mD p=2 讲了什么' });
    await waitFor(() => sent.some((s) => s.includes('PART_2_FACT')), 'bili p=2 done');
    assert.deepEqual(seenBili, [{ bvid: 'BV1xx411c7mD', page: 2 }]);

    await ctx.app.qqWs.ingestEvent({ key: ctx.key, userId: ctx.id, sender: 'owner', messageId: 'dy1', plain: '帮我分析这个抖音视频 https://v.douyin.com/abc123/' });
    await waitFor(() => sent.some((s) => s.includes('仅获取元数据/受限')), 'douyin restricted reported');
    assert.ok(sent.at(-1).includes('未下载原片，未编造'));
  } finally { cleanupApp(ctx); }
});

// V3: No-audio-track video warning
await run('V3 no-audio-track video clearly warns without fabricating speech', async () => {
  const ctx = makeApp('v3', {
    biliAnalyzeFn: async () => ({
      ok: true, title: '静音演示.mp4', media: { durationSec: 10, hasAudio: false },
      warnings: [{ code: 'video.no_audio' }],
      summary: { speech: [], ocr: [{ timeSec: 2, text: 'OCR_ONLY_LABEL' }] },
    }),
  });
  try {
    const sent = [];
    ctx.app.onebot.sendPrivateMsg = async (_uid, segs) => { sent.push(segs.map((s) => s.data?.text || '').join('')); return { message_id: sent.length }; };
    const offer = ctx.app.subbrains.offer({ key: ctx.key, userId: ctx.id, messageId: 'v3', plain: '帮我分析 BV1ab411c7mD 的画面' });
    await offer.start({ kind: 'video', targetRefs: offer.candidateRefs });
    await waitFor(() => sent.some((s) => s.includes('副脑结果 #1')), 'no-audio done');
    const out = sent.find((s) => s.includes('副脑结果 #1'));
    assert.ok(out.includes('无可用音轨') && out.includes('OCR_ONLY_LABEL'));
  } finally { cleanupApp(ctx); }
});

// V4: Whole-batch vision ACK rejects insufficient slots (never partial-acks!)
await run('V4 whole-batch vision ACK rejects insufficient image slots', async () => {
  clearVisionAcks();
  let ackFired = 0;
  const token = registerVisionAck(() => { ackFired += 1; });
  assert.equal(pendingVisionAckCount(), 1);

  const shortSlots = evaluateVisionBatchAck({
    images: [{ mime: 'image/png', base64: 'A' }, { mime: 'image/png', base64: 'B' }, { mime: 'image/png', base64: 'C' }],
    ackTokens: [token],
    availableSlots: 2,
    modelSucceeded: true,
  });
  assert.equal(shortSlots.acknowledged, false);
  assert.equal(shortSlots.visualUnderstood, false);
  assert.equal(shortSlots.reason, 'insufficient_image_slots');
  assert.equal(ackFired, 0, 'token MUST NOT be acknowledged on partial slot fit');
  assert.equal(pendingVisionAckCount(), 1, 'token remains pending');

  const fullFit = evaluateVisionBatchAck({
    images: [{ mime: 'image/png', base64: 'A' }, { mime: 'image/png', base64: 'B' }, { mime: 'image/png', base64: 'C' }],
    ackTokens: [token],
    availableSlots: 4,
    modelSucceeded: true,
  });
  assert.equal(fullFit.acknowledged, true);
  assert.equal(fullFit.visualUnderstood, true);
  assert.equal(ackFired, 1);
  assert.equal(pendingVisionAckCount(), 0);
});

// V5: Authorized clip mode + controlled dir + separate text/file receipts (no auto-publish)
await run('V5 authorized clip output, real FFmpeg when present, separate text and file receipts', async () => {
  const realClipBytes = [];
  const ctx = makeApp('v5', {
    biliClipFn: async ({ startSec, durationSec, outPath, outName }) => {
      if (ffmpegOk) {
        const srcMp4 = path.join(os.tmpdir(), `p5b-src-${Date.now()}.mp4`);
        const g = spawnSync('ffmpeg', ['-hide_banner', '-nostdin', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=blue:s=160x90:r=10:d=5', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', srcMp4], { windowsHide: true });
        assert.equal(g.status, 0);
        const c = spawnSync('ffmpeg', ['-hide_banner', '-nostdin', '-loglevel', 'error', '-y', '-ss', String(startSec), '-i', srcMp4, '-t', String(durationSec), '-c', 'copy', outPath], { windowsHide: true });
        assert.equal(c.status, 0);
        fs.unlinkSync(srcMp4);
      } else {
        fs.writeFileSync(outPath, Buffer.from('FAKE_MP4'));
      }
      const bytes = fs.statSync(outPath).size;
      realClipBytes.push({ outPath, outName, bytes });
      return { ok: true, path: outPath, name: outName, bytes };
    },
  });
  try {
    assert.equal(typeof ctx.app.onebot.sendPrivateFile, 'undefined', 'production OneBotClient has no sendPrivateFile');
    assert.equal(typeof ctx.app.onebot.uploadPrivateFile, 'function', 'production OneBotClient exposes uploadPrivateFile');
    const sentText = [];
    const uploadedFiles = [];
    let dropFileReceipt = true;
    ctx.app.onebot.call = async (action, params) => {
      if (action === 'send_private_msg') {
        const text = Array.isArray(params.message) ? params.message.map((s) => s.data?.text || '').join('') : String(params.message || '');
        sentText.push(text);
        return { message_id: sentText.length };
      }
      if (action === 'upload_private_file') {
        assert.equal(String(params.user_id), ctx.id);
        assert.equal(params.upload_file, true);
        assert.ok(String(params.file || '').startsWith('base64://'), 'clip must upload base64:// bytes');
        uploadedFiles.push({ name: params.name, bytes: Buffer.from(params.file.slice(9), 'base64') });
        return dropFileReceipt ? {} : { file_id: 'fid_clip_900' };
      }
      throw new Error(`unexpected OneBot action: ${action}`);
    };

    const badRange = ctx.app.subbrains.offer({ key: ctx.key, userId: ctx.id, messageId: 'c-bad', plain: '把 BV1xx411c7mD 从 0 秒剪 999 秒给我' });
    await badRange.start({ kind: 'video', mode: 'clip', targetRefs: badRange.candidateRefs, startSec: 0, durationSec: 999 });
    await waitFor(() => sentText.some((s) => s.includes('剪辑范围无效或超限')), 'invalid range refused');

    const goodClip = ctx.app.subbrains.offer({ key: ctx.key, userId: ctx.id, messageId: 'c-ok', plain: '把 BV1xx411c7mD 从 1 秒剪 2 秒给我' });
    await goodClip.start({ kind: 'video', mode: 'clip', targetRefs: goodClip.candidateRefs, startSec: 1, durationSec: 2 });
    await waitFor(() => uploadedFiles.length === 1 && ctx.app.subbrains.status().activeCount === 0, 'clip delivered');
    assert.equal(realClipBytes.length, 1);
    assert.ok(realClipBytes[0].outPath.includes('subbrain-clips'), 'saved inside controlled subbrain-clips dir');
    assert.ok(realClipBytes[0].bytes > 0);
    assert.deepEqual(uploadedFiles[0].bytes, fs.readFileSync(realClipBytes[0].outPath), 'uploaded clip bytes match exact disk artifact');
    const resRec = ctx.app.subbrains.status().results[0];
    assert.equal(resRec.textConfirmed, true, 'text receipt confirmed');
    assert.equal(resRec.fileConfirmed, false, 'file receipt honestly unconfirmed when file_id missing');
    assert.equal(resRec.state, 'unconfirmed_frozen');
    await ctx.app.qqWs.ingestEvent({ key: ctx.key, userId: ctx.id, sender: 'owner', messageId: 'prog-v5', plain: '副脑进度' });
    assert.match(sentText.at(-1), /正文已确认，文件发送未确认/);

    // Manual owner file retrieval via 「副脑文件 #2」 confirms file_id!
    dropFileReceipt = false;
    await ctx.app.qqWs.ingestEvent({ key: ctx.key, userId: ctx.id, sender: 'owner', messageId: 'get-clip-v5', plain: `副脑文件 #${resRec.num}` });
    assert.equal(uploadedFiles.length, 2, 'manual file retrieval uploaded clip');
    const updatedRec = ctx.app.subbrains.status().results[0];
    assert.equal(updatedRec.fileConfirmed, true);
    assert.equal(updatedRec.fileReceiptId, 'fid_clip_900');
    assert.equal(updatedRec.state, 'confirmed');
  } finally { cleanupApp(ctx); }
});

// V6: Cancellation, download interruption, heavy queue cap, default-OFF compatibility
await run('V6 cancel mid-analysis, download failure, queue cap, default-OFF', async () => {
  let releaseHang;
  const hangGate = new Promise((r) => { releaseHang = r; });
  const ctx = makeApp('v6', {
    biliAnalyzeFn: async ({ bvid, signal }) => {
      if (bvid === 'BV1fail411c7') return { ok: false, code: 'download_interrupted', error: '下载中断' };
      await hangGate;
      if (signal?.aborted) return { ok: false, code: 'video_cancelled', error: 'cancelled' };
      return { ok: true, title: 'LATE', media: { durationSec: 10, hasAudio: true }, summary: { speech: [{ startSec: 1, text: 'LATE_LEAK' }], ocr: [] } };
    },
  });
  try {
    const sent = [];
    ctx.app.onebot.sendPrivateMsg = async (_uid, segs) => { sent.push(segs.map((s) => s.data?.text || '').join('')); return { message_id: sent.length }; };

    // Download interruption surfaces clearly
    const oFail = ctx.app.subbrains.offer({ key: ctx.key, userId: ctx.id, messageId: 'vf', plain: '分析 BV1fail411c7' });
    await oFail.start({ kind: 'video', targetRefs: oFail.candidateRefs });
    await waitFor(() => sent.some((s) => s.includes('下载中断')), 'download failure reported');

    // Fill heavy pool (1 running + 2 queued; 4th refused) & cancel running
    const rs = [];
    for (let i = 1; i <= 4; i += 1) {
      const o = ctx.app.subbrains.offer({ key: ctx.key, userId: ctx.id, messageId: 'vq' + i, plain: `分析 BV1hang411c${i}` });
      rs.push(await o.start({ kind: 'video', targetRefs: o.candidateRefs }));
    }
    assert.equal(rs[0].accepted, true);
    assert.equal(rs[1].accepted, true);
    assert.equal(rs[2].accepted, true);
    assert.equal(rs[3].accepted, false);
    assert.equal(rs[3].code, 'queue_full');

    await ctx.app.qqWs.ingestEvent({ key: ctx.key, userId: ctx.id, sender: 'owner', messageId: 'vcancel', plain: `取消副脑 #${rs[0].taskNum}` });
    ctx.app.eventBus.stop('test');
    ctx.app.eventBus.resume();
    releaseHang();
    await sleep(60);
    assert.ok(!sent.some((s) => s.includes('LATE_LEAK')), 'late output from cancelled video MUST NOT be delivered');
  } finally { cleanupApp(ctx); }

  const ctxOff = makeApp('v6-off', {}, { enabled: false, video: false });
  try {
    assert.equal(ctxOff.app.subbrains.offer({ key: ctxOff.key, userId: ctxOff.id, messageId: 'off', plain: '分析 BV1xx411c7mD' }), null);
  } finally { cleanupApp(ctxOff); }
});

console.log(`SUBBRAIN_VIDEO_OK passed=${passed} failed=0 ffmpeg=${ffmpegOk}`);
process.exit(0);
