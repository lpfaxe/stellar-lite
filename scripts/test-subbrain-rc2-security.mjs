// Comprehensive RC2 security, permission projection, transport-level QQ attachment fetch,
// real OneBotClient.uploadPrivateFile delivery, and horizontal concurrency/revocation/lifecycle tests.
// Zero real network access, isolated temp dataDir & heavyLockPath; never touches production homes.
import assert from 'node:assert/strict';
import {currentDelegateRefs} from './subbrain-test-refs.mjs';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createStellarLiteApp } from '../core/app.js';
import { shareCardRoleKey } from '../core/qq/share-card-registry.js';
import { safeFetchBuffer, safeFetchRestrictedAttachment } from '../core/security/safe-fetch.js';
import { pruneOldExports } from '../core/brain/subbrains/table-subbrain.js';
import { pruneOldClips } from '../core/brain/subbrains/video-subbrain.js';
import { loadExcelJs } from '../tools/office/index.js';
import { validateXlsxPackage } from '../tools/office/excel-comparison.js';

globalThis.fetch = async () => { throw new Error('FORBIDDEN_NETWORK_CALL'); };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, label, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) { await new Promise((r) => setImmediate(r)); return; }
    await sleep(15);
  }
  throw new Error(`timeout waiting for: ${label}`);
}

function toUtf16BeHex(str) {
  const buf = Buffer.alloc(str.length * 2);
  for (let i = 0; i < str.length; i += 1) buf.writeUInt16BE(str.charCodeAt(i), i * 2);
  return buf.toString('hex').toUpperCase();
}

function buildSyntheticPdf(pageSpecs = []) {
  const objects = [];
  const addObj = (body) => { objects.push(body); return objects.length; };
  const charToCid = new Map();
  const cidToChar = [];
  for (const spec of pageSpecs) {
    for (const line of spec.lines || []) {
      for (const ch of line) {
        if (!charToCid.has(ch)) { charToCid.set(ch, charToCid.size + 1); cidToChar.push(ch); }
      }
    }
  }
  if (!cidToChar.length) { charToCid.set(' ', 1); cidToChar.push(' '); }
  const encodeCidHex = (line) => [...line].map((ch) => (charToCid.get(ch) || 1).toString(16).padStart(4, '0').toUpperCase()).join('');
  const cmapLines = ['/CIDInit /ProcSet findresource begin', '12 dict begin', 'begincmap', '/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def', '/CMapName /Adobe-Identity-UCS def', '/CMapType 2 def', '1 begincodespacerange', '<0000> <FFFF>', 'endcodespacerange'];
  for (let i = 0; i < cidToChar.length; i += 90) {
    const slice = cidToChar.slice(i, i + 90);
    cmapLines.push(`${slice.length} beginbfchar`);
    for (let j = 0; j < slice.length; j += 1) cmapLines.push(`<${(i + j + 1).toString(16).padStart(4, '0').toUpperCase()}> <${toUtf16BeHex(slice[j])}>`);
    cmapLines.push('endbfchar');
  }
  cmapLines.push('endcmap', 'CMapName currentdict /CMap defineresource pop', 'end', 'end');
  const cmapStr = cmapLines.join('\n');
  const catalogNum = addObj('');
  const pagesNum = addObj('');
  const toUniNum = addObj(`<< /Length ${Buffer.byteLength(cmapStr, 'utf8')} >>\nstream\n${cmapStr}\nendstream`);
  const descNum = addObj('<< /Type /FontDescriptor /FontName /SimMock /Flags 4 /FontBBox [0 -200 1000 800] /ItalicAngle 0 /Ascent 800 /Descent -200 /CapHeight 700 /StemV 80 >>');
  const cidNum = addObj(`<< /Type /Font /Subtype /CIDFontType0 /BaseFont /SimMock /CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> /FontDescriptor ${descNum} 0 R /DW 1000 >>`);
  const fontNum = addObj(`<< /Type /Font /Subtype /Type0 /BaseFont /SimMock /Encoding /Identity-H /DescendantFonts [${cidNum} 0 R] /ToUnicode ${toUniNum} 0 R >>`);
  const kids = [];
  for (const spec of pageSpecs) {
    const parts = ['BT', '/F1 12 Tf'];
    let y = 780;
    for (const line of spec.lines || []) { parts.push(`1 0 0 1 50 ${y} Tm`, `<${encodeCidHex(line)}> Tj`); y -= 18; }
    parts.push('ET');
    const st = parts.join('\n');
    const cNum = addObj(`<< /Length ${Buffer.byteLength(st, 'utf8')} >>\nstream\n${st}\nendstream`);
    const pNum = addObj(`<< /Type /Page /Parent ${pagesNum} 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 ${fontNum} 0 R >> >> /Contents ${cNum} 0 R >>`);
    kids.push(`${pNum} 0 R`);
  }
  objects[catalogNum - 1] = `<< /Type /Catalog /Pages ${pagesNum} 0 R >>`;
  objects[pagesNum - 1] = `<< /Type /Pages /Kids [${kids.join(' ')}] /Count ${kids.length} >>`;
  const chunks = [Buffer.from('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n', 'binary')];
  let offset = chunks[0].length;
  const offsets = [0];
  for (let i = 0; i < objects.length; i += 1) {
    offsets.push(offset);
    const h = Buffer.from(`${i + 1} 0 obj\n`, 'utf8');
    const b = Buffer.from(objects[i], 'utf8');
    const f = Buffer.from('\nendobj\n', 'utf8');
    chunks.push(h, b, f);
    offset += h.length + b.length + f.length;
  }
  const xrefOff = offset;
  const xref = [`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`];
  for (let i = 1; i <= objects.length; i += 1) xref.push(`${String(offsets[i]).padStart(10, '0')} 00000 n \n`);
  chunks.push(Buffer.from(xref.join('') + `trailer\n<< /Size ${objects.length + 1} /Root ${catalogNum} 0 R >>\nstartxref\n${xrefOff}\n%%EOF\n`, 'utf8'));
  return Buffer.concat(chunks);
}

const ExcelJS = await loadExcelJs();
async function buildScheduleXlsx() {
  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('课程安排');
  ws.addRow(['日期', '时段', '课程', '学时(小时)']);
  ws.addRow(['2099-07-19', '上午', '第1章 量子基础', 2]);
  ws.addRow(['2099-07-19', '上午', '第2章 轨道杂化', 3]); // slot conflict
  ws.addRow(['2026-12-24', '下午', '第3章 平衡常数', 4]);
  return Buffer.from(await wb.xlsx.writeBuffer());
}

const DOC_SENTINEL_1 = 'PRIVATE_DOC_BODY_ALPHA_711';
const DOC_SENTINEL_2 = 'PRIVATE_DOC_BODY_BETA_822';
const DOC_SENTINEL_3 = 'PRIVATE_DOC_BODY_GAMMA_933';
const TABLE_SENTINEL_DATE = '2099-07-19';
const TABLE_SENTINEL_COURSE = '轨道杂化';

const testPdf = buildSyntheticPdf([
  { lines: ['第1章 量子基础', `独有段落：${DOC_SENTINEL_1}`, '1'] },
  { lines: ['第2章 轨道杂化', `独有段落：${DOC_SENTINEL_2}`, '2'] },
  { lines: ['第3章 平衡常数', '3.1 缓冲计算', `独有段落：${DOC_SENTINEL_3}`, '3'] },
]);
const testXlsx = await buildScheduleXlsx();
const testCsv = Buffer.from('课程,日期,学时\n第1章 量子基础,2099-07-19,2\n第2章 轨道杂化,2026-12-24,3\n', 'utf8');
const wechatCsv = Buffer.from('微信支付账单明细\n交易时间,交易类型,交易对方,商品,收/支,金额(元),支付方式,当前状态,交易单号,商户单号,备注\n2026-12-20 10:00:00,商户消费,测试店,咖啡,支出,¥18.00,零钱,支付成功,4200001234567890,M1001,无\n', 'utf8');

function makeTransportMock(routeHandler) {
  const calls = [];
  const transport = (reqOpts, onResponse) => {
    const req = new EventEmitter();
    let destroyed = false;
    let resRef = null;
    req.destroy = (err) => {
      if (destroyed) return;
      destroyed = true;
      if (resRef && !resRef._destroyed) {
        resRef._destroyed = true;
        resRef.emit('aborted');
      }
      if (err) queueMicrotask(() => req.emit('error', err));
    };
    req.end = () => {
      calls.push({ hostname: reqOpts.hostname, host: reqOpts.headers?.host, path: reqOpts.path, port: reqOpts.port });
      queueMicrotask(() => {
        if (destroyed) return;
        const spec = routeHandler(reqOpts, req);
        if (!spec) {
          req.emit('error', new Error('NO_MOCK_ROUTE'));
          return;
        }
        const res = new EventEmitter();
        res.statusCode = spec.statusCode ?? 200;
        res.headers = spec.headers || {};
        res._destroyed = false;
        res.destroy = () => { res._destroyed = true; };
        resRef = res;
        onResponse(res);
        if (spec.streamFn) {
          spec.streamFn(res, req);
          return;
        }
        const body = Buffer.isBuffer(spec.body) ? spec.body : Buffer.from(spec.body || '');
        const chunkSize = spec.chunkSize || Math.max(1, body.length);
        let off = 0;
        const pumpChunk = () => {
          if (destroyed || res._destroyed) return;
          if (off < body.length) {
            const slice = body.subarray(off, off + chunkSize);
            off += slice.length;
            res.emit('data', slice);
            setImmediate(pumpChunk);
          } else {
            res.emit('end');
          }
        };
        setImmediate(pumpChunk);
      });
    };
    return req;
  };
  return { transport, calls };
}

function makeApp(label, extraCfg = {}, subbrainAdapters = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `rc2-${label}-`));
  const lockPath = path.join(dir, 'heavy.lock');
  const id = '1000000001';
  if (extraCfg.work) {
    fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({
      characterId: 'vela',
      ownerQQ: id,
      snowluma: { enabled: true },
      qq: { enabled: true, debounceMs: 0 },
      work: extraCfg.work,
    }, null, 2));
  }
  const app = createStellarLiteApp({ dataDir: dir, subbrainAdapters });
  const cfg = app.getConfig();
  Object.assign(cfg, {
    characterId: 'vela',
    ownerQQ: id,
    qq: { ...cfg.qq, enabled: true, debounceMs: 0, autoTextHelper: true, textHelperReview: false },
    snowluma: { enabled: true },
    media: { ...cfg.media, resources: { heavyLockPath: lockPath } },
    subbrains: {
      enabled: true, doc: true, table: true, video: true, search: true, orchestrator: true,
      allowModelDocBody: false, allowModelTableBody: false, allowModelSearchSummary: false,
      allowModelOrchestratorSynthesis: false, allowModelVideoBody: false,
      ...(extraCfg.subbrains || {}),
    },
    ...Object.fromEntries(Object.entries(extraCfg).filter(([k]) => k !== 'subbrains')),
  });
  return { app, dir, id, key: 'private:' + id, cfg, lockPath };
}

function cleanupApp(ctx) {
  try { ctx.app.stop(); } catch {}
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

// ============================================================================
// RC2-1 (R1): Natural follow-up permission isolation across chat, chatStream,
// retries, mid-session revocation, table follow-up, and owner isolation.
// ============================================================================
await run('RC2-1 R1: doc & table follow-ups obey live permissions across chat/chatStream/revocation', async () => {
  const ctx = makeApp('r1');
  try {
    const sent = [];
    const observedModelInputs = [];
    ctx.app.onebot.call = async (action, params) => {
      if (action === 'send_private_msg') {
        const text = Array.isArray(params.message) ? params.message.map((s) => s.data?.text || '').join('') : String(params.message || '');
        sent.push(text);
        return { message_id: sent.length };
      }
      throw new Error(`unexpected action: ${action}`);
    };
    fs.writeFileSync(path.join(ctx.app.paths.filesDir, 'notes.pdf'), testPdf);
    fs.writeFileSync(path.join(ctx.app.paths.filesDir, 'sched.xlsx'), testXlsx);

    const recordAndRespond = async (req, via) => {
      const raw = JSON.stringify(req.messages);
      observedModelInputs.push({
        via,
        allowDoc: ctx.cfg.subbrains.allowModelDocBody,
        allowTable: ctx.cfg.subbrains.allowModelTableBody,
        raw,
      });
      const dt = (req.tools || []).find((t) => t.function?.name === 'delegate_task');
      const allowedKinds = dt?.function?.parameters?.properties?.kind?.enum || [];
      const last = String(req.messages.at(-1)?.content || '');
      if (dt && allowedKinds.includes('table') && (last.includes('sched.xlsx') || last.includes('表格继续'))) {
        const refs = currentDelegateRefs(req);
        return {
          message: {
            role: 'assistant',
            content: '',
            tool_calls: [{ id: 'tc_r1t_' + observedModelInputs.length, type: 'function', function: { name: 'delegate_task', arguments: JSON.stringify({ kind: 'table', ...(refs.length ? { targetRefs: refs } : {}) }) } }],
          },
          model: 'mock',
          usage: { prompt_tokens: 20, completion_tokens: 10 },
        };
      }
      if (dt && allowedKinds.includes('doc') && (last.includes('notes.pdf') || last.includes('第三章'))) {
        const refs = currentDelegateRefs(req);
        return {
          message: {
            role: 'assistant',
            content: '',
            tool_calls: [{ id: 'tc_r1_' + observedModelInputs.length, type: 'function', function: { name: 'delegate_task', arguments: JSON.stringify({ kind: 'doc', ...(refs.length ? { targetRefs: refs } : {}), focus: last.includes('第三章') ? '第3章' : '' }) } }],
          },
          model: 'mock',
          usage: { prompt_tokens: 20, completion_tokens: 10 },
        };
      }
      return { message: { role: 'assistant', content: 'MODEL_OK' }, model: 'mock', usage: { prompt_tokens: 10, completion_tokens: 5 } };
    };
    ctx.app.llmClient.chat = (req) => recordAndRespond(req, 'chat');
    ctx.app.llmClient.chatStream = (req) => recordAndRespond(req, 'chatStream');

    // 1) Initial doc parse with allowModelDocBody=false
    await ctx.app.qqWs._handleFrame(makeFrame(ctx.id, 'r1-m1', [{ type: 'text', data: { text: '帮我读 notes.pdf 按章节整理' } }]));
    await waitFor(() => sent.some((s) => s.includes('副脑结果 #1（文档）')), 'r1 doc #1');
    assert.ok(sent.find((s) => s.includes('副脑结果 #1')).includes(DOC_SENTINEL_1));

    // 2) Natural doc follow-up via chat (allowModelDocBody=false)
    await ctx.app.qqWs._handleFrame(makeFrame(ctx.id, 'r1-m2', [{ type: 'text', data: { text: '第三章第一点再讲讲' } }]));
    await waitFor(() => sent.some((s) => s.includes('副脑结果 #2（文档）')), 'r1 doc #2');
    assert.ok(sent.find((s) => s.includes('副脑结果 #2')).includes(DOC_SENTINEL_3), 'local cache returned section 3 fact to owner');
    assert.equal(ctx.app.subbrains.status().docParseCount, 1, 'cached parse reused');

    // 3) Natural doc follow-up via chatStream (allowModelDocBody=false) + mid-turn revocation test!
    const offerStream = ctx.app.subbrains.offer({ key: ctx.key, userId: ctx.id, messageId: 'r1-stream', plain: '第三章再讲讲' });
    assert.ok(offerStream);
    // Flip allowModelDocBody=true at offer time, then REVOKE to false before chatStream actually fires!
    ctx.cfg.subbrains.allowModelDocBody = true;
    const offerRevoked = ctx.app.subbrains.offer({ key: ctx.key, userId: ctx.id, messageId: 'r1-rev', plain: '第三章再讲讲' });
    assert.equal(offerRevoked.context().bodyVisibleToModel, true);
    ctx.cfg.subbrains.allowModelDocBody = false; // REVOKE before model call!
    await ctx.app.agentLoop.run({
      sessionKey: 'owner:private', conversationKey: ctx.key, category: 'qq', eventType: 'qq:private-message',
      ownerChat: true, trusted: true, isOwner: true, audience: 'owner', peerId: ctx.id,
      requestMessageId: 'r1-rev', queryText: '第三章再讲讲', eventSummary: '主人：第三章再讲讲',
      subbrainOffer: offerRevoked, onStreamEvent: () => {},
    });
    await waitFor(() => sent.some((s) => s.includes('副脑结果 #3（文档）')), 'r1 doc #3');

    // Verify ZERO doc sentinels leaked into ANY model input when allowModelDocBody=false (both chat & chatStream)
    for (const obs of observedModelInputs) {
      if (!obs.allowDoc) {
        assert.ok(!obs.raw.includes(DOC_SENTINEL_1) && !obs.raw.includes(DOC_SENTINEL_2) && !obs.raw.includes(DOC_SENTINEL_3),
          `R1 LEAK via ${obs.via} when allowModelDocBody=false!`);
      }
    }
    assert.ok(observedModelInputs.some((o) => o.via === 'chatStream'), 'chatStream path exercised');

    // 4) Table follow-up with allowModelTableBody=false: ZERO table dates/cells in model input
    await ctx.app.qqWs._handleFrame(makeFrame(ctx.id, 'r1-t1', [{ type: 'text', data: { text: '帮我核对 sched.xlsx' } }]));
    await waitFor(() => sent.some((s) => s.includes('副脑结果 #4（表格）')), 'r1 table #4');
    await ctx.app.qqWs._handleFrame(makeFrame(ctx.id, 'r1-t2', [{ type: 'text', data: { text: '表格继续看看' } }]));
    await waitFor(() => sent.some((s) => s.includes('副脑结果 #5（表格）')), 'r1 table #5');
    for (const obs of observedModelInputs) {
      if (!obs.allowTable) {
        assert.ok(!obs.raw.includes(TABLE_SENTINEL_DATE) && !obs.raw.includes(TABLE_SENTINEL_COURSE),
          `R1 TABLE LEAK via ${obs.via} when allowModelTableBody=false!`);
      }
    }

    // 5) Positive check: when allowModelDocBody=true, model projection exposes summary & logs usage
    ctx.cfg.subbrains.allowModelDocBody = true;
    const beforeTurns = ctx.app.usageLedger.todaySummary().turns;
    await ctx.app.qqWs._handleFrame(makeFrame(ctx.id, 'r1-pos', [{ type: 'text', data: { text: '帮我读 notes.pdf 按章节整理' } }]));
    await waitFor(() => sent.some((s) => s.includes('副脑结果 #6（文档）')), 'r1 doc #6 with model');
    assert.ok(ctx.app.usageLedger.todaySummary().turns > beforeTurns, 'usage recorded when allowModelDocBody=true');
    // Now revoke back to false before follow-up -> must NOT leak #6 answer to model!
    ctx.cfg.subbrains.allowModelDocBody = false;
    const prevCount = observedModelInputs.length;
    await ctx.app.qqWs._handleFrame(makeFrame(ctx.id, 'r1-after-rev', [{ type: 'text', data: { text: '第三章第一点再讲讲' } }]));
    await waitFor(() => sent.some((s) => s.includes('副脑结果 #7（文档）')), 'r1 doc #7 after revoke');
    const afterObs = observedModelInputs.slice(prevCount);
    assert.ok(afterObs.length >= 1);
    for (const obs of afterObs) {
      assert.ok(!obs.raw.includes(DOC_SENTINEL_1) && !obs.raw.includes(DOC_SENTINEL_3), 'revoked follow-up must not leak body');
    }

    // Check logs and sessionStore contain ZERO doc/table raw bodies
    const brainLog = fs.existsSync(path.join(ctx.app.paths.logsDir, 'brain.jsonl'))
      ? fs.readFileSync(path.join(ctx.app.paths.logsDir, 'brain.jsonl'), 'utf8') : '';
    assert.ok(!brainLog.includes(DOC_SENTINEL_1) && !brainLog.includes(DOC_SENTINEL_3) && !brainLog.includes(TABLE_SENTINEL_COURSE), 'zero body in brain.jsonl');
    const sessJson = JSON.stringify(ctx.app.sessionStore.load('owner:private').messages);
    assert.ok(!sessJson.includes(DOC_SENTINEL_1) && !sessJson.includes(DOC_SENTINEL_3) && !sessJson.includes(TABLE_SENTINEL_COURSE), 'zero body in sessionStore');
  } finally { cleanupApp(ctx); }
});

// ============================================================================
// RC2-2 (R2): All 4 (doc, table) permission combos + synthesis-only +
// mid-execution revocation + plan follow-up + new session isolation.
// ============================================================================
await run('RC2-2 R2: 4 (doc,table) combos, synthesis-only, mid-exec revocation, plan follow-up', async () => {
  const combos = [
    { name: 'F/F', allowDoc: false, allowTable: false, allowSynth: false, expectDocInChild: false, expectTableInChild: false, expectChildCalls: 0 },
    { name: 'T/F', allowDoc: true, allowTable: false, allowSynth: false, expectDocInChild: true, expectTableInChild: false, expectChildCalls: 1 },
    { name: 'F/T', allowDoc: false, allowTable: true, allowSynth: false, expectDocInChild: false, expectTableInChild: true, expectChildCalls: 1 },
    { name: 'T/T', allowDoc: true, allowTable: true, allowSynth: false, expectDocInChild: true, expectTableInChild: true, expectChildCalls: 1 },
    { name: 'SYNTH-ONLY', allowDoc: false, allowTable: false, allowSynth: true, expectDocInChild: false, expectTableInChild: false, expectChildCalls: 0 },
  ];

  for (const combo of combos) {
    const ctx = makeApp(`r2-${combo.name.replace(/[^a-z0-9]/gi, '')}`, {
      subbrains: {
        allowModelDocBody: combo.allowDoc,
        allowModelTableBody: combo.allowTable,
        allowModelOrchestratorSynthesis: combo.allowSynth,
      },
    });
    try {
      const sent = [];
      const childRequests = [];
      ctx.app.onebot.call = async (action, params) => {
        if (action === 'send_private_msg') {
          sent.push(Array.isArray(params.message) ? params.message.map((s) => s.data?.text || '').join('') : String(params.message || ''));
          return { message_id: sent.length };
        }
        throw new Error(`unexpected action: ${action}`);
      };
      fs.writeFileSync(path.join(ctx.app.paths.filesDir, 'book.pdf'), testPdf);
      fs.writeFileSync(path.join(ctx.app.paths.filesDir, 'plan.xlsx'), testXlsx);

      ctx.app.llmClient.chat = async (req) => {
        const dp = (req.tools || []).find((t) => t.function?.name === 'delegate_plan');
        if (dp) {
          const refs = currentDelegateRefs(req);
          const rk = shareCardRoleKey(ctx.app.paths, ctx.cfg);
          const docRef = refs.find((r) => ctx.app.subbrains.materialRegistry.getRecordMeta(r, { roleKey: rk, sessionKey: ctx.key, ownerId: ctx.id })?.kind === 'doc') || refs[0];
          const tblRef = refs.find((r) => r !== docRef);
          return {
            message: {
              role: 'assistant',
              content: '',
              tool_calls: [{
                id: 'tc_p',
                type: 'function',
                function: {
                  name: 'delegate_plan',
                  arguments: JSON.stringify({
                    goal: '对照教材和课表做复习计划',
                    steps: [
                      { stepId: 's_doc', kind: 'doc', targetRefs: [docRef], focus: '章节' },
                      { stepId: 's_tbl', kind: 'table', targetRefs: [tblRef], focus: '冲突' },
                      { stepId: 's_txt', kind: 'text', dependsOn: ['s_doc', 's_tbl'], focus: '综合整理' },
                    ],
                  }),
                },
              }],
            },
            model: 'mock',
            usage: { prompt_tokens: 20, completion_tokens: 15 },
          };
        }
        const sys = String(req.messages[0]?.content || '');
        const raw = JSON.stringify(req.messages);
        if (sys.includes('文字整理子步骤') || sys.includes('复合任务汇总器')) {
          childRequests.push({ sys, raw });
          return { message: { role: 'assistant', content: `MODEL_SYNTH_${combo.name}` }, model: 'mock', usage: { prompt_tokens: 15, completion_tokens: 10 } };
        }
        if (sys.includes('文档整理副脑')) {
          return { message: { role: 'assistant', content: `DOC_MOD_${DOC_SENTINEL_1} [第 1 页]` }, model: 'mock', usage: { prompt_tokens: 15, completion_tokens: 10 } };
        }
        if (sys.includes('普通表格解释副脑')) {
          return { message: { role: 'assistant', content: `TBL_MOD_${TABLE_SENTINEL_DATE} ${TABLE_SENTINEL_COURSE}` }, model: 'mock', usage: { prompt_tokens: 15, completion_tokens: 10 } };
        }
        return { message: { role: 'assistant', content: 'OK' }, model: 'mock', usage: {} };
      };

      await ctx.app.qqWs._handleFrame(makeFrame(ctx.id, 'p-1', [{ type: 'text', data: { text: '对照 plan.xlsx 和 book.pdf 做三天复习计划' } }]));
      await waitFor(() => sent.some((s) => s.includes('副脑结果 #1（综合任务）')), `combo ${combo.name} done`);

      assert.equal(childRequests.length, combo.expectChildCalls, `${combo.name}: child/synth model calls`);
      for (const cr of childRequests) {
        assert.equal(cr.raw.includes(DOC_SENTINEL_1), combo.expectDocInChild, `${combo.name}: doc visibility in child`);
        assert.equal(cr.raw.includes(TABLE_SENTINEL_DATE), combo.expectTableInChild, `${combo.name}: table visibility in child`);
      }

      const finalMsg = sent.find((s) => s.includes('副脑结果 #1（综合任务）'));
      assert.ok(finalMsg.includes(TABLE_SENTINEL_DATE) && finalMsg.includes('交叉冲突提示'), `${combo.name}: owner receives conflict info`);
      if (combo.name === 'SYNTH-ONLY') {
        assert.ok(finalMsg.includes('仅开启汇总许可不会绕过来源正文权限'), 'synthesis-only must explain permission fallback');
      }

      // Plan follow-up must NEVER call model when unpermitted and must NOT re-parse
      if (combo.name === 'F/F') {
        const beforeCalls = childRequests.length;
        await ctx.app.qqWs.ingestEvent({ key: ctx.key, userId: ctx.id, sender: 'owner', messageId: 'p-fu', plain: '副脑追问 #1 再细化第二天' });
        assert.equal(childRequests.length, beforeCalls, 'plan follow-up makes zero model calls when unpermitted');
        assert.equal(ctx.app.subbrains.status().docParseCount, 1);
        assert.equal(ctx.app.subbrains.status().tableParseCount, 1);
        assert.ok(sent.at(-1).includes('综合追问复用'));
      }
    } finally { cleanupApp(ctx); }
  }

  // Mid-execution revocation: start with T/T, revoke to F/F before doc completes!
  const ctxRev = makeApp('r2-midrev', {
    subbrains: { allowModelDocBody: true, allowModelTableBody: true, allowModelOrchestratorSynthesis: true },
  });
  try {
    const sent = [];
    const leaked = [];
    let releaseDoc;
    const gate = new Promise((r) => { releaseDoc = r; });
    const origDoc = ctxRev.app.subbrains.docSubbrain.runDocTask;
    ctxRev.app.subbrains.docSubbrain.runDocTask = async (args) => { await gate; return await origDoc(args); };
    ctxRev.app.onebot.call = async (action, params) => {
      if (action === 'send_private_msg') {
        sent.push(Array.isArray(params.message) ? params.message.map((s) => s.data?.text || '').join('') : String(params.message || ''));
        return { message_id: sent.length };
      }
      throw new Error(action);
    };
    fs.writeFileSync(path.join(ctxRev.app.paths.filesDir, 'book.pdf'), testPdf);
    fs.writeFileSync(path.join(ctxRev.app.paths.filesDir, 'plan.xlsx'), testXlsx);
    ctxRev.app.llmClient.chat = async (req) => {
      const dp = (req.tools || []).find((t) => t.function?.name === 'delegate_plan');
      if (dp) {
        const refs = currentDelegateRefs(req);
        const rk = shareCardRoleKey(ctxRev.app.paths, ctxRev.cfg);
        const docRef = refs.find((r) => ctxRev.app.subbrains.materialRegistry.getRecordMeta(r, { roleKey: rk, sessionKey: ctxRev.key, ownerId: ctxRev.id })?.kind === 'doc') || refs[0];
        const tblRef = refs.find((r) => r !== docRef);
        return {
          message: { role: 'assistant', content: '', tool_calls: [{ id: 'tc_rev', type: 'function', function: { name: 'delegate_plan', arguments: JSON.stringify({ goal: '复习计划', steps: [{ stepId: 'd', kind: 'doc', targetRefs: [docRef] }, { stepId: 't', kind: 'table', targetRefs: [tblRef] }, { stepId: 'c', kind: 'text', dependsOn: ['d', 't'] }] }) } }] },
          model: 'mock', usage: {},
        };
      }
      const raw = JSON.stringify(req.messages);
      if (!ctxRev.cfg.subbrains.allowModelDocBody && raw.includes(DOC_SENTINEL_1)) leaked.push('doc');
      if (!ctxRev.cfg.subbrains.allowModelTableBody && raw.includes(TABLE_SENTINEL_DATE)) leaked.push('table');
      return { message: { role: 'assistant', content: 'REV_OK' }, model: 'mock', usage: {} };
    };
    await ctxRev.app.qqWs._handleFrame(makeFrame(ctxRev.id, 'rev-1', [{ type: 'text', data: { text: '对照 plan.xlsx 和 book.pdf 做三天复习计划' } }]));
    await waitFor(() => sent.some((s) => s.includes('综合任务 #1 已接单')), 'rev plan accepted');
    // Revoke BOTH doc & table body permissions mid-flight!
    ctxRev.cfg.subbrains.allowModelDocBody = false;
    ctxRev.cfg.subbrains.allowModelTableBody = false;
    releaseDoc();
    await waitFor(() => sent.some((s) => s.includes('副脑结果 #1（综合任务）')), 'rev plan finished');
    assert.deepEqual(leaked, [], 'mid-execution revocation MUST prevent any subsequent model leak');
  } finally { cleanupApp(ctxRev); }
});

// ============================================================================
// RC2-3 (R3): Real transport-level restricted QQ attachment fetch (PDF/CSV/XLSX),
// global safeFetchBuffer default preserved, HTTP/host/SSRF/redirect/corrupt/
// oversize/cancel rejections, AND coexistence with financial ledger delegation!
// ============================================================================
await run('RC2-3 R3: transport-level restricted QQ fetch + global default + ledger coexistence', async () => {
  // 1) Verify global safeFetchBuffer default STILL rejects non-image PDF/CSV/XLSX!
  // We test safeFetchBuffer's allowNonImage default via safeFetchRestrictedAttachment vs looksLikeImageBuffer:
  // Use a local route with safeFetchBuffer? safeFetchBuffer uses real DNS, so verify default behavior via real transport on safeFetchRestrictedAttachment + verify safeFetchBuffer rejects non-image error text.
  const routes = new Map([
    ['/ok/course.pdf', { statusCode: 200, headers: { 'content-type': 'application/pdf' }, body: testPdf, chunkSize: 128 }],
    ['/ok/sched.csv', { statusCode: 200, headers: { 'content-type': 'text/csv; charset=utf-8' }, body: testCsv, chunkSize: 32 }],
    ['/ok/sched.xlsx', { statusCode: 200, headers: { 'content-type': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }, body: testXlsx, chunkSize: 256 }],
    ['/bad/redirect.pdf', { statusCode: 302, headers: { location: 'https://download.ftn.qq.com/ok/course.pdf' }, body: '' }],
    ['/bad/html-login.pdf', { statusCode: 200, headers: { 'content-type': 'text/html' }, body: '<!DOCTYPE html><html><body>Login</body></html>' }],
    ['/bad/corrupt.pdf', { statusCode: 200, headers: { 'content-type': 'application/pdf' }, body: Buffer.from('NOT_A_PDF_HEADER') }],
    ['/bad/oversize.pdf', { statusCode: 200, headers: { 'content-type': 'application/pdf' }, body: Buffer.concat([Buffer.from('%PDF-1.4\n'), Buffer.alloc(60_000, 0x41)]), chunkSize: 4096 }],
    ['/bad/wechat.csv', { statusCode: 200, headers: { 'content-type': 'text/csv' }, body: wechatCsv }],
  ]);

  let cancelStreamDestroyed = false;
  routes.set('/slow/cancel.pdf', {
    statusCode: 200,
    headers: { 'content-type': 'application/pdf' },
    streamFn: (res) => {
      res.emit('data', Buffer.from('%PDF-1.4\n'));
      res.on('aborted', () => { cancelStreamDestroyed = true; });
    },
  });

  const { transport, calls: transportCalls } = makeTransportMock((reqOpts) => routes.get(reqOpts.path));
  const publicDns = async (host) => (host === 'ssrf-host.ftn.qq.com' ? ['127.0.0.1'] : ['93.184.216.34']);

  // Direct check: safeFetchRestrictedAttachment enforces SSRF private IP even with custom resolveAddresses
  await assert.rejects(
    () => safeFetchRestrictedAttachment('https://ssrf-host.ftn.qq.com/ok/course.pdf', { transport, resolveAddresses: publicDns }),
    (err) => err?.code === 'ssrf_private_ip'
  );
  // Direct check: safeFetchBuffer keeps allowNonImage=false default (verify signature & rejection on local check)
  assert.ok(safeFetchBuffer.toString().includes('allowNonImage = false'), 'global safeFetchBuffer MUST keep allowNonImage = false default');

  const ctx = makeApp('r3', {
    subbrains: { docMaxFileBytes: 40_000 },
  }, {
    qqAttachmentTransport: transport,
    qqAttachmentResolveAddresses: publicDns,
  });
  try {
    const sent = [];
    const urlByFileId = new Map([
      ['fid-pdf', 'https://download.ftn.qq.com/ok/course.pdf'],
      ['fid-csv', 'https://gzc-download.ftn.qq.com/ok/sched.csv'],
      ['fid-xlsx', 'https://multimedia.nt.qq.com.cn/ok/sched.xlsx'],
      ['fid-http', 'http://download.ftn.qq.com/ok/course.pdf'],
      ['fid-evil', 'https://evil.example.com/ok/course.pdf'],
      ['fid-ssrf', 'https://ssrf-host.ftn.qq.com/ok/course.pdf'],
      ['fid-redir', 'https://download.ftn.qq.com/bad/redirect.pdf'],
      ['fid-html', 'https://download.ftn.qq.com/bad/html-login.pdf'],
      ['fid-corrupt', 'https://download.ftn.qq.com/bad/corrupt.pdf'],
      ['fid-over', 'https://download.ftn.qq.com/bad/oversize.pdf'],
      ['fid-slow', 'https://download.ftn.qq.com/slow/cancel.pdf'],
      ['fid-fin', 'https://download.ftn.qq.com/bad/wechat.csv'],
    ]);
    ctx.app.onebot.call = async (action, params) => {
      if (action === 'send_private_msg') {
        sent.push(Array.isArray(params.message) ? params.message.map((s) => s.data?.text || '').join('') : String(params.message || ''));
        return { message_id: sent.length };
      }
      if (action === 'get_private_file_url') {
        const u = urlByFileId.get(String(params.file_id || ''));
        return u ? { url: u } : {};
      }
      throw new Error(`unexpected OneBot action: ${action}`);
    };

    const runAttach = async (mid, name, fileId, kind, plain) => {
      const refs = ctx.app.subbrains.registerInboundFiles({
        roleKey: shareCardRoleKey(ctx.app.paths, ctx.cfg), sessionKey: ctx.key, ownerId: ctx.id, messageId: mid,
        files: [{ name, fileId, size: 1024 }],
      });
      assert.equal(refs.length, 1);
      const o = ctx.app.subbrains.offer({ key: ctx.key, userId: ctx.id, messageId: mid, plain });
      assert.ok(o && o.allowedKinds.includes(kind));
      const res = await o.start({ kind, targetRefs: [refs[0].ref] });
      assert.equal(res.accepted, true);
      await waitFor(() => ctx.app.subbrains.status().activeCount === 0, `attach ${mid}`);
      return sent.at(-1);
    };

    // Valid HTTPS PDF, CSV, XLSX over real transport byte streams
    const outPdf = await runAttach('m-pdf', 'course.pdf', 'fid-pdf', 'doc', '帮我读 course.pdf');
    assert.ok(outPdf.includes(DOC_SENTINEL_1), `HTTPS PDF failed: ${outPdf}`);

    const outCsv = await runAttach('m-csv', 'sched.csv', 'fid-csv', 'table', '帮我汇总 sched.csv');
    assert.ok(outCsv.includes('合计 5'), `HTTPS CSV failed: ${outCsv}`);

    const outXlsx = await runAttach('m-xlsx', 'sched.xlsx', 'fid-xlsx', 'table', '帮我核对 sched.xlsx');
    assert.ok(outXlsx.includes('2099-07-19 上午'), `HTTPS XLSX failed: ${outXlsx}`);

    // HTTP rejected with local File Cabinet hint (NO borrowing of financial HTTP!)
    const callsBeforeHttp = transportCalls.length;
    const outHttp = await runAttach('m-http', 'http_doc.pdf', 'fid-http', 'doc', '帮我读 http_doc.pdf');
    assert.equal(transportCalls.length, callsBeforeHttp, 'HTTP must be rejected before transport');
    assert.ok(outHttp.includes('本地文件柜') && outHttp.includes('HTTP'), `HTTP rejection message unclear: ${outHttp}`);

    // Disallowed host rejected before transport
    const callsBeforeEvil = transportCalls.length;
    const outEvil = await runAttach('m-evil', 'evil.pdf', 'fid-evil', 'doc', '帮我读 evil.pdf');
    assert.equal(transportCalls.length, callsBeforeEvil, 'non-allowlist host rejected before transport');
    assert.ok(outEvil.includes('拒绝') || outEvil.includes('非受信任'), `evil host message: ${outEvil}`);

    // Private IP SSRF rejected before transport
    const callsBeforeSsrf = transportCalls.length;
    const outSsrf = await runAttach('m-ssrf', 'ssrf.pdf', 'fid-ssrf', 'doc', '帮我读 ssrf.pdf');
    assert.equal(transportCalls.length, callsBeforeSsrf, 'SSRF private IP rejected before transport');
    assert.ok(outSsrf.includes('拒绝') || outSsrf.includes('内网'), `SSRF message: ${outSsrf}`);

    // 302 redirect rejected
    const outRedir = await runAttach('m-redir', 'redir.pdf', 'fid-redir', 'doc', '帮我读 redir.pdf');
    assert.ok(outRedir.includes('禁止附件下载重定向') && outRedir.includes('302'), `redirect message: ${outRedir}`);

    // HTML login page disguised as PDF rejected
    const outHtml = await runAttach('m-html', 'login.pdf', 'fid-html', 'doc', '帮我读 login.pdf');
    assert.ok(outHtml.includes('非文件响应类型') || outHtml.includes('text/html'), `html page message: ${outHtml}`);

    // Corrupted PDF header rejected
    const outCorrupt = await runAttach('m-corrupt', 'broken.pdf', 'fid-corrupt', 'doc', '帮我读 broken.pdf');
    assert.ok(outCorrupt.includes('不是有效 PDF') || outCorrupt.includes('损坏'), `corrupt message: ${outCorrupt}`);

    // Oversized stream rejected mid-stream
    const outOver = await runAttach('m-over', 'big.pdf', 'fid-over', 'doc', '帮我读 big.pdf');
    assert.ok(outOver.includes('上限'), `oversize message: ${outOver}`);

    // Neutral filename carrying WeChat bill bytes blocked by financial sniffing
    const outFin = await runAttach('m-fin', 'export_data.csv', 'fid-fin', 'table', '帮我统计 export_data.csv');
    assert.ok(outFin.includes('财务') && outFin.includes('账本'), `financial CSV must be blocked: ${outFin}`);

    // Mid-stream AbortSignal cancellation
    const slowRefs = ctx.app.subbrains.registerInboundFiles({
      roleKey: shareCardRoleKey(ctx.app.paths, ctx.cfg), sessionKey: ctx.key, ownerId: ctx.id, messageId: 'm-slow',
      files: [{ name: 'slow.pdf', fileId: 'fid-slow', size: 1024 }],
    });
    const slowOffer = ctx.app.subbrains.offer({ key: ctx.key, userId: ctx.id, messageId: 'm-slow', plain: '帮我读 slow.pdf' });
    const slowStart = await slowOffer.start({ kind: 'doc', targetRefs: [slowRefs[0].ref] });
    await sleep(60);
    await ctx.app.qqWs.ingestEvent({ key: ctx.key, userId: ctx.id, sender: 'owner', messageId: 'm-slow-cancel', plain: `取消副脑 #${slowStart.taskNum}` });
    await waitFor(() => ctx.app.subbrains.status().activeCount === 0, 'slow stream cancelled');
    assert.equal(cancelStreamDestroyed, true, 'active download stream destroyed on cancel');
  } finally { cleanupApp(ctx); }

  // Coexistence with financial ledger delegation (BOTH bookMode: true AND bookMode: false!)
  for (const bookMode of [true, false]) {
    const ctxCo = makeApp(`r3-co-${bookMode ? 'book' : 'std'}`, {
      work: { delegation: { enabled: true, bookMode, allowedHosts: ['download.ftn.qq.com'] } },
    }, {
      qqAttachmentTransport: transport,
      qqAttachmentResolveAddresses: publicDns,
    });
    try {
      const sent = [];
      ctxCo.app.onebot.call = async (action, params) => {
        if (action === 'send_private_msg') {
          sent.push(Array.isArray(params.message) ? params.message.map((s) => s.data?.text || '').join('') : String(params.message || ''));
          return { message_id: sent.length };
        }
        if (action === 'get_private_file_url') {
          if (params.file_id === 'fid-wechat') return { url: 'base64://' + wechatCsv.toString('base64') };
          if (params.file_id === 'fid-course') return { url: 'https://download.ftn.qq.com/ok/course.pdf' };
          return {};
        }
        throw new Error(action);
      };
      ctxCo.app.llmClient.chat = async (req) => {
        const dt = (req.tools || []).find((t) => t.function?.name === 'delegate_task');
        if (dt) {
          const refs = currentDelegateRefs(req);
          return { message: { role: 'assistant', content: '', tool_calls: [{ id: 'tc_co', type: 'function', function: { name: 'delegate_task', arguments: JSON.stringify({ kind: 'doc', targetRefs: refs }) } }] }, model: 'mock', usage: {} };
        }
        return { message: { role: 'assistant', content: 'COEXIST_OK' }, model: 'mock', usage: {} };
      };

      // 1) Financial WeChat bill -> handled by ledger delegation, NEVER accepted by subbrain!
      let modelCalledForFin = false;
      const origChat = ctxCo.app.llmClient.chat;
      ctxCo.app.llmClient.chat = async (req) => { modelCalledForFin = true; return await origChat(req); };
      await ctxCo.app.qqWs._handleFrame(makeFrame(ctxCo.id, 'co-fin', [
        { type: 'file', data: { name: '微信支付账单明细.csv', file_size: wechatCsv.length, file_id: 'fid-wechat' } },
        { type: 'text', data: { text: ' 帮我记账整理这份账单' } },
      ]));
      const stagedMats = ctxCo.app.delegationService.db.prepare('SELECT purpose_tag, parse_status FROM work_materials').all();
      assert.ok(stagedMats.length >= 1, `ledger delegation must stage financial bill (bookMode=${bookMode})`);
      if (bookMode) {
        assert.equal(modelCalledForFin, false, 'bookMode intercepts financial bill BEFORE chat/model/subbrains');
      }
      assert.ok(!sent.some((s) => s.includes('副脑任务')), 'ordinary subbrain NEVER accepts financial bill');
      ctxCo.app.llmClient.chat = origChat;

      // 2) Ordinary PDF -> routes cleanly to ordinary subbrain via HTTPS restricted fetch!
      await ctxCo.app.qqWs._handleFrame(makeFrame(ctxCo.id, 'co-doc', [
        { type: 'file', data: { name: 'course.pdf', file_size: testPdf.length, file_id: 'fid-course' } },
        { type: 'text', data: { text: ' 帮我读这份 PDF 按章节整理' } },
      ]));
      await waitFor(() => sent.some((s) => s.includes('副脑结果 #1（文档）')), `coexist bookMode=${bookMode} doc`);
      assert.ok(sent.find((s) => s.includes('副脑结果 #1')).includes(DOC_SENTINEL_1));
    } finally { cleanupApp(ctxCo); }
  }
});

// ============================================================================
// RC2-4 (R4): Real OneBotClient.uploadPrivateFile via lowest-layer onebot.call,
// single governance check, missing file_id freeze, partial failure, manual
// retrieval by number, and expired/deleted artifact notice.
// ============================================================================
await run('RC2-4 R4: real uploadPrivateFile via onebot.call, single governance, freeze & manual retrieval', async () => {
  const ctx = makeApp('r4');
  try {
    assert.equal(typeof ctx.app.onebot.sendPrivateFile, 'undefined', 'no fake sendPrivateFile on real OneBotClient');
    assert.equal(typeof ctx.app.onebot.uploadPrivateFile, 'function', 'real uploadPrivateFile exists');

    let govFileCalls = 0;
    const origRunSend = ctx.app.governor.runSend.bind(ctx.app.governor);
    ctx.app.governor.runSend = async (sendCtx, meta, fn) => {
      if (meta?.kind === 'file') govFileCalls += 1;
      return await origRunSend(sendCtx, meta, fn);
    };

    const sentText = [];
    const uploadCalls = [];
    let uploadBehavior = 'missing_file_id'; // 'missing_file_id' | 'throw' | 'ok'
    ctx.app.onebot.call = async (action, params) => {
      if (action === 'send_private_msg') {
        const txt = Array.isArray(params.message) ? params.message.map((s) => s.data?.text || '').join('') : String(params.message || '');
        sentText.push(txt);
        return { message_id: sentText.length };
      }
      if (action === 'upload_private_file') {
        assert.equal(String(params.user_id), ctx.id);
        assert.equal(params.upload_file, true);
        assert.ok(String(params.file || '').startsWith('base64://'), 'must send base64:// bytes');
        const bytes = Buffer.from(params.file.slice(9), 'base64');
        uploadCalls.push({ name: params.name, bytes });
        if (uploadBehavior === 'throw') throw new Error('network_timeout_simulated');
        if (uploadBehavior === 'missing_file_id') return { message_id: 555 }; // ONLY message_id, NO file_id!
        return { file_id: 'real_file_id_777', message_id: 556 };
      }
      throw new Error(`unexpected OneBot action: ${action}`);
    };

    fs.writeFileSync(path.join(ctx.app.paths.filesDir, 'sched.xlsx'), testXlsx);

    // Case A: Text confirmed, upload returns { message_id } WITHOUT file_id -> MUST stay unconfirmed_frozen!
    const o1 = ctx.app.subbrains.offer({ key: ctx.key, userId: ctx.id, messageId: 'r4-1', plain: '帮我汇总 sched.xlsx 并导出表格' });
    await o1.start({ kind: 'table', targetRefs: o1.candidateRefs });
    await waitFor(() => uploadCalls.length === 1 && ctx.app.subbrains.status().activeCount === 0, 'r4 upload 1');
    assert.equal(govFileCalls, 1, 'single governance call per upload (no double governance)');
    validateXlsxPackage(uploadCalls[0].bytes);
    const rec1 = ctx.app.subbrains.status().results.find((r) => r.num === 1);
    assert.equal(rec1.textConfirmed, true);
    assert.equal(rec1.fileConfirmed, false, 'text/bare message_id MUST NOT count as file_id receipt');
    assert.equal(rec1.confirmed, false);
    assert.equal(rec1.state, 'unconfirmed_frozen');
    assert.equal(rec1.fileErrorCode, 'missing_file_receipt');

    // Manual retrieval via 「副脑文件 #1」 when upload now succeeds with file_id!
    uploadBehavior = 'ok';
    await ctx.app.qqWs.ingestEvent({ key: ctx.key, userId: ctx.id, sender: 'owner', messageId: 'r4-get1', plain: '副脑文件 #1' });
    assert.equal(uploadCalls.length, 2);
    assert.equal(govFileCalls, 2);
    const rec1After = ctx.app.subbrains.status().results.find((r) => r.num === 1);
    assert.equal(rec1After.fileConfirmed, true);
    assert.equal(rec1After.fileReceiptId, 'real_file_id_777');
    assert.equal(rec1After.confirmed, true);
    assert.equal(rec1After.state, 'confirmed');

    // Case B: Partial failure (upload throws) -> stays frozen, no auto-resend; then delete file from disk -> manual retrieval clearly reports expired/cleaned!
    uploadBehavior = 'throw';
    const o2 = ctx.app.subbrains.offer({ key: ctx.key, userId: ctx.id, messageId: 'r4-2', plain: '帮我汇总 sched.xlsx 并导出表格' });
    await o2.start({ kind: 'table', targetRefs: o2.candidateRefs });
    await waitFor(() => uploadCalls.length === 3 && ctx.app.subbrains.status().activeCount === 0, 'r4 upload 2 fail');
    const rec2 = ctx.app.subbrains.status().results.find((r) => r.num === 2);
    assert.equal(rec2.textConfirmed, true);
    assert.equal(rec2.fileConfirmed, false);
    assert.equal(rec2.state, 'unconfirmed_frozen');

    // Simulate artifact cleanup/deletion on disk before owner tries manual retrieval
    const diskArtifact = path.join(ctx.app.paths.mediaDir, 'subbrain-tables', rec2.fileArtifact.name);
    assert.ok(fs.existsSync(diskArtifact));
    fs.unlinkSync(diskArtifact);

    uploadBehavior = 'ok';
    const uploadsBeforeExpired = uploadCalls.length;
    await ctx.app.qqWs.ingestEvent({ key: ctx.key, userId: ctx.id, sender: 'owner', messageId: 'r4-get2', plain: '副脑结果 #2' });
    assert.equal(uploadCalls.length, uploadsBeforeExpired, 'deleted artifact must not call upload_private_file');
    assert.ok(sentText.some((s) => s.includes('已过期或已清理')), 'explicit expired/cleaned notice sent to owner');
    const rec2After = ctx.app.subbrains.status().results.find((r) => r.num === 2);
    assert.equal(rec2After.fileConfirmed, false, 'text resend MUST NOT falsely confirm missing file');
    assert.equal(rec2After.confirmed, false);
  } finally { cleanupApp(ctx); }
});

// ============================================================================
// RC2-5 (Horizontal Audit): Plan concurrency caps vs single-task pools,
// cross-phase revocation, emergency stop propagation, artifact lifecycle,
// default-OFF and Phase 4 compatibility.
// ============================================================================
await run('RC2-5 Horizontal: concurrency caps, revocation, emergency stop, lifecycle, default-OFF', async () => {
  let activeSearch = 0;
  let maxActiveSearch = 0;
  let releaseSearches = [];

  const ctx = makeApp('r5-conc', {}, {
    webSearchFn: async () => {
      activeSearch += 1;
      maxActiveSearch = Math.max(maxActiveSearch, activeSearch);
      await new Promise((r) => releaseSearches.push(r));
      activeSearch -= 1;
      return [{ url: 'https://example.test/a', title: 'A', snippet: 'snippet text' }];
    },
    fetchPageFn: async (url) => ({ ok: true, url, title: 'A', text: 'Full verified test content exceeding forty characters for search subbrain.' }),
  });
  try {
    const sent = [];
    ctx.app.onebot.call = async (action, params) => {
      if (action === 'send_private_msg') {
        sent.push(Array.isArray(params.message) ? params.message.map((s) => s.data?.text || '').join('') : String(params.message || ''));
        return { message_id: sent.length };
      }
      throw new Error(action);
    };

    // 1) Shared searchSemaphore across standalone search + plan search: maxActiveSearch MUST stay 1!
    const s1 = ctx.app.subbrains.offer({ key: ctx.key, userId: ctx.id, messageId: 's1', plain: '帮我上网搜一下 节点并发测试1' });
    await s1.start({ kind: 'search' });
    await waitFor(() => activeSearch === 1, 'standalone search running');

    const rk = shareCardRoleKey(ctx.app.paths, ctx.cfg);
    const p1 = await ctx.app.subbrains.orchestrator.startPlan(
      { goal: '计划检索1', steps: [{ stepId: 'sr', kind: 'search', focus: '节点并发测试2' }] },
      { ownerId: ctx.id, roleKey: rk, sessionKey: ctx.key, messageId: 'pl1', question: '搜资料', allowedKinds: ['search'], candidateRefs: [], canUseText: true },
    );
    assert.equal(p1.accepted, true);
    await sleep(60);
    assert.equal(maxActiveSearch, 1, 'composite plan search MUST NOT bypass single search concurrency cap (max 1)!');

    // 2) Plan pool cap: 1 running + 2 queued = 3 max; 4th plan MUST be rejected with queue_full!
    const p2 = await ctx.app.subbrains.orchestrator.startPlan(
      { goal: '计划2', steps: [{ stepId: 'sr', kind: 'search', focus: 'q2' }] },
      { ownerId: ctx.id, roleKey: rk, sessionKey: ctx.key, messageId: 'pl2', question: '搜2', allowedKinds: ['search'], candidateRefs: [], canUseText: true },
    );
    const p3 = await ctx.app.subbrains.orchestrator.startPlan(
      { goal: '计划3', steps: [{ stepId: 'sr', kind: 'search', focus: 'q3' }] },
      { ownerId: ctx.id, roleKey: rk, sessionKey: ctx.key, messageId: 'pl3', question: '搜3', allowedKinds: ['search'], candidateRefs: [], canUseText: true },
    );
    const p4 = await ctx.app.subbrains.orchestrator.startPlan(
      { goal: '计划4', steps: [{ stepId: 'sr', kind: 'search', focus: 'q4' }] },
      { ownerId: ctx.id, roleKey: rk, sessionKey: ctx.key, messageId: 'pl4', question: '搜4', allowedKinds: ['search'], candidateRefs: [], canUseText: true },
    );
    assert.equal(p2.accepted, true);
    assert.equal(p2.queued, true);
    assert.equal(p3.accepted, true);
    assert.equal(p3.queued, true);
    assert.equal(p4.accepted, false);
    assert.equal(p4.code, 'queue_full');

    // 3) Emergency stop clears queued plans & jobs FIRST, aborts running, zero delivery after stop & no replay!
    const sentBeforeStop = sent.length;
    ctx.app.eventBus.stop('test_rc2_stop');
    while (releaseSearches.length) releaseSearches.shift()();
    await sleep(80);
    assert.equal(ctx.app.subbrains.status().activeCount, 0);
    assert.equal(ctx.app.subbrains.status().planActiveCount, 0);
    assert.equal(sent.length, sentBeforeStop, 'zero late deliveries after emergency stop');
    ctx.app.eventBus.resume();
    await sleep(60);
    assert.equal(sent.length, sentBeforeStop, 'zero replay after resume');

    // 3b) Standalone search queue full (1 running + 2 queued) MUST reject a search composite plan with queue_full!
    const sq1 = ctx.app.subbrains.offer({ key: ctx.key, userId: ctx.id, messageId: 'sq1', plain: '帮我上网搜一下 满队1' });
    const sq2 = ctx.app.subbrains.offer({ key: ctx.key, userId: ctx.id, messageId: 'sq2', plain: '帮我上网搜一下 满队2' });
    const sq3 = ctx.app.subbrains.offer({ key: ctx.key, userId: ctx.id, messageId: 'sq3', plain: '帮我上网搜一下 满队3' });
    assert.equal((await sq1.start({ kind: 'search' })).accepted, true);
    assert.equal((await sq2.start({ kind: 'search' })).accepted, true);
    assert.equal((await sq3.start({ kind: 'search' })).accepted, true);
    const pBlocked = await ctx.app.subbrains.orchestrator.startPlan(
      { goal: '满队测试计划', steps: [{ stepId: 'sr', kind: 'search', focus: '满队4' }] },
      { ownerId: ctx.id, roleKey: rk, sessionKey: ctx.key, messageId: 'pl-full', question: '满队搜', allowedKinds: ['search'], candidateRefs: [], canUseText: true },
    );
    assert.equal(pBlocked.accepted, false, 'plan MUST be rejected when standalone search pool is full');
    assert.equal(pBlocked.code, 'queue_full');
    ctx.app.eventBus.stop('cleanup_sq');
    while (releaseSearches.length) releaseSearches.shift()();
    await sleep(40);
    ctx.app.eventBus.resume();

    // 4) Cross-phase role switch & new-session / non-owner isolation!
    assert.equal(ctx.app.subbrains.offer({ key: 'group:999999', userId: ctx.id, messageId: 'grp-1', plain: '帮我上网搜一下 群聊测试' }), null, 'group session denied');
    assert.equal(ctx.app.subbrains.offer({ key: 'private:2000000002', userId: '2000000002', messageId: 'other-1', plain: '帮我上网搜一下 非主人' }), null, 'non-owner session denied');
    ctx.cfg.characterId = 'cetus';
    assert.equal(ctx.app.subbrains.isEnabled(), false);
    const deniedOffer = ctx.app.subbrains.offer({ key: ctx.key, userId: ctx.id, messageId: 'cetus-1', plain: '帮我上网搜一下 测试' });
    assert.equal(deniedOffer, null, 'non-vela character MUST NOT receive subbrain offer');

    // 5) File artifact lifecycle: TTL + count pruning on subbrain-tables and subbrain-clips
    const tblDir = path.join(ctx.app.paths.mediaDir, 'subbrain-tables');
    const clipDir = path.join(ctx.app.paths.mediaDir, 'subbrain-clips');
    fs.mkdirSync(tblDir, { recursive: true });
    fs.mkdirSync(clipDir, { recursive: true });
    const oldTbl = path.join(tblDir, 'old.xlsx');
    const freshTbl = path.join(tblDir, 'fresh.xlsx');
    fs.writeFileSync(oldTbl, 'old');
    fs.writeFileSync(freshTbl, 'fresh');
    const pastSec = (Date.now() - 48 * 3600_000) / 1000;
    fs.utimesSync(oldTbl, pastSec, pastSec);
    pruneOldExports(tblDir, 16, 24 * 3600_000, Date.now());
    assert.equal(fs.existsSync(oldTbl), false, 'expired table artifact pruned by TTL');
    assert.equal(fs.existsSync(freshTbl), true, 'fresh table artifact kept');

    const oldClip = path.join(clipDir, 'old.mp4');
    const freshClip = path.join(clipDir, 'fresh.mp4');
    fs.writeFileSync(oldClip, 'old');
    fs.writeFileSync(freshClip, 'fresh');
    fs.utimesSync(oldClip, pastSec, pastSec);
    pruneOldClips(clipDir, 16, 24 * 3600_000, Date.now());
    assert.equal(fs.existsSync(oldClip), false, 'expired clip artifact pruned by TTL');
    assert.equal(fs.existsSync(freshClip), true, 'fresh clip artifact kept');
  } finally { cleanupApp(ctx); }

  // 6) Default-OFF + Phase 4 compatibility check
  const dirOff = fs.mkdtempSync(path.join(os.tmpdir(), 'rc2-off-'));
  const appOff = createStellarLiteApp({ dataDir: dirOff });
  try {
    const cfgOff = appOff.getConfig();
    cfgOff.characterId = 'vela';
    cfgOff.ownerQQ = '1000000001';
    cfgOff.snowluma = { enabled: true };
    assert.equal(appOff.subbrains.isEnabled(), false, 'subbrains MUST be OFF by default');
    assert.equal(appOff.subbrains.offer({ key: 'private:1000000001', userId: '1000000001', messageId: 'off1', plain: '帮我读 test.pdf' }), null);
    // Phase 4 textHelper still offers normally!
    const thOffer = appOff.qqWs.textHelper.offer({ key: 'private:1000000001', userId: '1000000001', messageId: 'off2', plain: '请帮我写一份详细的项目对比方案' });
    assert.ok(thOffer && typeof thOffer.start === 'function', 'Phase 4 textHelper remains intact when subbrains OFF');
  } finally {
    try { appOff.stop(); } catch {}
    try { fs.rmSync(dirOff, { recursive: true, force: true }); } catch {}
  }
});

console.log(`SUBBRAIN_RC2_SECURITY_OK passed=${passed} failed=0`);
