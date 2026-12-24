// Independent offline regression & counterexample suite for Phase 5/6 RC3 (CODEX-REVIEW-02 S1-S3).
// Covers:
//   - RC3-S1-1: Real LlmClient.chat HTTP 503 + 429 Retry-After + whole-config replacement (app.updateConfig)
//   - RC3-S1-2: Real LlmClient.chatStream 503 pre-output retry + JSON fallback + no retry after emitted delta
//   - RC3-S1-3: Reference expiry during retry + owner/master/identity abort + horizontal subbrain model retry
//   - RC3-S2-1: Command idempotency (concurrent/sequential same message_id, missing receipt, partial failure,
//               follow-up, cancel, composite plan, active new message_id, Phase 4 textHelper coexistence)
//   - RC3-S3-1: Sub-switch disable isolation (doc/table/orchestrator/composite, follow-up, governance-queued
//               final send, confirmation flag integrity, model-body-off compliant local delivery)
import assert from 'node:assert/strict';
import {currentDelegateRefs} from './subbrain-test-refs.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createStellarLiteApp } from '../core/app.js';
import { LlmClient } from '../core/brain/llm-client.js';
import { createDocSubbrain } from '../core/brain/subbrains/doc-subbrain.js';
import { createTableSubbrain } from '../core/brain/subbrains/table-subbrain.js';
import { createMaterialRegistry } from '../core/brain/subbrains/material-registry.js';
import { createPlanOrchestrator } from '../core/brain/subbrains/orchestrator.js';
import { shareCardRoleKey } from '../core/qq/share-card-registry.js';
import { loadExcelJs } from '../tools/office/index.js';

const ORIGINAL_FETCH = globalThis.fetch;
globalThis.fetch = async () => { throw new Error('FORBIDDEN_NETWORK_CALL'); };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, label, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fn()) { await new Promise((r) => setImmediate(r)); return; }
    await sleep(15);
  }
  throw new Error(`timeout waiting for: ${label}`);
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

function makeApp(label, { subbrains = {}, writeDiskConfig = false, subbrainAdapters = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `p56-rc3-${label}-`));
  const lockPath = path.join(dir, 'heavy.lock');
  const id = '1000000001';
  const basePatch = {
    characterId: 'vela',
    ownerQQ: id,
    qq: { enabled: true, debounceMs: 0, autoTextHelper: true, textHelperReview: false },
    snowluma: { enabled: true },
    model: { baseUrl: 'https://mock.invalid/v1', apiKey: 'fixture-key', model: 'dsv4.1', timeoutMs: 5000 },
    media: { resources: { heavyLockPath: lockPath } },
    subbrains: {
      enabled: true,
      doc: true,
      table: true,
      orchestrator: true,
      allowModelDocBody: false,
      allowModelTableBody: false,
      allowModelSearchSummary: false,
      allowModelOrchestratorSynthesis: false,
      ...subbrains,
    },
  };
  if (writeDiskConfig) {
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify(basePatch, null, 2), 'utf8');
  }
  const app = createStellarLiteApp({ dataDir: dir, ...(subbrainAdapters ? { subbrainAdapters } : {}) });
  const cfg = app.getConfig();
  if (!writeDiskConfig) {
    Object.assign(cfg, {
      ...basePatch,
      qq: { ...cfg.qq, ...basePatch.qq },
      model: { ...cfg.model, ...basePatch.model },
      media: { ...cfg.media, ...basePatch.media },
      subbrains: { ...basePatch.subbrains },
    });
  }
  return { app, dir, id, key: 'private:' + id, cfg, lockPath };
}

function cleanupApp(ctx) {
  try { ctx.app.stop(); } catch {}
  try { fs.rmSync(ctx.dir, { recursive: true, force: true }); } catch {}
}

const DOC_S1_ALPHA = 'DOC_S1_SENTINEL_ALPHA_8841';
const DOC_S1_GAMMA = 'DOC_S1_SENTINEL_GAMMA_3319';
const TABLE_S3_SENTINEL = 'TBL_S3_SENTINEL_7742';

function makeDocText() {
  return [
    '第1章 绪论',
    `背景核心事实：${DOC_S1_ALPHA}，仅用于本地离线验证。`,
    '',
    '第2章 实践方法',
    '2.1 准备阶段',
    '先备份再核对字节与哈希。',
    '2.2 关键结论',
    `关键事实：${DOC_S1_GAMMA}，必须由本地缓存精确复用。`,
  ].join('\n');
}

const ExcelJS = await loadExcelJs();
async function makeTableBuffer() {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('日程表');
  ws.addRow(['编号', '日期', '时段', '事项', '耗时']);
  ws.addRow(['20260101000001', '2026-12-23', '上午', `${TABLE_S3_SENTINEL}_任务A`, 2]);
  ws.addRow(['20260101000002', '2026-12-24', '下午', `${TABLE_S3_SENTINEL}_任务B`, 4]);
  return Buffer.from(await wb.xlsx.writeBuffer());
}
const sampleTableBuf = await makeTableBuffer();

let passed = 0;
let failed = 0;
async function run(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`[PASS] ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`[FAIL] ${name}:`, err?.stack || err?.message || err);
  } finally {
    globalThis.fetch = async () => { throw new Error('FORBIDDEN_NETWORK_CALL'); };
  }
}

// =========================================================================
// RC3-S1-1: Real LlmClient.chat 503 + 429 Retry-After + whole config replacement
// =========================================================================
await run('RC3-S1-1: real LlmClient.chat 503, 429 Retry-After & app.updateConfig replacement revoke body on retry', async () => {
  const ctx = makeApp('s1-1', { writeDiskConfig: true });
  try {
    const sent = [];
    ctx.app.onebot.call = async (action, params) => {
      if (action === 'send_private_msg') {
        const text = Array.isArray(params.message) ? params.message.map((s) => s.data?.text || '').join('') : String(params.message || '');
        sent.push(text);
        return { message_id: sent.length };
      }
      throw new Error(`unexpected onebot action: ${action}`);
    };
    fs.writeFileSync(path.join(ctx.app.paths.filesDir, 'rc3_guide.txt'), makeDocText(), 'utf8');

    // Step 1: initial doc parse via real _handleFrame (mocking fetch only)
    globalThis.fetch = async (_url, opts) => {
      const body = JSON.parse(opts.body);
      const dt = (body.tools || []).find((t) => t.function?.name === 'delegate_task');
      const refs = currentDelegateRefs(body);
      return Response.json({
        model: 'dsv4.1',
        choices: [{
          finish_reason: 'tool_calls',
          message: {
            role: 'assistant',
            content: '',
            tool_calls: [{ id: 'tc_init', type: 'function', function: { name: 'delegate_task', arguments: JSON.stringify({ kind: 'doc', targetRefs: refs }) } }],
          },
        }],
        usage: { prompt_tokens: 100, completion_tokens: 20 },
      });
    };
    await ctx.app.qqWs._handleFrame(makeFrame(ctx.id, 's1-init', [{ type: 'text', data: { text: '帮我读 rc3_guide.txt 按章节整理' } }]));
    await waitFor(() => sent.some((s) => s.includes('副脑结果 #1（文档）')), 'initial doc #1');
    assert.equal(ctx.app.subbrains.status().docParseCount, 1);

    // Step 2: 503 retry with in-place allowModelDocBody=true -> false
    ctx.app.getConfig().subbrains.allowModelDocBody = true;
    const attempts503 = [];
    const usageBefore503 = ctx.app.usageLedger.todaySummary(Date.now(), { fresh: true }).turns;
    globalThis.fetch = async (_url, opts) => {
      const body = JSON.parse(opts.body);
      const curAllowed = ctx.app.getConfig().subbrains.allowModelDocBody === true;
      attempts503.push({
        allowed: curAllowed,
        hasDoc: opts.body.includes(DOC_S1_ALPHA) || opts.body.includes(DOC_S1_GAMMA),
        hasDelegateTask: (body.tools || []).some((t) => t.function?.name === 'delegate_task'),
      });
      if (attempts503.length === 1) {
        ctx.app.getConfig().subbrains.allowModelDocBody = false;
        return new Response('temporary 503', { status: 503 });
      }
      return Response.json({
        model: 'dsv4.1',
        choices: [{
          finish_reason: 'tool_calls',
          message: {
            role: 'assistant',
            content: '',
            tool_calls: [{ id: 'tc_f503', type: 'function', function: { name: 'delegate_task', arguments: JSON.stringify({ kind: 'doc', focus: '第二章第二点' }) } }],
          },
        }],
        usage: { prompt_tokens: 120, completion_tokens: 25 },
      });
    };
    await ctx.app.qqWs._handleFrame(makeFrame(ctx.id, 's1-503', [{ type: 'text', data: { text: '第二章第二点再讲讲' } }]));
    await waitFor(() => sent.some((s) => s.includes('副脑结果 #2（文档）')), 'follow-up doc #2 after 503');
    assert.equal(attempts503.length, 2, 'must retry once after 503');
    assert.equal(attempts503[0].allowed, true);
    assert.equal(attempts503[0].hasDoc, true);
    assert.equal(attempts503[1].allowed, false);
    assert.equal(attempts503[1].hasDoc, false, 'attempt 2 after 503 MUST NOT contain revoked doc body');
    assert.equal(attempts503[1].hasDelegateTask, true, 'normal follow-up delegate_task MUST remain available');
    assert.ok(sent.find((s) => s.includes('副脑结果 #2')).includes(DOC_S1_GAMMA), 'local cache returned section 2.2 fact');
    assert.equal(ctx.app.subbrains.status().docParseCount, 1, 'cache reused without re-parse');
    assert.equal(ctx.app.usageLedger.todaySummary(Date.now(), { fresh: true }).turns - usageBefore503, 1, 'accounting records 1 completed call');

    // Step 3: 429 with Retry-After + WHOLE CONFIG OBJECT REPLACEMENT via app.updateConfig!
    const cfgBefore429 = ctx.app.updateConfig({ subbrains: { allowModelDocBody: true } });
    assert.equal(ctx.app.getConfig().subbrains.allowModelDocBody, true);
    const attempts429 = [];
    let cfgAfterReplace = null;
    globalThis.fetch = async (_url, opts) => {
      const curCfg = ctx.app.getConfig();
      attempts429.push({
        allowed: curCfg.subbrains.allowModelDocBody === true,
        hasDoc: opts.body.includes(DOC_S1_ALPHA) || opts.body.includes(DOC_S1_GAMMA),
        sameRefAsBefore: curCfg === cfgBefore429,
      });
      if (attempts429.length === 1) {
        cfgAfterReplace = ctx.app.updateConfig({ subbrains: { allowModelDocBody: false } });
        return new Response('rate limited', { status: 429, headers: { 'retry-after': '0' } });
      }
      return Response.json({
        model: 'dsv4.1',
        choices: [{
          finish_reason: 'tool_calls',
          message: {
            role: 'assistant',
            content: '',
            tool_calls: [{ id: 'tc_f429', type: 'function', function: { name: 'delegate_task', arguments: JSON.stringify({ kind: 'doc', focus: '第二章第二点' }) } }],
          },
        }],
        usage: { prompt_tokens: 110, completion_tokens: 20 },
      });
    };
    await ctx.app.qqWs._handleFrame(makeFrame(ctx.id, 's1-429', [{ type: 'text', data: { text: '第二章第二点再展开讲讲' } }]));
    await waitFor(() => sent.some((s) => s.includes('副脑结果 #3（文档）')), 'follow-up doc #3 after 429');
    assert.notEqual(cfgAfterReplace, cfgBefore429, 'app.updateConfig replaced whole config object');
    assert.equal(attempts429.length, 2, 'must retry once after 429');
    assert.equal(attempts429[0].hasDoc, true);
    assert.equal(attempts429[1].allowed, false);
    assert.equal(attempts429[1].sameRefAsBefore, false);
    assert.equal(attempts429[1].hasDoc, false, 'attempt 2 after 429 + whole-config replace MUST NOT leak doc body');
    assert.equal(ctx.app.subbrains.status().docParseCount, 1);
  } finally { cleanupApp(ctx); }
});

// =========================================================================
// RC3-S1-2: Real LlmClient.chatStream 503 retry + JSON fallback + no retry after emitted output
// =========================================================================
await run('RC3-S1-2: real LlmClient.chatStream pre-output 503 retry, JSON fallback, and no re-emit after partial stream', async () => {
  const ctx = makeApp('s1-2');
  try {
    const sent = [];
    ctx.app.onebot.call = async (action, params) => {
      if (action === 'send_private_msg') {
        const text = Array.isArray(params.message) ? params.message.map((s) => s.data?.text || '').join('') : String(params.message || '');
        sent.push(text);
        return { message_id: sent.length };
      }
      throw new Error(`unexpected onebot action: ${action}`);
    };
    fs.writeFileSync(path.join(ctx.app.paths.filesDir, 'stream_doc.txt'), makeDocText(), 'utf8');
    const offer0 = ctx.app.subbrains.offer({ key: ctx.key, userId: ctx.id, messageId: 'st0', plain: '帮我读 stream_doc.txt' });
    await offer0.start({ kind: 'doc', targetRefs: offer0.candidateRefs });
    await waitFor(() => sent.some((s) => s.includes('副脑结果 #1（文档）')), 'stream base doc #1');

    // A) Real chatStream 503 before output + revoke -> SSE retry with hasDoc=false
    ctx.cfg.subbrains.allowModelDocBody = true;
    const streamAttempts = [];
    const deltas = [];
    globalThis.fetch = async (_url, opts) => {
      const body = JSON.parse(opts.body);
      streamAttempts.push({
        stream: body.stream === true,
        allowed: ctx.cfg.subbrains.allowModelDocBody === true,
        hasDoc: opts.body.includes(DOC_S1_ALPHA) || opts.body.includes(DOC_S1_GAMMA),
      });
      if (streamAttempts.length === 1) {
        ctx.cfg.subbrains.allowModelDocBody = false;
        return new Response('stream 503', { status: 503 });
      }
      const sse = [
        'data: {"model":"dsv4.1","choices":[{"delta":{"content":"安全流式回复"}}]}\n\n',
        'data: {"model":"dsv4.1","choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":80,"completion_tokens":10}}\n\n',
        'data: [DONE]\n\n',
      ].join('');
      return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    };
    const msgA = { key: ctx.key, userId: ctx.id, messageId: 'st-a', plain: '第二章第二点再讲讲' };
    const offerA = ctx.app.subbrains.offer(msgA);
    const resA = await ctx.app.agentLoop.run({
      sessionKey: 'owner:private',
      conversationKey: ctx.key,
      category: 'qq',
      audience: 'owner',
      isOwner: true,
      trusted: true,
      peerId: ctx.id,
      ownerChat: true,
      eventType: 'qq:private-message',
      eventSummary: '第二章第二点再讲讲',
      queryText: '第二章第二点再讲讲',
      requestMessageId: 'st-a',
      subbrainOffer: offerA,
      onStreamEvent: (ev) => { if (ev.type === 'delta') deltas.push(ev.text); },
    });
    assert.equal(resA.ok, true);
    assert.equal(resA.llmAttempts, 2);
    assert.equal(streamAttempts.length, 2);
    assert.equal(streamAttempts[0].stream, true);
    assert.equal(streamAttempts[0].hasDoc, true);
    assert.equal(streamAttempts[1].stream, true);
    assert.equal(streamAttempts[1].hasDoc, false, 'chatStream retry MUST NOT send revoked doc body');
    assert.deepEqual(deltas, ['安全流式回复']);

    // B) Real chatStream 503 -> JSON fallback with hasDoc=false
    ctx.cfg.subbrains.allowModelDocBody = true;
    const jsonFallbackAttempts = [];
    globalThis.fetch = async (_url, opts) => {
      jsonFallbackAttempts.push({ hasDoc: opts.body.includes(DOC_S1_ALPHA) || opts.body.includes(DOC_S1_GAMMA) });
      if (jsonFallbackAttempts.length === 1) {
        ctx.cfg.subbrains.allowModelDocBody = false;
        return new Response('503', { status: 503 });
      }
      return Response.json({
        model: 'dsv4.1',
        choices: [{ message: { role: 'assistant', content: 'JSON回退安全回复' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 70, completion_tokens: 8 },
      });
    };
    const msgB = { key: ctx.key, userId: ctx.id, messageId: 'st-b', plain: '第二章第二点再讲讲' };
    const offerB = ctx.app.subbrains.offer(msgB);
    const resB = await ctx.app.agentLoop.run({
      sessionKey: 'owner:private',
      conversationKey: ctx.key,
      category: 'qq',
      audience: 'owner',
      isOwner: true,
      trusted: true,
      peerId: ctx.id,
      ownerChat: true,
      eventType: 'qq:private-message',
      eventSummary: '第二章第二点再讲讲',
      queryText: '第二章第二点再讲讲',
      requestMessageId: 'st-b',
      subbrainOffer: offerB,
      onStreamEvent: () => {},
    });
    assert.equal(resB.ok, true);
    assert.equal(jsonFallbackAttempts.length, 2);
    assert.equal(jsonFallbackAttempts[0].hasDoc, true);
    assert.equal(jsonFallbackAttempts[1].hasDoc, false);

    // C) Mid-stream error AFTER delta emitted MUST NOT retry or re-emit!
    let partialFetches = 0;
    const partialDeltas = [];
    globalThis.fetch = async () => {
      partialFetches += 1;
      const enc = new TextEncoder();
      let step = 0;
      const body = new ReadableStream({
        pull(controller) {
          step += 1;
          if (step === 1) {
            controller.enqueue(enc.encode('data: {"model":"dsv4.1","choices":[{"delta":{"content":"已输出片段"}}]}\n\n'));
          } else {
            controller.error(new TypeError('network socket dropped mid-stream'));
          }
        },
      });
      return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    };
    const streamClient = new LlmClient({ model: { baseUrl: 'https://mock.invalid/v1', apiKey: 'fixture', model: 'dsv4.1' } });
    let streamErr = null;
    try {
      await streamClient.chatStream({
        messages: [{ role: 'user', content: 'hi' }],
        retryDelaysMs: [10, 10],
        onDelta: (t) => partialDeltas.push(t),
      });
    } catch (e) { streamErr = e; }
    assert.ok(streamErr, 'mid-stream failure must throw');
    assert.equal(partialFetches, 1, 'MUST NOT retry after any stream delta was already emitted');
    assert.deepEqual(partialDeltas, ['已输出片段'], 'already-emitted delta MUST NOT be resent');
  } finally { cleanupApp(ctx); }
});

// =========================================================================
// RC3-S1-3: Expiry on retry, owner/master/identity abort, and horizontal subbrain model retry
// =========================================================================
await run('RC3-S1-3: reference expiry strips body; owner/master/identity revocation aborts; horizontal subbrain retries fail closed', async () => {
  let fakeNow = Date.now();
  const ctx = makeApp('s1-3', { subbrainAdapters: { now: () => fakeNow } });
  try {
    const sent = [];
    ctx.app.onebot.call = async (action, params) => {
      if (action === 'send_private_msg') {
        const text = Array.isArray(params.message) ? params.message.map((s) => s.data?.text || '').join('') : String(params.message || '');
        sent.push(text);
        return { message_id: sent.length };
      }
      throw new Error(`unexpected onebot action: ${action}`);
    };
    fs.writeFileSync(path.join(ctx.app.paths.filesDir, 'exp_doc.txt'), makeDocText(), 'utf8');
    const offer0 = ctx.app.subbrains.offer({ key: ctx.key, userId: ctx.id, messageId: 'e0', plain: '帮我读 exp_doc.txt' });
    await offer0.start({ kind: 'doc', targetRefs: offer0.candidateRefs });
    await waitFor(() => sent.some((s) => s.includes('副脑结果 #1（文档）')), 'exp doc #1');

    // A) Reference expires between attempt 1 (503) and attempt 2 -> body stripped & follow-up-only delegate_task dropped!
    ctx.cfg.subbrains.allowModelDocBody = true;
    const expAttempts = [];
    globalThis.fetch = async (_url, opts) => {
      const body = JSON.parse(opts.body);
      expAttempts.push({
        hasDoc: opts.body.includes(DOC_S1_ALPHA) || opts.body.includes(DOC_S1_GAMMA),
        hasExpiredNotice: opts.body.includes('已过期'),
        hasDelegateTask: (body.tools || []).some((t) => t.function?.name === 'delegate_task'),
      });
      if (expAttempts.length === 1) {
        fakeNow += 31 * 60_000; // past 30 min TTL
        return new Response('503', { status: 503 });
      }
      return Response.json({
        model: 'dsv4.1',
        choices: [{ message: { role: 'assistant', content: '引用已过期，请重发文件。' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 60, completion_tokens: 10 },
      });
    };
    const msgExp = { key: ctx.key, userId: ctx.id, messageId: 'e-exp', plain: '第二章第二点再讲讲' };
    const offerExp = ctx.app.subbrains.offer(msgExp);
    assert.ok(offerExp);
    const resExp = await ctx.app.agentLoop.run({
      sessionKey: 'owner:private', conversationKey: ctx.key, category: 'qq', audience: 'owner',
      isOwner: true, trusted: true, peerId: ctx.id, ownerChat: true,
      eventType: 'qq:private-message', eventSummary: '第二章第二点再讲讲', queryText: '第二章第二点再讲讲',
      requestMessageId: 'e-exp', subbrainOffer: offerExp,
    });
    assert.equal(resExp.ok, true);
    assert.equal(expAttempts.length, 2);
    assert.equal(expAttempts[0].hasDoc, true);
    assert.equal(expAttempts[1].hasDoc, false, 'expired reference MUST NOT be resent on retry');
    assert.equal(expAttempts[1].hasExpiredNotice, true);
    assert.equal(expAttempts[1].hasDelegateTask, false, 'expired follow-up-only delegate_task removed');

    // Recreate fresh doc #2 for abort tests
    const offer1 = ctx.app.subbrains.offer({ key: ctx.key, userId: ctx.id, messageId: 'e1', plain: '帮我读 exp_doc.txt' });
    await offer1.start({ kind: 'doc', targetRefs: offer1.candidateRefs });
    await waitFor(() => sent.some((s) => s.includes('副脑结果 #2（文档）')), 'fresh doc #2');

    // B) Master switch turned OFF during 503 -> ABORT (zero 2nd fetch, zero outbox push)
    for (const scenario of ['master_off', 'owner_changed', 'identity_wiped']) {
      ctx.cfg.characterId = 'vela';
      ctx.cfg.ownerQQ = ctx.id;
      ctx.cfg.subbrains.enabled = true;
      ctx.cfg.subbrains.doc = true;
      ctx.cfg.subbrains.allowModelDocBody = true;
      const msgAb = { key: ctx.key, userId: ctx.id, messageId: `ab-${scenario}`, plain: '第二章第二点再讲讲' };
      const offerAb = ctx.app.subbrains.offer(msgAb);
      assert.ok(offerAb, `offer must exist for ${scenario}`);
      let fetches = 0;
      const outboxBefore = ctx.app.outbox.list().length;
      globalThis.fetch = async () => {
        fetches += 1;
        if (scenario === 'master_off') ctx.cfg.subbrains.enabled = false;
        if (scenario === 'owner_changed') ctx.cfg.ownerQQ = '9999999999';
        if (scenario === 'identity_wiped') ctx.app.subbrains.stop();
        return new Response('503', { status: 503 });
      };
      const resAb = await ctx.app.agentLoop.run({
        sessionKey: 'owner:private', conversationKey: ctx.key, category: 'qq', audience: 'owner',
        isOwner: true, trusted: true, peerId: ctx.id, ownerChat: true,
        eventType: 'qq:private-message', eventSummary: '第二章第二点再讲讲', queryText: '第二章第二点再讲讲',
        requestMessageId: `ab-${scenario}`, subbrainOffer: offerAb,
      });
      assert.equal(fetches, 1, `${scenario}: MUST abort before 2nd outbound attempt`);
      assert.equal(resAb.ok, false);
      assert.equal(resAb.blocked, true);
      assert.equal(resAb.code, 'model.authorization_revoked');
      assert.equal(resAb.attempts, 1, `${scenario}: attempt count accurately reflects 1 wire attempt`);
      assert.equal(ctx.app.outbox.list().length, outboxBefore, `${scenario}: MUST NOT push error to outbox`);
    }

    // C) Horizontal check: specialist docSubbrain & tableSubbrain using real LlmClient.chat with retries enabled!
    const retryCfg = {
      characterId: 'vela',
      ownerQQ: ctx.id,
      qq: { enabled: true },
      snowluma: { enabled: true },
      model: { baseUrl: 'https://mock.invalid/v1', apiKey: 'fixture', model: 'dsv4.1' },
      subbrains: { enabled: true, doc: true, table: true, allowModelDocBody: true, allowModelTableBody: true },
    };
    const retryingClient = new LlmClient(retryCfg);
    const origChat = retryingClient.chat.bind(retryingClient);
    retryingClient.chat = (args) => origChat({ ...args, retryDelaysMs: [10] }); // force retry enabled

    const matReg = createMaterialRegistry({ paths: ctx.app.paths });
    const docSub = createDocSubbrain({
      paths: ctx.app.paths,
      getConfig: () => retryCfg,
      client: retryingClient,
      usage: ctx.app.usageLedger,
      materialRegistry: matReg,
    });
    const docCands = matReg.resolveCandidatesForTurn({
      roleKey: shareCardRoleKey(ctx.app.paths, retryCfg),
      sessionKey: ctx.key,
      ownerId: ctx.id,
      messageId: 'h-doc',
      text: '读 exp_doc.txt',
      kinds: ['doc'],
    });
    let docModelAttempts = 0;
    globalThis.fetch = async () => {
      docModelAttempts += 1;
      retryCfg.subbrains.allowModelDocBody = false;
      return new Response('503', { status: 503 });
    };
    const docRes = await docSub.runDocTask({
      job: { num: 90, ownerId: ctx.id, roleKey: shareCardRoleKey(ctx.app.paths, retryCfg), sessionKey: ctx.key, question: '读 exp_doc.txt', materialRefs: [docCands.candidates[0].ref], execTimeoutMs: 10000 },
      signal: new AbortController().signal,
    });
    assert.equal(docRes.ok, true, 'docSubbrain falls back cleanly to local summary when allowModelDocBody revoked mid-retry');
    assert.equal(docModelAttempts, 1, 'docSubbrain MUST NOT send 2nd HTTP retry after allowModelDocBody revoked');
    assert.ok(docRes.answer.includes(DOC_S1_ALPHA), 'local deterministic doc summary preserved');

    fs.writeFileSync(path.join(ctx.app.paths.filesDir, 'h_tbl.xlsx'), sampleTableBuf);
    const tblSub = createTableSubbrain({
      paths: ctx.app.paths,
      getConfig: () => retryCfg,
      client: retryingClient,
      usage: ctx.app.usageLedger,
      materialRegistry: matReg,
    });
    const tblCands = matReg.resolveCandidatesForTurn({
      roleKey: shareCardRoleKey(ctx.app.paths, retryCfg),
      sessionKey: ctx.key,
      ownerId: ctx.id,
      messageId: 'h-tbl',
      text: '统计 h_tbl.xlsx',
      kinds: ['table'],
    });
    let tblModelAttempts = 0;
    globalThis.fetch = async () => {
      tblModelAttempts += 1;
      retryCfg.subbrains.allowModelTableBody = false;
      return new Response('503', { status: 503 });
    };
    const tblRes = await tblSub.runTableTask({
      job: { num: 91, ownerId: ctx.id, roleKey: shareCardRoleKey(ctx.app.paths, retryCfg), sessionKey: ctx.key, question: '统计 h_tbl.xlsx', materialRefs: [tblCands.candidates[0].ref], execTimeoutMs: 10000 },
      signal: new AbortController().signal,
    });
    assert.equal(tblRes.ok, true, 'tableSubbrain falls back cleanly to deterministic report when allowModelTableBody revoked mid-retry');
    assert.equal(tblModelAttempts, 1, 'tableSubbrain MUST NOT send 2nd HTTP retry after allowModelTableBody revoked');
    assert.ok(tblRes.answer.includes('合计 6'), 'deterministic table summary preserved');

    // D) Horizontal check: orchestrator synthesis & mixed-source composite text substep under real LlmClient.chat retry!
    const orchCfg = {
      characterId: 'vela',
      ownerQQ: ctx.id,
      qq: { enabled: true },
      snowluma: { enabled: true },
      model: { baseUrl: 'https://mock.invalid/v1', apiKey: 'fixture', model: 'dsv4.1' },
      subbrains: {
        enabled: true, doc: true, table: true, orchestrator: true,
        allowModelDocBody: true, allowModelTableBody: true, allowModelOrchestratorSynthesis: true,
      },
    };
    const orchClient = new LlmClient(orchCfg);
    const orchOrigChat = orchClient.chat.bind(orchClient);
    orchClient.chat = (args) => orchOrigChat({ ...args, retryDelaysMs: [10] });
    const orchSent = [];
    let orchSeq = 200;
    const synthAttempts = [];
    const orch = createPlanOrchestrator({
      getConfig: () => orchCfg,
      isStopped: () => false,
      roleKeyOf: () => 'role:vela',
      send: async (_uid, segs) => { orchSent.push(segs[0]?.data?.text || ''); return { message_id: orchSent.length }; },
      client: orchClient,
      usage: ctx.app.usageLedger,
      nextSerial: () => ++orchSeq,
      runSubtask: async ({ step }) => {
        if (step.kind === 'doc') return { ok: true, sourceKinds: ['doc'], answer: `DOC_BODY ${DOC_S1_ALPHA}` };
        if (step.kind === 'table') return { ok: true, sourceKinds: ['table'], answer: `TBL_BODY ${TABLE_S3_SENTINEL}` };
        return { ok: false, error: 'unexpected' };
      },
    });
    globalThis.fetch = async (_url, opts) => {
      synthAttempts.push({
        hasDoc: opts.body.includes(DOC_S1_ALPHA),
        hasTbl: opts.body.includes(TABLE_S3_SENTINEL),
      });
      if (synthAttempts.length === 1) {
        // Revoke doc body permission mid-retry while keeping table allowed!
        orchCfg.subbrains.allowModelDocBody = false;
        return new Response('503', { status: 503 });
      }
      return Response.json({
        model: 'dsv4.1',
        choices: [{ message: { role: 'assistant', content: '混合安全汇总完成' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 90, completion_tokens: 15 },
      });
    };
    await orch.startPlan(
      { goal: '混合对照', steps: [{ stepId: 'd', kind: 'doc' }, { stepId: 't', kind: 'table' }] },
      { ownerId: ctx.id, roleKey: 'role:vela', sessionKey: ctx.key, messageId: 'h-orch-1', question: '对照', allowedKinds: ['doc', 'table'], candidateRefs: [], canUseText: false },
    );
    await waitFor(() => orchSent.some((s) => s.includes('副脑结果 #201（综合任务）')), 'orch mixed retry done');
    assert.equal(synthAttempts.length, 2, 'orchestrator synthesis retried once with rebuilt projection');
    assert.equal(synthAttempts[0].hasDoc, true);
    assert.equal(synthAttempts[0].hasTbl, true);
    assert.equal(synthAttempts[1].hasDoc, false, 'orchestrator synthesis attempt 2 MUST strip revoked doc body');
    assert.equal(synthAttempts[1].hasTbl, true, 'permitted table projection preserved on attempt 2');
    assert.ok(orchSent.at(-1).includes('未授权入模来源已由本地确定性汇总合并'), 'mixed fallback note applied dynamically');
  } finally { cleanupApp(ctx); }
});

// =========================================================================
// RC3-S2-1: Command idempotency (concurrent/sequential, missing receipt, partial,
//           follow-up, cancel, composite plan, new message_id, Phase 4 coexistence)
// =========================================================================
await run('RC3-S2-1: inbound command idempotency across concurrent/sequential/partial/missing-receipt/cancel/followup/plan & Phase 4 handoff', async () => {
  const ctx = makeApp('s2-1');
  try {
    const sent = [];
    const uploaded = [];
    let uploadMode = 'ok';
    let sendDelayMs = 25;
    ctx.app.onebot.call = async (action, params) => {
      if (sendDelayMs > 0) await sleep(sendDelayMs);
      if (action === 'send_private_msg') {
        const text = Array.isArray(params.message) ? params.message.map((s) => s.data?.text || '').join('') : String(params.message || '');
        sent.push(text);
        return { message_id: sent.length };
      }
      if (action === 'upload_private_file') {
        uploaded.push({ name: params.name });
        if (uploadMode === 'missing_receipt') return {}; // no file_id!
        if (uploadMode === 'throw') throw new Error('simulated upload transport failure');
        return { file_id: `fid_s2_${uploaded.length}` };
      }
      throw new Error(`unexpected onebot action: ${action}`);
    };
    ctx.app.llmClient.chat = async () => ({
      model: 'mock',
      message: { role: 'assistant', content: 'PHASE4_TEXT_HELPER_REPLY_901' },
      usage: {},
    });

    // 1) Create table #1 with exported file
    fs.writeFileSync(path.join(ctx.app.paths.filesDir, 's2_tbl.xlsx'), sampleTableBuf);
    const tblOffer = ctx.app.subbrains.offer({ key: ctx.key, userId: ctx.id, messageId: 's2-t1', plain: '统计 s2_tbl.xlsx 并导出表格' });
    await tblOffer.start({ kind: 'table', targetRefs: tblOffer.candidateRefs });
    await waitFor(() => uploaded.length === 1 && ctx.app.subbrains.status().activeCount === 0, 'table #1 done');

    // 1a) CONCURRENT duplicate 副脑结果 #1 -> at most once!
    const textBeforeConc = sent.filter((s) => s.includes('副脑结果 #1（表格）')).length;
    const concTextFrame = makeFrame(ctx.id, 'dup-text-conc', [{ type: 'text', data: { text: '副脑结果 #1' } }]);
    await Promise.all([ctx.app.qqWs._handleFrame(concTextFrame), ctx.app.qqWs._handleFrame(concTextFrame)]);
    assert.equal(sent.filter((s) => s.includes('副脑结果 #1（表格）')).length - textBeforeConc, 1, 'concurrent duplicate text retrieval sent once');

    // 1b) SEQUENTIAL duplicate 副脑结果 #1 -> zero extra
    await ctx.app.qqWs._handleFrame(concTextFrame);
    assert.equal(sent.filter((s) => s.includes('副脑结果 #1（表格）')).length - textBeforeConc, 1, 'sequential duplicate text retrieval sent zero extra');

    // 1c) Active NEW message_id 副脑结果 #1 -> STILL WORKS!
    await ctx.app.qqWs._handleFrame(makeFrame(ctx.id, 'new-text-id', [{ type: 'text', data: { text: '副脑结果 #1' } }]));
    assert.equal(sent.filter((s) => s.includes('副脑结果 #1（表格）')).length - textBeforeConc, 2, 'distinct message_id active re-retrieval works');

    // 2a) CONCURRENT duplicate 副脑文件 #1 -> at most once upload!
    const upBeforeConc = uploaded.length;
    const concFileFrame = makeFrame(ctx.id, 'dup-file-conc', [{ type: 'text', data: { text: '副脑文件 #1' } }]);
    await Promise.all([ctx.app.qqWs._handleFrame(concFileFrame), ctx.app.qqWs._handleFrame(concFileFrame)]);
    assert.equal(uploaded.length - upBeforeConc, 1, 'concurrent duplicate file retrieval uploaded once');

    // 2b) Upload missing file_id receipt + replay SAME message_id -> MUST NOT re-upload!
    uploadMode = 'missing_receipt';
    const upBeforeMiss = uploaded.length;
    const missFrame = makeFrame(ctx.id, 'dup-file-miss', [{ type: 'text', data: { text: '副脑文件 #1' } }]);
    await ctx.app.qqWs._handleFrame(missFrame);
    await ctx.app.qqWs._handleFrame(missFrame);
    assert.equal(uploaded.length - upBeforeMiss, 1, 'missing-receipt duplicate frame MUST NOT re-upload');
    assert.equal(ctx.app.subbrains.status().results.find((r) => r.num === 1).fileConfirmed, false, 'missing receipt keeps fileConfirmed=false');

    // 2c) Partial success (副脑结果 #1 sends text OK, file upload throws) + replay SAME message_id -> zero extra text & zero extra upload!
    uploadMode = 'throw';
    const textBeforePartial = sent.filter((s) => s.includes('副脑结果 #1（表格）')).length;
    const upBeforePartial = uploaded.length;
    const partialFrame = makeFrame(ctx.id, 'dup-partial', [{ type: 'text', data: { text: '副脑结果 #1' } }]);
    await ctx.app.qqWs._handleFrame(partialFrame);
    await ctx.app.qqWs._handleFrame(partialFrame);
    assert.equal(sent.filter((s) => s.includes('副脑结果 #1（表格）')).length - textBeforePartial, 1, 'partial success replay sends zero extra text');
    assert.equal(uploaded.length - upBeforePartial, 1, 'partial success replay triggers zero extra upload');

    // Recover cleanly with NEW message_id once transport recovers
    uploadMode = 'ok';
    await ctx.app.qqWs._handleFrame(makeFrame(ctx.id, 'recover-file-new-id', [{ type: 'text', data: { text: '副脑文件 #1' } }]));
    assert.equal(ctx.app.subbrains.status().results.find((r) => r.num === 1).fileConfirmed, true);

    // 3) Duplicate 副脑追问 #1 -> only ONE follow-up task created!
    const followFrame = makeFrame(ctx.id, 'dup-followup', [{ type: 'text', data: { text: '副脑追问 #1 再核对一下耗时' } }]);
    const resBeforeFollow = ctx.app.subbrains.status().resultCount;
    await Promise.all([ctx.app.qqWs._handleFrame(followFrame), ctx.app.qqWs._handleFrame(followFrame)]);
    await waitFor(() => ctx.app.subbrains.status().activeCount === 0 && ctx.app.subbrains.status().resultCount > resBeforeFollow, 'followup done');
    assert.equal(ctx.app.subbrains.status().resultCount - resBeforeFollow, 1, 'duplicate 副脑追问 starts only 1 task');

    // 4) Duplicate 取消副脑 #N -> only ONE cancel notice!
    let releaseDoc;
    const slowDocCtx = makeApp('s2-cancel', {
      subbrainAdapters: {
        docParseFn: () => new Promise((resolve, reject) => {
          releaseDoc = () => reject(Object.assign(new Error('doc_aborted'), { code: 'doc_aborted' }));
        }),
      },
    });
    try {
      const cSent = [];
      slowDocCtx.app.onebot.call = async (action, params) => {
        if (action === 'send_private_msg') {
          await sleep(20);
          const text = Array.isArray(params.message) ? params.message.map((s) => s.data?.text || '').join('') : String(params.message || '');
          cSent.push(text);
          return { message_id: cSent.length };
        }
        return {};
      };
      fs.writeFileSync(path.join(slowDocCtx.app.paths.filesDir, 'slow.txt'), '第1章 测试\n内容', 'utf8');
      const so = slowDocCtx.app.subbrains.offer({ key: slowDocCtx.key, userId: slowDocCtx.id, messageId: 'sc0', plain: '帮我读 slow.txt' });
      await so.start({ kind: 'doc', targetRefs: so.candidateRefs });
      const cancelFrame = makeFrame(slowDocCtx.id, 'dup-cancel', [{ type: 'text', data: { text: '取消副脑 #1' } }]);
      await Promise.all([slowDocCtx.app.qqWs._handleFrame(cancelFrame), slowDocCtx.app.qqWs._handleFrame(cancelFrame)]);
      if (releaseDoc) releaseDoc();
      assert.equal(cSent.filter((s) => s.includes('取消')).length, 1, 'duplicate 取消副脑 sends only 1 cancel notice');
    } finally { cleanupApp(slowDocCtx); }

    // 5) Composite plan retrieval duplicate 副脑结果 #P -> sent once!
    fs.writeFileSync(path.join(ctx.app.paths.filesDir, 's2_doc.txt'), makeDocText(), 'utf8');
    const planOffer = ctx.app.subbrains.offer({ key: ctx.key, userId: ctx.id, messageId: 's2-plan', plain: '对照 s2_doc.txt 和 s2_tbl.xlsx 制定计划' });
    const pr = await planOffer.startPlan({
      goal: '对照文档与表格',
      steps: [
        { stepId: 'd', kind: 'doc', targetRefs: planOffer.candidateRefs.filter((r) => planOffer.candidateSummary.find((c) => c.ref === r && c.kind === 'doc')) },
        { stepId: 't', kind: 'table', targetRefs: planOffer.candidateRefs.filter((r) => planOffer.candidateSummary.find((c) => c.ref === r && c.kind === 'table')) },
      ],
    });
    assert.equal(pr.accepted, true);
    const planNum = pr.taskNum;
    await waitFor(() => sent.some((s) => s.includes(`副脑结果 #${planNum}（综合任务）`)), 'plan done');
    const planCountBefore = sent.filter((s) => s.includes(`副脑结果 #${planNum}（综合任务）`)).length;
    const dupPlanFrame = makeFrame(ctx.id, 'dup-plan-get', [{ type: 'text', data: { text: `副脑结果 #${planNum}` } }]);
    await Promise.all([ctx.app.qqWs._handleFrame(dupPlanFrame), ctx.app.qqWs._handleFrame(dupPlanFrame)]);
    assert.equal(sent.filter((s) => s.includes(`副脑结果 #${planNum}（综合任务）`)).length - planCountBefore, 1, 'duplicate composite plan retrieval sent once');

    // 6) Phase 4 textHelper command MUST NOT be swallowed (with #N and without #N)!
    sendDelayMs = 5;
    await ctx.app.qqWs._handleFrame(makeFrame(ctx.id, 'p4-start', [{ type: 'text', data: { text: '副脑 帮我列三点计划' } }]));
    await waitFor(() => sent.some((s) => s.includes('PHASE4_TEXT_HELPER_REPLY_901')), 'phase 4 textHelper completed');
    const p4Msg = sent.find((s) => s.includes('PHASE4_TEXT_HELPER_REPLY_901'));
    const p4Num = Number(/副脑结果 #(\d+)/.exec(p4Msg)?.[1] || 0);
    assert.ok(p4Num > planNum, `Phase 4 textHelper task #${p4Num} shares serial after plan #${planNum}`);
    const p4Before = sent.filter((s) => s.includes('PHASE4_TEXT_HELPER_REPLY_901')).length;
    // Explicit #N handed to Phase 4 + deduplicated by Phase 4
    const p4GetFrame = makeFrame(ctx.id, 'p4-get-num', [{ type: 'text', data: { text: `副脑结果 #${p4Num}` } }]);
    await ctx.app.qqWs._handleFrame(p4GetFrame);
    await ctx.app.qqWs._handleFrame(p4GetFrame);
    assert.equal(sent.filter((s) => s.includes('PHASE4_TEXT_HELPER_REPLY_901')).length - p4Before, 1, 'Phase 4 explicit #N retrieved once and not swallowed');
    // Unnumbered 「副脑结果」 resolves to strictly newer Phase 4 result!
    await ctx.app.qqWs._handleFrame(makeFrame(ctx.id, 'p4-get-latest', [{ type: 'text', data: { text: '副脑结果' } }]));
    assert.equal(sent.filter((s) => s.includes('PHASE4_TEXT_HELPER_REPLY_901')).length - p4Before, 2, 'unnumbered 副脑结果 hands off to newer Phase 4 result');
  } finally { cleanupApp(ctx); }
});

// =========================================================================
// RC3-S3-1: Sub-switch disable isolation + governance-queued final send +
//           confirmation marker preservation + model-body-off compliant delivery
// =========================================================================
await run('RC3-S3-1: sub-switch isolation across doc/table/plan/followup & post-governance-queue final send without breaking local delivery', async () => {
  const ctx = makeApp('s3-1');
  try {
    const sent = [];
    const uploaded = [];
    ctx.app.onebot.call = async (action, params) => {
      if (action === 'send_private_msg') {
        const text = Array.isArray(params.message) ? params.message.map((s) => s.data?.text || '').join('') : String(params.message || '');
        sent.push(text);
        return { message_id: sent.length };
      }
      if (action === 'upload_private_file') {
        uploaded.push({ name: params.name });
        return { file_id: `fid_s3_${uploaded.length}` };
      }
      throw new Error(`unexpected onebot action: ${action}`);
    };

    fs.writeFileSync(path.join(ctx.app.paths.filesDir, 's3_doc.txt'), makeDocText(), 'utf8');
    fs.writeFileSync(path.join(ctx.app.paths.filesDir, 's3_tbl.xlsx'), sampleTableBuf);

    // 1) Model-body OFF (allowModelDocBody=false, allowModelTableBody=false) MUST STILL allow compliant local delivery & retrieval!
    assert.equal(ctx.cfg.subbrains.allowModelDocBody, false);
    assert.equal(ctx.cfg.subbrains.allowModelTableBody, false);
    const docOffer = ctx.app.subbrains.offer({ key: ctx.key, userId: ctx.id, messageId: 's3-d1', plain: '读 s3_doc.txt' });
    await docOffer.start({ kind: 'doc', targetRefs: docOffer.candidateRefs });
    await waitFor(() => sent.some((s) => s.includes('副脑结果 #1（文档）')), 'doc #1 delivered with allowModelDocBody=false');

    const tblOffer = ctx.app.subbrains.offer({ key: ctx.key, userId: ctx.id, messageId: 's3-t1', plain: '统计 s3_tbl.xlsx 并导出表格' });
    await tblOffer.start({ kind: 'table', targetRefs: tblOffer.candidateRefs });
    await waitFor(() => uploaded.length === 1 && sent.some((s) => s.includes('副脑结果 #2（表格）')), 'table #2 delivered with allowModelTableBody=false');

    // Manual retrieval STILL works while allowModel*Body=false and doc/table=true
    const docBodyBefore = sent.filter((s) => s.includes(DOC_S1_ALPHA)).length;
    await ctx.app.qqWs._handleFrame(makeFrame(ctx.id, 's3-ok-doc', [{ type: 'text', data: { text: '副脑结果 #1' } }]));
    assert.equal(sent.filter((s) => s.includes(DOC_S1_ALPHA)).length - docBodyBefore, 1, 'compliant local doc retrieval succeeds with allowModelDocBody=false');
    const upOkBefore = uploaded.length;
    await ctx.app.qqWs._handleFrame(makeFrame(ctx.id, 's3-ok-tbl', [{ type: 'text', data: { text: '副脑文件 #2' } }]));
    assert.equal(uploaded.length - upOkBefore, 1, 'compliant local file retrieval succeeds with allowModelTableBody=false');

    // 2) Create composite plan #3 combining doc + table
    const planOffer = ctx.app.subbrains.offer({ key: ctx.key, userId: ctx.id, messageId: 's3-p1', plain: '对照 s3_doc.txt 和 s3_tbl.xlsx 综合整理' });
    const planRes = await planOffer.startPlan({
      goal: '综合对照',
      steps: [
        { stepId: 'd', kind: 'doc', targetRefs: planOffer.candidateRefs.filter((r) => planOffer.candidateSummary.find((c) => c.ref === r && c.kind === 'doc')) },
        { stepId: 't', kind: 'table', targetRefs: planOffer.candidateRefs.filter((r) => planOffer.candidateSummary.find((c) => c.ref === r && c.kind === 'table')) },
      ],
    });
    assert.equal(planRes.accepted, true);
    const planNum = planRes.taskNum;
    await waitFor(() => sent.some((s) => s.includes(`副脑结果 #${planNum}（综合任务）`)), 'plan #3 done');

    // 3) Disable doc=false (master enabled=true, table=true, orchestrator=true)
    ctx.cfg.subbrains.doc = false;
    const docSentBeforeOff = sent.filter((s) => s.includes(DOC_S1_ALPHA)).length;
    const res1Before = { ...ctx.app.subbrains.status().results.find((r) => r.num === 1) };
    await ctx.app.qqWs._handleFrame(makeFrame(ctx.id, 's3-doc-off-get', [{ type: 'text', data: { text: '副脑结果 #1' } }]));
    assert.equal(sent.filter((s) => s.includes(DOC_S1_ALPHA)).length, docSentBeforeOff, 'disabled doc MUST deliver 0 body');
    assert.ok(sent.at(-1).includes('已停用') && !sent.at(-1).includes(DOC_S1_ALPHA), 'disabled doc returns body-less notice');
    const res1After = ctx.app.subbrains.status().results.find((r) => r.num === 1);
    assert.equal(res1After.confirmed, res1Before.confirmed, 'disabled retrieval MUST NOT corrupt confirmed flag');
    assert.equal(res1After.textConfirmed, res1Before.textConfirmed);

    // Disabled doc blocks 副脑追问 #1
    const jobsBeforeFollow = ctx.app.subbrains.status().resultCount;
    await ctx.app.qqWs._handleFrame(makeFrame(ctx.id, 's3-doc-off-follow', [{ type: 'text', data: { text: '副脑追问 #1 第二章讲了什么' } }]));
    await sleep(50);
    assert.equal(ctx.app.subbrains.status().activeCount, 0);
    assert.equal(ctx.app.subbrains.status().resultCount, jobsBeforeFollow, 'disabled doc blocks 副脑追问');

    // Disabled doc ALSO blocks composite plan #3 (which depends on doc!) for BOTH retrieval AND follow-up!
    const planBodyBeforeOff = sent.filter((s) => s.includes(DOC_S1_ALPHA) || s.includes('综合任务汇总')).length;
    await ctx.app.qqWs._handleFrame(makeFrame(ctx.id, 's3-plan-doc-off-get', [{ type: 'text', data: { text: `副脑结果 #${planNum}` } }]));
    await ctx.app.qqWs._handleFrame(makeFrame(ctx.id, 's3-plan-doc-off-follow', [{ type: 'text', data: { text: `副脑追问 #${planNum} 再总结一遍` } }]));
    assert.equal(sent.filter((s) => s.includes(DOC_S1_ALPHA) || s.includes('综合任务汇总')).length, planBodyBeforeOff, 'disabled contributing source doc blocks composite plan retrieval & follow-up');

    // Re-enable doc=true, disable orchestrator=false -> blocks plan #3 too
    ctx.cfg.subbrains.doc = true;
    ctx.cfg.subbrains.orchestrator = false;
    await ctx.app.qqWs._handleFrame(makeFrame(ctx.id, 's3-plan-orch-off', [{ type: 'text', data: { text: `副脑结果 #${planNum}` } }]));
    assert.equal(sent.filter((s) => s.includes(DOC_S1_ALPHA) || s.includes('综合任务汇总')).length, planBodyBeforeOff, 'disabled orchestrator blocks composite plan retrieval');
    ctx.cfg.subbrains.orchestrator = true;

    // 4) Disable table=false (master enabled=true) -> blocks BOTH 副脑文件 #2 AND 副脑结果 #2, preserving flags!
    ctx.cfg.subbrains.table = false;
    const upBeforeTblOff = uploaded.length;
    const tblBodyBeforeOff = sent.filter((s) => s.includes(TABLE_S3_SENTINEL)).length;
    const res2Before = { ...ctx.app.subbrains.status().results.find((r) => r.num === 2) };
    await ctx.app.qqWs._handleFrame(makeFrame(ctx.id, 's3-tbl-off-file', [{ type: 'text', data: { text: '副脑文件 #2' } }]));
    await ctx.app.qqWs._handleFrame(makeFrame(ctx.id, 's3-tbl-off-text', [{ type: 'text', data: { text: '副脑结果 #2' } }]));
    assert.equal(uploaded.length, upBeforeTblOff, 'disabled table triggers 0 uploads');
    assert.equal(sent.filter((s) => s.includes(TABLE_S3_SENTINEL)).length, tblBodyBeforeOff, 'disabled table delivers 0 body');
    const res2After = ctx.app.subbrains.status().results.find((r) => r.num === 2);
    assert.equal(res2After.confirmed, res2Before.confirmed, 'disabled table MUST NOT corrupt confirmed flag');
    assert.equal(res2After.fileConfirmed, res2Before.fileConfirmed);

    // 5) Post-governance-queue revocation: mutate switch/emergency-stop/file INSIDE governor.runSend right before fn()!
    ctx.cfg.subbrains.table = true;
    ctx.cfg.subbrains.doc = true;
    const origRunSend = ctx.app.governor.runSend.bind(ctx.app.governor);
    let govHook = null;
    ctx.app.governor.runSend = async (gCtx, meta, fn) => {
      if (typeof govHook === 'function') {
        const hook = govHook;
        govHook = null;
        await hook(meta);
      }
      return origRunSend(gCtx, meta, fn);
    };

    // 5a) Governance-queued file upload revoked by table=false before fn() fires
    const upBeforeGovTbl = uploaded.length;
    govHook = (meta) => { if (meta.kind === 'file') ctx.cfg.subbrains.table = false; };
    await ctx.app.qqWs._handleFrame(makeFrame(ctx.id, 's3-gov-file', [{ type: 'text', data: { text: '副脑文件 #2' } }]));
    assert.equal(uploaded.length, upBeforeGovTbl, 'table disabled during governance queue MUST prevent upload_private_file');
    ctx.cfg.subbrains.table = true;

    // 5b) Governance-queued text retrieval revoked by doc=false before fn() fires
    const docBeforeGov = sent.filter((s) => s.includes(DOC_S1_ALPHA)).length;
    govHook = () => { ctx.cfg.subbrains.doc = false; };
    await ctx.app.qqWs._handleFrame(makeFrame(ctx.id, 's3-gov-doc', [{ type: 'text', data: { text: '副脑结果 #1' } }]));
    assert.equal(sent.filter((s) => s.includes(DOC_S1_ALPHA)).length, docBeforeGov, 'doc disabled during governance queue MUST prevent text send');
    ctx.cfg.subbrains.doc = true;

    // 5c) Governance-queued auto-delivery (deliverFinal) revoked by doc=false before fn() fires
    const autoOffer = ctx.app.subbrains.offer({ key: ctx.key, userId: ctx.id, messageId: 's3-auto-gov', plain: '帮我读 s3_doc.txt' });
    const autoStart = await autoOffer.start({ kind: 'doc', targetRefs: autoOffer.candidateRefs });
    assert.equal(autoStart.accepted, true);
    const autoBodyBefore = sent.filter((s) => s.includes(`副脑结果 #${autoStart.taskNum}（文档）`)).length;
    govHook = () => { ctx.cfg.subbrains.doc = false; };
    await waitFor(() => ctx.app.subbrains.status().activeCount === 0, 'auto doc task finished/blocked');
    assert.equal(sent.filter((s) => s.includes(`副脑结果 #${autoStart.taskNum}（文档）`)).length, autoBodyBefore, 'auto-delivery revoked in governance queue MUST send 0 body');
    ctx.cfg.subbrains.doc = true;

    // 5d) Artifact deleted on disk while queued in governance -> 0 upload_private_file!
    const tablesDir = path.join(ctx.app.paths.mediaDir, 'subbrain-tables');
    const tableFiles = fs.readdirSync(tablesDir);
    assert.ok(tableFiles.length >= 1);
    const upBeforeGovDel = uploaded.length;
    govHook = (meta) => {
      if (meta.kind === 'file') {
        for (const f of fs.readdirSync(tablesDir)) fs.unlinkSync(path.join(tablesDir, f));
      }
    };
    await ctx.app.qqWs._handleFrame(makeFrame(ctx.id, 's3-gov-del', [{ type: 'text', data: { text: '副脑文件 #2' } }]));
    assert.equal(uploaded.length, upBeforeGovDel, 'deleted artifact during governance queue MUST trigger 0 uploads');
    assert.equal(ctx.app.subbrains.status().results.find((r) => r.num === 2).fileConfirmed, false);

    // 5e) Emergency stop triggered while queued in governance -> 0 sends!
    const docBeforeStop = sent.filter((s) => s.includes(DOC_S1_ALPHA)).length;
    govHook = () => { ctx.app.eventBus.stop('rc3_emergency'); };
    await ctx.app.qqWs._handleFrame(makeFrame(ctx.id, 's3-gov-stop', [{ type: 'text', data: { text: '副脑结果 #1' } }]));
    assert.equal(sent.filter((s) => s.includes(DOC_S1_ALPHA)).length, docBeforeStop, 'emergency stop during governance queue MUST send 0 body');
  } finally {
    globalThis.fetch = ORIGINAL_FETCH;
    cleanupApp(ctx);
  }
});

console.log(`SUBBRAIN_RC3_HARDENING_${failed === 0 ? 'OK' : 'FAIL'} passed=${passed} failed=${failed}`);
process.exitCode = failed === 0 ? 0 : 1;
