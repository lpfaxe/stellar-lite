import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AudioWorkbenchService } from '../core/audio-workbench/service.js';
import { ToolRegistry } from '../tools/registry.js';
import { AUDIO_WORKBENCH_TOOL_SPEC, createAudioWorkbenchTool, shouldExposeAudioWorkbenchTool } from '../tools/audio-workbench/index.js';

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
const ownerCtx = { isOwner: true, trusted: true, ownerChat: true, audience: 'owner', conversationKey: 'owner:console', sessionKey: 'console:voice' };

await check('工具发现：注册进分层目录，Cetus/Vela 角色开关为真、其他为假', async () => {
  assert.equal(AUDIO_WORKBENCH_TOOL_SPEC.name, 'audio_workbench');
  for (const a of ['status', 'list', 'get', 'job', 'import', 'analyze', 'save_transcript', 'reset_transcript', 'search', 'separate', 'export']) assert.ok(AUDIO_WORKBENCH_TOOL_SPEC.actions.includes(a), a);
  assert.equal(shouldExposeAudioWorkbenchTool({ characterId: 'vela' }), true);
  assert.equal(shouldExposeAudioWorkbenchTool({ console: { instanceId: 'vela' } }), true);
  assert.equal(shouldExposeAudioWorkbenchTool({ characterId: 'cetus' }), true);
  assert.equal(shouldExposeAudioWorkbenchTool({ console: { instanceId: 'cetus' } }), true);
  assert.equal(shouldExposeAudioWorkbenchTool({ characterId: 'other' }), false);
  assert.equal(shouldExposeAudioWorkbenchTool({}), false);
  const reg = new ToolRegistry({ getConfig: () => ({}), handlers: {} });
  let calls = 0;
  reg.registerTool(AUDIO_WORKBENCH_TOOL_SPEC, async (args, ctx) => { calls += 1; return { ok: true, echo: args.action, owner: ctx.isOwner }; });
  assert.ok(reg.allToolNames().includes('audio_workbench'));
  assert.ok(reg.overviewText().includes('audio_workbench'));
  assert.ok(reg.overviewText().includes('Cetus/Vela 的本地音频证据工作台'));
  const cat = reg.catalog(); const media = cat.categories.find((c) => c.id === 'media');
  assert.ok(media && media.tools.some((t) => t.name === 'audio_workbench' && t.actions.includes('export')));
  const help = String(await reg.execute('tool_help', { topic: 'audio_workbench' }, {}));
  assert.ok(help.includes('audio_workbench') && help.includes('import'));
  const r = await reg.execute('tool_use', { tool: 'audio_workbench', action: 'status' }, ownerCtx);
  assert.equal(r.ok, true); assert.equal(r.echo, 'status'); assert.equal(calls, 1);
});

await check('工具实调：权限、白名单导入、分析/详情/修订/导出全链路', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'stellar-aw-tool-'));
  const dataDir = path.join(base, 'data'); const filesDir = path.join(dataDir, 'files'); const mediaDir = path.join(dataDir, 'media');
  fs.mkdirSync(filesDir, { recursive: true }); fs.mkdirSync(mediaDir, { recursive: true });
  fs.writeFileSync(path.join(filesDir, 'sample.wav'), wav);
  fs.writeFileSync(path.join(filesDir, 'bad.txt'), 'not media');
  fs.writeFileSync(path.join(base, 'outside.wav'), wav);
  const paths = { dataDir, filesDir, mediaDir, stateDir: path.join(dataDir, 'state') };
  // Never use an operator's actual model installation when checking status.
  const previousManagedRoot = process.env.STELLAR_MEDIA_MODEL_ROOT;
  process.env.STELLAR_MEDIA_MODEL_ROOT = path.join(base, 'uninstalled-managed-models');
  const cfg = { audio: { asr: { language: 'zh' }, events: { enabled: false } }, videoWatch: { managedModels: { enabled: true, asr: true } }, audioWorkbench: { modelsDir: path.join(base, 'missing-models') } };
  const svc = new AudioWorkbenchService({ paths, getConfig: () => cfg, managedRecognitionImpl: fakeManagedRecognition, logger: null });
  const tool = createAudioWorkbenchTool({ service: svc, paths });
  try {
    let r = await tool({ action: 'status' }, { isOwner: true, trusted: true, audience: 'group', conversationKey: 'group:123' });
    assert.equal(r.ok, false); assert.equal(r.code, 'audio_workbench_owner_only');
    r = await tool({ action: 'list' }, { isOwner: true, trusted: true, audience: 'owner', autonomySelf: true });
    assert.equal(r.ok, false); assert.equal(r.code, 'audio_workbench_owner_only');
    r = await tool({ action: 'import', path: path.join(base, 'outside.wav') }, ownerCtx);
    assert.equal(r.ok, false); assert.equal(r.code, 'import_path_rejected');
    r = await tool({ action: 'import', path: 'bad.txt' }, ownerCtx);
    assert.equal(r.ok, false); assert.equal(r.code, 'import_type_unsupported');
    r = await tool({ action: 'import', path: 'does-not-exist.wav' }, ownerCtx);
    assert.equal(r.ok, false); assert.equal(r.code, 'import_source_missing');
    r = await tool({ action: 'status' }, ownerCtx);
    assert.equal(r.ok, true); assert.equal(r.role, path.basename(dataDir)); assert.equal(r.capabilities.asr.available, false, 'missing explicitly selected model installation is not advertised as available');
    r = await tool({ action: 'import', path: 'sample.wav' }, ownerCtx);
    assert.equal(r.ok, true); assert.ok(r.recording && r.recording.id); const id = r.recording.id;
    r = await tool({ action: 'list' }, ownerCtx); assert.equal(r.ok, true); assert.equal(r.total, 1); assert.equal(r.recordings[0].id, id);
    r = await tool({ action: 'get', id }, ownerCtx); assert.equal(r.ok, true); assert.equal(r.evidence, null);
    r = await tool({ action: 'analyze', id, withEvents: false, withFrames: false, language: 'zh' }, ownerCtx);
    assert.equal(r.ok, true); assert.ok(r.job && r.job.id); const jobId = r.job.id;
    await svc._tail;
    r = await tool({ action: 'job', id: jobId }, ownerCtx); assert.equal(r.ok, true); assert.equal(r.job.status, 'done');
    r = await tool({ action: 'get', id }, ownerCtx); assert.equal(r.ok, true);
    assert.equal(r.transcript.original.length, 2); assert.equal(r.transcript.revised.length, 2); assert.equal(r.transcript.revision, 0);
    assert.ok(r.evidence.acoustics && r.evidence.acoustics.summary);
    assert.equal(r.evidence.acoustics.frames, undefined, '默认摘要不应带逐帧 acoustics');
    assert.ok(r.evidence.events && r.evidence.events.total === 0);
    assert.equal(r.full, false);
    r = await tool({ action: 'get', id, full: true }, ownerCtx); assert.equal(r.ok, true); assert.ok(Array.isArray(r.evidence.acoustics.frames) && r.evidence.acoustics.frames.length > 0);
    const segs = r.transcript.revised.map((s, i) => ({ id: s.id, startSec: s.startSec, endSec: s.endSec, text: i === 0 ? '修订第一句' : '修订第二句' }));
    r = await tool({ action: 'save_transcript', id, baseRevision: 0, segments: segs }, ownerCtx);
    assert.equal(r.ok, true); assert.equal(r.transcript.revision, 1); assert.equal(r.transcript.original[0].text, '你好世界'); assert.equal(r.transcript.revised[0].text, '修订第一句');
    r = await tool({ action: 'save_transcript', id, baseRevision: 0, segments: segs }, ownerCtx);
    assert.equal(r.ok, false); assert.equal(r.code, 'revision_conflict');
    r = await tool({ action: 'get', id }, ownerCtx); assert.equal(r.transcript.revised[0].text, '修订第一句'); assert.equal(r.transcript.original[0].text, '你好世界');
    r = await tool({ action: 'export', id, format: 'srt' }, ownerCtx); assert.equal(r.ok, true); assert.ok(r.text.includes('修订第一句')); assert.ok(r.filename.endsWith('.srt'));
    r = await tool({ action: 'export', id, format: 'md' }, ownerCtx); assert.equal(r.ok, true); assert.ok(r.text.includes('# '));
    r = await tool({ action: 'reset_transcript', id, baseRevision: 1 }, ownerCtx);
    assert.equal(r.ok, true); assert.equal(r.transcript.revision, 2); assert.equal(r.transcript.revised[0].text, '你好世界');
    r = await tool({ action: 'get', id: 'missing-recording' }, ownerCtx); assert.equal(r.ok, false); assert.equal(r.code, 'recording_not_found');
    r = await tool({ action: 'nope' }, ownerCtx); assert.equal(r.ok, false); assert.equal(r.code, 'audio_workbench_unknown_action');
  } finally { svc.close(); if (previousManagedRoot === undefined) delete process.env.STELLAR_MEDIA_MODEL_ROOT; else process.env.STELLAR_MEDIA_MODEL_ROOT = previousManagedRoot; fs.rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
});

await check('工具转发：search/separate 参数与异步提示保持正确', async () => {
  const calls = [];
  const stub = {
    startSearch: (id, o) => { calls.push({ name: 'search', id, o }); return { ok: true, reused: false, job: { id: 'job-s', status: 'queued', kind: 'search' } }; },
    startSeparation: (id) => { calls.push({ name: 'separate', id }); return { ok: true, reused: false, job: { id: 'job-per', status: 'queued', kind: 'separation' } }; },
  };
  const t = createAudioWorkbenchTool({ service: stub, paths: { filesDir: '/x', mediaDir: '/y' } });
  let r = await t({ action: 'search', id: 'rec-1', method: 'clap', query: '门铃', topK: 4 }, ownerCtx);
  assert.equal(r.ok, true); assert.ok(r.hint.includes('job-s')); assert.deepEqual(calls[0], { name: 'search', id: 'rec-1', o: { method: 'clap', query: '门铃', startSec: undefined, endSec: undefined, topK: 4 } });
  r = await t({ action: 'search', id: 'rec-1', method: 'yamnet', startSec: 0.1, endSec: 0.9, topK: 3 }, ownerCtx);
  assert.equal(r.ok, true); assert.equal(calls[1].o.method, 'yamnet'); assert.equal(calls[1].o.startSec, 0.1); assert.equal(calls[1].o.endSec, 0.9);
  r = await t({ action: 'separate', id: 'rec-1' }, ownerCtx);
  assert.equal(r.ok, true); assert.equal(calls[2].name, 'separate'); assert.equal(calls[2].id, 'rec-1'); assert.ok(r.hint.includes('job-per'));
});

console.log('AUDIO_WORKBENCH_TOOL_TESTS_PASSED=' + passed + ' FAILED=' + failures.length);
if (failures.length) { console.error('FAILED: ' + failures.join(' | ')); process.exitCode = 1; }
