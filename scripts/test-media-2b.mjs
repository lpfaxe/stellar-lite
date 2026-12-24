import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  HeavyTaskQueue, resolveCpuThreads, DEFAULT_HEAVY_THREADS,
} from '../core/media/resource-coordinator.js';
import { MediaCache, buildMediaCacheKey, canonicalJson } from '../core/media/media-cache.js';
import { probeLocalMediaCapabilities } from '../core/media/local-capabilities.js';
import { planAudioChunks, transcribeAudioChunks } from '../core/media/chunked-transcribe.js';
import { transcribeAudio } from '../tools/media/audio-transcribe.js';
import { runLocalOcrFrames } from '../core/media/ocr-local.js';
import { mergeMediaEvidence } from '../core/media/evidence-merge.js';
import { runMedia2bSyntheticBenchmark } from './benchmark-media-2b.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const GiB = 1024 * 1024 * 1024;
async function waitUntil(fn, timeoutMs = 3000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (fn()) return true;
    await sleep(5);
  }
  return false;
}
function listFiles(dir) {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) out.push(...listFiles(full));
    else out.push(full);
  }
  return out;
}
function writeSilenceWav(file, seconds, sampleRate = 16000) {
  const samples = Math.max(1, Math.round(seconds * sampleRate));
  const dataBytes = samples * 2;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write('RIFF', 0, 'ascii'); buf.writeUInt32LE(36 + dataBytes, 4); buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii'); buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24); buf.writeUInt32LE(sampleRate * 2, 28); buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii'); buf.writeUInt32LE(dataBytes, 40);
  fs.writeFileSync(file, buf);
  return buf.length;
}

export async function runMedia2bTests({ testCase, tmpRoot }) {
  const baseTmp = fs.mkdtempSync(path.join(tmpRoot || os.tmpdir(), 'media-2b-'));
  let seq = 0;
  const freshDir = (name) => { const d = path.join(baseTmp, `${String(++seq).padStart(2, '0')}-${name}`); fs.mkdirSync(d, { recursive: true }); return d; };

  await testCase('TestMedia2B1: 共享重任务锁/并发1/线程钳制/优先级/电池延后/去重/暂停恢复/取消/超时/持久恢复', async () => {
    assert.equal(DEFAULT_HEAVY_THREADS, 2);
    assert.equal(resolveCpuThreads({}), 2);
    assert.equal(resolveCpuThreads({ media: { resources: { cpuThreads: 99 } } }), 3);
    assert.equal(resolveCpuThreads({ media: { resources: { cpuThreads: 0 } } }), 1);
    assert.equal(resolveCpuThreads({ media: { resources: { cpuThreads: 'bogus' } } }), 2);

    const dir = freshDir('queue');
    const lockPath = path.join(dir, 'heavy.lock');
    let globalActive = 0, maxGlobal = 0;
    const work = (name, ms) => async (ctx) => {
      globalActive += 1; maxGlobal = Math.max(maxGlobal, globalActive);
      try { await sleep(ms); return { name, threads: ctx.threads, id: ctx.id }; }
      finally { globalActive -= 1; }
    };
    const qa = new HeavyTaskQueue({ lockPath, roleId: 'cetus', threads: 2, lockRetryMs: 4, heartbeatMs: 1000 });
    const qb = new HeavyTaskQueue({ lockPath, roleId: 'vela', threads: 2, lockRetryMs: 4, heartbeatMs: 1000 });
    const [oa, ob] = await Promise.all([
      qa.run({ kind: 'probe', run: work('a', 35) }),
      qb.run({ kind: 'probe', run: work('b', 35) }),
    ]);
    assert.equal(oa.status, 'done'); assert.equal(ob.status, 'done');
    assert.equal(maxGlobal, 1, 'two roles must never exceed one global heavy task');
    assert.equal(oa.result.threads, 2); assert.equal(ob.result.threads, 2);
    assert.equal(fs.existsSync(lockPath), false, 'lock file is released after completion');
    qa.dispose(); qb.dispose();

    // priority: high priority waiting job runs before lower priority ones
    const qp = new HeavyTaskQueue({ lockPath, roleId: 'cetus', lockRetryMs: 4, heartbeatMs: 1000 });
    let releaseGate; const gate = new Promise((r) => { releaseGate = r; });
    const first = qp.submit({ priority: 50, run: async () => { await gate; return 'first'; } });
    assert.ok(await waitUntil(() => qp.stats().active === 1), 'first job starts');
    const order = [];
    const low = qp.submit({ priority: 90, auto: false, run: async () => { order.push('low'); return 'low'; } });
    const high = qp.submit({ priority: 1, auto: false, run: async () => { order.push('high'); return 'high'; } });
    releaseGate();
    const [rf, rh, rl] = await Promise.all([first.promise, high.promise, low.promise]);
    assert.equal(rf.status, 'done'); assert.equal(rh.result, 'high'); assert.equal(rl.result, 'low');
    assert.deepEqual(order, ['high', 'low']);
    qp.dispose();

    // battery defers only automatic heavy jobs; interactive job still runs. No power-plan writes.
    let onBattery = true; let autoRuns = 0; let manualRuns = 0;
    const qbat = new HeavyTaskQueue({
      lockPath, roleId: 'cetus', lockRetryMs: 4, heartbeatMs: 1000, deferRetryMs: 15, powerStatusCacheMs: 0,
      getPowerStatus: async () => ({ onBattery, source: 'injected-test' }),
      threads: 2,
    });
    const autoTask = qbat.submit({ id: 'auto-job', auto: true, run: async () => { autoRuns += 1; return 'auto'; } });
    const manualTask = qbat.submit({ id: 'manual-job', auto: false, priority: 0, run: async () => { manualRuns += 1; return 'manual'; } });
    const manualOutcome = await manualTask.promise;
    assert.equal(manualOutcome.status, 'done'); assert.equal(manualRuns, 1);
    await sleep(25);
    assert.equal(autoRuns, 0, 'automatic job waited while on battery');
    const autoEntry = qbat.stats().entries.find((e) => e.id === 'auto-job');
    assert.equal(autoEntry.status, 'deferred'); assert.equal(autoEntry.reason, 'battery');
    onBattery = false;
    const autoOutcome = await autoTask.promise;
    assert.equal(autoOutcome.status, 'done'); assert.equal(autoRuns, 1);
    qbat.dispose();

    // dedupe active task; after completion the same key may run again
    const q = new HeavyTaskQueue({ lockPath, roleId: 'cetus', lockRetryMs: 4, heartbeatMs: 1000 });
    let dedupeRuns = 0; let releaseDedupe; const dedupeGate = new Promise((r) => { releaseDedupe = r; });
    const d1 = q.submit({ dedupeKey: 'same-work', run: async () => { dedupeRuns += 1; await dedupeGate; return 'v1'; } });
    const d2 = q.submit({ dedupeKey: 'same-work', run: async () => { dedupeRuns += 100; return 'v2'; } });
    assert.equal(d2.deduped, true); assert.equal(d2.id, d1.id); assert.equal(d2.promise, d1.promise);
    releaseDedupe();
    const [od1, od2] = await Promise.all([d1.promise, d2.promise]);
    assert.equal(od1.status, 'done'); assert.equal(od1.result, 'v1'); assert.equal(od2.result, 'v1'); assert.equal(dedupeRuns, 1);
    const d3 = q.submit({ dedupeKey: 'same-work', run: async () => { dedupeRuns += 1; return 'v3'; } });
    assert.equal(d3.deduped, false);
    const od3 = await d3.promise; assert.equal(od3.result, 'v3'); assert.equal(dedupeRuns, 2);

    // pause -> checkpoint -> resume continues from checkpoint
    const seen = []; let pauseAttempts = 0;
    const p1 = q.submit({
      id: 'pause-job',
      run: async (ctx) => {
        pauseAttempts += 1;
        let step = Number(ctx.getCheckpoint()?.step) || 0;
        for (; step < 5; step += 1) {
          if (ctx.signal.aborted) throw ctx.signal.reason || Object.assign(new Error('aborted'), { code: 'TASK_ABORTED' });
          await sleep(4);
          if (ctx.signal.aborted) throw ctx.signal.reason || Object.assign(new Error('aborted'), { code: 'TASK_ABORTED' });
          seen.push(step);
          ctx.checkpoint({ step: step + 1 });
        }
        return { steps: step };
      },
    });
    assert.ok(await waitUntil(() => seen.includes(1)), 'pause job progresses to checkpoint');
    assert.equal(q.pause('pause-job'), true);
    assert.ok(await waitUntil(() => q.stats().entries.find((e) => e.id === 'pause-job')?.status === 'paused' && q.stats().active === 0), 'pause observed');
    assert.equal(pauseAttempts, 1);
    assert.equal(q.resume('pause-job'), true);
    const po = await p1.promise;
    assert.equal(po.status, 'done'); assert.equal(po.result.steps, 5);
    assert.equal(pauseAttempts, 2);
    assert.deepEqual([...new Set(seen)].sort((a, b) => a - b), [0, 1, 2, 3, 4]);

    // cancel
    const c1 = q.submit({ id: 'cancel-job', run: (ctx) => new Promise((_, reject) => {
      ctx.signal.addEventListener('abort', () => reject(ctx.signal.reason || new Error('aborted')), { once: true });
    }) });
    assert.ok(await waitUntil(() => q.stats().entries.find((e) => e.id === 'cancel-job')?.status === 'running'));
    assert.equal(q.cancel('cancel-job'), true);
    const co = await c1.promise; assert.equal(co.status, 'cancelled');

    // timeout
    const t1 = q.submit({ id: 'timeout-job', timeoutMs: 25, run: (ctx) => new Promise((_, reject) => {
      ctx.signal.addEventListener('abort', () => reject(ctx.signal.reason || new Error('aborted')), { once: true });
    }) });
    const to = await t1.promise; assert.equal(to.status, 'timeout');
    const qstat = q.stats(); assert.equal(qstat.active, 0);

    // persisted pause + recover with executor registry in a new queue instance
    const sdir = freshDir('persist');
    const stateFile = path.join(sdir, 'heavy-queue.json');
    const lock2 = path.join(sdir, 'heavy.lock');
    const q1 = new HeavyTaskQueue({ stateFile, lockPath: lock2, roleId: 'cetus', lockRetryMs: 4, heartbeatMs: 1000 });
    const pt = q1.submit({ id: 'persist-me', kind: 'echo', auto: false, payload: { x: 42 }, run: async (ctx) => {
      ctx.checkpoint({ mark: 'before-pause' });
      await new Promise((_, reject) => ctx.signal.addEventListener('abort', () => reject(ctx.signal.reason || new Error('aborted')), { once: true }));
      return null;
    } });
    assert.ok(await waitUntil(() => q1.stats().entries.find((e) => e.id === 'persist-me')?.status === 'running'));
    assert.equal(q1.pause('persist-me'), true);
    assert.ok(await waitUntil(() => q1.stats().entries.find((e) => e.id === 'persist-me')?.status === 'paused' && q1.stats().active === 0));
    q1.dispose();
    await sleep(10);
    const rawState = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    assert.equal(rawState.entries.some((e) => e.id === 'persist-me' && e.status === 'paused'), true);
    assert.equal(JSON.stringify(rawState).includes('function'), false);
    const q2 = new HeavyTaskQueue({ stateFile, lockPath: lock2, roleId: 'cetus', lockRetryMs: 4, heartbeatMs: 1000 });
    q2.registerExecutor('echo', async (payload, ctx) => ({ x: payload.x, hadCheckpoint: Boolean(ctx.getCheckpoint()?.mark) }));
    const recovered = await q2.recover();
    assert.equal(recovered.length, 1); assert.equal(recovered[0].id, 'persist-me');
    const ro = await recovered[0].promise;
    assert.equal(ro.status, 'done'); assert.equal(ro.result.x, 42); assert.equal(ro.result.hadCheckpoint, true);
    q2.dispose();
    q.dispose();
    await sleep(10);
  });

  await testCase('TestMedia2B2: 缓存键/公开跨角色共享/私人隔离/命中再校验/2GiB软限LRU只删自有/低磁盘暂停大文件', async () => {
    const dir = freshDir('cache');
    const shared = path.join(dir, 'shared-public');
    const base = { contentVersion: 'sha256:content-v1', cid: 'cid-1001', algorithm: 'test-algo-v1', params: { b: 2, a: 1, nested: { y: 2, x: 1 } } };
    const kA = buildMediaCacheKey({ ...base, scope: 'public' });
    const kB = buildMediaCacheKey({ ...base, scope: 'public', roleId: 'cetus' });
    assert.equal(kA.id, kB.id, 'public key must not contain role identity');
    assert.equal(JSON.stringify(kA.material).includes('cetus'), false);
    assert.equal(buildMediaCacheKey({ ...base, params: { a: 1, b: 2, nested: { x: 1, y: 2 } }, scope: 'public' }).id, kA.id, 'params canonicalized');
    assert.notEqual(buildMediaCacheKey({ ...base, scope: 'public', contentVersion: 'sha256:content-v2' }).id, kA.id);
    assert.notEqual(buildMediaCacheKey({ ...base, scope: 'public', cid: 'cid-other' }).id, kA.id);
    assert.notEqual(buildMediaCacheKey({ ...base, scope: 'public', algorithm: 'test-algo-v2' }).id, kA.id);
    assert.notEqual(buildMediaCacheKey({ ...base, scope: 'public', params: { a: 9 } }).id, kA.id);
    const privA = buildMediaCacheKey({ ...base, scope: 'private', roleId: 'cetus' });
    const privB = buildMediaCacheKey({ ...base, scope: 'private', roleId: 'vela' });
    assert.notEqual(privA.id, privB.id);
    assert.equal(canonicalJson({ b: 2, a: 1 }), '{"a":1,"b":2}');

    const a = new MediaCache({ cacheDir: path.join(dir, 'cache-cetus'), sharedPublicDir: shared, roleId: 'cetus', getFreeBytes: () => 20 * GiB });
    const b = new MediaCache({ cacheDir: path.join(dir, 'cache-vela'), sharedPublicDir: shared, roleId: 'vela', getFreeBytes: () => 20 * GiB });
    const pub1 = await a.put({ ...base, scope: 'public', value: { text: '公开的同一结果' } });
    assert.equal(pub1.ok, true); assert.equal(pub1.stored, true);
    const hitB = await b.get({ ...base, scope: 'public' });
    assert.equal(hitB.hit, true); assert.equal(hitB.value.text, '公开的同一结果');
    const hitA = await a.get({ ...base, scope: 'public' });
    assert.equal(hitA.hit, true);

    const privPutA = await a.put({ ...base, scope: 'private', roleId: 'cetus', value: { text: 'cetus 私密转写' } });
    assert.equal(privPutA.ok, true);
    assert.equal((await b.get({ ...base, scope: 'private', roleId: 'vela' })).hit, false);
    const wrongRole = await b.get({ ...base, scope: 'private', roleId: 'cetus' });
    assert.equal(wrongRole.hit, false); assert.equal(wrongRole.reason, 'scope_mismatch');
    assert.equal((await a.get({ ...base, scope: 'private', roleId: 'cetus' })).value.text, 'cetus 私密转写');
    const denied = await b.put({ ...base, scope: 'private', roleId: 'cetus', value: { text: 'bad' } });
    assert.equal(denied.ok, false); assert.equal(denied.code, 'cache.scope_denied');

    const sharedFiles = listFiles(shared);
    const sharedText = sharedFiles.map((f) => fs.readFileSync(f, 'utf8')).join('\n');
    assert.equal(sharedText.includes('cetus 私密转写'), false, 'private value must never be stored in shared public root');
    assert.equal(sharedText.includes('cetus'), false, 'public entries must be identity-free');
    assert.equal(listFiles(path.join(dir, 'cache-cetus')).some((f) => fs.readFileSync(f, 'utf8').includes('cetus 私密转写')), true);

    // tampered scope/role metadata is rejected on hit (access scope revalidated)
    const pubEntry = sharedFiles.find((f) => f.endsWith('.json') && path.basename(f) !== 'index.json');
    assert.ok(pubEntry);
    const env = JSON.parse(fs.readFileSync(pubEntry, 'utf8'));
    assert.equal(env.owner, 'stellar-media-cache'); assert.equal(env.roleId, undefined); assert.equal(env.regenerable, true);
    env.scope = 'private'; env.roleId = 'vela';
    fs.writeFileSync(pubEntry, JSON.stringify(env));
    const tampered = await b.get({ ...base, scope: 'public' });
    assert.equal(tampered.hit, false);
    assert.equal(tampered.reason, 'scope_mismatch');

    // LRU soft-limit eviction: only module-owned regenerable entries, untracked files untouched
    const edir = freshDir('evict');
    const sentinel = path.join(edir, 'attachments-original.bin');
    fs.writeFileSync(sentinel, 'do-not-delete');
    fs.mkdirSync(path.join(edir, 'notes-backup'), { recursive: true });
    const note = path.join(edir, 'notes-backup', 'note.txt'); fs.writeFileSync(note, 'keep note');
    const c1 = new MediaCache({ cacheDir: edir, roleId: 'cetus', softLimitBytes: 100 * 1024 * 1024, getFreeBytes: () => 20 * GiB });
    const r1 = await c1.put({ ...base, scope: 'private', roleId: 'cetus', value: { text: 'one-'.repeat(80) } });
    assert.equal(r1.ok, true);
    const r2 = await c1.put({ ...base, contentVersion: 'sha256:content-v2', scope: 'private', roleId: 'cetus', value: { text: 'two-'.repeat(80) } });
    assert.equal(r2.ok, true);
    assert.ok(r1.bytes > 200 && r2.bytes > 200);
    const softLimit = Math.max(r1.bytes, r2.bytes) * 2 + 120;
    const c2 = new MediaCache({ cacheDir: edir, roleId: 'cetus', softLimitBytes: softLimit, getFreeBytes: () => 20 * GiB });
    const r3 = await c2.put({ ...base, contentVersion: 'sha256:content-v3', scope: 'private', roleId: 'cetus', value: { text: 'three-'.repeat(80) } });
    assert.equal(r3.ok, true);
    assert.equal(r3.evicted.includes(r1.id), true);
    assert.equal((await c2.get({ ...base, scope: 'private', roleId: 'cetus' })).hit, false);
    assert.equal((await c2.get({ ...base, contentVersion: 'sha256:content-v2', scope: 'private', roleId: 'cetus' })).hit, true);
    assert.equal(fs.existsSync(sentinel), true); assert.equal(fs.readFileSync(sentinel, 'utf8'), 'do-not-delete');
    assert.equal(fs.existsSync(note), true);
    const st = await c2.stats();
    assert.ok(st.bytes <= softLimit, 'indexed module bytes stay within soft limit');

    // low disk guard blocks only new large entries
    const gdir = freshDir('diskguard');
    let free = 5 * GiB;
    const cg = new MediaCache({ cacheDir: gdir, roleId: 'cetus', softLimitBytes: 10 * 1024 * 1024, minFreeDiskBytes: 10 * GiB, largeFileBytes: 1000, getFreeBytes: () => free });
    const big = await cg.put({ ...base, scope: 'private', roleId: 'cetus', value: { blob: 'z'.repeat(3000) } });
    assert.equal(big.ok, false); assert.equal(big.code, 'cache.low_disk'); assert.equal(big.stored, false);
    assert.equal((await cg.get({ ...base, scope: 'private', roleId: 'cetus' })).hit, false);
    const small = await cg.put({ ...base, cid: 'small', scope: 'private', roleId: 'cetus', value: { text: 'tiny' } });
    assert.equal(small.ok, true, 'small entries still allowed when low disk');
    free = 20 * GiB;
    const big2 = await cg.put({ ...base, scope: 'private', roleId: 'cetus', value: { blob: 'z'.repeat(3000) } });
    assert.equal(big2.ok, true);
  });

  await testCase('TestMedia2B3: 能力探测只读/无密钥泄漏/不把8792当ASR/缺依赖不冒充健康', async () => {
    const secret = 'sk-fixture-only-synthetic-redaction-0-0000000000';
    const calls = [];
    const fakeExec = async (file, args) => {
      calls.push(file);
      if ((args || [])[0] === '-version' && /ffmpeg/i.test(path.basename(file)) && !/ffprobe/i.test(file)) return { stdout: 'ffmpeg version 9.9-test\n', stderr: '' };
      if ((args || [])[0] === '-version' && /ffprobe/i.test(file)) return { stdout: 'ffprobe version 9.9-test\n', stderr: '' };
      const e = Object.assign(new Error('spawn ' + file + ' ENOENT'), { code: 'ENOENT' }); throw e;
    };
    const fetchCalls = [];
    const fakeFetch = async (url) => {
      fetchCalls.push(String(url));
      if (!String(url).endsWith('/health')) throw new Error('unexpected fetch ' + url);
      return new Response(JSON.stringify({ ok: true, busy: false, queueLength: 0, engines: { sed: 'mispeech/ced-base (ONNX)', caption: 'mispeech/midashenglm-0.6b (float32)' } }), { status: 200, headers: { 'content-type': 'application/json' } });
    };
    const cfg = {
      audio: {
        enabled: true,
        localCmd: 'stellar_media2b_definitely_missing_command_xyz',
        asr: { baseUrl: 'https://user:' + secret + '@api.invalid.example/v1?token=' + secret, apiKey: secret, model: 'test-model' },
        events: { enabled: true, workerUrl: 'http://127.0.0.1:8792' },
      },
      ocr: { provider: 'auto', apiKey: secret, apiUrl: 'https://ocr.invalid.example/' + secret },
    };
    const cap = await probeLocalMediaCapabilities({ cfg, execFileImpl: fakeExec, fetchImpl: fakeFetch });
    assert.equal(cap.ffmpeg.available, true); assert.match(cap.ffmpeg.version, /ffmpeg version 9\.9-test/);
    assert.equal(cap.ffprobe.available, true);
    assert.equal(cap.events.ok, true); assert.equal(cap.events.reachable, true);
    assert.equal(cap.events.asrCapable, false, 'healthy SED/caption worker is not ASR');
    assert.equal(cap.audio.localCmdConfigured, true); assert.equal(cap.audio.localCmdAvailable, false);
    assert.equal(cap.audio.localReady, false);
    assert.equal(cap.audio.remoteAsrConfigured, true);
    assert.equal(cap.ocr.localAvailable, false); assert.equal(cap.ocr.remoteConfigured, true); assert.equal(cap.ocr.remoteProbed, false);
    assert.equal(fetchCalls.length, 1, 'only loopback worker /health is probed; never remote ASR/OCR');
    const dumped = JSON.stringify(cap);
    for (const forbidden of [secret, 'api.invalid.example', 'ocr.invalid.example', 'Bearer ']) {
      assert.equal(dumped.includes(forbidden), false, 'capability output must not leak ' + forbidden);
    }
    const cap2 = await probeLocalMediaCapabilities({
      cfg: { audio: { events: { enabled: true, workerUrl: 'http://127.0.0.1:8792' } } },
      execFileImpl: async () => ({ stdout: '', stderr: '' }),
      fetchImpl: async () => { throw new Error('connect ECONNREFUSED'); },
    });
    assert.equal(cap2.events.ok, false); assert.equal(cap2.events.reachable, false);
    assert.equal(cap2.audio.localReady, false);
  });

  await testCase('TestMedia2B4: 20-30秒分块/真FFmpeg切块/缺失降级/部分失败不冒充完整/缓存续跑/边界合并/工具接线', async () => {
    const dir = freshDir('chunk');
    assert.equal(planAudioChunks(60, { chunkSec: 24, overlapSec: 1 }).map((c) => [c.startSec, c.endSec]).join('|'), '0,24|23,47|46,60');
    assert.equal(planAudioChunks(60, { chunkSec: 99, overlapSec: 0 })[0].endSec, 30, 'chunkSec clamped to max 30');
    assert.equal(planAudioChunks(60, { chunkSec: 5, overlapSec: 0 })[0].endSec, 20, 'chunkSec clamped to min 20');
    assert.equal(planAudioChunks(12, { chunkSec: 24, overlapSec: 1 }).length, 1);
    const wav = path.join(dir, 'silence60.wav');
    const wavBytes = writeSilenceWav(wav, 60);
    assert.ok(wavBytes > 1_000_000);
    const ffmpegOk = spawnSync('ffmpeg', ['-version'], { windowsHide: true }).status === 0;

    if (ffmpegOk) {
      const seenChunks = [];
      const res = await transcribeAudioChunks({
        filePath: wav, durationSec: 60, language: 'zh',
        cfg: { audio: { chunked: { chunkSec: 24, overlapSec: 1, timeoutMs: 20000 } } },
        runCommand: async (chunkPath, language, ctx) => {
          const st = fs.statSync(chunkPath);
          assert.ok(st.size > 44, 'ffmpeg produced a wav chunk');
          seenChunks.push(ctx.chunk);
          return { text: '第' + ctx.chunk.index + '段', segments: [{ startSec: 1, endSec: 2, text: '第' + ctx.chunk.index + '段' }] };
        },
      });
      assert.equal(res.ok, true, JSON.stringify(res.error || res.code || ''));
      assert.equal(res.chunks.length, 3); assert.equal(seenChunks.length, 3);
      assert.equal(seenChunks[0].index, 0); assert.equal(seenChunks[1].index, 1); assert.ok(Math.abs(seenChunks[1].startSec - 23) < 1e-9);
      assert.equal(res.segments.length, 3);
      assert.ok(Math.abs(res.segments[1].startSec - 24) < 1e-9, 'segment time is absolute (23+1)');
      assert.equal(res.provider.startsWith('asr:local'), true);
      assert.ok(res.coverage.processedSec >= 59.99);
      assert.equal(res.stats.chunkCount, 3);
    } else {
      assert.fail('ffmpeg should be present for this machine; real chunk test skipped would hide wiring');
    }

    const missing = await transcribeAudioChunks({ filePath: wav, durationSec: 60, cfg: { audio: { localCmd: path.join(dir, 'missing-cmd.exe'), chunked: {} } } });
    assert.equal(missing.ok, false); assert.equal(missing.available, false); assert.equal(missing.code, 'audio.local_cmd_missing');
    const none = await transcribeAudioChunks({ filePath: wav, durationSec: 60, cfg: { audio: {} } });
    assert.equal(none.ok, false); assert.equal(none.available, false); assert.equal(none.code, 'audio.local_unavailable');
    let fetchCount = 0;
    const nonLoop = await transcribeAudioChunks({ filePath: wav, durationSec: 60, cfg: { audio: { chunked: { serviceUrl: 'http://192.168.50.5:9876' } } }, fetchImpl: async () => { fetchCount += 1; throw new Error('must not be called'); } });
    assert.equal(nonLoop.ok, false); assert.match(nonLoop.code, /loopback/); assert.equal(fetchCount, 0);
    const missingFile = await transcribeAudioChunks({ filePath: path.join(dir, 'nope.wav'), durationSec: 60, cfg: { audio: { localCmd: 'x' } } });
    assert.equal(missingFile.ok, false); assert.equal(missingFile.code, 'audio.source_missing');

    const partial = await transcribeAudioChunks({
      filePath: wav, durationSec: 60, cfg: { audio: { chunked: { chunkSec: 24, overlapSec: 0, timeoutMs: 1000 } } },
      runCommand: async (p, l, ctx) => (ctx.chunk.index === 1 ? { ok: false, error: 'synthetic boom' } : { text: 'ok-' + ctx.chunk.index }),
    });
    assert.equal(partial.ok, false); assert.equal(partial.partial, true); assert.equal(partial.available, true);
    assert.equal(partial.chunks[0].status, 'ok'); assert.equal(partial.chunks[1].status, 'failed'); assert.equal(partial.chunks[2].status, 'ok');
    assert.ok(partial.coverage.transcribedSec > 30 && partial.coverage.transcribedSec < 60, 'gap is not counted as transcribed');
    assert.equal(partial.coverage.missing.length >= 1, true);
    assert.equal(partial.text.includes('ok-1'), false);

    const cache = new MediaCache({ cacheDir: path.join(dir, 'cache'), roleId: 'cetus', getFreeBytes: () => 20 * GiB });
    let failSecond = true; const calls = [0, 0, 0];
    const runner = async (p, l, ctx) => {
      const i = ctx.chunk.index; calls[i] += 1;
      if (failSecond && i === 1) return { ok: false, error: 'interrupted at chunk 1' };
      return { text: '句' + i, segments: [{ startSec: 0.5, endSec: 1.5, text: '句' + i }] };
    };
    const opts = {
      filePath: wav, durationSec: 60, language: 'zh',
      cfg: { audio: { chunked: { chunkSec: 24, overlapSec: 0, timeoutMs: 1000 } } },
      cache, cacheIdentity: { contentVersion: 'sha256:synthetic-audio-v1', cid: 'cid-1', scope: 'private', roleId: 'cetus' },
      runCommand: runner,
    };
    const r1 = await transcribeAudioChunks(opts);
    assert.equal(r1.ok, false); assert.equal(r1.partial, true); assert.deepEqual(calls, [1, 1, 1]); assert.equal(r1.stats.cacheHits, 0);
    failSecond = false;
    const r2 = await transcribeAudioChunks(opts);
    assert.equal(r2.ok, true); assert.deepEqual(calls, [1, 2, 1]); assert.equal(r2.stats.cacheHits, 2);
    const r3 = await transcribeAudioChunks(opts);
    assert.equal(r3.ok, true); assert.deepEqual(calls, [1, 2, 1], 'complete repeat must not call local ASR again');
    assert.equal(r3.stats.cacheHits, 3);
    assert.equal(r3.text, '句0\n句1\n句2');

    const boundary = await transcribeAudioChunks({
      filePath: wav, durationSec: 50, cfg: { audio: { chunked: { chunkSec: 24, overlapSec: 1, timeoutMs: 1000 } } },
      extractChunk: async ({ outPath }) => outPath,
      runCommand: async (p, l, ctx) => {
        const c = ctx.chunk; const truth = { startSec: 23.5, endSec: 24.6, text: '跨边界的一句话' };
        if (truth.startSec < c.endSec && truth.endSec > c.startSec) {
          return { text: truth.text, segments: [{ startSec: Math.max(truth.startSec, c.startSec) - c.startSec, endSec: Math.min(truth.endSec, c.endSec) - c.startSec, text: truth.text }] };
        }
        return { text: '' };
      },
    });
    assert.equal(boundary.ok, true, JSON.stringify(boundary.error || boundary.code || ''));
    assert.equal(boundary.segments.length, 1, 'overlap duplicate at segment boundary is merged');
    assert.ok(boundary.segments[0].startSec <= 23.51 && boundary.segments[0].endSec >= 24.59);
    assert.equal(boundary.segments[0].text, '跨边界的一句话');

    // wire: tools/media/audio-transcribe.js uses local chunked service on loopback only
    let serviceHits = 0; const observedBodies = [];
    const srv = http.createServer((req, res) => {
      if (req.method !== 'POST' || !req.url.endsWith('/transcribe')) { res.writeHead(404); res.end(); return; }
      const chunks = [];
      req.on('data', (d) => chunks.push(d));
      req.on('end', () => {
        serviceHits += 1;
        const observed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        observedBodies.push(observed);
        const idx = observed.chunk.index;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, text: '服务' + idx, segments: [{ startSec: 0.5, endSec: 1.5, text: '服务' + idx }] }));
      });
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const port = srv.address().port;
    try {
      const tr = await transcribeAudio({
        filePath: wav, fileName: 'silence60.wav', language: 'zh',
        cfg: { audio: { enabled: true, maxBytes: 20 * 1024 * 1024, chunked: { serviceUrl: 'http://127.0.0.1:' + port, chunkSec: 24, overlapSec: 0, timeoutMs: 10000 } } },
      });
      assert.equal(tr.ok, true, JSON.stringify(tr).slice(0, 500));
      assert.equal(serviceHits, 3); assert.equal(tr.chunked, true);
      assert.equal(tr.chunks.length, 3);
      assert.match(tr.provider, /asr:local_service/);
      assert.equal(observedBodies.length, 3);
      assert.deepEqual(observedBodies.map((b) => b.chunk.index), [0, 1, 2]);
      assert.equal(observedBodies[0].format, 'wav');
      assert.equal(observedBodies[0].language, 'zh');
      assert.equal(observedBodies[0].chunk.index, 0);
      assert.ok(observedBodies[0].audioBase64.length > 100);
      assert.ok(String(tr.text).includes('服务0') && String(tr.text).includes('服务2'));
    } finally {
      await new Promise((r) => srv.close(r));
    }
    const trMissing = await transcribeAudio({
      filePath: wav, fileName: 'silence60.wav',
      cfg: { audio: { enabled: true, localCmd: path.join(dir, 'gone-cmd.exe'), chunked: { timeoutMs: 1000 } } },
    });
    assert.equal(trMissing.ok, false); assert.equal(trMissing.chunked, true); assert.equal(trMissing.available, false);
    assert.equal(trMissing.code, 'audio.local_cmd_missing');
  });

  await testCase('TestMedia2B5: 本地OCR hook/重复帧去重/缓存命中原调用数/缺依赖降级配方/证据分源与字幕OCR冲突', async () => {
    const dir = freshDir('ocr');
    const frames = [
      { frameId: 'f1', timeSec: 1.2, startSec: 1.0, endSec: 1.4, imageSha256: 'hashA', imagePath: 'a.png' },
      { frameId: 'f2', timeSec: 3.4, startSec: 3.2, endSec: 3.6, imageSha256: 'hashA', imagePath: 'a-copy.png' },
      { frameId: 'f3', timeSec: 5.5, startSec: 5.3, endSec: 5.7, imageSha256: 'hashB', imagePath: 'b.png' },
    ];
    let ocrCalls = 0;
    const runFrame = async (frame) => {
      ocrCalls += 1;
      return frame.imageSha256 === 'hashA' ? { ok: true, text: '限时优惠', confidence: 0.91 } : { ok: true, text: '欢迎关注' };
    };
    const o1 = await runLocalOcrFrames(frames, { runFrame, cfg: { media: { ocr: { localCmd: 'injected-hook' } } } });
    assert.equal(o1.ok, true); assert.equal(o1.available, true); assert.equal(ocrCalls, 2);
    assert.equal(o1.stats.uniqueFrames, 2); assert.equal(o1.stats.duplicateFrames, 1); assert.equal(o1.stats.backendCalls, 2);
    assert.equal(o1.evidence.length, 3);
    assert.deepEqual(o1.evidence.map((e) => e.timeSec), [1.2, 3.4, 5.5]);
    assert.equal(o1.evidence[0].source, 'ocr'); assert.equal(o1.evidence[0].text, '限时优惠');
    assert.equal(o1.evidence[1].frameHash, 'hashA');
    assert.equal(o1.evidence[0].confidence, 0.91);

    const cache = new MediaCache({ cacheDir: path.join(dir, 'cache'), roleId: 'cetus', getFreeBytes: () => 20 * GiB });
    const identity = { contentVersion: 'video-content-v1', cid: 'cid-ocr', scope: 'private', roleId: 'cetus' };
    ocrCalls = 0;
    const c1 = await runLocalOcrFrames(frames.slice(0, 1), { runFrame, cache, cacheIdentity: identity });
    assert.equal(c1.stats.backendCalls, 1); assert.equal(c1.stats.cacheHits, 0); assert.equal(ocrCalls, 1);
    const c2 = await runLocalOcrFrames([{ ...frames[0], timeSec: 9 }, { ...frames[1], timeSec: 10 }], { runFrame, cache, cacheIdentity: identity });
    assert.equal(c2.stats.cacheHits, 2); assert.equal(c2.stats.backendCalls, 0); assert.equal(ocrCalls, 1);
    assert.equal(c2.evidence[0].text, '限时优惠'); assert.equal(c2.evidence[0].timeSec, 9);

    let fetchCalls = 0;
    const unavailable = await runLocalOcrFrames(frames, { cfg: { ocr: { provider: 'auto', apiKey: 'sk-not-used' } }, fetchImpl: async () => { fetchCalls += 1; throw new Error('no remote'); } });
    assert.equal(unavailable.ok, false); assert.equal(unavailable.status, 'unavailable'); assert.equal(unavailable.available, false);
    assert.equal(unavailable.code, 'ocr.local_unavailable'); assert.equal(unavailable.evidence.length, 0);
    assert.equal(fetchCalls, 0, 'local OCR hook must not fall back to remote paid service');
    assert.ok(unavailable.fallback && unavailable.fallback.recipeDoc && /media-2b/.test(unavailable.fallback.recipeDoc));
    assert.equal(unavailable.fallback.installsPerformed, false);
    const nonLoop = await runLocalOcrFrames(frames, { cfg: { ocr: { localServiceUrl: 'http://10.0.0.5:9999' } }, fetchImpl: async () => { fetchCalls += 1; throw new Error('no'); } });
    assert.equal(nonLoop.ok, false); assert.match(nonLoop.code, /loopback/); assert.equal(fetchCalls, 0);

    const merged = mergeMediaEvidence({
      subtitles: [{ startSec: 0, endSec: 5, text: '大家好，欢迎收看', source: 'subtitle', provider: 'bilibili' }],
      asr: [{ startSec: 20, endSec: 24, text: '后面的口述', source: 'asr', provider: 'asr:local_cmd', model: 'local-test' }],
      ocr: [
        { timeSec: 2, startSec: 1.5, endSec: 2.5, text: '大家好欢迎收看', source: 'ocr', provider: 'ocr:local_hook' },
        { timeSec: 4, startSec: 3.5, endSec: 4.5, text: '限时五折', source: 'ocr', provider: 'ocr:local_hook' },
      ],
    });
    assert.equal(merged.bySource.subtitles.length, 1); assert.equal(merged.bySource.asr.length, 1); assert.equal(merged.bySource.ocr.length, 2);
    assert.equal(merged.dialogue.length, 2, 'dialogue holds subtitle + asr only');
    assert.equal(merged.dialogue.some((x) => x.source === 'ocr'), false);
    assert.equal(merged.screenText.length, 2);
    assert.equal(merged.conflicts.length, 1);
    const cf = merged.conflicts[0];
    assert.equal(cf.kind, 'subtitle_ocr_conflict'); assert.equal(cf.resolution, 'unresolved');
    assert.equal(cf.subtitle.text, '大家好，欢迎收看'); assert.equal(cf.ocr.text, '限时五折');
    assert.ok(cf.startSec >= 3.5 && cf.endSec <= 4.5);
    assert.match(cf.note, /不/);
    assert.equal(merged.dialogue.find((x) => x.source === 'subtitle').text, '大家好，欢迎收看', 'OCR conflict never overwrites subtitle');
    assert.equal(merged.dialogue.find((x) => x.source === 'asr').provider, 'asr:local_cmd');
    const mergedClean = mergeMediaEvidence({ subtitles: [{ startSec: 0, endSec: 5, text: '大家好欢迎收看' }], ocr: [{ timeSec: 2, text: '大家好，欢迎收看' }] });
    assert.equal(mergedClean.conflicts.length, 0);
  });

  await testCase('TestMedia2B6: 合成基准旧/新对照(召回/遗漏时间/偏差/耗时/内存/缓存/调用/未知成本/重复不重算)', async () => {
    const bench = await runMedia2bSyntheticBenchmark({ workDir: freshDir('bench'), writeReport: false });
    assert.ok(Array.isArray(bench.scenarios) && bench.scenarios.length >= 11);
    const names = bench.scenarios.map((s) => s.id).join(' ');
    for (const token of ['flash', 'visual', 'lecture', 'dialogue', 'quick', 'silent', 'boundary', 'vfr', 'easter', 'storyboard', 'interrupt']) {
      assert.ok(names.includes(token), 'missing scenario ' + token);
    }
    assert.ok(bench.aggregate.old.recall < bench.aggregate.new.recall, JSON.stringify(bench.aggregate));
    assert.ok(bench.aggregate.new.missed.length < bench.aggregate.old.missed.length);
    assert.ok(bench.aggregate.new.missed.length === 0, 'new synthetic pipeline should catch all truth events: ' + JSON.stringify(bench.aggregate.new.missed));
    for (const side of ['old', 'new']) {
      const a = bench.aggregate[side];
      assert.equal(Number.isFinite(a.firstAnswerLatencyMs), true);
      assert.equal(Number.isFinite(a.totalMs), true);
      assert.ok(a.peakMemoryBytes > 0 || a.rssDeltaBytes !== 0 || a.peakMemoryBytes === 0);
      assert.equal(a.billing.paidApiCalls, 0);
      assert.equal(a.billing.paidCostCny, 0);
      assert.equal(a.billing.costKnown, false, 'local compute cost must be unknown, not zero');
      assert.equal(a.billing.totalCostCny, null);
      assert.equal(typeof a.modelCalls, 'object');
    }
    assert.ok(bench.aggregate.new.missed.length === 0);
    assert.ok(bench.aggregate.new.timecode.meanAbsMs >= 0 && bench.aggregate.new.timecode.meanAbsMs < 100);
    assert.ok(bench.aggregate.new.cacheDeltaBytes > 0, 'new pipeline writes measured cache bytes');
    assert.equal(bench.aggregate.new.repeat.duplicateLocalAsrCalls, 0, 'repeat query must reuse cached chunks');
    assert.ok(bench.aggregate.new.repeat.cacheHits > 0);
    assert.ok(bench.aggregate.old.repeat.duplicateLocalAsrCalls > 0, 'legacy had no cache');
    assert.equal(bench.aggregate.new.repeat.paidApiCalls, 0);
    assert.equal(bench.budget.paidApiCny, 0);
    const interrupt = bench.scenarios.find((s) => s.id.includes('interrupt'));
    assert.ok(interrupt && interrupt.new && interrupt.new.resumed === true);
  });

  return { baseTmp };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let passed = 0, failed = 0;
  const testCase = async (name, fn) => {
    console.error('START ' + name);
    try { await fn(); passed += 1; console.log('[PASS] ' + name); }
    catch (err) { failed += 1; console.error('[FAIL] ' + name + '\n' + (err?.stack || err)); }
  };
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'stellar-media-2b-test-'));
  await runMedia2bTests({ testCase, tmpRoot });
  console.log('SUMMARY ' + passed + ' passed, ' + failed + ' failed');
  process.exitCode = failed ? 1 : 0;
}
