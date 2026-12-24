// Offline real-FFmpeg business-entry and cross-process regression for video-watch wiring (issue 4).
// All media is generated locally in a temp dir; no formal homes/services/network are touched.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { watchVideo } from '../tools/video/watch.js';
import { watchQzoneVideo } from '../tools/qzone/video.js';
import { createQzoneTool } from '../tools/qzone/index.js';
import { ToolRegistry } from '../tools/registry.js';
import { getHelpText } from '../tools/help.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WORKER = path.join(ROOT, 'scripts', 'fixtures', 'video-watch-worker.mjs');
const TID = '0123456789abcdef01234567';
const ffmpegProbe = spawnSync('ffmpeg', ['-version'], { encoding: 'utf8', windowsHide: true });
if (ffmpegProbe.error || ffmpegProbe.status !== 0) { console.log('SKIP real FFmpeg is unavailable'); process.exit(0); }
console.log('FFmpeg: ' + String(ffmpegProbe.stdout).split(/\r?\n/)[0]);

const tests = [];
function testCase(name, fn) { tests.push({ name, fn }); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'stellar-video-watch-wire-'));
fs.mkdirSync(path.join(tempRoot, 'media'), { recursive: true });
let seq = 0;
function freshDir(label) { const d = path.join(tempRoot, 'run-' + label + '-' + (++seq)); fs.mkdirSync(d, { recursive: true }); return d; }
function withTimeout(p, ms, label) {
  let timer;
  return Promise.race([p, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('timeout: ' + label + ' after ' + ms + 'ms')), ms); })]).finally(() => clearTimeout(timer));
}

function makeWav(seconds = 4, rate = 16000) {
  const samples = Math.floor(seconds * rate); const b = Buffer.alloc(44 + samples * 2);
  b.write('RIFF', 0); b.writeUInt32LE(36 + samples * 2, 4); b.write('WAVE', 8); b.write('fmt ', 12); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(rate, 24); b.writeUInt32LE(rate * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(samples * 2, 40);
  for (let i = 0; i < samples; i += 1) { const t = i / rate; const v = t >= 1 && t < 2 ? 0.35 * Math.sin(2 * Math.PI * 440 * t) : 0; b.writeInt16LE(Math.round(v * 32767), 44 + i * 2); }
  return b;
}
function ff(args) {
  const r = spawnSync('ffmpeg', ['-hide_banner', '-nostdin', '-loglevel', 'error', '-y', ...args], { encoding: 'utf8', windowsHide: true, timeout: 60000 });
  if (r.error) throw r.error;
  assert.equal(r.status, 0, 'ffmpeg failed: ' + String(r.stderr).slice(-1200));
}
const mainClip = path.join(tempRoot, 'media', 'main-flash-cut-silence.mp4');
const tailClip = path.join(tempRoot, 'media', 'tail-cut.mp4');
const chunkClip = path.join(tempRoot, 'media', 'chunked-resume.mp4');
const audioOnly = path.join(tempRoot, 'media', 'audio-only.m4a');
{
  const wav = path.join(tempRoot, 'media', 'tone.wav'); fs.writeFileSync(wav, makeWav(4));
  const vf = "drawbox=x=0:y=0:w=iw:h=ih:color=white:t=fill:enable='between(t,1.4,1.65)',drawbox=x=0:y=0:w=iw:h=ih:color=blue:t=fill:enable='gte(t,2.4)'";
  ff(['-f', 'lavfi', '-i', 'color=c=black:s=160x90:r=10:d=4', '-i', wav, '-vf', vf, '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '16', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '64k', '-shortest', mainClip]);
  ff(['-f', 'lavfi', '-i', 'color=c=black:s=160x90:r=10:d=2.4', '-vf', "drawbox=x=0:y=0:w=iw:h=ih:color=white:t=fill:enable='gte(t,2.15)'", '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '16', '-pix_fmt', 'yuv420p', '-an', tailClip]);
  ff(['-f', 'lavfi', '-i', 'color=c=black:s=160x90:r=10:d=6', '-vf', "drawbox=x=0:y=0:w=iw:h=ih:color=white:t=fill:enable='between(t,2.5,2.72)'", '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '16', '-pix_fmt', 'yuv420p', '-an', chunkClip]);
  ff(['-f', 'lavfi', '-i', 'sine=frequency=440:duration=1.5', '-c:a', 'aac', '-b:a', '64k', '-vn', audioOnly]);
}

function readLog(logPath) {
  try { return fs.readFileSync(logPath, 'utf8').trim().split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line)); } catch { return []; }
}
function spawnWorker(label, config) {
  const art = path.join(tempRoot, 'worker-artifacts'); fs.mkdirSync(art, { recursive: true });
  const token = label + '-' + (++seq);
  const logPath = path.join(art, token + '.log');
  const resultPath = path.join(art, token + '.json');
  const configPath = path.join(art, token + '.config.json');
  fs.writeFileSync(configPath, JSON.stringify({ ...config, logPath, resultPath }, null, 2));
  const child = spawn(process.execPath, [WORKER, configPath], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, env: process.env });
  let stderr = ''; let stdout = '';
  child.stderr.on('data', (d) => { stderr += d.toString(); });
  child.stdout.on('data', (d) => { stdout += d.toString(); });
  const handle = { label, child, logPath, resultPath, configPath, exitInfo: null };
  handle.exitP = new Promise((resolve) => child.once('exit', (code, signal) => { handle.exitInfo = { code, signal, stderr, stdout }; resolve(handle.exitInfo); }));
  return handle;
}
async function waitForLogEvent(handle, event, predicate = () => true, timeoutMs = 10000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const rows = readLog(handle.logPath);
    const hit = rows.find((x) => x.event === event && predicate(x));
    if (hit) return { hit, rows };
    if (handle.exitInfo) break;
    await sleep(20);
  }
  const rows = readLog(handle.logPath);
  throw new Error('did not observe "' + event + '" from ' + handle.label + ' exit=' + JSON.stringify(handle.exitInfo) + ' log=' + JSON.stringify(rows.slice(-6)).slice(0, 650));
}
async function stopWorker(handle) {
  if (!handle) return null;
  if (handle.exitInfo) return handle.exitInfo;
  try { handle.child.kill(); } catch {}
  try { return await withTimeout(handle.exitP, 5000, 'stop ' + handle.label); } catch { return null; }
}
function readResult(handle) {
  assert.ok(fs.existsSync(handle.resultPath), 'worker result missing: ' + handle.label + ' log=' + JSON.stringify(readLog(handle.logPath).slice(-4)));
  return JSON.parse(fs.readFileSync(handle.resultPath, 'utf8'));
}
function filesUnder(dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) out.push(...filesUnder(full)); else if (ent.isFile()) out.push(full);
  }
  return out;
}
function eventKinds(view) { return (view.visualEvents || view.events || []).map((e) => e.type); }

testCase('registry catalog and help expose fast/detailed + at-time query', async () => {
  const reg = new ToolRegistry({ getConfig: () => ({}), handlers: { qzone: async () => ({ ok: true }) } });
  const tools = reg.openAiTools();
  const qzone = reg._specs.find((t) => t.name === 'qzone');
  const bili = tools.find((t) => t.function.name === 'bili').function;
  for (const fn of [qzone, bili]) {
    const p = fn.parameters.properties;
    assert.ok(p.detailLevel, fn.name + ' schema missing detailLevel');
    assert.ok(Array.isArray(p.detailLevel.enum) && p.detailLevel.enum.includes('fast') && p.detailLevel.enum.includes('detailed'), fn.name + ' detailLevel enum');
    assert.equal(p.detailLevel.default, 'fast', fn.name + ' detailLevel default');
    assert.equal(p.atSec.type, 'number', fn.name + ' atSec');
  }
  assert.equal(qzone.parameters.properties.query.type, 'string');
  assert.equal(qzone.parameters.properties.refresh.type, 'boolean');
  assert.equal(qzone.parameters.properties.withAsr.type, 'boolean');
  const helpTexts = { qzone: getHelpText('qzone'), bili: getHelpText('bili') };
  for (const [name, text] of Object.entries(helpTexts)) {
    assert.ok(text.includes('detailLevel'), name + ' help missing detailLevel');
    assert.ok(text.includes('atSec'), name + ' help missing atSec');
    assert.ok(text.includes('fast'), name + ' help missing fast default wording');
    assert.ok(text.includes('detailed'), name + ' help missing detailed explicit wording');
  }
  const toolsJson = JSON.stringify(tools);
  assert.ok(toolsJson.length < 8600, 'registry must stay <8600 chars after video wiring: ' + toolsJson.length);
});

testCase('managed models fail closed without private state; fast and configured hooks bypass them', async () => {
  const rootDir = freshDir('managed-disabled');
  const cfg = {videoWatch:{managedModels:{enabled:true}}};
  const args = { videoPath:mainClip, cfg, videoDurationSec:4, withFrames:true, maxFrames:1, withAudio:false, withAsr:false };
  const opts = {rootDir, roleId:'lab',contentId:'managed:offline',cid:'offline',maxKeyframes:1};
  const fast = await watchVideo({...args,timelineOptions:opts});
  assert.equal(fast.timeline.localAsr.status,'deferred');
  const detail = await watchVideo({...args,timelineOptions:{...opts,detailLevel:'detailed',runLocalOcrFrame:async()=>({text:'ok'})}});
  assert.equal(detail.timeline.localAsr.code,'media.private_state_required');
  assert.equal(detail.timeline.localOcr.status,'ok');
  assert.equal(detail.timeline.frameScan.complete,true);
  assert.equal(detail.timeline.recognitionDegraded,true);
  assert.equal(cfg.audio,undefined);
});

testCase('private pipe reuses one worker, retires it on idle and bounds failures', async () => {
  const { requestModel } = await import('../core/media/model-pipe.js');
  const secret=Buffer.alloc(32,18);
  const pipeId='fixture-'+process.pid;
  const mock="require('node:readline').createInterface({input:process.stdin}).on('line',line=>{if(line.includes('crash'))process.exit(1);else if(!line.includes('hang'))console.log(JSON.stringify({ok:true,pid:process.pid}))})";
  const spec={secret,pipeId,executable:process.execPath,args:['-e',mock],idleMs:400,timeoutMs:3000};
  const first=await requestModel(spec,{});
  assert.equal((await requestModel(spec,{})).pid,first.pid);
  await assert.rejects(requestModel({...spec,secret:Buffer.alloc(32,19)},{}));
  assert.equal((await requestModel(spec,{})).pid,first.pid);
  await new Promise(r=>setTimeout(r,800));
  const next=await requestModel(spec,{});
  assert.notEqual(next.pid,first.pid);
  await assert.rejects(requestModel(spec,{crash:true}));
  await assert.rejects(requestModel({...spec,timeoutMs:350},{hang:true}));
  const controller=new AbortController();
  setTimeout(()=>controller.abort(),100);
  await assert.rejects(requestModel({...spec,signal:controller.signal},{hang:true}));
  assert.ok((await requestModel(spec,{})).ok);
});

testCase('model switch invalidates both recognition caches and timeline evidence', async () => {
  const rootDir = freshDir('watch-switch');
  const run = (tag, maxKeyframes = 3) => watchVideo({
    videoPath: mainClip, videoDurationSec: 4, cfg: {}, withFrames: true, maxFrames: 1, withAudio: false, withAsr: false,
    timelineOptions: { roleId: 'switch', contentId: 'local:switch', cid: 'switch', rootDir, detailLevel: 'detailed',
      maxKeyframes, asrModelFingerprint: tag, ocrModelFingerprint: tag,
      runLocalAsrCommand: async () => ({ text: 'speech-' + tag, model: tag }),
      runLocalOcrFrame: async () => ({ text: 'screen-' + tag, model: tag }) }
  });
  const a = (await run('alpha')).timeline;
  assert.ok(a.localAsr.stats.asrCalls && a.localOcr.stats.backendCalls);
  const warm = (await run('alpha')).timeline;
  assert.ok(warm.localAsr.stats.cacheHits && warm.localOcr.stats.cacheHits);
  const b = (await run('beta')).timeline;
  assert.deepEqual([b.localAsr.stats.cacheHits, b.localOcr.stats.cacheHits], [0, 0]);
  assert.ok(!JSON.stringify(b.evidence).includes('alpha'));
  assert.ok(b.evidence.bySource.asr.some(x => x.text === 'speech-beta'));
  assert.ok(b.evidence.bySource.ocr.some(x => x.text === 'screen-beta'));
  assert.equal((await run('beta', 1)).timeline.keyframes.length, 1);
});

testCase('detailed scan favors stable lower-band changes with bounded frame cost', async () => {
  const { scanVideoTimeline } = await import('../core/video/scanner.js');
  const { createTimeline } = await import('../core/video/timeline.js');
  const { scanOptionsFromInput } = await import('../core/video/watch-flow.js');
  const opts = scanOptionsFromInput({detailLevel:'detailed'}, 600);
  assert.ok(opts.maxKeyframes > 6 && opts.maxKeyframes <= 24);
  assert.equal(scanOptionsFromInput({detailLevel:'fast'},600).maxKeyframes, 6);
  assert.equal(scanOptionsFromInput({detailLevel:'detailed', maxKeyframes:2},600).maxKeyframes,2);
  assert.equal(scanOptionsFromInput({detailLevel:'detailed', keyframes:false},600).maxKeyframes,0);
  const tl = createTimeline({ contentId:'changes', partId:'main', durationSec:12 });
  const engine = {
    async *scanRange({width,height}) {
      for (let i=0; i<60; i++) {
        const pixels = Buffer.alloc(width*height*3);
        if (i===3) pixels.fill(255); // one-frame flash
        if (i>=10 && i<=14) for(let y=55;y<60;y++) for(let x=30;x<95;x+=4) pixels.fill(255,(y*width+x)*3,(y*width+x+2)*3);
        yield {timeSec:i/5, pixels, width,height};
      }
    },
    async extractKeyframe({outPath}) { fs.writeFileSync(outPath,'fixture'); }
  };
  await scanVideoTimeline(tl, {...opts, maxChunks:Infinity, engine, file:mainClip, baseDir:freshDir('bands'), maxKeyframes:2, detectSilence:false});
  const k=tl.localAvailable.keyframes;
  assert.equal(k.length,2);
  assert.equal(k[0].reason,'subtitle-candidate');
  assert.ok(k[0].timeSec>=2 && k[0].timeSec<3);
  assert.notEqual(k[1].reason,'subtitle-candidate');
  assert.ok(k[1].timeSec>=6);
});

testCase('ASR removes a clipped boundary fragment only inside the shared audio', async () => {
  const { transcribeAudioChunks } = await import('../core/media/chunked-transcribe.js');
  async function run(left,right,start=23.1) {
    const res=await transcribeAudioChunks({filePath:mainClip,durationSec:32,chunkSec:24,overlapSec:1,
      extractChunk:async ({outPath})=>outPath,
      runCommand:async (_,__,{chunk})=>({segments:chunk.index
        ? [{startSec:0,endSec:4,text:right}]
        : [{startSec:start,endSec:24,text:left}]})});
    return res.segments.map(x=>x.text);
  }
  assert.deepEqual(await run('请注意安全。','请注意安全，靠右停车'),['请注意安全，靠右停车']);
  assert.deepEqual(await run('请注意安全','请注意安全，靠右停车',20),['请注意安全','请注意安全，靠右停车']);
  assert.deepEqual(await run('需要','不需要'),['不需要','需要']);
  assert.deepEqual(await run('确认付款','请先确认付款金额'),['请先确认付款金额','确认付款']);
});

testCase('clustered cuts cannot consume all six time windows', async () => {
  const { candidateKeyframes } = await import('../core/video/scanner.js');
  const evidencePoints = [5.6, 6.8, 13.4, 13.8, 15.6, 16.2].map(timeSec =>
    ({ timeSec, source: 'ffmpeg-scan', kind: 'event', type: 'cut' }));
  const frames = candidateKeyframes({ durationSec: 34, evidencePoints }, 6);
  assert.deepEqual(frames.map(f => Math.floor(f.timeSec * 6 / 34)), [0, 1, 2, 3, 4, 5]);
  assert.ok(frames.some(f => f.reason === 'cut'));
});

testCase('ASR preserves negation and repetitions while joining matching chunk edges', async () => {
  const { transcribeAudioChunks } = await import('../core/media/chunked-transcribe.js');
  const result = await transcribeAudioChunks({ filePath: mainClip, durationSec: 30, chunkSec: 24, overlapSec: 1,
    extractChunk: async ({ outPath }) => outPath,
    runCommand: async (_, __, { chunk }) => ({ segments: chunk.index ? [
      { startSec: 0, endSec: 2, text: '不需要联网即可使用' }
    ] : [
      { startSec: 0, endSec: 1, text: '好' }, { startSec: 1, endSec: 2, text: '好' },
      { startSec: 3, endSec: 4, text: '需要' }, { startSec: 3.5, endSec: 5, text: '不需要' },
      { startSec: 22, endSec: 24, text: '模型不需要联网' }
    ] })
  });
  assert.deepEqual(result.segments.map(s => s.text), ['好', '好', '需要', '不需要', '模型不需要联网即可使用']);
});

testCase('watchVideo real FFmpeg fast flow: events, silence, keyframes, persisted cache', async () => {
  const root = freshDir('watch-fast');
  const baseOpts = { roleId: 'test-fast', contentId: 'local:main-flash', cid: 'main-flash', partId: 'syn', title: '合成测试片', rootDir: root, detailLevel: 'fast', chunkSec: 75, overlapSec: 1, sampleFps: 10, width: 32, height: 18, keyframes: true, maxKeyframes: 3, detectSilence: true, noiseDb: -35, minSilenceSec: 0.2 };
  const common = { videoPath: mainClip, cfg: {}, videoDurationSec: 4, withFrames: true, maxFrames: 1, withAudio: false, withAsr: false };
  const startedAt = Date.now();
  const r = await watchVideo({ ...common, timelineOptions: baseOpts });
  const wallMs = Date.now() - startedAt;
  assert.ok(r.timeline, 'watchVideo must return timeline from the actual entry');
  assert.equal(r.ok, true); assert.equal(r.framesCount, 1);
  assert.equal(r.timeline.detailLevel, 'fast'); assert.equal(r.timeline.mode, 'fast'); assert.equal(r.timeline.status, 'ready'); assert.equal(r.timeline.cached, false);
  assert.equal(r.timeline.videoStream.available, true); assert.equal(r.timeline.videoStream.hasVideo, true); assert.equal(r.timeline.videoStream.hasAudio, true);
  assert.deepEqual(eventKinds(r.timeline), ['flash', 'cut']);
  assert.ok(r.timeline.silent.length >= 1, 'real silence evidence must be present');
  assert.ok(r.timeline.frameScan.complete === true); assert.equal(r.timeline.frameScan.chunksDone, r.timeline.frameScan.chunksTotal);
  assert.ok(r.timeline.frameScan.chunksTotal >= 1);
  assert.equal(r.timeline.localOcr.status, 'deferred'); assert.equal(r.timeline.localAsr.status, 'deferred');
  assert.ok(r.timeline.keyframes.length >= 1, 'small keyframe set expected');
  assert.ok(r.timelineFile && fs.existsSync(r.timelineFile), 'timeline file must persist');
  for (const k of r.timeline.keyframes) assert.ok(k.exists !== false, 'hydrated keyframe should be present: ' + JSON.stringify(k));
  assert.ok(r.metrics && Number.isFinite(r.metrics.elapsedMs) && r.metrics.elapsedMs >= 0 && r.metrics.rssBytes > 0 && r.metrics.maxRssKb > 0, 'real runtime metrics');
  assert.equal(r.resource.kind, 'HeavyTaskQueue'); assert.ok(r.resource.threads >= 1 && r.resource.threads <= 3);
  console.log('  [watchVideo fast] elapsedMs=' + wallMs + ' serviceMs=' + r.metrics.elapsedMs + ' rssMB=' + Math.round(r.metrics.rssBytes / 1048576) + ' maxRssMB=' + Math.round(r.metrics.maxRssKb / 1024));
  const raw = JSON.parse(fs.readFileSync(r.timelineFile, 'utf8'));
  assert.ok(raw.scan && raw.scan.chunks.every((c) => c.status === 'done'), 'raw timeline scan chunks persisted');
  assert.ok(raw.localAvailable.keyframes.length >= 1);
  const again = await watchVideo({ ...common, timelineOptions: baseOpts });
  assert.ok(again.timeline); assert.equal(again.timeline.cached, true, 'same private material/role reuses persisted scan cache');
  assert.deepEqual(eventKinds(again.timeline), ['flash', 'cut']);
  assert.equal(again.timeline.frameScan.processedThisRun, 0);
  assert.equal(again.timeline.cache.scope, 'private');
});

testCase('tail event and atSec query work through watchVideo default fast entry', async () => {
  const root = freshDir('watch-at');
  const r = await watchVideo({ videoPath: tailClip, cfg: {}, videoDurationSec: 2.4, withFrames: true, maxFrames: 1, withAudio: false, withAsr: false, timelineOptions: { roleId: 'test-at', contentId: 'local:tail-cut', cid: 'tail-cut', rootDir: root, atSec: 2.2, sampleFps: 10, width: 32, height: 18, keyframes: true, maxKeyframes: 2, detectSilence: false, chunkSec: 75, overlapSec: 1 } });
  assert.ok(r.timeline); assert.equal(r.timeline.detailLevel, 'fast');
  const cut = r.timeline.events.find((e) => e.type === 'cut'); assert.ok(cut, 'end cut must be detected: ' + JSON.stringify(r.timeline.events));
  assert.ok(cut.endSec >= 2.3, 'cut reaches the end of clip'); assert.ok(Math.abs(r.timeline.atSec.centerSec - 2.2) < 1e-9);
  assert.ok(r.timeline.atSec.visualEvents.some((e) => e.type === 'cut'));
  const detail = await watchVideo({ videoPath: tailClip, cfg: {}, videoDurationSec: 2.4, withFrames: true, maxFrames: 1, withAudio: false, withAsr: false, timelineOptions: { roleId: 'test-at', contentId: 'local:tail-cut', cid: 'tail-cut', rootDir: root, atSec: 2.2, detailLevel: 'detailed', sampleFps: 10, width: 32, height: 18, keyframes: true, maxKeyframes: 2, detectSilence: false, chunkSec: 75, overlapSec: 1 } });
  assert.ok(detail.timeline); assert.equal(detail.timeline.detailLevel, 'detailed');
  assert.equal(detail.timeline.localOcr.code, 'ocr.local_unavailable');
  assert.equal(detail.timeline.localAsr.code, 'audio.local_unavailable');
});

testCase('detailed explicit local-only OCR/ASR hooks merge evidence and preserve conflicts', async () => {
  const root = freshDir('watch-detail');
  let ocrCalls = 0; let asrCalls = 0;
  const hooks = {
    runLocalOcrFrame: async (frame) => { ocrCalls += 1; assert.ok(fs.existsSync(frame.imagePath), 'OCR frame path exists'); return { ok: true, text: '屏幕合成OCR文本', confidence: 0.88, provider: 'ocr:synthetic-test', model: 'mock-not-real' }; },
    runLocalAsrCommand: async (chunkPath, language, ctx) => { asrCalls += 1; const b = fs.readFileSync(chunkPath); assert.equal(b.toString('ascii', 0, 4), 'RIFF'); assert.ok(ctx && ctx.chunk); return { ok: true, text: '合成语音文本', provider: 'asr:synthetic-test', segments: [{ startSec: ctx.chunk.startSec, endSec: ctx.chunk.endSec, text: '合成语音文本', provider: 'asr:synthetic-test' }] }; },
  };
  const opts = { roleId: 'test-detail', contentId: 'local:detail-evidence', cid: 'detail-evidence', rootDir: root, chunkSec: 75, overlapSec: 1, sampleFps: 10, width: 32, height: 18, keyframes: true, maxKeyframes: 3, detectSilence: true, noiseDb: -35, minSilenceSec: 0.2 };
  const common = { videoPath: mainClip, cfg: {}, videoDurationSec: 4, withFrames: true, maxFrames: 1, withAudio: false, withAsr: false };
  const fast = await watchVideo({ ...common, timelineOptions: { ...opts, detailLevel: 'fast', ...hooks } });
  assert.ok(fast.timeline); assert.equal(fast.timeline.detailLevel, 'fast');
  assert.equal(ocrCalls, 0, 'fast default must not invoke OCR hook'); assert.equal(asrCalls, 0, 'fast default must not invoke ASR hook');
  assert.equal(fast.timeline.localOcr.status, 'deferred'); assert.equal(fast.timeline.localAsr.status, 'deferred');
  const detailed = await watchVideo({ ...common, timelineOptions: { ...opts, detailLevel: 'detailed', subtitles: [{ startSec: 0, endSec: 4, text: '字幕原文' }], ...hooks } });
  assert.ok(detailed.timeline); assert.equal(detailed.timeline.detailLevel, 'detailed'); assert.equal(detailed.timeline.mode, 'detailed');
  assert.equal(detailed.timeline.localOcr.status, 'ok'); assert.ok(detailed.timeline.localOcr.stats.backendCalls >= 1); assert.equal(detailed.timeline.localOcr.provider, 'ocr:synthetic-test');
  assert.equal(detailed.timeline.localAsr.status, 'ok'); assert.equal(detailed.timeline.localAsr.provider, 'asr:synthetic-test'); assert.ok(detailed.timeline.localAsr.stats.asrCalls >= 1);
  assert.ok(ocrCalls >= 1 && asrCalls >= 1);
  const ev = detailed.timeline.evidence;
  assert.ok(ev.bySource.ocr.length >= 1, 'OCR evidence merged'); assert.ok(ev.bySource.asr.length >= 1, 'ASR evidence merged');
  assert.ok(ev.conflicts.length >= 1, 'subtitle/OCR mismatch must be reported');
  const conflict = ev.conflicts[0]; assert.equal(conflict.kind, 'subtitle_ocr_conflict'); assert.equal(conflict.resolution, 'unresolved');
  assert.ok(JSON.stringify(ev.bySource.ocr).includes('ocr:synthetic-test'), 'synthetic OCR provider label retained'); assert.ok(JSON.stringify(ev.bySource.asr).includes('asr:synthetic-test'), 'synthetic ASR provider label retained');
  assert.ok(ev.dialogue.some((x) => x.text === '字幕原文')); assert.ok(ev.dialogue.some((x) => x.text === '合成语音文本'));
  assert.ok(!ev.dialogue.some((x) => x.text === '屏幕合成OCR文本'), 'OCR never treated as dialogue');
  assert.ok(ev.screenText.some((x) => x.text === '屏幕合成OCR文本'));
  const raw = JSON.parse(fs.readFileSync(detailed.timelineFile, 'utf8'));
  assert.ok(raw.ocr.length >= 1 && raw.speech.length >= 1, 'timeline stores OCR and speech evidence');
  assert.ok(raw.subtitles.length >= 1, 'timeline stores subtitles');
  // Local-only negative: remote paid ASR is configured in cfg, but no local hook exists. New service must report unavailable, not fall back to paid ASR.
  const remoteOnly = await watchVideo({ videoPath: mainClip, cfg: { audio: { enabled: true, asr: { baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'test-placeholder-not-a-secret' } } }, videoDurationSec: 4, withFrames: true, maxFrames: 1, withAudio: false, withAsr: false, timelineOptions: { ...opts, roleId: 'test-detail', contentId: 'local:no-local-model', cid: 'no-local-model', detailLevel: 'detailed' } });
  assert.ok(remoteOnly.timeline); assert.equal(remoteOnly.timeline.localOcr.status, 'unavailable'); assert.equal(remoteOnly.timeline.localOcr.code, 'ocr.local_unavailable');
  assert.equal(remoteOnly.timeline.localAsr.status, 'unavailable'); assert.equal(remoteOnly.timeline.localAsr.code, 'audio.local_unavailable');
});

testCase('audio-only input clearly reports no video stream and subtitle-only evidence', async () => {
  const root = freshDir('watch-no-stream');
  const r = await watchVideo({ videoPath: audioOnly, cfg: {}, videoDurationSec: 1.5, withFrames: true, maxFrames: 1, withAudio: false, withAsr: false, timelineOptions: { roleId: 'test-no-stream', contentId: 'local:audio-only', cid: 'audio-only', rootDir: root, detailLevel: 'fast', subtitles: [{ startSec: 0, endSec: 1.5, text: '只有字幕的合成音频' }], keyframes: false } });
  assert.ok(r.timeline, 'watchVideo returns timeline status even without a video stream');
  assert.equal(r.timeline.status, 'no_video_stream'); assert.equal(r.timeline.videoStream.available, false); assert.equal(r.timeline.videoStream.hasVideo, false); assert.equal(r.timeline.videoStream.hasAudio, true); assert.equal(r.timeline.videoStream.code, 'video.no_stream');
  assert.equal(r.timeline.frameScan.status, 'skipped_no_video_stream');
  assert.ok(r.timeline.summary && typeof r.timeline.summary === 'object', 'no-stream result must still summarize its persisted core timeline (not null)');
  assert.ok(r.timeline.summary.durationSec > 0 && r.timeline.summary.coverage, 'no-stream summary must have duration and coverage axes');
  assert.ok(r.timelineFile && fs.existsSync(r.timelineFile), 'no-stream result must persist a subtitle-only timelineFile under the requested root');
  const rawNoStream = JSON.parse(fs.readFileSync(r.timelineFile, 'utf8'));
  assert.equal(rawNoStream.contentId, 'local:audio-only'); assert.equal(rawNoStream.scan, null); assert.equal(rawNoStream.subtitles.length, 1);
  assert.ok(String(r.timeline.message || r.timeline.videoStream.message || '').includes('故事板/字幕'), 'must say only storyboard/subtitles remain');
  assert.equal(r.timeline.events.length, 0);
  assert.equal(r.timeline.evidence.bySource.subtitles.length, 1); assert.equal(r.timeline.evidence.bySource.subtitles[0].text, '只有字幕的合成音频');
  assert.equal(r.timeline.evidence.bySource.ocr.length, 0); assert.equal(r.timeline.evidence.bySource.asr.length, 0);
});

testCase('actual createQzoneTool video_watch -> watchQzoneVideo -> watchVideo -> timeline fast default', async () => {
  const root = freshDir('qzone-real-flow');
  const feed = { cell_common: { feed_id: TID, time: 1765000000 }, cell_summary: { summary: [{ content: '原生视频动态' }] }, cell_user_info: { user: { uin: '22222', nick: '测试好友' } }, cell_media: { media_items: [{ type: 1, video: { id: 'vid-synthetic', width: 160, height: 90, video_time: '4000', size: '0', play_type: [1], has_raw: false, url: 'https://photovideo.photo.qq.com/video-synthetic.mp4', cover: { default_url: { url: 'https://photo.qq.com/cover.jpg' } } }, image: { default_url: { url: 'https://photo.qq.com/cover.jpg' } } }] } };
  const cfg = { snowluma: { enabled: true }, ownerQQ: '10001', videoWatch: { rootDir: root, roleId: 'qzone-tool-role' } };
  const paths = { root: ROOT, dataDir: root, stateDir: path.join(root, 'state'), mediaDir: path.join(root, 'media'), filesDir: path.join(root, 'files'), biliDir: path.join(root, 'bili') };
  const onebot = { call: async (action) => { if (action === 'get_qzone_feed_detail') return { feed }; return {}; } };
  const mainBytes = fs.readFileSync(mainClip);
  const tool = createQzoneTool({ paths, getConfig: () => cfg, onebot, watchQzoneVideoFn: async (o) => watchQzoneVideo({ ...o, paths: o.paths || paths, fetchVideoBuffer: async () => ({ buffer: mainBytes, statusCode: 200 }) }) });
  const r = await tool({ action: 'video_watch', tid: TID, index: 0, maxFrames: 1, withAsr: false, withAudio: false });
  assert.equal(r.ok, true, JSON.stringify(r).slice(0, 700)); assert.equal(r.source, 'qzone'); assert.equal(r.tid, TID); assert.ok(r.framesCount >= 1);
  assert.ok(r.timeline, 'top-level tool action must surface timeline'); assert.equal(r.timeline.detailLevel, 'fast'); assert.equal(r.timeline.mode, 'fast'); assert.equal(r.timeline.status, 'ready'); assert.equal(r.timeline.cached, false);
  assert.deepEqual(eventKinds(r.timeline), ['flash', 'cut']); assert.ok(r.timelineFile && fs.existsSync(r.timelineFile));
  assert.ok(r.timeline.keyframes.length >= 1);
});

function workerBase(root, overrides) {
  return { file: mainClip, duration: 4, rootDir: root, lockPath: path.join(root, 'locks', 'heavy.lock'), chunkSec: 75, overlapSec: 1, sampleFps: 5, width: 32, height: 18, keyframes: false, maxKeyframes: 0, detectSilence: false, delayMs: 0, detailLevel: 'fast', scope: 'private', ...overrides };
}

testCase('two real isolated Node workers share one heavy lock: scanner intervals never overlap', async () => {
  const root = freshDir('workers-concurrency'); let a; let b;
  try {
    const common = workerBase(root, { delayMs: 35 });
    a = spawnWorker('conc-a', { ...common, roleId: 'conc-a', contentId: 'conc-a', cid: 'conc-a', stateFile: path.join(root, 'queues', 'conc-a.json') });
    await waitForLogEvent(a, 'scan-start', undefined, 12000);
    b = spawnWorker('conc-b', { ...common, roleId: 'conc-b', contentId: 'conc-b', cid: 'conc-b', stateFile: path.join(root, 'queues', 'conc-b.json') });
    const [ea, eb] = await Promise.all([withTimeout(a.exitP, 30000, 'conc-a exit'), withTimeout(b.exitP, 30000, 'conc-b exit')]);
    assert.equal(ea.code, 0, 'conc-a worker code ' + ea.stderr); assert.equal(eb.code, 0, 'conc-b worker code ' + eb.stderr);
    const ra = readResult(a); const rb = readResult(b);
    assert.ok(ra.timeline && rb.timeline, 'both workers got timeline'); assert.equal(ra.timeline.cached, false); assert.equal(rb.timeline.cached, false);
    assert.deepEqual(eventKinds(ra.timeline), ['flash', 'cut']); assert.deepEqual(eventKinds(rb.timeline), ['flash', 'cut']);
    const rows = readLog(a.logPath).concat(readLog(b.logPath));
    const starts = rows.filter((x) => x.event === 'scan-start'); const ends = rows.filter((x) => x.event === 'scan-end');
    assert.equal(starts.length, 2, 'each worker must actually invoke real FFmpeg scanner once'); assert.equal(ends.length, 2);
    const spans = starts.map((s) => { const e = ends.find((x) => x.pid === s.pid); assert.ok(e, 'scan-end for pid ' + s.pid); return { pid: s.pid, start: s.t, end: e.t }; }).sort((x, y) => x.start - y.start);
    assert.ok(spans[0].end <= spans[1].start + 1, 'scanner intervals overlapped: ' + JSON.stringify(spans));
    for (const r of [ra, rb]) { assert.equal(r.resource.kind, 'HeavyTaskQueue'); assert.ok(r.resource.threads >= 1 && r.resource.threads <= 3); assert.ok(r.metrics.elapsedMs >= 0 && r.metrics.rssBytes > 0); }
    console.log('  [workers concurrency] spans=' + JSON.stringify(spans) + ' elapsed=' + ra.metrics.elapsedMs + 'ms/' + rb.metrics.elapsedMs + 'ms rss=' + Math.round(ra.metrics.rssBytes / 1048576) + 'MB/' + Math.round(rb.metrics.rssBytes / 1048576) + 'MB');
  } finally { await stopWorker(a); await stopWorker(b); }
});

testCase('public scan cache is reused across roles without role/path leakage; private cache stays role-isolated', async () => {
  const pubRoot = freshDir('workers-public'); let a; let b;
  try {
    const common = workerBase(pubRoot, { scope: 'public', contentId: 'public-main', cid: 'public-main' });
    a = spawnWorker('pub-a', { ...common, roleId: 'pub-a', stateFile: path.join(pubRoot, 'queues', 'pub-a.json') });
    let ea = await withTimeout(a.exitP, 30000, 'pub-a exit'); assert.equal(ea.code, 0, ea.stderr); assert.equal(a.exitInfo.code, 0);
    let ra = readResult(a); assert.ok(ra.timeline); assert.equal(ra.timeline.cached, false); assert.equal(readLog(a.logPath).filter((x) => x.event === 'scan-start').length, 1);
    b = spawnWorker('pub-b', { ...common, roleId: 'pub-b', stateFile: path.join(pubRoot, 'queues', 'pub-b.json') });
    ea = await withTimeout(b.exitP, 30000, 'pub-b exit'); assert.equal(ea.code, 0, ea.stderr);
    const rb = readResult(b); assert.ok(rb.timeline); assert.equal(rb.timeline.cached, true, 'other role must reuse explicit public cache'); assert.equal(readLog(b.logPath).filter((x) => x.event === 'scan-start').length, 0, 'cache hit must not call scanner/FFmpeg');
    assert.deepEqual(eventKinds(rb.timeline), eventKinds(ra.timeline)); assert.equal(rb.timeline.frameScan.processedThisRun, 0); assert.equal(rb.timeline.cache.scope, 'public');
    const shared = filesUnder(path.join(pubRoot, 'shared-public')); assert.ok(shared.length > 0, 'shared public cache file must exist');
    const rootNorm = pubRoot.split('\\').join('/');
    for (const f of shared) { const txt = fs.readFileSync(f, 'utf8'); const norm = txt.split('\\\\').join('/'); assert.ok(!txt.includes('pub-a') && !txt.includes('pub-b'), 'public cache must not contain role IDs: ' + f); assert.ok(!norm.includes(rootNorm), 'public cache must not contain local absolute path: ' + f); assert.ok(!txt.includes('"roleId"'), 'public value must be identity-free'); }
  } finally { await stopWorker(a); await stopWorker(b); }
  const privRoot = freshDir('workers-private'); let pa; let pb;
  try {
    const common = workerBase(privRoot, { scope: 'private', contentId: 'private-main', cid: 'private-main' });
    pa = spawnWorker('priv-a', { ...common, roleId: 'priv-a', stateFile: path.join(privRoot, 'queues', 'priv-a.json') });
    await withTimeout(pa.exitP, 30000, 'priv-a exit'); const ea = pa.exitInfo; assert.equal(ea.code, 0, ea.stderr);
    pb = spawnWorker('priv-b', { ...common, roleId: 'priv-b', stateFile: path.join(privRoot, 'queues', 'priv-b.json') });
    await withTimeout(pb.exitP, 30000, 'priv-b exit'); const eb = pb.exitInfo; assert.equal(eb.code, 0, eb.stderr);
    const ra = readResult(pa); const rb = readResult(pb);
    assert.ok(ra.timeline && rb.timeline); assert.equal(ra.timeline.cached, false); assert.equal(rb.timeline.cached, false, 'different private roles must not share cache');
    assert.equal(readLog(pa.logPath).filter((x) => x.event === 'scan-start').length, 1); assert.equal(readLog(pb.logPath).filter((x) => x.event === 'scan-start').length, 1);
    assert.ok(ra.timelineFile.split(path.sep).join('/').includes('/private/priv-a/timelines/'), 'priv-a timeline file path: ' + ra.timelineFile);
    assert.ok(rb.timelineFile.split(path.sep).join('/').includes('/private/priv-b/timelines/'), 'priv-b timeline file path: ' + rb.timelineFile);
    assert.notEqual(ra.timelineFile, rb.timelineFile);
    assert.ok(!JSON.stringify(rb.timeline).includes('priv-a'), 'role B output must not carry role A identity');
    for (const f of filesUnder(path.join(privRoot, 'shared-public'))) { const txt = fs.readFileSync(f, 'utf8'); assert.ok(!txt.includes('priv-a') && !txt.includes('priv-b'), 'private cache data leaked into shared-public: ' + f); }
  } finally { await stopWorker(pa); await stopWorker(pb); }
});

testCase('killed worker is taken over by a new process and resumes only remaining scan chunks', async () => {
  const root = freshDir('worker-takeover'); let a; let b;
  try {
    const config = workerBase(root, { file: chunkClip, duration: 6, roleId: 'recover-role', contentId: 'recover-clip', cid: 'recover-clip', stateFile: path.join(root, 'queues', 'recover-role.json'), delayMs: 35, chunkSec: 2, overlapSec: 0.25, sampleFps: 5, width: 32, height: 18, keyframes: false, maxKeyframes: 0, detectSilence: false });
    a = spawnWorker('recover-a', config);
    await waitForLogEvent(a, 'chunk-progress', undefined, 15000);
    assert.ok(!a.exitInfo, 'first worker should still be interrupted mid-scan'); a.child.kill();
    const killedInfo = await withTimeout(a.exitP, 5000, 'killed worker exit'); assert.ok(killedInfo); await sleep(100);
    const rowsA = readLog(a.logPath); const progA = rowsA.filter((x) => x.event === 'chunk-progress').map((x) => x.chunkIndex);
    assert.ok(progA.length >= 1, 'first worker persisted at least one chunk before interruption');
    b = spawnWorker('recover-b', { ...config, delayMs: 0 });
    const eb = await withTimeout(b.exitP, 30000, 'recover-b exit'); assert.equal(eb.code, 0, 'recovery worker failed: ' + eb.stderr + ' log=' + JSON.stringify(readLog(b.logPath).slice(-5)));
    const rb = readResult(b); assert.ok(rb.timeline, 'recovery worker returns timeline'); assert.equal(rb.timeline.status, 'ready'); assert.equal(rb.timeline.frameScan.complete, true);
    assert.ok(rb.timeline.frameScan.chunksTotal >= 2, 'clip longer than one chunk: ' + JSON.stringify(rb.timeline.frameScan));
    assert.equal(rb.timeline.frameScan.resumed, true, 'must flag resumption from persisted chunk checkpoints'); assert.ok(rb.timeline.frameScan.processedThisRun >= 1); assert.ok(rb.timeline.frameScan.processedThisRun < rb.timeline.frameScan.chunksTotal, 'must skip chunks already done');
    assert.equal(rb.resource.recovered, true, 'new process must take over the persisted queue entry via HeavyTaskQueue.recover');
    const rowsB = readLog(b.logPath); const progB = rowsB.filter((x) => x.event === 'chunk-progress').map((x) => x.chunkIndex);
    assert.ok(progB.length >= 1); for (const idx of progB) assert.ok(!progA.includes(idx), 're-processed completed chunk ' + idx + ' A=' + JSON.stringify(progA) + ' B=' + JSON.stringify(progB));
    assert.equal(new Set(progA.concat(progB)).size, rb.timeline.frameScan.chunksTotal, 'union of progress events covers every chunk once');
    assert.equal(rowsB.filter((x) => x.event === 'scan-start').length, rb.timeline.frameScan.processedThisRun, 'only remaining chunks invoke FFmpeg scanRange');
    const raw = JSON.parse(fs.readFileSync(rb.timelineFile, 'utf8'));
    assert.equal(raw.scan.chunks.filter((c) => c.status === 'done').length, raw.scan.chunks.length); assert.equal(raw.scan.chunks.length, rb.timeline.frameScan.chunksTotal);
    assert.equal(Math.max(...raw.scan.chunks.map((c) => Number(c.attempts) || 0)), 1, 'done chunks must not be consumed twice');
    console.log('  [takeover] chunks=' + rb.timeline.frameScan.chunksTotal + ' A-done=' + JSON.stringify(progA) + ' B-done=' + JSON.stringify(progB) + ' elapsed=' + rb.metrics.elapsedMs + 'ms rss=' + Math.round(rb.metrics.rssBytes / 1048576) + 'MB');
  } finally { await stopWorker(a); await stopWorker(b); }
});

testCase('explicit cancellation through watchVideo persists done chunks and next call resumes', async () => {
  const root = freshDir('watch-cancel'); const controller = new AbortController(); let abortedAt = null;
  const baseOpts = { roleId: 'cancel-role', contentId: 'local:cancel-resume', cid: 'cancel-resume', rootDir: root, chunkSec: 2, overlapSec: 0.25, sampleFps: 5, width: 32, height: 18, keyframes: false, maxKeyframes: 0, detectSilence: false, detailLevel: 'fast' };
  const first = await watchVideo({ videoPath: chunkClip, cfg: {}, videoDurationSec: 6, withFrames: true, maxFrames: 1, withAudio: false, withAsr: false, timelineOptions: { ...baseOpts, signal: controller.signal, onProgress: (tl, chunk) => { if (chunk && chunk.index === 0 && !abortedAt) { abortedAt = Date.now(); controller.abort(); } } } });
  assert.ok(abortedAt !== null, 'first chunk progress hook should have fired');
  assert.equal(first.timeline, null); assert.equal(first.status, 'cancelled'); assert.equal(first.code, 'video.cancelled');
  assert.equal(first.ok, true, 'legacy extracted frame still determines legacy ok');
  const resumed = await watchVideo({ videoPath: chunkClip, cfg: {}, videoDurationSec: 6, withFrames: true, maxFrames: 1, withAudio: false, withAsr: false, timelineOptions: baseOpts });
  assert.ok(resumed.timeline); assert.equal(resumed.timeline.status, 'ready'); assert.equal(resumed.timeline.frameScan.complete, true);
  assert.ok(resumed.timeline.frameScan.chunksTotal >= 2); assert.equal(resumed.timeline.frameScan.resumed, true);
  assert.ok(resumed.timeline.frameScan.processedThisRun >= 1 && resumed.timeline.frameScan.processedThisRun < resumed.timeline.frameScan.chunksTotal);
  const raw = JSON.parse(fs.readFileSync(resumed.timelineFile, 'utf8')); assert.ok(raw.scan.chunks.every((c) => c.status === 'done')); assert.equal(Math.max(...raw.scan.chunks.map((c) => Number(c.attempts) || 0)), 1);
});

let passed = 0; let failed = 0; const failures = [];
try {
  for (const tc of tests) {
    try {
      await withTimeout(Promise.resolve().then(tc.fn), 60000, tc.name);
      passed += 1; console.log('PASS ' + tc.name);
    } catch (err) {
      failed += 1; failures.push({ name: tc.name, error: String(err && err.stack || err) });
      console.log('FAIL ' + tc.name + '\n' + String(err && err.stack || err).split(/\r?\n/).slice(0, 8).join('\n'));
    }
  }
} finally {
  try { fs.rmSync(tempRoot, { recursive: true, force: true }); } catch {}
}
console.log('VIDEO-WATCH-WIRING ' + passed + ' passed, ' + failed + ' failed, ' + tests.length + ' total');
if (failed) { console.log(JSON.stringify(failures.map((f) => f.name))); process.exitCode = 1; }
