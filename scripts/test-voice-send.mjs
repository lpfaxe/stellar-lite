import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { VoiceService, isOwnerVoiceContext } from '../core/voice/service.js';
import { createVoiceTool } from '../tools/voice/index.js';

const OWNER = { isOwner: true, trusted: true, audience: 'owner', conversationKey: 'private:900000004', sessionKey: 'test:owner' };

function makeEnv(tmpRoot) {
  const dir = fs.mkdtempSync(path.join(tmpRoot, 'voice-'));
  let clock = Date.UTC(2026, 11, 16, 7, 0, 0);
  const calls = { fetch: [], onebot: [] };
  let fetchMode = 'ok'; let sendMode = 'ok'; let nextId = 1;
  const cfg = { ownerQQ: '900000004', voice: { enabled: true, workerUrl: 'http://voice-worker.test', tickMs: 5000, ttlMs: 60000, requestTimeoutMs: 1000, maxTextChars: 20, maxAttempts: 2, retryBackoffMs: 5000, maxPending: 2, batchSize: 1, maxAudioBytes: 100000 } };
  const fetchImpl = async (url, init = {}) => {
    const body = JSON.parse(String(init.body || '{}'));
    calls.fetch.push({ url, body });
    if (fetchMode === 'throw') throw Object.assign(new Error('fake worker timeout'), { name: 'TimeoutError' });
    if (fetchMode === 'http') return { ok: false, status: 503, json: async () => ({ ok: false, error: 'fake worker down' }) };
    if (fetchMode === 'empty') return { ok: true, status: 200, json: async () => ({ ok: true }) };
    const audio = Buffer.from('fake-audio-bytes');
    return { ok: true, status: 200, json: async () => ({ ok: true, jobId: body.jobId, provider: 'edge-tts', bytes: audio.length, audioBase64: audio.toString('base64') }) };
  };
  const onebot = { async sendPrivateMsg(qq, message) { calls.onebot.push({ qq, message }); if (sendMode === 'throw') throw new Error('fake qq send timeout'); if (sendMode === 'nomsg') return { sent: true }; return { message_id: 'mid-' + (nextId++), data: { message_id: 'mid-' + nextId } }; } };
  const svc = new VoiceService({ paths: { stateDir: dir, dataDir: dir }, getConfig: () => cfg, logger: null, onebot, now: () => clock, fetchImpl, getEventBus: () => ({ isStopped: () => false }) });
  return { dir, svc, cfg, calls, onebot, fetchImpl, now: () => clock, advance(ms) { clock += ms; }, setFetchMode(x) { fetchMode = x; }, setSendMode(x) { sendMode = x; } };
}

export async function runVoiceSendTests({ testCase, tmpRoot }) {
  await testCase('TestVoice1: 语音任务 — owner-only、入队去重、worker 调用、record 段回执', async () => {
    const w = makeEnv(tmpRoot);
    try {
      assert.equal(isOwnerVoiceContext(OWNER), true);
      assert.equal(isOwnerVoiceContext({ ...OWNER, audience: 'group', conversationKey: 'group:1' }), false);
      const tool = createVoiceTool({ service: w.svc });
      const denied = await tool({ action: 'send', text: 'hi' }, { ...OWNER, isOwner: false });
      assert.equal(denied.ok, false); assert.equal(denied.code, 'voice_owner_only');
      w.cfg.voice.enabled = false;
      assert.throws(() => w.svc.enqueue({ text: 'hello' }, OWNER), (e) => e.code === 'voice_disabled');
      w.cfg.voice.enabled = true;
      assert.throws(() => w.svc.enqueue({ text: '   ' }, OWNER), (e) => e.code === 'voice_text_empty');
      assert.throws(() => w.svc.enqueue({ text: '123456789012345678901' }, OWNER), (e) => e.code === 'voice_text_too_long');
      const a = w.svc.enqueue({ text: '  你好  世界  ' }, OWNER);
      assert.equal(a.status, 'queued'); assert.equal(a.text, '你好 世界'); assert.equal(a.deduped, false);
      const dup = w.svc.enqueue({ text: '你好 世界' }, OWNER);
      assert.equal(dup.id, a.id); assert.equal(dup.deduped, true); assert.equal(w.svc.list({}, OWNER).count, 1);
      const out = await w.svc.tick();
      assert.equal(out.ok, true); assert.equal(out.claimed, 1); assert.equal(out.sent, 1);
      assert.equal(w.calls.fetch.length, 1); assert.equal(w.calls.fetch[0].body.jobId, a.id); assert.equal(w.calls.fetch[0].body.text, '你好 世界');
      assert.equal(w.calls.onebot.length, 1); assert.equal(w.calls.onebot[0].qq, '900000004');
      const seg = w.calls.onebot[0].message[0]; assert.equal(seg.type, 'record'); assert.equal(seg.data.file.startsWith('base64://'), true);
      const j = w.svc.getJobForOwner(a.id, OWNER); assert.equal(j.status, 'sent'); assert.equal(j.messageId, 'mid-1'); assert.equal(j.attempts, 1);
      const out2 = await w.svc.tick(); assert.equal(out2.claimed, 0); assert.equal(w.calls.onebot.length, 1);
      const toolOk = await tool({ action: 'send', text: '新任务' }, OWNER);
      assert.equal(toolOk.ok, true); assert.equal(toolOk.id.startsWith('vj-'), true); assert.equal(toolOk.status, 'queued');
      assert.equal((await tool({ action: 'list' }, OWNER)).count >= 1, true);
    } finally { w.svc.close(); }
  });

  await testCase('TestVoice2: 语音任务 — worker 失败可安全重试，超过上限 failed 且不调 QQ', async () => {
    const w = makeEnv(tmpRoot);
    try {
      w.setFetchMode('http');
      const j = w.svc.enqueue({ text: '重试测试' }, OWNER);
      let out = await w.svc.tick(); assert.equal(out.retried, 1); assert.equal(out.claimed, 1);
      assert.equal(w.calls.onebot.length, 0);
      let cur = w.svc.getJobForOwner(j.id, OWNER); assert.equal(cur.status, 'queued'); assert.equal(cur.attempts, 1);
      out = await w.svc.tick(); assert.equal(out.claimed, 0);
      w.advance(w.cfg.voice.retryBackoffMs + 1); w.setFetchMode('throw');
      out = await w.svc.tick(); assert.equal(out.failed, 1); assert.equal(w.calls.onebot.length, 0);
      cur = w.svc.getJobForOwner(j.id, OWNER); assert.equal(cur.status, 'failed'); assert.equal(cur.attempts, 2);
    } finally { w.svc.close(); }
  });

  await testCase('TestVoice3: 语音任务 — 发送结果未知不自动重发；TTL 过期不发', async () => {
    const w = makeEnv(tmpRoot);
    try {
      w.setSendMode('throw');
      const a = w.svc.enqueue({ text: '发送未知' }, OWNER);
      let out = await w.svc.tick(); assert.equal(out.unknown, 1); assert.equal(w.calls.onebot.length, 1);
      assert.equal(w.svc.getJobForOwner(a.id, OWNER).status, 'unknown');
      out = await w.svc.tick(); assert.equal(out.claimed, 0); assert.equal(w.calls.onebot.length, 1);
      w.setSendMode('nomsg'); w.advance(40000);
      const b = w.svc.enqueue({ text: '无回执' }, OWNER);
      out = await w.svc.tick(); assert.equal(out.unknown, 1); assert.equal(w.svc.getJobForOwner(b.id, OWNER).status, 'unknown');
      w.advance(200000); w.cfg.voice.ttlMs = 1000;
      const c = w.svc.enqueue({ text: '过期测试' }, OWNER);
      w.advance(2000);
      const beforeFetch = w.calls.fetch.length;
      out = await w.svc.tick(); assert.equal(out.expired, 1); assert.equal(w.calls.fetch.length, beforeFetch); assert.equal(w.svc.getJobForOwner(c.id, OWNER).status, 'expired');
    } finally { w.svc.close(); }
  });

  await testCase('TestVoice4: 语音任务 — 重启后 sending 变 unknown，不自动重发', async () => {
    const w = makeEnv(tmpRoot);
    let w2 = null;
    try {
      const j = w.svc.enqueue({ text: '重启恢复' }, OWNER);
      const claimed = w.svc.store.claimNext(w.now());
      assert.equal(claimed.id, j.id); assert.equal(claimed.status, 'sending');
      w.svc.close();
      w2 = new VoiceService({ paths: { stateDir: w.dir, dataDir: w.dir }, getConfig: () => w.cfg, logger: null, onebot: w.onebot, now: () => w.now(), fetchImpl: w.fetchImpl, getEventBus: () => ({ isStopped: () => false }) });
      const after = w2.getJobForOwner(j.id, OWNER);
      assert.equal(after.status, 'unknown'); assert.equal(after.lastError, 'process_interrupted');
      const out = await w2.tick(); assert.equal(out.claimed, 0); assert.equal(w.calls.onebot.length, 0);
    } finally { try { if (w2) w2.close(); else w.svc.close(); } catch {} }
  });
}
