import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { analyzePcm16 } from '../core/audio-workbench/acoustics.js';
import { normalizeTranscript, validateEditedSegments, buildExport, srtClock } from '../core/audio-workbench/evidence.js';
import { AudioWorkbenchService } from '../core/audio-workbench/service.js';
import { createStellarLiteApp } from '../core/app.js';
import { startConsoleServer } from '../console/server.mjs';

let passed = 0; const failures = [];
async function check(name, fn) {
  try { await fn(); passed += 1; console.log('ok - ' + name); }
  catch (err) { failures.push(name); console.error('FAIL - ' + name + '\n' + String(err && err.stack || err).slice(0, 4000)); }
}
function tonePcm(freq, sec, amp = 0.25, sr = 16000) {
  const n = Math.round(sr * sec); const out = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) out.writeInt16LE(Math.round(32767 * amp * Math.sin(2 * Math.PI * freq * i / sr)), i * 2);
  return out;
}
function makeWav(sr, parts) {
  const data = Buffer.concat(parts.map(([f, sec, amp]) => f ? tonePcm(f, sec, amp, sr) : Buffer.alloc(Math.round(sr * sec) * 2)));
  const b = Buffer.alloc(44 + data.length); b.write('RIFF', 0); b.writeUInt32LE(36 + data.length, 4); b.write('WAVE', 8); b.write('fmt ', 12);
  b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(sr, 24); b.writeUInt32LE(sr * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34);
  b.write('data', 36); b.writeUInt32LE(data.length, 40); data.copy(b, 44); return b;
}
const wav = makeWav(16000, [[440, 1, 0.25], [0, 0.5], [660, 1, 0.2], [0, 0.5], [880, 0.5, 0.2]]);
const fakeManagedRecognition = () => async (kind) => kind === 'asr' ? { run: async () => ({ ok: true, provider: 'fake-asr', model: 'fake-sonia', segments: [
  { startSec: 0.1, endSec: 1.0, text: '你好世界' }, { startSec: 1.6, endSec: 2.4, text: '今天测试。' },
] }) } : null;

await check('声学：合成音频的 RMS/静音/音高粗估可复现', async () => {
  const a = analyzePcm16(wav.subarray(44), { sampleRate: 16000 });
  assert.equal(a.sampleRate, 16000);
  assert.equal(a.silences.length, 2);
  assert.ok(Math.abs(a.silences[0].startSec - 1.0) < 0.12 && Math.abs(a.silences[0].endSec - 1.5) < 0.12);
  assert.ok(a.summary.meanRmsDb < -10 && a.summary.meanRmsDb > -25);
  assert.ok(a.summary.silenceSec >= 0.9 && a.summary.silenceSec <= 1.1);
  assert.ok(Math.abs(a.summary.pitchMinHz - 440) <= 20, 'pitch min ' + a.summary.pitchMinHz);
  assert.ok(Math.abs(a.summary.pitchMedianHz - 660) <= 25, 'pitch median ' + a.summary.pitchMedianHz);
  assert.ok(Math.abs(a.summary.pitchMaxHz - 880) <= 30, 'pitch max ' + a.summary.pitchMaxHz);
});

await check('证据：原始转写保留、服务端编辑校验与 SRT/TXT/MD 导出', async () => {
  const normalized = normalizeTranscript([{ startSec: 5, endSec: 6, text: '  <b>结尾</b>  ' }, { startSec: -1, endSec: 0.8, text: '开头' }], 10);
  assert.equal(normalized.length, 2); assert.equal(normalized[0].text, '开头'); assert.equal(normalized[0].startSec, 0);
  assert.match(srtClock(3661.007), /^01:01:01[,.]007$/);
  const valid = validateEditedSegments([{ id: 'a', startSec: 0, endSec: 1, text: '第一句\n换行' }, { startSec: 1, endSec: 2, text: '第二句' }], 2.5);
  assert.equal(valid.ok, true); assert.equal(valid.segments[0].text, '第一句\n换行');
  assert.equal(validateEditedSegments([], 2).code, 'segments_empty');
  assert.equal(validateEditedSegments([{ startSec: 0, endSec: 3, text: 'x' }], 2).code, 'segment_time_out_of_range');
  assert.equal(validateEditedSegments([{ startSec: 1, endSec: 1, text: 'x' }], 2).code, 'segment_time_invalid');
  const srt = buildExport('srt', valid.segments, '标题'); const txt = buildExport('txt', valid.segments, '标题'); const md = buildExport('md', valid.segments, '标题');
  assert.ok(srt.body.includes('00:00:00,000 --> 00:00:01,000')); assert.ok(srt.body.includes('第一句\n换行')); assert.ok(srt.body.includes('\n2\n'));
  assert.ok(txt.body.startsWith('[00:00:00 - 00:00:01] 第一句')); assert.ok(md.body.startsWith('# 标题'));
  assert.equal(buildExport('nope', valid.segments, '标题'), null);
});

await check('服务：导入→分析(假ASR+真FFmpeg/声学)→修订→冲突→恢复原稿→导出', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'stellar-aw-svc-'));
  const svc = new AudioWorkbenchService({ paths: { dataDir: tmp }, getConfig: () => ({ audio: { asr: { language: 'zh' } }, events: { enabled: false } }), managedRecognitionImpl: fakeManagedRecognition, logger: null });
  try {
    const rec = await svc.importRecording({ name: '合成测试.wav', stream: wav });
    assert.equal(rec.status, 'imported'); assert.ok(Math.abs(rec.durationSec - 3.5) < 0.05); assert.equal(rec.hasAudio, true); assert.equal(rec.hasVideo, false);
    assert.equal(svc.listRecordings().recordings.length, 1);
    const started = svc.startAnalysis(rec.id, { withEvents: false, withFrames: false, language: 'zh' });
    assert.equal(started.ok, true); assert.equal(started.reused, false); assert.equal(started.job.status, 'queued');
    assert.equal(svc.startAnalysis(rec.id, { withEvents: false, withFrames: false }).reused, true);
    await svc._tail;
    const d = svc.getRecordingDetail(rec.id);
    assert.equal(d.recording.status, 'ready', JSON.stringify(d.recording));
    assert.equal(d.transcript.revised.length, 2); assert.equal(d.transcript.revision, 0);
    assert.equal(d.evidence.runs.transcript.ok, true); assert.equal(d.evidence.runs.transcript.provider, 'fake-asr'); assert.equal(d.evidence.runs.transcript.model, 'fake-sonia');
    assert.equal(d.evidence.runs.acoustics.ok, true); assert.equal(d.evidence.runs.events.skipped, true);
    const speakersReady = svc._modelState().speakers.available;
    assert.equal(d.evidence.runs.speakers.status, speakersReady ? 'ready' : 'unavailable');
    if (speakersReady) { assert.equal(d.evidence.runs.speakers.ok, true); assert.ok(Array.isArray(d.evidence.speakers.segments)); }
    assert.ok(d.evidence.acoustics.silences.length >= 1); assert.ok(d.evidence.warnings.length === 0, JSON.stringify(d.evidence.warnings));
    assert.throws(() => svc.saveTranscript(rec.id, { baseRevision: 999, segments: [{ startSec: 0, endSec: 1, text: '修订' }] }), (e) => e.code === 'revision_conflict' && e.status === 409);
    const revised = svc.saveTranscript(rec.id, { baseRevision: 0, segments: d.transcript.revised.map((s, i) => i === 0 ? { ...s, text: '修订后的第一句' } : s) });
    assert.equal(revised.ok, true); assert.equal(revised.transcript.revision, 1); assert.equal(revised.transcript.original[0].text, '你好世界'); assert.equal(revised.transcript.revised[0].text, '修订后的第一句');
    const restored = svc.resetTranscript(rec.id, { baseRevision: 1 });
    assert.equal(restored.ok, true); assert.equal(restored.transcript.revision, 2); assert.equal(restored.transcript.revised[0].text, '你好世界');
    const e = svc.exportRecording(rec.id, 'srt'); assert.ok(e.body.includes('00:00:00,100 --> 00:00:01,000')); assert.ok(e.filename.endsWith('.srt'));
    assert.throws(() => svc.exportRecording(rec.id, 'html'), (err) => err.code === 'export_format_invalid');
    const got = await svc.status(); assert.equal(got.role, path.basename(tmp)); assert.equal(got.counts.recordings, 1);
  } finally { svc.close(); fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
});

await check('控制台：鉴权、上传、分析轮询、Range/HEAD、转写与导出/重置、角色目录隔离、删除', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'stellar-aw-http-'));
  const other = fs.mkdtempSync(path.join(os.tmpdir(), 'stellar-aw-http-other-'));
  let app = null, app2 = null, srv = null;
  try {
    app = createStellarLiteApp({ dataDir: tmp }); app.audioWorkbench.managedRecognitionImpl = fakeManagedRecognition;
    app2 = createStellarLiteApp({ dataDir: other });
    assert.notEqual(app.audioWorkbench.rootDir, app2.audioWorkbench.rootDir); assert.equal(app2.audioWorkbench.listRecordings().recordings.length, 0);
    srv = await startConsoleServer(app, { portOverride: 0, hostOverride: '127.0.0.1' }); srv.auth.passphrase = 'aw-test-pass-1234';
    let r = await fetch(srv.url + '/api/audio-workbench/status'); assert.equal(r.status, 401);
    const login = await fetch(srv.url + '/api/login', { method: 'POST', headers: { 'content-type': 'application/json', origin: srv.url }, body: JSON.stringify({ code: 'aw-test-pass-1234' }) });
    assert.equal(login.status, 200); const setc = login.headers.getSetCookie?.() || []; assert.ok(setc.length > 0); const cookie = setc[0].split(';')[0];
    const H = (extra = {}) => ({ cookie, ...extra });
    r = await fetch(srv.url + '/api/audio-workbench/status', { headers: H() }); let st = await r.json(); assert.equal(r.status, 200); assert.equal(st.ok, true); assert.ok(st.capabilities && st.limits.maxUploadBytes > 0);
    r = await fetch(srv.url + '/api/audio-workbench/import?name=' + encodeURIComponent('路由测试.wav'), { method: 'POST', headers: H({ 'content-type': 'application/octet-stream' }), body: wav });
    let imp = await r.json(); assert.equal(r.status, 201); const id = imp.recording.id; assert.equal(imp.recording.status, 'imported');
    r = await fetch(srv.url + '/api/audio-workbench/recordings', { headers: H() }); let list = await r.json(); assert.equal(list.ok, true); assert.equal(list.recordings.length, 1);
    assert.equal((await fetch(srv.url + '/api/audio-workbench/import?name=x.exe', { method: 'POST', headers: H({ 'content-type': 'application/octet-stream' }), body: Buffer.from('x') })).status, 400);
    r = await fetch(srv.url + '/api/audio-workbench/recordings/' + id + '/analyze', { method: 'POST', headers: H({ 'content-type': 'application/json', origin: srv.url }), body: JSON.stringify({ withEvents: false, withFrames: false }) });
    let aj = await r.json(); assert.equal(r.status, 202); const jobId = aj.job.id; let job;
    for (let i = 0; i < 150; i++) { job = (await (await fetch(srv.url + '/api/audio-workbench/jobs/' + jobId, { headers: H() })).json()).job; if (job && ['done', 'failed'].includes(job.status)) break; await delay(100); }
    assert.equal(job.status, 'done', JSON.stringify(job)); assert.equal(job.errorCode, '');
    let det = await (await fetch(srv.url + '/api/audio-workbench/recordings/' + id, { headers: H() })).json(); assert.equal(det.recording.status, 'ready'); assert.equal(det.transcript.revised.length, 2);
    r = await fetch(srv.url + '/api/audio-workbench/recordings/' + id + '/media', { headers: H({ Range: 'bytes=0-99' }) }); let rb = Buffer.from(await r.arrayBuffer());
    assert.equal(r.status, 206); assert.equal(rb.length, 100); assert.equal(rb.subarray(0, 4).toString(), 'RIFF'); assert.equal(r.headers.get('content-range'), 'bytes 0-99/' + wav.length); assert.equal(r.headers.get('accept-ranges'), 'bytes');
    r = await fetch(srv.url + '/api/audio-workbench/recordings/' + id + '/media', { headers: H({ Range: 'bytes=99999999-' }) }); assert.equal(r.status, 416);
    r = await fetch(srv.url + '/api/audio-workbench/recordings/' + id + '/media', { method: 'HEAD', headers: H({ Range: 'bytes=10-19' }) }); assert.equal(r.status, 206); assert.equal(r.headers.get('content-length'), '10'); assert.equal((await r.arrayBuffer()).byteLength, 0);
    const revision = det.transcript.revision;
    r = await fetch(srv.url + '/api/audio-workbench/recordings/' + id + '/transcript', { method: 'POST', headers: H({ 'content-type': 'application/json', origin: srv.url }), body: JSON.stringify({ baseRevision: revision, segments: det.transcript.revised.map((s, i) => i === 0 ? { ...s, text: 'HTTP 修订' } : s) }) });
    let tr = await r.json(); assert.equal(r.status, 200); assert.equal(tr.transcript.revision, revision + 1); assert.equal(tr.transcript.original[0].text, '你好世界'); assert.equal(tr.transcript.revised[0].text, 'HTTP 修订');
    r = await fetch(srv.url + '/api/audio-workbench/recordings/' + id + '/export?format=srt', { headers: H() }); let srt = await r.text(); assert.equal(r.status, 200); assert.ok(srt.includes('HTTP 修订')); assert.ok(String(r.headers.get('content-disposition')).includes('attachment'));
    r = await fetch(srv.url + '/api/audio-workbench/recordings/' + id + '/transcript/reset', { method: 'POST', headers: H({ 'content-type': 'application/json', origin: srv.url }), body: JSON.stringify({ baseRevision: revision + 1 }) }); let rst = await r.json(); assert.equal(r.status, 200); assert.equal(rst.transcript.revised[0].text, '你好世界');
    r = await fetch(srv.url + '/api/audio-workbench/recordings/' + id + '/transcript', { method: 'POST', headers: H({ 'content-type': 'application/json', origin: srv.url }), body: JSON.stringify({ baseRevision: 0, segments: [{ startSec: 0, endSec: 1, text: 'x' }] }) }); assert.equal(r.status, 409);
    r = await fetch(srv.url + '/api/audio-workbench/recordings/' + id, { method: 'DELETE', headers: H({ origin: srv.url }) }); let del = await r.json(); assert.equal(r.status, 200); assert.equal(del.ok, true);
    assert.equal((await (await fetch(srv.url + '/api/audio-workbench/recordings', { headers: H() })).json()).recordings.length, 0);
  } finally {
    try { if (srv) await srv.close(); } catch {}
    try { app?.stop(); } catch {}
    try { app2?.stop(); } catch {}
    for (const d of [tmp, other]) { try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch {} }
  }
});

await check('模型：匿名说话人、YAMNet/CLAP 搜声、HTDemucs 分离（已安装则跑真实 CPU 推理）', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'stellar-aw-models-'));
  const svc = new AudioWorkbenchService({ paths: { dataDir: tmp }, getConfig: () => ({ audio: { asr: { language: 'zh' } }, events: { enabled: false } }), managedRecognitionImpl: fakeManagedRecognition, logger: null });
  try {
    const m = svc._modelState();
    if (!m.speakers.available && !m.yamnet.available && !m.clap.available && !m.htdemucs.available) { console.log('skip - optional models not installed'); return; }
    const rec = await svc.importRecording({ name: '模型测试.wav', stream: wav });
    svc.startAnalysis(rec.id, { withEvents: false, withFrames: false, language: 'zh' }); await svc._tail;
    const d0 = svc.getRecordingDetail(rec.id); assert.equal(d0.recording.status, 'ready');
    if (m.speakers.available) { assert.equal(d0.evidence.runs.speakers.status, 'ready'); assert.equal(d0.evidence.runs.speakers.ok, true); assert.ok(Array.isArray(d0.evidence.speakers.segments)); assert.ok(d0.evidence.speakers.segments.every((s) => s.uncertain === true)); }
    if (m.yamnet.available) {
      const j = svc.startSearch(rec.id, { method: 'yamnet', startSec: 0.1, endSec: 0.9, topK: 3 }); assert.equal(j.ok, true); await svc._tail;
      assert.equal(svc.getJob(j.job.id).job.status, 'done', JSON.stringify(svc.getJob(j.job.id)));
      const s = svc.getRecordingDetail(rec.id).evidence.searches.find((x) => x.method === 'yamnet'); assert.ok(s && s.results.length > 0); assert.ok(s.results.every((r) => r.score >= -1.001 && r.score <= 1.001 && r.endSec > r.startSec));
    }
    if (m.clap.available) {
      const j = svc.startSearch(rec.id, { method: 'clap', query: 'a bell ringing', topK: 3 }); await svc._tail;
      assert.equal(svc.getJob(j.job.id).job.status, 'done', JSON.stringify(svc.getJob(j.job.id)));
      const s = svc.getRecordingDetail(rec.id).evidence.searches.find((x) => x.method === 'clap'); assert.ok(s && s.results.length > 0); assert.ok(s.results.every((r) => r.score >= -1.001 && r.score <= 1.001 && r.windowSec === undefined));
    }
    if (m.htdemucs.available) {
      const j = svc.startSeparation(rec.id); await svc._tail;
      const jj = svc.getJob(j.job.id).job; assert.equal(jj.status, 'done', JSON.stringify(jj));
      const sep = svc.getRecordingDetail(rec.id).evidence.separation; assert.equal(sep.ok, true); assert.equal(sep.stems.length, 2);
      for (const st of sep.stems) { const f = path.join(svc.stemsDir, rec.id, st.file); assert.ok(fs.statSync(f).size > 44, st.file); assert.equal(svc.getAssetFile(rec.id, st.file).mime, 'audio/wav'); assert.ok(st.url.startsWith('/api/audio-workbench/recordings/')); }
      assert.equal((await svc.status()).capabilities.separation.htdemucs.available, true);
    }
  } finally { svc.close(); fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
});

console.log('AUDIO_WORKBENCH_TESTS_PASSED=' + passed + ' FAILED=' + failures.length);
if (failures.length) { console.error('FAILED: ' + failures.join(' | ')); process.exitCode = 1; }